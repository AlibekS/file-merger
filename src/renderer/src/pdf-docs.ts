// Открытие PDF в pdf.js для предпросмотра: чтение частями через Range-запросы, один фоновый
// поток на все документы и ограниченное число одновременно открытых файлов.

import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { RangeTransport } from './pdf-range'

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
}

export const docKey = (d: PreviewDoc): string => `${d.path}\u0000${d.size}\u0000${d.password ?? ''}`

interface Entry {
  promise: Promise<PdfDoc>
  close: () => void
}

/** Документы открываются по требованию; давно не использованные закрываются. */
export class DocPool {
  private entries = new Map<string, Entry>()
  private worker: pdfjs.PDFWorker | null = null

  constructor(private limit = 4) {}

  get(src: PreviewDoc): Promise<PdfDoc> {
    const key = docKey(src)
    let entry = this.entries.get(key)
    if (entry) this.entries.delete(key)
    else entry = this.open(src)
    // самый свежий — в конце
    this.entries.set(key, entry)
    for (const [k, old] of this.entries) {
      if (this.entries.size <= this.limit) break
      this.entries.delete(k)
      old.close()
    }
    return entry.promise
  }

  private open(src: PreviewDoc): Entry {
    this.worker ??= new pdfjs.PDFWorker()
    let fail: (e: Error) => void = () => undefined
    const failed = new Promise<never>((_, reject) => (fail = reject))
    const task = pdfjs.getDocument({
      range: new RangeTransport(window.pdf.fileUrl(src.path), src.size, (m) => {
        fail(new Error(m))
        void task.destroy()
      }),
      worker: this.worker,
      password: src.password,
      disableAutoFetch: true,
      disableStream: true,
      rangeChunkSize: 512 * 1024
    })
    task.onPassword = () => {
      fail(new Error('Требуется пароль — введите его в списке файлов'))
      void task.destroy()
    }
    const promise = Promise.race([task.promise, failed])
    promise.catch(() => undefined)
    return {
      promise,
      close: () => {
        fail(new Error('Документ закрыт'))
        void task.destroy()
      }
    }
  }

  destroy(): void {
    for (const e of this.entries.values()) e.close()
    this.entries.clear()
    this.worker?.destroy()
    this.worker = null
  }
}

/** Рисует страницу на новом canvas заданной ширины (в пикселях экрана). */
export async function renderThumb(doc: PdfDoc, n: number, width: number): Promise<string> {
  const page = await doc.getPage(n)
  const base = page.getViewport({ scale: 1 })
  const vp = page.getViewport({ scale: width / base.width })
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(vp.width)
  canvas.height = Math.ceil(vp.height)
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvasContext: ctx, viewport: vp }).promise
  page.cleanup()
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.82))
  return blob ? URL.createObjectURL(blob) : ''
}
