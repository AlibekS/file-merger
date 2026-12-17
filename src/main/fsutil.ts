import { readdir, stat, realpath, mkdir, rename, rm, rmdir, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, basename, extname, dirname, resolve as resolvePath } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { FileEntry, FileKind } from '../shared/types'
import { EXTENSIONS, extOf } from '../shared/formats'

const isWin = process.platform === 'win32'

let idCounter = 0
export const newId = (): string => `f${Date.now().toString(36)}${(idCounter++).toString(36)}`

/**
 * Ключ для сравнения путей. NTFS не различает регистр («Report.pdf» и «report.pdf» — один файл,
 * «c:\» и «C:\» — один диск), поэтому в Windows путь нормализуется и приводится к нижнему регистру.
 */
export function pathKey(p: string): string {
  return isWin ? resolvePath(p).toLowerCase() : p
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b)
}

/** Разворачивает выбранные пути: папки обходятся рекурсивно, берутся только файлы нужного типа. */
export async function collectFiles(paths: string[], kind: FileKind = 'pdf'): Promise<FileEntry[]> {
  const exts = EXTENSIONS[kind] ?? EXTENSIONS.pdf
  // «~$имя.docx» — служебные файлы блокировки, которые Word создаёт рядом с открытым документом.
  const accept = (p: string): boolean => exts.includes(extOf(p)) && !basename(p).startsWith('~$')
  const out: FileEntry[] = []
  const seen = new Set<string>()
  // Уже обойдённые папки по реальному пути: симлинки и NTFS junctions (например,
  // «AppData\Local\Application Data» → «AppData\Local») не должны зацикливать обход.
  const visitedDirs = new Set<string>()

  const visit = async (p: string, depth: number): Promise<void> => {
    let st
    try {
      st = await stat(p)
    } catch {
      return
    }
    if (st.isDirectory()) {
      if (depth > 64) return
      let real: string
      try {
        real = pathKey(await realpath(p))
      } catch {
        return
      }
      if (visitedDirs.has(real)) return
      visitedDirs.add(real)
      let names: string[]
      try {
        names = await readdir(p)
      } catch {
        return
      }
      names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
      for (const n of names) {
        if (n.startsWith('.')) continue
        await visit(join(p, n), depth + 1)
      }
    } else if (st.isFile() && accept(p)) {
      const key = pathKey(p)
      if (seen.has(key)) return
      seen.add(key)
      out.push({ id: newId(), path: p, name: basename(p), size: st.size })
    }
  }

  for (const p of paths) await visit(p, 0)
  return out
}

export const stem = (p: string): string => basename(p, extname(p))

/** Пути, зарезервированные текущими заданиями (чтобы параллельные задачи не заняли одно имя). Ключи — pathKey. */
const reserved = new Set<string>()

const MAX_NAME = 255
/** Классический лимит Windows на полный путь: gs.exe, qpdf.exe и soffice длинные пути не открывают. */
export const WIN_MAX_PATH = 259
/** Запас под суффикс « (NN)» при конфликте имён. */
const SUFFIX_RESERVE = 8
const MIN_BASE = 8
/**
 * Самое длинное служебное имя рядом с результатом: «\.pdfstudio-xxxxxxxx.part.docx» (временный файл)
 * и «\.pdfstudio-xxxxxxxx.partd\in.pdf» (папка вывода LibreOffice).
 */
export const TEMP_RESERVE = 34
/**
 * Запас внутри папки «…_split»: туда пишутся «page_001.pdf», «имя_pages_1-5.pdf» (имя усекается
 * под оставшееся место), рабочая папка qpdf «.split-xxxxxxxx\page_NNNNNN.pdf» и временные файлы.
 */
export const FOLDER_RESERVE = 1 + 44

export class PathTooLongError extends Error {
  constructor(dir: string) {
    super(
      `Слишком длинный путь к папке сохранения (${dir.length} симв., предел Windows — ${WIN_MAX_PATH}). ` +
        'Выберите папку с более коротким путём.'
    )
  }
}

/**
 * Усекает имя (без расширения) так, чтобы итоговый путь уложился в лимиты ОС:
 * 255 на имя файла и MAX_PATH на полный путь в Windows — с запасом под временные
 * файлы рядом с результатом и (для папок) под файлы внутри неё.
 * Если места не остаётся даже на короткое имя — PathTooLongError.
 */
