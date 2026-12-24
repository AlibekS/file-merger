// Менеджер заданий: пул фоновых обработчиков (по числу ядер), прогресс, отмена.

import { cpus, totalmem } from 'node:os'
import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { WebContents } from 'electron'
import type { FileProgress, JobFile, JobProgress, JobRequest, FileStatus, WordEngine } from '../shared/types'
import { OOXML_EXTENSIONS, extOf } from '../shared/formats'
import { compressFile, mergeFiles, splitAllPages, extractRanges, PasswordError, MergeInputError } from './engine'
import { CancelledError, runPool } from './proc'
import { DocumentLockedError, WordSession, WordUnavailableError, convertBuiltin, convertWithLibreOffice, engineConcurrency, findLibreOffice } from './word'
import { closePreviewWord } from './preview'
import { convertPdfToWord, pdfWordConcurrency } from './pdfword'
import { pathKey, uniquePath, release, stem, ensureDir, sanitizeFileName, rmDirIfEmpty, samePath } from './fsutil'
import { parseRanges, clampRanges, pagesToRanges, rangeLabel, type PageRange } from '../shared/ranges'

interface ActiveJob {
  id: string
  controller: AbortController
  /** Завершается, когда задание полностью остановлено: процессы завершены, временные файлы убраны. */
  settled: Promise<void>
}

const jobs = new Map<string, ActiveJob>()
/** Файлы, созданные заданиями (ключи — pathKey): их можно открыть в предпросмотре. */
const outputs = new Set<string>()

/** id уже сжатых файлов: уточнять для них прогноз пробным сжатием незачем. */
const compressed = new Set<string>()

export function wasCompressed(fileId: string): boolean {
  return compressed.has(fileId)
}

export function isJobOutput(path: string): boolean {
  return outputs.has(pathKey(path))
}
let jobCounter = 0
const idleListeners = new Set<() => void>()

export function cancelJob(id: string): void {
  jobs.get(id)?.controller.abort()
}

export function hasActiveJobs(): boolean {
  return jobs.size > 0
}

/** Вызывается каждый раз, когда не осталось активных заданий. */
export function onJobsIdle(cb: () => void): void {
  idleListeners.add(cb)
}

/**
 * Отменяет все задания и ждёт их остановки: дочерние gs/qpdf убиты и завершились,
 * .part-файлы удалены (это делают finally-блоки движка).
 */
export async function abortAllJobs(): Promise<void> {
  const active = [...jobs.values()]
  for (const j of active) j.controller.abort()
  await Promise.all(active.map((j) => j.settled))
}

export function concurrency(): number {
  return Math.max(1, cpus().length)
}

const MB = 1024 * 1024

/**
 * Сколько байт входных файлов можно обрабатывать одновременно. Ghostscript на крупных
 * сканах занимает память и диск пропорционально размеру, поэтому файлы по сотне мегабайт
 * идут по несколько штук, а гигабайтные — по одному-два, независимо от числа ядер.
 */
export function poolBudget(): number {
  return Math.min(2048 * MB, Math.max(512 * MB, Math.floor(totalmem() / 8)))
}

const FINAL: FileStatus[] = ['done', 'optimal', 'error', 'skipped', 'locked', 'cancelled']

class Reporter {
  private queue = new Map<string, FileProgress>()
  private timer: NodeJS.Timeout | null = null
  private fractions = new Map<string, number>()
  /** Последний статус каждого файла — для итога «успешно / с ошибкой». */
  private last = new Map<string, FileStatus>()
  done = 0

  constructor(
    private wc: WebContents,
    private jobId: string,
    private total: number
  ) {}

  file(fileId: string, status: FileStatus, extra: Partial<FileProgress> = {}): void {
    if (extra.outputPath) outputs.add(pathKey(extra.outputPath))
    const prev = this.queue.get(fileId)
    this.queue.set(fileId, { ...prev, jobId: this.jobId, fileId, status, ...extra })
    if (status === 'processing') this.fractions.set(fileId, extra.fraction ?? 0)
    else this.fractions.delete(fileId)
    this.last.set(fileId, status)
    if (FINAL.includes(status)) this.done++
    this.schedule()
  }

  fraction(fileId: string, f: number): void {
    this.fractions.set(fileId, f)
    const prev = this.queue.get(fileId)
    this.queue.set(fileId, { ...prev, jobId: this.jobId, fileId, status: 'processing', fraction: f })
    this.schedule()
  }

