// Модель страницы PDF для встроенного конвертера PDF → Word: её строит страница pdfword.html
// (pdf.js в скрытом окне), а main-процесс собирает из неё документ .docx.
// Все размеры — в пунктах (1/72 дюйма), координаты — от левого верхнего угла страницы.

export interface PdfRun {
  text: string
  /** Семейство шрифта для Word: «Times New Roman», «Arial», «Courier New» и т. п. */
  font: string
  /** Кегль, пт. */
  size: number
  bold?: boolean
  italic?: boolean
  /** Перед текстом — табуляция (большой разрыв в строке). */
  tab?: boolean
}

export interface PdfParagraph {
  type: 'p'
  top: number
  bottom: number
  /** Отступ слева от поля страницы. */
  indent: number
  /** Отступ первой строки относительно indent (отрицательный — выступ). */
  firstLine: number
  /** Отступ сверху (сверх обычного межстрочного интервала). */
  spaceBefore: number
  align: 'left' | 'center' | 'right' | 'both'
  runs: PdfRun[]
}

export interface PdfImage {
  type: 'img'
  top: number
  bottom: number
  /** Отступ сверху от предыдущего блока. */
  spaceBefore: number
  left: number
  width: number
  height: number
  mime: 'image/jpeg' | 'image/png'
  /** Содержимое в base64; пустое, если изображение с тем же key уже было раньше на этой странице. */
  data: string
  /** Одинаковые изображения страницы имеют одинаковый ключ (уникальный в пределах документа). */
  key?: string
}

export type PdfBlock = PdfParagraph | PdfImage

export interface PdfPageModel {
  width: number
  height: number
  margins: { top: number; right: number; bottom: number; left: number }
  blocks: PdfBlock[]
}

export interface PdfDocModel {
  pages: number
  title?: string
}
