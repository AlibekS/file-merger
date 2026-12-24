// Страница встроенного конвертера PDF → Word (загружается в скрытом окне main-процессом).
// pdf.js читает PDF через протокол pdfstudio://, а для каждой страницы строится модель:
// абзацы со шрифтами и отступами и изображения в порядке сверху вниз. Main-процесс
// запрашивает страницы по одной (window.__pdf.page(n)) и собирает из них .docx.

import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { RangeTransport } from './pdf-range'
import type { PdfBlock, PdfDocModel, PdfImage, PdfPageModel, PdfParagraph, PdfRun } from '../../shared/pdfmodel'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

declare global {
  interface Window {
    __pdf: {
      open(password?: string): Promise<PdfDocModel | { error: string; password?: boolean }>
      page(n: number): Promise<PdfPageModel>
    }
  }
}

const params = new URLSearchParams(location.search)
let doc: pdfjs.PDFDocumentProxy | null = null

type Matrix = [number, number, number, number, number, number]
const mul = (m: Matrix, n: Matrix): Matrix => pdfjs.Util.transform(m, n) as Matrix

/** Наибольшая сторона изображения в документе и плотность (точек на дюйм) — чтобы .docx не раздувался. */
const MAX_IMAGE_PX = 2400
const IMAGE_DPI = 200
const PAGE_IMAGE_DPI = 150

// ───────────────────────── шрифты ─────────────────────────

interface FontInfo {
  family: string
  bold: boolean
  italic: boolean
}

const KNOWN_FONTS: [RegExp, string][] = [
  [/times/i, 'Times New Roman'],
  [/arial|helvetica|liberationsans|arimo/i, 'Arial'],
  [/courier|liberationmono|cousine/i, 'Courier New'],
  [/calibri|carlito/i, 'Calibri'],
  [/cambria|caladea/i, 'Cambria'],
  [/georgia/i, 'Georgia'],
  [/verdana/i, 'Verdana'],
  [/tahoma/i, 'Tahoma'],
  [/trebuchet/i, 'Trebuchet MS'],
  [/garamond/i, 'Garamond'],
  [/bookantiqua|palatino/i, 'Book Antiqua'],
  [/centurygothic/i, 'Century Gothic'],
  [/consolas/i, 'Consolas'],
  [/segoe/i, 'Segoe UI'],
  [/ptsans|pt sans/i, 'PT Sans'],
  [/ptserif|pt serif/i, 'PT Serif'],
  [/roboto/i, 'Roboto'],
  [/opensans|open sans/i, 'Open Sans'],
  [/dejavusansmono/i, 'DejaVu Sans Mono'],
  [/dejavuserif/i, 'DejaVu Serif'],
  [/dejavusans/i, 'DejaVu Sans'],
  [/liberationserif|tinos/i, 'Times New Roman']
]

const fontCache = new Map<string, FontInfo>()

type FontObj = {
  name?: string
  bold?: boolean
  black?: boolean
  italic?: boolean
  isMonospace?: boolean
  isSerifFont?: boolean
}

/** Сколько ждать, пока pdf.js передаст шрифт в главный поток. */
const FONT_WAIT_MS = 5_000

/**
 * Дожидается шрифтов страницы. Без page.render() pdf.js привязывает шрифты к commonObjs асинхронно,
 * и getTextContent() может вернуться раньше, — тогда имя шрифта (а с ним жирный и курсив) неизвестно.
 */
async function loadFonts(page: pdfjs.PDFPageProxy, names: Iterable<string>): Promise<Map<string, FontObj | null>> {
  const out = new Map<string, FontObj | null>()
  await Promise.all(
    [...new Set(names)]
      .filter((n) => n && !fontCache.has(n))
      .map(async (n) => out.set(n, (await getObj(page, n, FONT_WAIT_MS)) as FontObj | null))
  )
  return out
}

