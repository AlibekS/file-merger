import { spawn } from 'node:child_process'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
}

export class CancelledError extends Error {
  constructor() {
    super('Отменено')
  }
}

/**
 * Накопитель вывода с ограничением размера: сохраняет начало и (главное) конец —
 * фатальная ошибка qpdf/gs печатается последней, после тысяч предупреждений.
 */
class CappedText {
  private head = ''
  private tail = ''
  private dropped = false
  constructor(
    private headMax: number,
    private tailMax: number
  ) {}
  push(s: string): void {
    if (this.head.length < this.headMax) {
      const take = s.slice(0, this.headMax - this.head.length)
      this.head += take
      s = s.slice(take.length)
      if (!s) return
    }
    this.tail += s
    if (this.tail.length > this.tailMax * 2) {
      this.tail = this.tail.slice(-this.tailMax)
      this.dropped = true
    }
  }
  toString(): string {
    const cut = this.dropped || this.tail.length > this.tailMax
    const tail = this.tail.length > this.tailMax ? this.tail.slice(-this.tailMax) : this.tail
    // при обрезке первая (неполная) строка хвоста отбрасывается
    return cut ? `${this.head}\n…\n${tail.replace(/^[^\n]*\n/, '')}` : this.head + tail
  }
}

/** Разбивает поток на строки с учётом границ чанков. */
function lineSplitter(onLine: (line: string) => void): { push(s: string): void; end(): void } {
  let buf = ''
  return {
    push(s) {
      buf += s
      const lines = buf.split(/\r?\n|\r/)
      buf = lines.pop() ?? ''
      for (const l of lines) if (l) onLine(l)
    },
    end() {
      if (buf) onLine(buf)
      buf = ''
    }
  }
}

const isWin = process.platform === 'win32'
/** Полный путь к taskkill: не зависит от PATH (и не подменяется файлом из текущей папки). */
const TASKKILL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')

/** После убийства процесса ждём закрытия его каналов не дольше этого (их могут держать «внуки»). */
const CLOSE_GRACE_MS = 5000

/** Запускает внешний процесс; при отмене через signal процесс завершается. */
export function run(
  cmd: string,
  args: string[],
  opts: { signal?: AbortSignal; onLine?: (line: string) => void; killTree?: boolean; cwd?: string } = {}
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new CancelledError())
    // killTree: программа запускает собственные дочерние процессы (soffice → soffice.bin),
    // при отмене завершаем всё дерево: на POSIX — группу процессов, в Windows — taskkill /T.
    const detached = !!opts.killTree && !isWin
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached, cwd: opts.cwd })
    const stdout = new CappedText(64 * 1024, 192 * 1024)
    const stderr = new CappedText(32 * 1024, 224 * 1024)
    const outLines = opts.onLine ? lineSplitter(opts.onLine) : null
    const errLines = opts.onLine ? lineSplitter(opts.onLine) : null
    let settled = false
    let graceTimer: NodeJS.Timeout | undefined
    const settle = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (graceTimer) clearTimeout(graceTimer)
      opts.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = (): void => {
      if (opts.killTree) killProcessTree(child.pid, () => child.kill('SIGKILL'))
      else child.kill('SIGKILL')
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    // setEncoding: многобайтовые символы (кириллица в путях), разрезанные границей чанка, не портятся.
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (s: string) => {
      stdout.push(s)
      outLines?.push(s)
    })
    child.stderr.on('data', (s: string) => {
      stderr.push(s)
      errLines?.push(s)
    })
    child.on('error', (e) => settle(() => reject(e)))
    child.on('exit', () => {
      // Отменённый процесс завершён, но его каналы может держать открытыми дочерний процесс
      // (soffice.bin): не ждём 'close' бесконечно.
      if (opts.signal?.aborted && !settled) {
        graceTimer = setTimeout(() => {
          child.stdout.destroy()
          child.stderr.destroy()
          settle(() => reject(new CancelledError()))
        }, CLOSE_GRACE_MS)
      }
    })
    child.on('close', (code) => {
      settle(() => {
        if (opts.signal?.aborted) return reject(new CancelledError())
        outLines?.end()
        errLines?.end()
        resolve({ code, stdout: stdout.toString(), stderr: stderr.toString() })
      })
    })
  })
}

/**
 * Завершает процесс вместе с дочерними (для процессов, запущенных с killTree).
 * В Windows дерево убивает taskkill /T — пока он работает, корневой процесс трогать нельзя:
 * если он умрёт раньше, taskkill не найдёт PID и не тронет потомков (soffice.com → soffice.bin).
 * fallback вызывается, если taskkill не запустился или не справился.
 */
export function killProcessTree(pid: number | undefined, fallback?: () => void): void {
  if (!pid) return void fallback?.()
  try {
    if (isWin) {
      const tk = spawn(TASKKILL, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      tk.on('error', () => fallback?.())
      tk.on('exit', (code) => {
        // 128 — процесс уже завершён; остальное — не удалось.
        if (code !== 0 && code !== 128) fallback?.()
      })
    } else {
      process.kill(-pid, 'SIGKILL')
    }
  } catch {
    /* процесс уже завершён */
    fallback?.()
  }
}

/** Принудительно завершает один процесс по PID (без дерева). */
export function killPid(pid: number | undefined): void {
  if (!pid) return
  try {
    if (isWin) spawn(TASKKILL, ['/PID', String(pid), '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => undefined)
    else process.kill(pid, 'SIGKILL')
  } catch {
    /* уже завершён */
  }
}

/**
 * qpdf с аргументами из временного файла (@argfile): нет ограничения длины
 * командной строки (важно при объединении тысяч файлов) и пароли не видны в списке процессов.
 */
export async function runQpdf(
  qpdf: string,
  args: string[],
  opts: { signal?: AbortSignal; onLine?: (line: string) => void; cwd?: string } = {}
): Promise<RunResult> {
  if (args.some((a) => /[\r\n]/.test(a))) throw new Error('Перевод строки в аргументе qpdf (имя файла или пароль) не поддерживается')
  const argFile = join(tmpdir(), `pdfstudio-${randomBytes(6).toString('hex')}.args`)
  await writeFile(argFile, args.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
  try {
    return await run(qpdf, [`@${argFile}`], opts)
  } finally {
    await rm(argFile, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined)
  }
}

/**
 * Пул задач с ограничением параллелизма. Если задан weight, одновременно в работе
 * держится не больше budget суммарного «веса» (например, байт входных файлов):
 * мелкие файлы идут по числу ядер, крупные — по одному-два. Задача, которая одна
 * тяжелее бюджета, запускается в одиночку.
 */
export function runPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
  weight?: { of: (item: T) => number; budget: number }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const limit = Math.max(1, concurrency)
    let next = 0
    let active = 0
    let load = 0
    let failed = false
    let error: unknown
    const pump = (): void => {
      while (next < items.length && !signal?.aborted && !failed && active < limit) {
        const w = weight ? Math.max(0, weight.of(items[next])) : 0
        if (weight && active > 0 && load + w > weight.budget) break
        const i = next++
        active++
        load += w
        let p: Promise<void>
        try {
          p = fn(items[i], i)
        } catch (e) {
          p = Promise.reject(e)
        }
        p.catch((e) => {
          if (!failed) {
            failed = true
            error = e
          }
        }).finally(() => {
          active--
          load -= w
          pump()
        })
      }
      if (active === 0 && (failed || signal?.aborted || next >= items.length)) {
        if (failed) reject(error)
        else resolve()
      }
    }
    pump()
  })
}
