// Конвертация PDF в документ Word (.docx). Три движка, от лучшего к запасному:
//  1. Microsoft Word 2013+ (Windows, через COM) — собственное распознавание вёрстки PDF в Word;
//  2. LibreOffice (импорт PDF в Writer) — текст во врезках на исходных местах;
//  3. встроенный — pdf.js в скрытом окне: абзацы со шрифтами и отступами, изображения,
//     страницы-сканы — картинкой; разделы Word с размерами листов из PDF.

import { BrowserWindow } from 'electron'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { CancelledError } from './proc'
import { PasswordError, decryptPdf, isEncrypted } from './engine'
import { DocxBuilder } from './docx-writer'
import { WordSession, abortable, convertWithLibreOffice } from './word'
import { commit, safeRm, tempSibling } from './fsutil'
import type { PdfDocModel, PdfPageModel } from '../shared/pdfmodel'
import type { WordEngine } from '../shared/types'

const OPEN_TIMEOUT_MS = 2 * 60_000
const PAGE_TIMEOUT_MS = 2 * 60_000

/** Сколько PDF конвертировать одновременно данным движком. */
export function pdfWordConcurrency(engine: WordEngine): number {
  if (engine === 'word') return 1
  if (engine === 'libreoffice') return 2
  return 2
}

export interface PdfToWordOptions {
  password?: string
  signal?: AbortSignal
  onFraction?: (f: number) => void
}

/** Встроенный движок: модель страниц из pdf.js → .docx. */
export async function convertPdfBuiltin(
  src: string,
  dst: string,
  fileUrl: string,
  opts: PdfToWordOptions = {}
): Promise<void> {
  const { signal, onFraction } = opts
  if (signal?.aborted) throw new CancelledError()
  // Размер — на сейчас: файл могли пересохранить после добавления в список.
  const { size } = await stat(src).catch(() => {
    throw new Error('Файл не найден — возможно, он удалён или перемещён')
  })
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 900,
    // скрытое окно не должно «засыпать»: pdf.js рисует страницы через requestAnimationFrame
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false }
  })
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const tmp = tempSibling(dst)
  let builder: DocxBuilder | null = null
  try {
    const query = { src: fileUrl, size: String(size) }
    const loading = process.env.ELECTRON_RENDERER_URL
      ? win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/pdfword.html?${new URLSearchParams(query)}`)
      : win.loadFile(join(__dirname, '../renderer/pdfword.html'), { query })
    // Пароль передаётся вызовом функции, а не в адресе страницы.
    const info = (await abortable(
      loading.then(() => win.webContents.executeJavaScript(`window.__pdf.open(${JSON.stringify(opts.password ?? null)} ?? undefined)`, true)),
      signal,
      OPEN_TIMEOUT_MS,
      'PDF слишком долго открывается'
    )) as PdfDocModel | { error: string; password?: boolean }
    if ('error' in info) {
      if (info.password) throw new PasswordError(info.error)
      throw new Error(`Не удалось открыть PDF: ${info.error}`)
    }
    builder = await DocxBuilder.create(tmp)
    for (let n = 1; n <= info.pages; n++) {
      const page = (await abortable(
        win.webContents.executeJavaScript(`window.__pdf.page(${n})`, true),
        signal,
        PAGE_TIMEOUT_MS,
        `Страница ${n} обрабатывается слишком долго`
      )) as PdfPageModel
      await builder.addPage(page)
      onFraction?.((n / info.pages) * 0.97)
    }
    await builder.finish({ title: info.title })
    builder = null
    if (signal?.aborted) throw new CancelledError()
    await commit(tmp, dst)
  } finally {
    if (!win.isDestroyed()) win.destroy()
    await builder?.abort()
    await safeRm(tmp)
  }
}

/**
 * PDF → .docx выбранным движком. Word и LibreOffice не открывают зашифрованные PDF, а Word ещё и
 * соблюдает запрет редактирования у файлов только с паролем владельца, — для них файл сначала
 * расшифровывается во временную копию (qpdf).
 */
export async function convertPdfToWord(
  engine: WordEngine,
  file: { path: string; password?: string },
  dst: string,
  ctx: { session: WordSession | null; soffice: string | null; fileUrl: string },
  opts: PdfToWordOptions = {}
): Promise<void> {
  if (engine === 'builtin') return convertPdfBuiltin(file.path, dst, ctx.fileUrl, opts)
  let src = file.path
  const encrypted = !!file.password || (await isEncrypted(file.path, opts.signal))
  const decrypted = encrypted ? tempSibling(dst) + '.pdf' : null
  try {
    if (decrypted) {
      await decryptPdf(file.path, decrypted, file.password, opts.signal)
      src = decrypted
    }
    if (engine === 'word') {
      if (!ctx.session) throw new Error('Microsoft Word недоступен')
      await ctx.session.convert(src, dst, opts.signal, 'docx')
    } else {
      if (!ctx.soffice) throw new Error('LibreOffice не найден')
      await convertWithLibreOffice(ctx.soffice, src, dst, opts.signal, 'docx')
    }
  } finally {
    if (decrypted) await safeRm(decrypted)
  }
}