function fontInfo(fontName: string, f: FontObj | null | undefined, style: { fontFamily?: string } | undefined): FontInfo {
  const cached = fontCache.get(fontName)
  if (cached) return cached
  let name = ''
  let bold = false
  let italic = false
  let mono = style?.fontFamily === 'monospace'
  let serif = style?.fontFamily === 'serif'
  if (f) {
    name = f.name ?? ''
    bold = !!(f.bold || f.black)
    italic = !!f.italic
    mono ||= !!f.isMonospace
    serif ||= !!f.isSerifFont
  }
  // «ABCDEF+Arial-BoldItalicMT» → «Arial-BoldItalicMT»
  const clean = name.replace(/^[A-Z]{6}\+/, '')
  if (/bold|black|heavy|semibold|demi/i.test(clean)) bold = true
  if (/italic|oblique|kursiv/i.test(clean)) italic = true
  let family = KNOWN_FONTS.find(([re]) => re.test(clean))?.[1]
  if (!family) family = mono ? 'Courier New' : serif ? 'Times New Roman' : 'Arial'
  const info = { family, bold, italic }
  // Запоминаем только настоящий шрифт: запасной вариант не должен навсегда отнять жирный и курсив
  // у остальных страниц, где шрифт успеет загрузиться.
  if (f) fontCache.set(fontName, info)
  return info
}

// ───────────────────────── текст ─────────────────────────

interface Item {
  text: string
  x: number
  /** Базовая линия (от верха страницы). */
  y: number
  w: number
  size: number
  font: FontInfo
}

interface Line {
  items: Item[]
  x: number
  right: number
  y: number
  size: number
}

/** Маркер списка в начале строки. Значок может стоять отдельным фрагментом, без пробела в тексте. */
const BULLET = /^\s*([•◦▪▫‣⁃●○■□]|([–—-]|\d{1,3}[.)]|[a-zа-я][.)])\s)/i
const SENTENCE_END = /[.!?:;…»"”)]\s*$/

function groupLines(items: Item[]): Line[] {
  items.sort((a, b) => a.y - b.y || a.x - b.x)
  const lines: Line[] = []
  for (const it of items) {
    const line = lines[lines.length - 1]
    if (line && Math.abs(it.y - line.y) <= Math.max(1.5, 0.35 * Math.min(line.size, it.size))) {
      line.items.push(it)
      line.size = Math.max(line.size, it.size)
    } else {
      lines.push({ items: [it], x: 0, right: 0, y: it.y, size: it.size })
    }
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x)
    l.x = l.items[0].x
    l.right = Math.max(...l.items.slice(-8).map((i) => i.x + i.w))
  }
  return lines
}

/** Текст строки в виде фрагментов с одинаковым оформлением; пробелы и табуляции по разрывам. */
function lineRuns(line: Line): PdfRun[] {
  const runs: PdfRun[] = []
  let prev: Item | null = null
  for (const it of line.items) {
    let text = it.text
    let tab = false
    if (prev) {
      const gap = it.x - (prev.x + prev.w)
      if (gap > 2.5 * it.size) tab = true
      else if (gap > 0.15 * it.size && !/\s$/.test(prev.text) && !/^\s/.test(text)) text = ' ' + text
    }
    const size = Math.round(it.size * 2) / 2
    const last = runs[runs.length - 1]
    if (!tab && last && last.font === it.font.family && last.size === size && !!last.bold === it.font.bold && !!last.italic === it.font.italic) {
      last.text += text
    } else {
      runs.push({ text, font: it.font.family, size, bold: it.font.bold || undefined, italic: it.font.italic || undefined, tab: tab || undefined })
    }
    prev = it
  }
  return runs
}

function appendRuns(target: PdfRun[], runs: PdfRun[]): void {
  for (const r of runs) {
    const last = target[target.length - 1]
    if (last && !r.tab && last.font === r.font && last.size === r.size && last.bold === r.bold && last.italic === r.italic) last.text += r.text
    else target.push({ ...r })
  }
}

