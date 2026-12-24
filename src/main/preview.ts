// Подготовка файлов к предпросмотру. PDF показывается как есть, документ Word сначала
// переводится во временный PDF: .docx — встроенным конвертером (быстро и без внешних программ),
// остальные форматы — LibreOffice или Microsoft Word, если они установлены.

import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CancelledError } from './proc'
import { OOXML_EXTENSIONS, extOf, isWordFile } from '../shared/formats'
import { WordSession, convertBuiltin, convertWithLibreOffice, findLibreOffice, findMsWord } from './word'
import { pathKey, safeRm } from './fsutil'
import type { PreviewResult, PreviewSource } from '../shared/types'

/** Пауза перед запуском внешней программы: при быстром переборе строк списка она не запускается зря. */
const SETTLE_MS = 300
/** Сколько держать Word предпросмотра открытым: следующий документ откроется без холодного запуска. */
const WORD_IDLE_MS = 60_000

/** Сколько готовых копий хранить: при возврате к документу он открывается сразу. */
const KEEP = 20

let jobsRunning: () => boolean = () => false
/** Как узнать, идёт ли задание (jobs.ts сам зависит от этого модуля). */
export function setPreviewBusyCheck(fn: () => boolean): void {
  jobsRunning = fn
}

let dir: Promise<string> | null = null
let dirPath: string | null = null
let counter = 0
/** Ключ — путь, размер и время изменения документа: изменённый файл готовится заново. */
const ready = new Map<string, PreviewSource>()
let current: AbortController | null = null

function previewDir(): Promise<string> {
  dir ??= mkdtemp(join(tmpdir(), 'pdfstudio-preview-')).then((d) => (dirPath = d))
  return dir
}

// ── Microsoft Word для предпросмотра .doc/.rtf/.odt (когда нет LibreOffice) ──
let word: WordSession | null = null
let wordIdle: NodeJS.Timeout | undefined
let wordTask: Promise<void> | null = null

async function convertWithWord(src: string, dst: string, signal: AbortSignal): Promise<void> {
  // Word обрабатывает документы по одному: ждём, пока остановится отменённая конвертация.
  await wordTask?.catch(() => undefined)
  if (signal.aborted) throw new CancelledError()
  clearTimeout(wordIdle)
  word ??= new WordSession('pdf')
  wordTask = word.convert(src, dst, signal)
  try {
    await wordTask
  } finally {
    wordTask = null
    clearTimeout(wordIdle)
    wordIdle = setTimeout(() => void closePreviewWord(), WORD_IDLE_MS)
  }
}

/** Закрывает Word предпросмотра (перед заданием, которому нужен Word, и после простоя). */
export async function closePreviewWord(): Promise<void> {
  clearTimeout(wordIdle)
  if (!word) return
  if (wordTask) {
    // прерываем только документ, открытый в Word: предпросмотр .docx от него не зависит
    current?.abort()
    await wordTask.catch(() => undefined)
  }
  clearTimeout(wordIdle)
  const session = word
  word = null
  await session?.close()
}

function settle(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, SETTLE_MS)
    signal.addEventListener('abort', () => (clearTimeout(t), reject(new CancelledError())), { once: true })
  })
}

/** Word занят заданием — предпросмотр придётся отложить. */
class BusyError extends Error {}

async function convert(src: string, dst: string, signal: AbortSignal): Promise<boolean> {
  if (OOXML_EXTENSIONS.includes(extOf(src))) {
    await convertBuiltin(src, dst, `pdfstudio://file/${encodeURIComponent(src)}`, signal)
    return true
  }
  await settle(signal)
  const soffice = findLibreOffice()
  if (soffice) {
    await convertWithLibreOffice(soffice, src, dst, signal)
    return false
  }
  if (await findMsWord()) {
    if (jobsRunning()) throw new BusyError()
    await convertWithWord(src, dst, signal)
    return false
  }
  throw new Error(`Для предпросмотра .${extOf(src)} нужен Microsoft Word или LibreOffice`)
}

export async function preparePreview(path: string): Promise<PreviewResult> {
  // Показывается один документ за раз — подготовка предыдущего больше не нужна.
  current?.abort()
  const ac = new AbortController()
  current = ac
  try {
    const st = await stat(path)
    if (!isWordFile(path)) return { path, size: st.size }
    const key = `${pathKey(path)}\u0000${st.size}\u0000${st.mtimeMs}`
    const known = ready.get(key)
    if (known) {
      ready.delete(key)
      ready.set(key, known)
      return known
    }
    const base = await previewDir()
    await mkdir(base, { recursive: true })
    const dst = join(base, `${counter++}.pdf`)
    const approximate = await convert(path, dst, ac.signal)
    const res: PreviewSource = { path: dst, size: (await stat(dst)).size, approximate }
    ready.set(key, res)
    for (const [k, old] of ready) {
      if (ready.size <= KEEP) break
      ready.delete(k)
      void safeRm(old.path)
    }
    return res
  } catch (e) {
    if (e instanceof BusyError) return { busy: true }
    if (e instanceof CancelledError || ac.signal.aborted) return { cancelled: true }
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { error: 'Файл не найден — возможно, он удалён или перемещён' }
    return { error: e instanceof Error ? e.message : String(e) }
  } finally {
    if (current === ac) current = null
  }
}

/** Предпросмотр закрыт или показывает другой файл — готовить документ дальше незачем. */
export function cancelPreview(): void {
  current?.abort()
}

/** Останавливает подготовку и удаляет временные копии (при выходе из приложения). */
export function cleanupPreviews(): void {
  current?.abort()
  ready.clear()
  if (!dirPath) return
  try {
    rmSync(dirPath, { recursive: true, force: true })
  } catch {
    /* занята — останется во временной папке */
  }
  dir = null
  dirPath = null
}