export function fitBase(dir: string, base: string, ext: string, inside = 0): string {
  // NTFS считает символы UTF-16, остальные ФС — байты UTF-8.
  const len = (s: string): number => (isWin ? s.length : Buffer.byteLength(s, 'utf8'))
  let room = MAX_NAME - len(ext) - SUFFIX_RESERVE
  if (isWin) {
    if (dir.length + 1 + TEMP_RESERVE > WIN_MAX_PATH) throw new PathTooLongError(dir)
    room = Math.min(room, WIN_MAX_PATH - dir.length - 1 - ext.length - SUFFIX_RESERVE - inside)
    if (room < MIN_BASE) throw new PathTooLongError(dir)
  }
  room = Math.max(MIN_BASE, room)
  if (len(base) <= room) return base
  let out = base
  while (out.length > 1 && len(out) > room) out = out.slice(0, -1)
  // не оставляем половину суррогатной пары и хвостовые пробелы/точки (Windows их не любит)
  if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1)
  return out.replace(/[ .]+$/, '') || base.slice(0, 1)
}

/** Делит имя на основу и расширение; «.pdf» — это пустое имя с расширением, а не скрытый файл. */
function splitName(fileName: string): { base: string; ext: string } {
  const ext = extname(fileName)
  if (!ext && /^\.[^.]+$/.test(fileName)) return { base: '', ext: fileName }
  return { base: basename(fileName, ext), ext }
}

/**
 * Возвращает свободный путь: «name.pdf», «name (2).pdf», … и резервирует его.
 * folder: имя папки (например, «Договор 1.2_split») — точки в нём не отделяют расширение,
 * а под файлы внутри оставляется место (FOLDER_RESERVE).
 */
export function uniquePath(dir: string, fileName: string, opts: { folder?: boolean } = {}): string {
  const { base: rawBase, ext } = opts.folder ? { base: fileName, ext: '' } : splitName(fileName)
  const base = fitBase(dir, rawBase || 'document', ext, opts.folder ? FOLDER_RESERVE : 0)
  let candidate = join(dir, base + ext)
  for (let n = 2; existsSync(candidate) || reserved.has(pathKey(candidate)); n++) {
    candidate = join(dir, `${base} (${n})${ext}`)
  }
  reserved.add(pathKey(candidate))
  return candidate
}

export function release(path: string): void {
  reserved.delete(pathKey(path))
}

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}

/** Временный файл рядом с целевым — потом атомарно переименовывается. */
export function tempSibling(target: string): string {
  // Короткое имя, не зависящее от целевого: не упирается в лимит длины и не содержит спецсимволов.
  return join(dirname(target), `.pdfstudio-${randomBytes(4).toString('hex')}.part`)
}

/** Удаляет папку, только если она пуста. */
export async function rmDirIfEmpty(dir: string): Promise<void> {
  await rmdir(dir).catch(() => undefined)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
/** Временные блокировки Windows: антивирус или индексатор открыл только что записанный файл. */
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES'])

export async function commit(tmp: string, target: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rename(tmp, target)
      return
    } catch (e) {
      lastError = e
      const code = (e as NodeJS.ErrnoException).code ?? ''
      // EXDEV — другой том: переименование не поможет, сразу копируем.
      if (code === 'EXDEV' || !TRANSIENT.has(code)) break
      await sleep(50 + attempt * 50)
    }
  }
  try {
    await copyFile(tmp, target)
  } catch {
    throw lastError
  }
  // Результат уже на месте: временный файл, который ещё держит антивирус, не повод для ошибки.
  await rm(tmp, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
}

export async function safeRm(p: string): Promise<void> {
  await rm(p, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined)
}

/** Имена устройств Windows: недопустимы даже с расширением («nul.pdf», «COM1.txt»). */
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i

export function sanitizeFileName(name: string, fallback: string): string {
  let n = name.trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
  // Windows отбрасывает хвостовые точки и пробелы — «отчёт. .pdf.» превратился бы в другое имя.
  n = n.replace(/[ .]+$/, '')
  if (/\.pdf$/i.test(n)) n = n.slice(0, -4)
  n = n.replace(/[ .]+$/, '')
  if (!n) return fallback
  if (DEVICE_NAME.test(n.split('.')[0])) n = `_${n}`
  return `${n}.pdf`
}
