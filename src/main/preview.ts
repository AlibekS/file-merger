// Подготовка файлов к предпросмотру. PDF показывается как есть, документ Word сначала
// переводится во временный PDF: .docx — встроенным конвертером (быстро и без внешних программ),
// остальные форматы — LibreOffice или Microsoft Word, если они установлены.

import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CancelledError } from './proc'
import { OOXML_EXTENSIONS, extOf, isWordFile } from '../shared/formats'
import { WordSession, convertBuiltin, convertWithLibreOffice, findLibreOffice, hasMsWord } from './word'
import { pathKey, safeRm } from './fsutil'
import type { PreviewResult, PreviewSource } from '../shared/types'

/** Сколько готовых копий хранить: при возврате к документу он открывается сразу. */
const KEEP = 20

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

async function convert(src: string, dst: string, signal: AbortSignal): Promise<boolean> {
  if (OOXML_EXTENSIONS.includes(extOf(src))) {
    await convertBuiltin(src, dst, `pdfstudio://file/${encodeURIComponent(src)}`, signal)
    return true
  }
  const soffice = findLibreOffice()
  if (soffice) {
    await convertWithLibreOffice(soffice, src, dst, signal)
    return false
  }
  if (await hasMsWord()) {
    const session = new WordSession()
    try {
      await session.convert(src, dst, signal)
    } finally {
      await session.close()
    }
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
    if (e instanceof CancelledError || ac.signal.aborted) return { cancelled: true }
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { error: 'Файл не найден — возможно, он удалён или перемещён' }
    return { error: e instanceof Error ? e.message : String(e) }
  } finally {
    if (current === ac) current = null
  }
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
