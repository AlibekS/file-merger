// Открытые PDF и готовые миниатюры для предпросмотра — общие для всех экранов: при переключении
// файла, вкладки «Исходный / Результат» и открытии страницы крупно ничего не разбирается заново.
// Чтение частями через Range-запросы, один фоновый поток pdf.js, число открытых файлов ограничено.

import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { FILE_CHANGED, RangeTransport } from './pdf-range'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

export type PdfDoc = pdfjs.PDFDocumentProxy

/** Документ для предпросмотра. */
export interface PreviewDoc {
  /** Идентификатор файла в списке. */
  id: string
  name: string
  path: string
  size: number
  password?: string
  /** Число страниц, если уже известно (иначе определяется при открытии). */
  pages?: number | null
  /** Номер файла в списке — для подписи страниц, когда документов несколько. */
  no?: number
}

/** Размер не входит в ключ: он снят при добавлении в список, а файл могли пересохранить. */
export const docKey = (d: PreviewDoc): string => `${d.path}\u0000${d.password ?? ''}`

/** Файл не открылся (в отличие от ошибки отрисовки отдельной страницы). */
export class OpenError extends Error {}
/** Документ закрыт программой (файл изменился, предпросмотр убран) — можно открыть снова. */
export class ClosedError extends OpenError {}

interface Entry {
  promise: Promise<PdfDoc>
  /** Отклоняется, когда документ закрыт или файл перестал читаться: pdf.js сам об этом не сообщает. */
  broken: Promise<never>
  close: () => void
  /** Сколько операций работает с документом прямо сейчас: такой документ не закрывается. */
  users: number
}

/** Сколько документов держать открытыми. */
const MAX_DOCS = 4
/** Сколько готовых миниатюр держать в памяти. */
const MAX_THUMBS = 300
/** Предел высоты миниатюры: у чека или склейки веб-страницы она в десятки раз больше ширины. */
const MAX_THUMB_H = 2000
/** Через сколько после ухода с экранов предпросмотра освободить память. */
const IDLE_MS = 10_000

const entries = new Map<string, Entry>()
let worker: pdfjs.PDFWorker | null = null

/** Готовые миниатюры: ключ — `${docKey}#${страница}`, значение — blob-URL ('' — страница не рисуется). */
export const thumbs = new Map<string, string>()

/** Что известно о документе после открытия. */
export interface DocFacts {
  pages: number
  /** Высота первой страницы к ширине. */
  aspect: number
}
export const facts = new Map<string, DocFacts>()
/** Версия файла, с которой сделаны миниатюры. */
const stamps = new Map<string, string>()

function evict(): void {
  for (const [k, e] of entries) {
    if (entries.size <= MAX_DOCS) return
    if (e.users) continue
    entries.delete(k)
    e.close()
  }
}

/** Забывает всё, что известно о документе: файл изменился или его нужно открыть заново. */
export function dropDoc(key: string): void {
  const e = entries.get(key)
  entries.delete(key)
  e?.close()
  stamps.delete(key)
  forgetPictures(key)
}

function open(src: PreviewDoc, key: string): Entry {
  let task: pdfjs.PDFDocumentLoadingTask | null = null
  let closed = false
  let fail: (e: Error) => void = () => undefined
  const failed = new Promise<never>((_, reject) => (fail = reject))
  const start = async (): Promise<PdfDoc> => {
    const st = await window.pdf.stat(src.path)
    if ('error' in st) throw new OpenError(st.error)
    if (closed) throw new ClosedError('Документ закрыт')
    const stamp = `${st.size}-${st.mtimeMs}`
    if (stamps.has(key) && stamps.get(key) !== stamp) forgetPictures(key)
    stamps.set(key, stamp)
    worker ??= new pdfjs.PDFWorker()
    const t = (task = pdfjs.getDocument({
      range: new RangeTransport(window.pdf.fileUrl(src.path), st.size, (m) => {
        fail(m === FILE_CHANGED ? new ClosedError(m) : new OpenError(m))
        // уже открытый документ больше не прочитать — следующий запрос откроет файл заново
        if (entries.get(key) === entry) entries.delete(key)
        if (m === FILE_CHANGED) forgetPictures(key)
        void t.destroy()
      }),
      worker,
      password: src.password,
      disableAutoFetch: true,
      disableStream: true,
      rangeChunkSize: 512 * 1024
    }))
    t.onPassword = () => {
      fail(new OpenError('Требуется пароль — введите его в списке файлов'))
      void t.destroy()
    }
    try {
      return await t.promise
    } catch (e) {
      throw new OpenError((e as Error).message)
    }
  }
  failed.catch(() => undefined)
  const entry: Entry = {
    promise: Promise.race([start(), failed]),
    broken: failed,
    close: () => {
      closed = true
      fail(new ClosedError('Документ закрыт'))
      void task?.destroy()
    },
    users: 0
  }
  // Неудача не запоминается: файл могли временно заблокировать, следующая попытка откроет его снова.
  entry.promise.catch(() => {
    if (entries.get(key) === entry) entries.delete(key)
  })
  return entry
}

