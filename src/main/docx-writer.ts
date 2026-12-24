// Сборка документа .docx (Office Open XML) из модели страниц PDF — для встроенного
// конвертера PDF → Word. Архив ZIP пишется потоково: изображения уходят на диск сразу,
// в памяти остаётся только текст документа.

import { open, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import type { PdfImage, PdfPageModel, PdfParagraph, PdfRun } from '../shared/pdfmodel'

// ───────────────────────── ZIP ─────────────────────────

/** Сжатие в пуле потоков: текст большого документа не должен останавливать интерфейс. */
const deflateRaw = promisify<Buffer, zlib.ZlibOptions, Buffer>(zlib.deflateRaw)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

export function crc32(buf: Uint8Array): number {
  const native = (zlib as { crc32?: (b: Uint8Array) => number }).crc32
  if (native) return native(buf) >>> 0
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

interface ZipEntry {
  name: Buffer
  crc: number
  method: number
  compressed: number
  size: number
  offset: number
}

/** Минимальный потоковый ZIP (без ZIP64: до 4 ГБ — с большим запасом для документа Word). */
export class ZipWriter {
  private entries: ZipEntry[] = []
  private offset = 0
  private constructor(private fh: FileHandle) {}

  static async create(path: string): Promise<ZipWriter> {
    return new ZipWriter(await open(path, 'w'))
  }

  async add(name: string, data: Buffer, compress = true): Promise<void> {
    const crc = crc32(data)
    const body = compress ? await deflateRaw(data, { level: 6 }) : data
    const method = compress ? 8 : 0
    const fname = Buffer.from(name, 'utf8')
    if (this.offset + body.length > 0xfffffff0) throw new Error('Документ получился больше 4 ГБ')
    const h = Buffer.alloc(30)
    h.writeUInt32LE(0x04034b50, 0)
    h.writeUInt16LE(20, 4) // версия
    h.writeUInt16LE(0x0800, 6) // имена в UTF-8
    h.writeUInt16LE(method, 8)
    h.writeUInt16LE(0, 10) // время
    h.writeUInt16LE(0x21, 12) // дата: 1980-01-01
    h.writeUInt32LE(crc, 14)
    h.writeUInt32LE(body.length, 18)
    h.writeUInt32LE(data.length, 22)
    h.writeUInt16LE(fname.length, 26)
    h.writeUInt16LE(0, 28)
    await this.fh.write(Buffer.concat([h, fname]))
    await this.fh.write(body)
    this.entries.push({ name: fname, crc, method, compressed: body.length, size: data.length, offset: this.offset })
    this.offset += h.length + fname.length + body.length
  }

  async close(): Promise<void> {
    const start = this.offset
    const parts: Buffer[] = []
    for (const e of this.entries) {
      const c = Buffer.alloc(46)
      c.writeUInt32LE(0x02014b50, 0)
      c.writeUInt16LE(20, 4)
      c.writeUInt16LE(20, 6)
      c.writeUInt16LE(0x0800, 8)
      c.writeUInt16LE(e.method, 10)
      c.writeUInt16LE(0, 12)
      c.writeUInt16LE(0x21, 14)
      c.writeUInt32LE(e.crc, 16)
      c.writeUInt32LE(e.compressed, 20)
      c.writeUInt32LE(e.size, 24)
      c.writeUInt16LE(e.name.length, 28)
      c.writeUInt32LE(e.offset, 42)
      parts.push(c, e.name)
    }
    const dir = Buffer.concat(parts)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(this.entries.length, 8)
    end.writeUInt16LE(this.entries.length, 10)
    end.writeUInt32LE(dir.length, 12)
    end.writeUInt32LE(start, 16)
    await this.fh.write(Buffer.concat([dir, end]))
    await this.fh.close()
  }

  /** Закрывает файл без записи оглавления (при ошибке или отмене). */
  async abort(): Promise<void> {
    await this.fh.close().catch(() => undefined)
  }
}

// ───────────────────────── WordprocessingML ─────────────────────────

const NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"'

/** Экранирование для XML и удаление символов, недопустимых в XML 1.0 (в том числе одиночных суррогатов). */
export function xmlText(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const twip = (pt: number): number => Math.max(0, Math.round(pt * 20))
const EMU_PER_PT = 12700

function runXml(r: PdfRun): string {
  const font = xmlText(r.font)
  const sz = Math.max(2, Math.round(r.size * 2))
  const props =
    `<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}" w:eastAsia="${font}"/>` +
    (r.bold ? '<w:b/><w:bCs/>' : '') +
    (r.italic ? '<w:i/><w:iCs/>' : '') +
    `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`
  return `<w:r><w:rPr>${props}</w:rPr>${r.tab ? '<w:tab/>' : ''}<w:t xml:space="preserve">${xmlText(r.text)}</w:t></w:r>`
}

function paragraphProps(spaceBefore: number, extra = '', sect = ''): string {
  return `<w:pPr><w:spacing w:before="${twip(spaceBefore)}" w:after="0"/>${extra}${sect}</w:pPr>`
}

function paragraphXml(p: PdfParagraph, sect: string): string {
  let ind = ''
  if (p.indent > 0.5 || Math.abs(p.firstLine) > 0.5) {
    const fl = p.firstLine >= 0 ? `w:firstLine="${twip(p.firstLine)}"` : `w:hanging="${twip(-p.firstLine)}"`
    // indent — отступ основных строк абзаца (w:left), первая строка ставится на left − hanging.
    // К left добавляется только та часть выступа, что ушла бы левее поля страницы.
    ind = `<w:ind w:left="${twip(p.indent + Math.max(0, -p.firstLine - p.indent))}" ${fl}/>`
  }
  const jc = p.align === 'left' ? '' : `<w:jc w:val="${p.align}"/>`
  return `<w:p>${paragraphProps(p.spaceBefore, ind + jc, sect)}${p.runs.map(runXml).join('')}</w:p>`
}

function sectionXml(page: PdfPageModel): string {
  const landscape = page.width > page.height ? ' w:orient="landscape"' : ''
  const m = page.margins
  return (
    `<w:sectPr><w:pgSz w:w="${twip(page.width)}" w:h="${twip(page.height)}"${landscape}/>` +
    `<w:pgMar w:top="${twip(m.top)}" w:right="${twip(m.right)}" w:bottom="${twip(m.bottom)}" w:left="${twip(m.left)}" ` +
    `w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>`
  )
}

/**
 * Документ .docx: каждая страница PDF — отдельный раздел Word со своим размером листа и полями,
 * абзацы с шрифтами, кеглем, начертанием, отступами и выравниванием, изображения — в тексте.
 */
export class DocxBuilder {
  private body: string[] = []
  private rels: string[] = []
  private imageCount = 0
  private fontUse = new Map<string, number>()
  private sizeUse = new Map<number, number>()
  private hasJpeg = false
  private hasPng = false
  private pendingSect: string | null = null
  /** Уже записанные изображения: по ключу страницы и по содержимому → имя файла в архиве. */
  private mediaByKey = new Map<string, string>()
  private mediaByHash = new Map<string, string>()

  private constructor(private zip: ZipWriter) {}

  static async create(path: string): Promise<DocxBuilder> {
    return new DocxBuilder(await ZipWriter.create(path))
  }

  /** Добавляет страницу. Раздел предыдущей страницы закрывается, когда известна следующая. */
  async addPage(page: PdfPageModel): Promise<void> {
    if (this.pendingSect) this.closeSection()
    const contentW = Math.max(36, page.width - page.margins.left - page.margins.right)
    const contentH = Math.max(36, page.height - page.margins.top - page.margins.bottom - 4)
    const parts: string[] = []
    for (const b of page.blocks) {
      if (b.type === 'p') {
        if (!b.runs.length) continue
        for (const r of b.runs) {
          const chars = r.text.length
          this.fontUse.set(r.font, (this.fontUse.get(r.font) ?? 0) + chars)
          this.sizeUse.set(r.size, (this.sizeUse.get(r.size) ?? 0) + chars)
        }
        parts.push(paragraphXml(b, ''))
      } else {
        parts.push(await this.imageXml(b, contentW, contentH, page.margins.left))
      }
    }
    this.body.push(...parts)
    this.pendingSect = sectionXml(page)
  }

  /** Раздел заканчивается абзацем со свойствами раздела (разрыв «со следующей страницы»). */
  private closeSection(): void {
    const sect = this.pendingSect!
    this.pendingSect = null
    const last = this.body[this.body.length - 1]
    // Свойства раздела — в последний абзац страницы; если страница пуста — пустой абзац.
    if (last && last.startsWith('<w:p>') && last.includes('</w:pPr>') && !last.includes('<w:sectPr>')) {
      this.body[this.body.length - 1] = last.replace('</w:pPr>', `${sect}</w:pPr>`)
    } else {
      this.body.push(`<w:p><w:pPr><w:spacing w:before="0" w:after="0"/>${sect}</w:pPr></w:p>`)
    }
  }

  /** Кладёт изображение в архив один раз, сколько бы раз оно ни встречалось; возвращает имя файла. */
  private async media(img: PdfImage): Promise<string> {
    const known = img.key && this.mediaByKey.get(img.key)
    if (known) return known
    const hash = createHash('sha1').update(img.data).digest('base64')
    let file = this.mediaByHash.get(hash)
    if (!file) {
      const ext = img.mime === 'image/png' ? 'png' : 'jpeg'
      if (ext === 'png') this.hasPng = true
      else this.hasJpeg = true
      const n = this.mediaByHash.size + 1
      file = `image${n}.${ext}`
      await this.zip.add(`word/media/${file}`, Buffer.from(img.data, 'base64'), false)
      this.rels.push(`<Relationship Id="rIdImg${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${file}"/>`)
      this.mediaByHash.set(hash, file)
    }
    if (img.key) this.mediaByKey.set(img.key, file)
    return file
  }

  private async imageXml(img: PdfImage, maxW: number, maxH: number, marginLeft: number): Promise<string> {
    const file = await this.media(img)
    const n = ++this.imageCount
    const rid = `rIdImg${/\d+/.exec(file)![0]}`
    const k = Math.min(1, maxW / img.width, maxH / img.height)
    const w = Math.max(1, img.width * k)
    const h = Math.max(1, img.height * k)
    const cx = Math.round(w * EMU_PER_PT)
    const cy = Math.round(h * EMU_PER_PT)
    const indent = Math.max(0, Math.min(maxW - w, img.left - marginLeft))
    const ind = indent > 2 ? `<w:ind w:left="${twip(indent)}"/>` : ''
    const drawing =
      `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/>` +
      `<wp:docPr id="${n}" name="Рисунок ${n}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
      `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>` +
      `<pic:nvPicPr><pic:cNvPr id="${n}" name="${file}"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
      `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`
    // Интервал строки «авто» с изображением: высота строки подстраивается под рисунок.
    return `<w:p>${paragraphProps(img.spaceBefore, ind)}<w:r>${drawing}</w:r></w:p>`
  }

  private mostUsed<T>(m: Map<T, number>, fallback: T): T {
    let best = fallback
    let max = -1
    for (const [k, v] of m) if (v > max) [best, max] = [k, v]
    return best
  }

  async finish(meta: { title?: string } = {}): Promise<void> {
    const finalSect = this.pendingSect ?? sectionXml({ width: 595.3, height: 841.9, margins: { top: 72, right: 72, bottom: 72, left: 72 }, blocks: [] })
    this.pendingSect = null
    if (!this.body.length) this.body.push('<w:p/>')
    const document =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${NS}><w:body>` +
      this.body.join('') +
      `${finalSect}</w:body></w:document>`
    const font = xmlText(this.mostUsed(this.fontUse, 'Times New Roman'))
    const size = Math.round(this.mostUsed(this.sizeUse, 12) * 2)
    const styles =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}" w:eastAsia="${font}"/>` +
      `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/><w:lang w:val="ru-RU" w:eastAsia="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault>` +
      `<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
      `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
      `</w:styles>`
    const settings =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:defaultTabStop w:val="708"/>` +
      `<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`
    const docRels =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      `<Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>` +
      this.rels.join('') +
      `</Relationships>`
    const rootRels =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
      `</Relationships>`
    const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
    const core =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
      `xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ` +
      `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
      (meta.title ? `<dc:title>${xmlText(meta.title)}</dc:title>` : '') +
      `<dc:creator>PDF Studio</dc:creator>` +
      `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>` +
      `<dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`
    const types =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      (this.hasJpeg ? `<Default Extension="jpeg" ContentType="image/jpeg"/>` : '') +
      (this.hasPng ? `<Default Extension="png" ContentType="image/png"/>` : '') +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
      `<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>` +
      `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
      `</Types>`
    await this.zip.add('[Content_Types].xml', Buffer.from(types, 'utf8'))
    await this.zip.add('_rels/.rels', Buffer.from(rootRels, 'utf8'))
    await this.zip.add('docProps/core.xml', Buffer.from(core, 'utf8'))
    await this.zip.add('word/document.xml', Buffer.from(document, 'utf8'))
    await this.zip.add('word/styles.xml', Buffer.from(styles, 'utf8'))
    await this.zip.add('word/settings.xml', Buffer.from(settings, 'utf8'))
    await this.zip.add('word/_rels/document.xml.rels', Buffer.from(docRels, 'utf8'))
    await this.zip.close()
  }

  async abort(): Promise<void> {
    await this.zip.abort()
  }
}