  private schedule(): void {
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 80)
  }

  private overall(): number {
    let partial = 0
    for (const f of this.fractions.values()) partial += f
    return Math.min(1, (this.done + partial) / Math.max(1, this.total))
  }

  /** Итог по файлам для финального события. */
  summary(): Pick<JobProgress, 'succeeded' | 'failed'> {
    let succeeded = 0
    let failed = 0
    for (const s of this.last.values()) {
      if (s === 'done' || s === 'optimal') succeeded++
      else if (s === 'error' || s === 'locked') failed++
    }
    return { succeeded, failed }
  }

  flush(final?: Partial<JobProgress>): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.wc.isDestroyed()) return
    if (this.queue.size) {
      this.wc.send('job:file', [...this.queue.values()])
      this.queue.clear()
    }
    const p: JobProgress = {
      jobId: this.jobId,
      done: Math.min(this.done, this.total),
      total: this.total,
      fraction: final?.finished ? 1 : this.overall(),
      finished: false,
      ...final
    }
    this.wc.send('job:progress', p)
  }
}

function errorStatus(e: unknown): { status: FileStatus; message: string } {
  if (e instanceof CancelledError) return { status: 'cancelled', message: 'Отменено' }
  if (e instanceof PasswordError) return { status: 'locked', message: e.message }
  return { status: 'error', message: e instanceof Error ? e.message : String(e) }
}

const ENGINE_NAMES: Record<WordEngine, string> = { word: 'Microsoft Word', libreoffice: 'LibreOffice', builtin: 'встроенным конвертером' }
/** После стольких отказов Word подряд остальные файлы задания сразу идут на запасной движок. */
const WORD_GIVE_UP = 3

/**
 * Конвертация выбранным движком; если отказал Microsoft Word — запасными по очереди. Возвращает
 * пояснение для строки файла, когда результат сделан не тем движком, который выбрал пользователь.
 */
function wordFallback(engine: WordEngine): (convert: (e: WordEngine) => Promise<void>, spare: WordEngine[]) => Promise<string | undefined> {
  let failures = 0
  let lastError: Error | null = null
  return async (convert, spare) => {
    if (engine !== 'word') {
      await convert(engine)
      return undefined
    }
    /** Ошибка Word именно на этом файле (null — Word для него не пробовали). */
    let wordError: Error | null = null
    if (failures < WORD_GIVE_UP || !spare.length) {
      try {
        await convert('word')
        failures = 0
        return undefined
      } catch (e) {
        if (e instanceof CancelledError || e instanceof PasswordError || e instanceof DocumentLockedError) throw e
        failures = e instanceof WordUnavailableError ? WORD_GIVE_UP : failures + 1
        lastError = wordError = e as Error
        console.error('Microsoft Word:', e)
      }
    }
    let spareError: Error | null = null
    for (const e of spare) {
      try {
        await convert(e)
        const by = e === 'builtin' ? ENGINE_NAMES.builtin : `через ${ENGINE_NAMES[e]}`
        return wordError ? `Сделано ${by}. ${wordError.message}` : `Сделано ${by}: Word отказал на предыдущих файлах. ${lastError!.message}`
      } catch (err) {
        if (err instanceof CancelledError || err instanceof PasswordError) throw err
        spareError ??= err as Error
        console.error(`запасной движок ${e}:`, err)
      }
    }
    throw wordError ?? spareError ?? lastError!
  }
}

function outDirFor(file: JobFile, req: JobRequest): string {
  return req.output.mode === 'folder' && req.output.dir ? req.output.dir : dirname(file.path)
}

/** Идентификатор задания: предложенный интерфейсом (если он корректен и свободен) или новый. */
function jobIdFor(req: JobRequest): string {
  const wanted = req.jobId
  if (typeof wanted === 'string' && /^[\w-]{1,64}$/.test(wanted) && !jobs.has(wanted)) return wanted
  return `job${++jobCounter}`
}