function buildParagraphs(lines: Line[]): { paragraphs: PdfParagraph[]; left: number; right: number } {
  if (!lines.length) return { paragraphs: [], left: 0, right: 0 }
  const left = Math.min(...lines.map((l) => l.x))
  const right = Math.max(...lines.map((l) => l.right))
  const textWidth = Math.max(1, right - left)
  const groups: Line[][] = []
  let prev: Line | null = null
  for (const line of lines) {
    const text = line.items.map((i) => i.text).join('')
    let breakBefore = !prev
    if (prev) {
      const lead = line.y - prev.y
      const prevText = prev.items.map((i) => i.text).join('')
      const prevShort = prev.right < right - Math.max(3 * prev.size, textWidth * 0.12)
      if (lead > 1.55 * Math.max(prev.size, line.size) || lead < 0) breakBefore = true
      else if (Math.abs(line.size - prev.size) > 0.15 * prev.size) breakBefore = true
      else if (BULLET.test(text)) breakBefore = true
      else if (prevShort && SENTENCE_END.test(prevText)) breakBefore = true
      // перенос строки пункта списка: текст продолжается правее маркера — это не новый абзац
      else if (BULLET.test(prevText) && line.x > prev.x && line.x - prev.x <= 4 * line.size) breakBefore = false
      else if (line.x > prev.x + 1.2 * line.size && !prevShort) breakBefore = true // красная строка нового абзаца
      else if (Math.abs(line.x - prev.x) > 1.2 * line.size && groups[groups.length - 1].length > 1 && line.x > prev.x) breakBefore = true
    }
    if (breakBefore) groups.push([line])
    else groups[groups.length - 1].push(line)
    prev = line
  }

  const paragraphs: PdfParagraph[] = []
  for (const g of groups) {
    const first = g[0]
    const size = first.size
    const body = g.length > 1 ? g.slice(1) : g
    const paraLeft = Math.min(...body.map((l) => l.x))
    const runs: PdfRun[] = []
    g.forEach((l, i) => {
      const lr = lineRuns(l)
      if (i > 0 && runs.length && lr.length) {
        const last = runs[runs.length - 1]
        // перенос слова: «пере-» + «нос» → «перенос»
        if (/[A-Za-zА-Яа-яЁё]-$/.test(last.text) && /^[a-zа-яё]/.test(lr[0].text)) last.text = last.text.slice(0, -1)
        else if (!/\s$/.test(last.text) && !lr[0].tab) lr[0] = { ...lr[0], text: ' ' + lr[0].text }
      }
      appendRuns(runs, lr)
    })
    // выравнивание
    let align: PdfParagraph['align'] = 'left'
    const center = (first.x + first.right) / 2
    const lineWidth = first.right - first.x
    if (g.length === 1) {
      if (Math.abs(center - (left + right) / 2) < Math.max(4, textWidth * 0.03) && lineWidth < textWidth * 0.8 && first.x > left + size) align = 'center'
      else if (Math.abs(first.right - right) < size && first.x > left + textWidth * 0.4) align = 'right'
    } else {
      const rights = g.slice(0, -1).map((l) => l.right)
      const lefts = body.map((l) => l.x)
      const flushRight = rights.every((r) => Math.abs(r - right) < Math.max(2, size * 0.5))
      const flushLeft = lefts.every((x) => Math.abs(x - paraLeft) < Math.max(2, size * 0.5))
      const centered = g.every((l) => Math.abs((l.x + l.right) / 2 - (left + right) / 2) < Math.max(4, textWidth * 0.03)) && !flushLeft
      if (centered) align = 'center'
      else if (flushRight && flushLeft && rights.length >= 1) align = 'both'
      else if (flushRight && !flushLeft) align = 'right'
    }
    paragraphs.push({
      type: 'p',
      top: first.y - size,
      bottom: g[g.length - 1].y + size * 0.25,
      indent: align === 'left' || align === 'both' ? Math.max(0, paraLeft - left) : 0,
      firstLine: align === 'left' || align === 'both' ? first.x - paraLeft : 0,
      spaceBefore: 0,
      align,
      runs
    })
  }
  return { paragraphs, left, right }
}

// ───────────────────────── изображения ─────────────────────────

const IMG_KIND = { GRAYSCALE_1BPP: 1, RGB_24BPP: 2, RGBA_32BPP: 3 }

type ImgData = {
  width: number
  height: number
  kind?: number
  data?: Uint8Array | Uint8ClampedArray
  bitmap?: ImageBitmap
}

function getObj(page: pdfjs.PDFPageProxy, id: string, timeoutMs = 10_000): Promise<unknown> {
  const store = id.startsWith('g_') ? page.commonObjs : page.objs
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), timeoutMs)
    try {
      store.get(id, (v: unknown) => {
        clearTimeout(t)
        resolve(v)
      })
    } catch {
      clearTimeout(t)
      resolve(null)
    }
  })
}