function forgetPictures(key: string): void {
  facts.delete(key)
  for (const [k, u] of thumbs) {
    if (!k.startsWith(`${key}#`)) continue
    if (u) URL.revokeObjectURL(u)
    thumbs.delete(k)
  }
}

/** Открывает документ (или берёт открытый) на время fn: пока fn работает, документ не закроется. */
export async function withDoc<T>(src: PreviewDoc, fn: (doc: PdfDoc) => Promise<T>): Promise<T> {
  const key = docKey(src)
  let entry = entries.get(key)
  if (entry) entries.delete(key)
  else entry = open(src, key)
  // самый свежий — в конце
  entries.set(key, entry)
  entry.users++
  evict()
  try {
    const doc = await entry.promise
    return await Promise.race([fn(doc), entry.broken])
  } finally {
    entry.users--
    evict()
  }
}

/** Число страниц и пропорции листа; повторно файл не открывается. */
export async function docFacts(src: PreviewDoc): Promise<DocFacts> {
  const key = docKey(src)
  const known = facts.get(key)
  if (known) return known
  return withDoc(src, async (doc) => {
    const vp = (await doc.getPage(1)).getViewport({ scale: 1 })
    const f = { pages: doc.numPages, aspect: Math.min(2.2, Math.max(0.5, vp.height / vp.width)) }
    facts.set(key, f)
    return f
  })
}

/** Проверяет, не изменились ли файлы на диске; изменённые забывает и возвращает. */
export async function dropChanged(docs: PreviewDoc[]): Promise<PreviewDoc[]> {
  const changed: PreviewDoc[] = []
  await Promise.all(
    docs.map(async (d) => {
      const key = docKey(d)
      const old = stamps.get(key)
      if (!old) return
      const st = await window.pdf.stat(d.path)
      if ('error' in st || `${st.size}-${st.mtimeMs}` === old || stamps.get(key) !== old) return
      dropDoc(key)
      changed.push(d)
    })
  )
  return changed
}

/** Рисует миниатюру страницы заданной ширины (в пикселях экрана) и запоминает её. */
export async function renderThumb(src: PreviewDoc, n: number, width: number): Promise<void> {
  const key = `${docKey(src)}#${n}`
  const url = await withDoc(src, async (doc) => {
    try {
      const page = await doc.getPage(n)
      const base = page.getViewport({ scale: 1 })
      const vp = page.getViewport({ scale: Math.min(width / base.width, MAX_THUMB_H / base.height) })
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.ceil(vp.width))
      canvas.height = Math.max(1, Math.ceil(vp.height))
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      await page.render({ canvasContext: ctx, viewport: vp }).promise
      page.cleanup()
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.82))
      return blob ? URL.createObjectURL(blob) : ''
    } catch (e) {
      // Документ закрыли или файл изменился — это не свойство страницы, нарисуем её заново.
      if (!entries.has(docKey(src))) throw new ClosedError((e as Error).message)
      console.warn('thumbnail', src.name, n, e)
      return ''
    }
  })
  const old = thumbs.get(key)
  if (old) URL.revokeObjectURL(old)
  thumbs.set(key, url)
}

/** Освобождает старые миниатюры сверх предела, кроме видимых. */
export function trimThumbs(keep: Set<string>): void {
  for (const [k, u] of thumbs) {
    if (thumbs.size <= MAX_THUMBS) return
    if (keep.has(k)) continue
    if (u) URL.revokeObjectURL(u)
    thumbs.delete(k)
  }
}

let viewers = 0
let idle: ReturnType<typeof setTimeout> | undefined

/** Предпросмотр на экране; возвращает функцию «убран». Когда не осталось ни одного, память освобождается. */
export function retainDocs(): () => void {
  viewers++
  clearTimeout(idle)
  return () => {
    if (--viewers) return
    clearTimeout(idle)
    idle = setTimeout(() => {
      for (const e of entries.values()) e.close()
      entries.clear()
      for (const u of thumbs.values()) if (u) URL.revokeObjectURL(u)
      thumbs.clear()
      facts.clear()
      stamps.clear()
      worker?.destroy()
      worker = null
    }, IDLE_MS)
  }
}