export function startJob(wc: WebContents, req: JobRequest): string {
  const id = jobIdFor(req)
  const controller = new AbortController()
  const signal = controller.signal
  const weight = { of: (f: JobFile): number => f.size || 0, budget: poolBudget() }

  const total = req.kind === 'merge' ? 1 : req.files.length
  const rep = new Reporter(wc, id, total)

  const finish = (extra: Partial<JobProgress> = {}): void => {
    jobs.delete(id)
    rep.flush({ finished: true, cancelled: signal.aborted, ...rep.summary(), ...extra })
    if (jobs.size === 0) for (const cb of idleListeners) cb()
  }

  const run = async (): Promise<Partial<JobProgress>> => {
    for (const f of req.files) rep.file(f.id, 'queued')
    // Второй экземпляр Word (предпросмотр) делил бы с заданием Normal.dotm и сами документы.
    if ((req.kind === 'word' || req.kind === 'pdf2word') && req.engine === 'word') await closePreviewWord()

    if (req.kind === 'compress') {
      const firstDir = req.files[0] ? outDirFor(req.files[0], req) : undefined
      await runPool(
        req.files,
        concurrency(),
        async (f) => {
          const dir = outDirFor(f, req)
          let name = `${stem(f.path)}.pdf`
          // samePath: «Doc.PDF» и «c:\…» против «C:\…» в Windows — тот же файл, что и исходный.
          if (req.output.mode === 'source' || samePath(join(dir, name), f.path)) name = `${stem(f.path)}_compressed.pdf`
          let target: string | null = null
          rep.file(f.id, 'processing', { fraction: 0 })
          try {
            target = uniquePath(dir, name)
            await ensureDir(dir)
            const r = await compressFile(f.path, target, req.preset, {
              password: f.password,
              pages: f.pages,
              signal,
              onFraction: (x) => rep.fraction(f.id, x)
            })
            compressed.add(f.id)
            rep.file(f.id, r.optimal ? 'optimal' : 'done', {
              outputSize: r.size,
              outputPath: target,
              message: r.optimal ? 'Файл уже оптимально сжат, экономия 0%' : undefined
            })
          } catch (e) {
            const { status, message } = errorStatus(e)
            rep.file(f.id, status, { message })
          } finally {
            if (target) release(target)
          }
        },
        signal,
        weight
      )
      return { outputDir: req.output.mode === 'folder' ? req.output.dir : firstDir }
    }

    if (req.kind === 'word') {
      const engine = req.engine
      const soffice = engine === 'builtin' ? null : findLibreOffice()
      const session = engine === 'word' ? new WordSession() : null
      const convertWith = wordFallback(engine)
      let lastDir: string | undefined
      try {
        await runPool(
          req.files,
          engineConcurrency(engine),
          async (f) => {
            const dir = outDirFor(f, req)
            lastDir = dir
            let target: string | null = null
            rep.file(f.id, 'processing', { fraction: 0 })
            try {
              target = uniquePath(dir, `${stem(f.path)}.pdf`)
              await ensureDir(dir)
              const dst = target
              const spare: WordEngine[] = []
              if (soffice) spare.push('libreoffice')
              if (OOXML_EXTENSIONS.includes(extOf(f.path))) spare.push('builtin')
              const message = await convertWith(async (by) => {
                if (by === 'word') await session!.convert(f.path, dst, signal)
                else if (by === 'libreoffice') {
                  if (!soffice) throw new Error('LibreOffice не найден')
                  await convertWithLibreOffice(soffice, f.path, dst, signal)
                } else await convertBuiltin(f.path, dst, `pdfstudio://file/${encodeURIComponent(f.path)}`, signal)
              }, spare)
              rep.file(f.id, 'done', { outputSize: (await stat(target)).size, outputPath: target, message })
            } catch (e) {
              const { status, message } = errorStatus(e)
              rep.file(f.id, status === 'locked' ? 'error' : status, { message })
            } finally {
              if (target) release(target)
            }
          },
          signal
        )
      } finally {
        await session?.close()
      }
      return { outputDir: req.output.mode === 'folder' ? req.output.dir : lastDir }
    }

    if (req.kind === 'pdf2word') {
      const engine = req.engine
      const soffice = engine === 'builtin' ? null : findLibreOffice()
      const session = engine === 'word' ? new WordSession('docx') : null
      const convertWith = wordFallback(engine)
      let lastDir: string | undefined
      try {
        await runPool(
          req.files,
          pdfWordConcurrency(engine),
          async (f) => {
            const dir = outDirFor(f, req)
            lastDir = dir
            let target: string | null = null
            rep.file(f.id, 'processing', { fraction: 0 })
            try {
              target = uniquePath(dir, `${stem(f.path)}.docx`)
              await ensureDir(dir)
              const dst = target
              const message = await convertWith(
                (by) =>
                  convertPdfToWord(
                    by,
                    f,
                    dst,
                    { session, soffice, fileUrl: `pdfstudio://file/${encodeURIComponent(f.path)}` },
                    { password: f.password, signal, onFraction: (x) => rep.fraction(f.id, x) }
                  ),
                soffice ? ['builtin', 'libreoffice'] : ['builtin']
              )
              rep.file(f.id, 'done', { outputSize: (await stat(target)).size, outputPath: target, message })
            } catch (e) {
              const { status, message } = errorStatus(e)
              rep.file(f.id, status, { message })
            } finally {
              if (target) release(target)
            }
          },
          signal
        )
      } finally {
        await session?.close()
      }
      return { outputDir: req.output.mode === 'folder' ? req.output.dir : lastDir }
    }

    if (req.kind === 'merge') {
      const dir = outDirFor(req.files[0], req)
      let target: string | null = null
      for (const f of req.files) rep.file(f.id, 'processing', { fraction: 0 })
      rep.done = 0
      try {
        await ensureDir(dir)
        target = uniquePath(dir, sanitizeFileName(req.fileName, 'merged_document.pdf'))
        const size = await mergeFiles(req.files, target, {
          signal,
          onFraction: (x) => rep.fraction('__merge', x)
        })
        rep.done = 0
        for (const f of req.files) rep.file(f.id, 'done')
        rep.done = 1
        return { outputPath: target, outputDir: dir, ...{ outputSize: size } }
      } catch (e) {
        const { status, message } = errorStatus(e)
        const bad = e instanceof MergeInputError ? req.files.find((f) => f.path === e.path) : undefined
        if (bad) {
          // Виноват конкретный файл — ошибкой помечаем только его, остальные возвращаем в «готов».
          // Неверный или отсутствующий пароль — «locked»: в строке файла появится поле для пароля.
          for (const f of req.files) {
            if (f === bad) rep.file(f.id, (e as MergeInputError).locked ? 'locked' : 'error', { message })
            else rep.file(f.id, 'ready')
          }
        } else {
          for (const f of req.files) rep.file(f.id, status === 'locked' ? 'error' : status, { message })
        }
        rep.done = 1
        return {}
      } finally {
        if (target) release(target)
      }
    }

    // split
    if (req.kind !== 'split') throw new Error('Неизвестный тип задания')
    const parsed = req.mode === 'ranges' ? parseRanges(req.ranges ?? '') : null
    let lastDir: string | undefined
    await runPool(
      req.files,
      concurrency(),
      async (f) => {
        const dir = outDirFor(f, req)
        lastDir = dir
        const base = stem(f.path)
        rep.file(f.id, 'processing', { fraction: 0 })
        const reservedPaths: string[] = []
        let folderMade: string | undefined
        const reserve = (d: string, n: string, folder = false): string => {
          const p = uniquePath(d, n, { folder })
          reservedPaths.push(p)
          return p
        }
        try {
          if (req.mode === 'all') {
            const folder = reserve(dir, `${base}_split`, true)
            folderMade = folder
            const outs = await splitAllPages(f.path, folder, {
              password: f.password,
              pages: f.pages,
              signal,
              onFraction: (x) => rep.fraction(f.id, x)
            })
            rep.file(f.id, 'done', { outputPath: folder, outputCount: outs.length })
            return
          }
          let ranges: PageRange[]
          if (req.mode === 'ranges') {
            if (!parsed || parsed.error) throw new Error(parsed?.error ?? 'Неверные диапазоны')
            ranges = f.pages ? clampRanges(parsed.ranges, f.pages) : parsed.ranges
          } else {
            // Страницы приходят из интерфейса — всё равно не выходим за пределы документа.
            const picked = pagesToRanges((req.pagesByFile?.[f.id] ?? []).filter((n) => Number.isInteger(n) && n >= 1))
            ranges = f.pages ? clampRanges(picked, f.pages) : picked
          }
          if (!ranges.length) {
            rep.file(f.id, 'skipped', { message: 'Нет выбранных страниц в пределах документа' })
            return
          }
          await ensureDir(dir)
          if (req.combine) {
            const target = reserve(dir, `${base}_split.pdf`)
            await extractRanges(f.path, ranges, target, { password: f.password, signal })
            rep.file(f.id, 'done', { outputPath: target, outputCount: 1 })
          } else {
            const folder = reserve(dir, `${base}_split`, true)
            folderMade = folder
            await ensureDir(folder)
            for (let i = 0; i < ranges.length; i++) {
              const r = ranges[i]
              const label = req.mode === 'visual' && r.from === r.to ? `page_${String(r.from).padStart(3, '0')}` : `${base}_pages_${rangeLabel(r)}`
              const target = reserve(folder, `${label}.pdf`)
              await extractRanges(f.path, [r], target, { password: f.password, signal })
              rep.fraction(f.id, (i + 1) / ranges.length)
            }
            rep.file(f.id, 'done', { outputPath: folder, outputCount: ranges.length })
          }
        } catch (e) {
          // При ошибке или отмене не оставляем после себя пустую папку «…_split».
          if (folderMade) await rmDirIfEmpty(folderMade)
          const { status, message } = errorStatus(e)
          rep.file(f.id, status, { message })
        } finally {
          reservedPaths.forEach(release)
        }
      },
      signal,
      weight
    )
    return { outputDir: req.output.mode === 'folder' ? req.output.dir : lastDir }
  }

  const settled = run()
    .then((extra) => {
      if (signal.aborted && !wc.isDestroyed()) {
        // всё, что не успело начаться, помечаем отменённым
        wc.send('job:cancelled', id)
      }
      finish(extra)
    })
    .catch((e) => {
      console.error(e)
      finish()
    })
  jobs.set(id, { id, controller, settled })

  return id
}