/** Рисует изображение pdf.js на холсте нужного размера (белый фон вместо прозрачности). */
function imageToCanvas(img: ImgData | CanvasImageSource, w: number, h: number): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, w, h)
  let source: CanvasImageSource | null = null
  if (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) source = img
  else if (img instanceof HTMLImageElement || img instanceof HTMLCanvasElement) source = img
  else {
    const d = img as ImgData
    if (d.bitmap) source = d.bitmap
    else if (d.data && d.width && d.height) {
      const full = document.createElement('canvas')
      full.width = d.width
      full.height = d.height
      const fctx = full.getContext('2d')!
      const out = fctx.createImageData(d.width, d.height)
      const src = d.data
      const dst = out.data
      if (d.kind === IMG_KIND.RGBA_32BPP) dst.set(src.subarray(0, dst.length))
      else if (d.kind === IMG_KIND.RGB_24BPP) {
        for (let i = 0, j = 0; j < dst.length; i += 3, j += 4) {
          dst[j] = src[i]
          dst[j + 1] = src[i + 1]
          dst[j + 2] = src[i + 2]
          dst[j + 3] = 255
        }
      } else if (d.kind === IMG_KIND.GRAYSCALE_1BPP) {
        const rowBytes = (d.width + 7) >> 3
        for (let y = 0; y < d.height; y++) {
          for (let x = 0; x < d.width; x++) {
            const bit = (src[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1
            const v = bit ? 255 : 0
            const j = (y * d.width + x) * 4
            dst[j] = dst[j + 1] = dst[j + 2] = v
            dst[j + 3] = 255
          }
        }
      } else return null
      fctx.putImageData(out, 0, 0)
      source = full
    }
  }
  if (!source) return null
  ctx.drawImage(source, 0, 0, w, h)
  return canvas
}

function toJpeg(canvas: HTMLCanvasElement, quality = 0.85): string {
  return canvas.toDataURL('image/jpeg', quality).split(',')[1] ?? ''
}

function naturalSize(img: unknown): [number, number] {
  const o = img as { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number }
  return [o.naturalWidth || o.width || 0, o.naturalHeight || o.height || 0]
}

interface Placed {
  id?: string
  inline?: ImgData
  /** Прямоугольник на странице (пт, от левого верхнего угла). */
  left: number
  top: number
  width: number
  height: number
}

/** Проходит по списку операций страницы, отслеживая матрицу преобразования, и собирает изображения. */
function findImages(ops: { fnArray: number[]; argsArray: unknown[] }, viewport: pdfjs.PageViewport): { images: Placed[]; paths: number; repeats: number } {
  const OPS = pdfjs.OPS
  let ctm: Matrix = [1, 0, 0, 1, 0, 0]
  const stack: Matrix[] = []
  const images: Placed[] = []
  let paths = 0
  let repeats = 0
  const place = (extra: Omit<Placed, 'left' | 'top' | 'width' | 'height'>): void => {
    const m = mul(viewport.transform as Matrix, ctm)
    const pts = [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1]
    ].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]])
    const xs = pts.map((p) => p[0])
    const ys = pts.map((p) => p[1])
    const left = Math.min(...xs)
    const top = Math.min(...ys)
    const width = Math.max(...xs) - left
    const height = Math.max(...ys) - top
    if (width >= 4 && height >= 4) images.push({ ...extra, left, top, width, height })
  }
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i]
    const args = ops.argsArray[i] as unknown[]
    switch (fn) {
      case OPS.save:
        stack.push(ctm)
        break
      case OPS.restore:
        ctm = stack.pop() ?? ctm
        break
      case OPS.transform:
        ctm = mul(ctm, args as unknown as Matrix)
        break
      case OPS.paintFormXObjectBegin:
        stack.push(ctm)
        if (Array.isArray(args[0])) ctm = mul(ctm, args[0] as Matrix)
        break
      case OPS.paintFormXObjectEnd:
        ctm = stack.pop() ?? ctm
        break
      case OPS.beginGroup: {
        stack.push(ctm)
        const g = args[0] as { matrix?: Matrix } | undefined
        if (g && Array.isArray(g.matrix)) ctm = mul(ctm, g.matrix)
        break
      }
      case OPS.endGroup:
        ctm = stack.pop() ?? ctm
        break
      case OPS.paintImageXObject:
        place({ id: args[0] as string })
        break
      case OPS.paintInlineImageXObject:
        place({ inline: args[0] as ImgData })
        break
      case OPS.paintImageXObjectRepeat:
      case OPS.paintInlineImageXObjectGroup:
        repeats++
        break
      case OPS.constructPath:
        paths++
        break
    }
  }
  return { images, paths, repeats }
}

