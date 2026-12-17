// Чтение PDF в pdf.js частями через Range-запросы к протоколу pdfstudio://.

import * as pdfjs from 'pdfjs-dist'

/**
 * Передаёт pdf.js байты файла по запросу. Ответ проверяется: при 403/404 (файл удалён или
 * перемещён) и ошибке чтения (файл заблокирован другой программой) вызывается onError —
 * иначе pdf.js получил бы текст ошибки вместо байтов PDF или ждал бы данные вечно.
 */
export class RangeTransport extends pdfjs.PDFDataRangeTransport {
  private failed = false
  constructor(
    private url: string,
    length: number,
    private onError: (message: string) => void
  ) {
    super(length, new Uint8Array(0))
  }
  requestDataRange(begin: number, end: number): void {
    if (this.failed) return
    fetch(this.url, { headers: { Range: `bytes=${begin}-${end - 1}` } })
      .then(async (r) => {
        if (r.status !== 206 && r.status !== 200) {
          const text = await r.text().catch(() => '')
          throw new Error(
            r.status === 404 ? 'Файл не найден — возможно, он удалён или перемещён' : text || `ошибка чтения (HTTP ${r.status})`
          )
        }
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
