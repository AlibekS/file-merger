// Чтение PDF в pdf.js частями через Range-запросы к протоколу pdfstudio://.

import * as pdfjs from 'pdfjs-dist'

/** Сообщение об ошибке, если файл пересохранили, пока он открыт. */
export const FILE_CHANGED = 'файл изменился на диске'

/**
 * Передаёт pdf.js байты файла по запросу. Ответ проверяется: при 403/404 (файл удалён или
 * перемещён) и ошибке чтения (файл заблокирован другой программой) вызывается onError —
 * иначе pdf.js получил бы текст ошибки вместо байтов PDF или ждал бы данные вечно.
 * Все части должны быть от одной версии файла: иначе страницы собрались бы из старых и новых байтов.
 */
export class RangeTransport extends pdfjs.PDFDataRangeTransport {
  private failed = false
  private etag: string | null = null
  constructor(
    private url: string,
    private total: number,
    private onError: (message: string) => void
  ) {
    super(total, new Uint8Array(0))
  }
  requestDataRange(begin: number, end: number): void {
    if (this.failed) return
    fetch(this.url, { headers: { Range: `bytes=${begin}-${end - 1}` }, cache: 'no-store' })
      .then(async (r) => {
        if (r.status === 416) throw new Error(FILE_CHANGED)
        if (r.status !== 206 && r.status !== 200) {
          const text = await r.text().catch(() => '')
          throw new Error(
            r.status === 404 ? 'Файл не найден — возможно, он удалён или перемещён' : text || `ошибка чтения (HTTP ${r.status})`
          )
        }
        const etag = r.headers.get('ETag')
        const size = Number(/\/(\d+)$/.exec(r.headers.get('Content-Range') ?? '')?.[1] ?? this.total)
        if (size !== this.total || (this.etag && etag && etag !== this.etag)) throw new Error(FILE_CHANGED)
        this.etag ??= etag
        const buf = new Uint8Array(await r.arrayBuffer())
        // 200 — сервер вернул файл целиком: берём нужный фрагмент.
        return r.status === 200 ? buf.subarray(begin, end) : buf
      })
      .then((buf) => {
        if (!this.failed) this.onDataRange(begin, buf)
      })
      .catch((e: Error) => {
        if (this.failed) return
        this.failed = true
        this.onError(e.message || 'Не удалось прочитать файл')
      })
  }
}