async function renderPage(page: pdfjs.PDFPageProxy, width: number, height: number): Promise<PdfImage> {
  const scale = Math.min(PAGE_IMAGE_DPI / 72, MAX_IMAGE_PX / Math.max(width, height))
  const vp = page.getViewport({ scale })
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(vp.width)
  canvas.height = Math.ceil(vp.height)
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvasContext: ctx, viewport: vp }).promise
  return { type: 'img', top: 0, bottom: height, left: 0, width, height, spaceBefore: 0, mime: 'image/jpeg', data: toJpeg(canvas, 0.82) }
}

// ───────────────────────── страница ─────────────────────────

async function extractPage(n: number): Promise<PdfPageModel> {
  if (!doc) throw new Error('Документ не открыт')
  const page = await doc.getPage(n)
  try {
    const viewport = page.getViewport({ scale: 1 })
    const width = viewport.width
    const height = viewport.height
    const ops = await page.getOperatorList({ annotationMode: pdfjs.AnnotationMode.DISABLE })
    const content = await page.getTextContent()
    const styles = content.styles as Record<string, { fontFamily?: string }>
    const fonts = await loadFonts(
      page,
      content.items.map((raw) => ('fontName' in raw ? raw.fontName : ''))
    )

    const items: Item[] = []
    let chars = 0
    for (const raw of content.items) {
      if (!('str' in raw) || !raw.str) continue
      const m = mul(viewport.transform as Matrix, raw.transform as Matrix)
      const size = Math.hypot(m[2], m[3])
      // повёрнутый текст (водяные знаки, подписи осей) ломает порядок строк — пропускаем
      if (size < 1 || Math.abs(m[1]) > 0.2 * Math.abs(m[0]) || m[0] <= 0) continue
      const text = raw.str.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
      if (!text.trim() && !items.length) continue
      chars += text.trim().length
      const scaleX = Math.hypot(m[0], m[1]) / Math.max(1e-6, Math.hypot(raw.transform[0], raw.transform[1]))
      items.push({ text, x: m[4], y: m[5], w: raw.width * scaleX, size, font: fontInfo(raw.fontName, fonts.get(raw.fontName), styles[raw.fontName]) })
    }

    const { images, paths, repeats } = findImages(ops, viewport)
    const pageArea = width * height
    // Рисунок почти на всю страницу, под которым лежит почти весь текст, — фон скана с текстовым
    // слоем (OCR): текст переносится, картинка — нет. Крупная схема с подписью рядом остаётся.
    const coverImage = images.find((im) => {
      if (im.width * im.height <= pageArea * 0.75 || chars < 20) return false
      let inside = 0
      for (const it of items) {
        const n = it.text.trim().length
        const cx = it.x + it.w / 2
        const cy = it.y - it.size / 3
        if (n && cx >= im.left && cx <= im.left + im.width && cy >= im.top && cy <= im.top + im.height) inside += n
      }
      return inside >= chars * 0.8
    })
    const margins = { top: 36, right: 36, bottom: 36, left: 36 }

    // Страница без текста, но с рисунком (скан, схема) или с сотнями фрагментов — сохраняем целиком картинкой.
    const pictureOnly = (chars < 20 && (images.length > 0 || paths > 40)) || images.length > 150 || repeats > 20
    if (pictureOnly) {
      const img = await renderPage(page, width, height)
      return { width, height, margins: { top: 0, right: 0, bottom: 0, left: 0 }, blocks: [img] }
    }

    const lines = groupLines(items.filter((i) => i.text.trim() || i.text === ' '))
    const { paragraphs, left, right } = buildParagraphs(lines)
    const blocks: PdfBlock[] = [...paragraphs]

    // Изображения (кроме фона на всю страницу у отсканированных документов с текстовым слоем).
    // Объекты запрашиваются разом: ненайденные ждут один общий таймаут, а не каждый свой.
    const wanted = images.filter((im) => im !== coverImage)
    const objects = new Map<string, unknown>()
    await Promise.all([...new Set(wanted.map((im) => im.id))].map(async (id) => id && objects.set(id, await getObj(page, id))))
    // Логотип или значок, повторённый на странице, кодируется и передаётся один раз.
    const encoded = new Set<string>()
    for (const im of wanted) {
      const obj = im.inline ?? (im.id ? objects.get(im.id) : null)
      if (!obj) continue
      const [nw, nh] = naturalSize(obj)
      if (!nw || !nh) continue
      const k = Math.min(1, (im.width / 72) * IMAGE_DPI / nw, MAX_IMAGE_PX / Math.max(nw, nh))
      const cw = Math.max(1, Math.round(nw * k))
      const ch = Math.max(1, Math.round(nh * k))
      const key = im.id ? `${n}:${im.id}:${cw}x${ch}` : undefined
      let data = ''
      if (!key || !encoded.has(key)) {
        const canvas = imageToCanvas(obj as ImgData, cw, ch)
        if (!canvas) continue
        data = toJpeg(canvas)
        if (key) encoded.add(key)
      }
      blocks.push({
        type: 'img',
        top: im.top,
        bottom: im.top + im.height,
        left: im.left,
        width: im.width,
        height: im.height,
        spaceBefore: 0,
        mime: 'image/jpeg',
        data,
        key
      })
    }
    blocks.sort((a, b) => a.top - b.top)

    // Поля страницы — по фактическому содержимому, в разумных пределах.
    const lefts = [left, ...blocks.filter((b): b is PdfImage => b.type === 'img').map((b) => b.left)].filter((v) => v > 0)
    const rights = [right, ...blocks.filter((b): b is PdfImage => b.type === 'img').map((b) => b.left + b.width)]
    const tops = blocks.map((b) => b.top)
    const clamp = (v: number): number => Math.max(18, Math.min(108, Math.round(v)))
    if (blocks.length) {
      margins.left = clamp(lefts.length ? Math.min(...lefts) : 72)
      // справа — чуть меньше: шрифты Word могут быть немного шире исходных
      margins.right = clamp(width - Math.max(...rights) - 6)
      margins.top = clamp(Math.min(...tops))
      margins.bottom = 18
    }
    // отступы абзацев — от поля страницы, а не от самой левой строки
    const shift = left - margins.left
    for (const b of blocks) if (b.type === 'p' && (b.align === 'left' || b.align === 'both')) b.indent = Math.max(0, b.indent + shift)
    // интервалы между блоками: разрыв в PDF минус обычный межстрочный интервал Word
    let prevBottom = margins.top
    for (const b of blocks) {
      const gap = b.top - prevBottom
      const lead = b.type === 'p' ? 0.2 * Math.max(...b.runs.map((r) => r.size), 1) : 0
      b.spaceBefore = Math.max(0, Math.min(144, gap - lead))
      prevBottom = Math.max(prevBottom, b.bottom)
    }
    return { width, height, margins, blocks }
  } finally {
    page.cleanup()
  }
}

window.__pdf = {
  async open(password?: string) {
    const url = params.get('src') ?? ''
    const size = Number(params.get('size') ?? 0)
    let transportError: string | null = null
    const task = pdfjs.getDocument({
      range: new RangeTransport(url, size, (m) => {
        transportError = m
        void task.destroy()
      }),
      password,
      disableAutoFetch: true,
      disableStream: true,
      rangeChunkSize: 512 * 1024,
      isEvalSupported: false
    })
    let needPassword = false
    task.onPassword = () => {
      needPassword = true
      void task.destroy()
    }
    try {
      doc = await task.promise
    } catch (e) {
      if (needPassword) return { error: password ? 'Неверный пароль' : 'Файл защищён паролем', password: true }
      return { error: transportError ?? (e as Error).message }
    }
    let title: string | undefined
    try {
      const meta = await doc.getMetadata()
      title = (meta.info as { Title?: string })?.Title || undefined
    } catch {
      /* без метаданных */
    }
    return { pages: doc.numPages, title }
  },
  page: extractPage
}
