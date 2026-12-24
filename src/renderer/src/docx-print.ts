// Страница встроенного конвертера Word → PDF (загружается в скрытом окне main-процессом).
// docx-preview превращает .docx в HTML-листы (section.docx). Документы, где Word не сохранил
// разметку страниц, приходят одним длинным «листом» — такие листы здесь разрезаются по абзацам
// и строкам таблиц. Затем каждому листу назначается именованная @page с размером из документа,
// и main-процесс печатает страницу в PDF (preferCSSPageSize).

import { renderAsync } from 'docx-preview'

declare global {
  interface Window {
    __docx: Promise<{ pages: number } | { error: string }>
  }
}

const px = (v: string): number => parseFloat(v) || 0
/** Допуск на дробные пиксели при сравнении высот. */
const EPS = 2

/** Высота листа, заданная документом (min-height секции), в px. */
function pageHeight(section: HTMLElement): number {
  return px(getComputedStyle(section).minHeight)
}

/**
 * Делит таблицу: строки начиная с rowIndex переносятся в новую таблицу (с копией шапки),
 * которая возвращается для размещения на следующем листе.
 */
function splitTable(table: HTMLTableElement, rowIndex: number): HTMLTableElement {
  return tableWithRows(
    table,
    [...table.rows].slice(rowIndex).filter((r) => r.parentElement?.tagName !== 'THEAD')
  )
}

/** Копия таблицы (колонки, шапка) с перенесёнными в неё строками rows. */
function tableWithRows(table: HTMLTableElement, rows: HTMLTableRowElement[]): HTMLTableElement {
  const clone = table.cloneNode(false) as HTMLTableElement
  for (const child of [...table.children]) {
    if (child.tagName === 'COLGROUP') clone.appendChild(child.cloneNode(true))
  }
  if (table.tHead) clone.appendChild(table.tHead.cloneNode(true))
  const body = document.createElement('tbody')
  clone.appendChild(body)
  for (const r of rows) body.appendChild(r)
  return clone
}

/** Кусок листа: блок целиком или часть таблицы (строки from…to). */
type Piece = { el: HTMLElement } | { table: HTMLTableElement; rows: HTMLTableRowElement[]; first: boolean }

/**
 * Быстрое деление длинного листа с одной колонкой: все блоки измеряются один раз, раскладка по листам
 * считается по этим размерам, и каждый узел переносится один раз. Так документ на сотни страниц
 * делится за линейное время (paginate переносит весь остаток документа на каждом листе).
 * Возвращает получившиеся листы; неточности (таблицы со сложной шапкой и т. п.) доделывает paginate.
 */
function splitLinear(page: HTMLElement): HTMLElement[] {
  const height = pageHeight(page)
  if (!height || page.offsetHeight <= height + EPS) return [page]
  const articles = page.querySelectorAll<HTMLElement>(':scope > article')
  const article = articles[0]
  if (articles.length !== 1 || !/^(auto|1)$/.test(getComputedStyle(article).columnCount)) return [page]

  // ── измерения (без изменений DOM — один reflow) ──
  const articleTop = article.getBoundingClientRect().top
  const room = height - px(getComputedStyle(page).paddingBottom) - (articleTop - page.getBoundingClientRect().top)
  if (room <= 0) return [page]
  const pages: Piece[][] = []
  let cur: Piece[] = []
  /** Координата исходного листа, которой соответствует верх текущего. */
  let start = articleTop
  const newPage = (at: number): void => {
    pages.push(cur)
    cur = []
    start = at
  }
  for (const el of [...article.children] as HTMLElement[]) {
    const box = el.getBoundingClientRect()
    const margin = px(getComputedStyle(el).marginTop)
    if (box.bottom - start <= room + EPS) {
      cur.push({ el })
      continue
    }
    if (!(el instanceof HTMLTableElement)) {
      // Блок выше целого листа остаётся один на своём листе.
      if (cur.length) newPage(box.top - margin)
      cur.push({ el })
      continue
    }
    const rows = [...el.rows].filter((r) => r.parentElement?.tagName !== 'THEAD')
    const rects = rows.map((r) => r.getBoundingClientRect())
    /** От верха таблицы до первой строки: шапка повторяется на каждом листе. */
    const head = rows.length ? rects[0].top - box.top + margin : 0
    let from = 0
    for (;;) {
      let r = from
      while (r < rows.length && rects[r].bottom - start <= room + EPS) r++
      if (r >= rows.length) break
      if (r === from) {
        if (cur.length) {
          newPage(rects[from].top - head)
          continue
        }
        r++ // строка выше целого листа
        if (r >= rows.length) break
      }
      cur.push({ table: el, rows: rows.slice(from, r), first: from === 0 })
      newPage(rects[r].top - head)
      from = r
    }
    cur.push(from ? { table: el, rows: rows.slice(from), first: false } : { el })
  }
  pages.push(cur)
  if (pages.length === 1) return [page]

  // ── сборка листов ──
  const header = page.querySelector(':scope > header')
  const footer = page.querySelector(':scope > footer')
  const result = [page]
  const fragment = document.createDocumentFragment()
  for (const pieces of pages.slice(1)) {
    const next = page.cloneNode(false) as HTMLElement
    if (header) next.appendChild(header.cloneNode(true))
    const body = article.cloneNode(false) as HTMLElement
    for (const piece of pieces) {
      // первая часть таблицы остаётся самой таблицей: остальные строки из неё уходят дальше
      if ('el' in piece) body.appendChild(piece.el)
      else body.appendChild(piece.first ? piece.table : tableWithRows(piece.table, piece.rows))
    }
    next.appendChild(body)
    if (footer) next.appendChild(footer.cloneNode(true))
    fragment.appendChild(next)
    result.push(next)
  }
  page.after(fragment)
  return result
}

/** Разрезает переполненный лист на несколько листов того же формата. */
function paginate(first: HTMLElement): number {
  let page: HTMLElement | null = first
  let created = 0
  while (page && created < 20000) {
    const height = pageHeight(page)
    if (!height || page.offsetHeight <= height + EPS) break
    const limit = height - px(getComputedStyle(page).paddingBottom)
    const top = page.getBoundingClientRect().top

    // Все блоки содержимого листа по порядку (абзацы, таблицы) из всех его article.
    const blocks: { article: HTMLElement; el: HTMLElement }[] = []
    for (const article of page.querySelectorAll<HTMLElement>(':scope > article')) {
      for (const el of article.children) blocks.push({ article, el: el as HTMLElement })
    }
    let k = blocks.findIndex(({ el }) => el.getBoundingClientRect().bottom - top > limit + EPS)
    if (k < 0) break

    // Таблицу, которая не помещается, делим по строкам.
    let carry: HTMLElement | null = null
    const over = blocks[k].el
    if (over instanceof HTMLTableElement) {
      const rows = [...over.rows].filter((row) => row.parentElement?.tagName !== 'THEAD')
      let r = rows.findIndex((row) => row.getBoundingClientRect().bottom - top > limit + EPS)
      // Первая строка не помещается даже на пустой лист — оставляем её здесь, делим после неё.
      if (r === 0 && k === 0) r = 1
      if (r > 0 && r < rows.length) {
        carry = splitTable(over, [...over.rows].indexOf(rows[r]))
        k++
      }
      // r === 0 (и это не первый блок): таблица целиком переходит на следующий лист.
    }
    // Блок, который не помещается даже на пустой лист, остаётся на текущем (иначе бесконечный цикл).
    if (!carry && k === 0) k = 1
    if (!carry && k >= blocks.length) break

    const next = page.cloneNode(false) as HTMLElement
    const header = page.querySelector(':scope > header')
    const footer = page.querySelector(':scope > footer')
    if (header) next.appendChild(header.cloneNode(true))

    const startArticle = carry ? blocks[k - 1].article : blocks[k].article
    const article = startArticle.cloneNode(false) as HTMLElement
    if (carry) article.appendChild(carry)
    for (let i = k; i < blocks.length && blocks[i].article === startArticle; i++) article.appendChild(blocks[i].el)
    next.appendChild(article)
    // Следующие article (колонки, разрывы раздела без новой страницы) переносятся целиком.
    let sib = startArticle.nextElementSibling
    while (sib) {
      const after = sib.nextElementSibling
      if (sib.tagName === 'ARTICLE') next.appendChild(sib)
      sib = after
    }
    if (footer) next.appendChild(footer.cloneNode(true))
    page.after(next)
    created++
    page = next
  }
  return created
}

/** Именованные @page с размерами листов и печатные стили. */
function applyPrintLayout(sections: HTMLElement[]): void {
  const names = new Map<string, string>()
  const rules: string[] = []
  for (const s of sections) {
    const w = s.offsetWidth
    const h = pageHeight(s) || s.offsetHeight
    const key = `${w.toFixed(2)}x${h.toFixed(2)}`
    let name = names.get(key)
    if (!name) {
      name = `p${names.size}`
      names.set(key, name)
      rules.push(`@page ${name} { size: ${w.toFixed(2)}px ${h.toFixed(2)}px; margin: 0; }`)
      if (names.size === 1) rules.unshift(`@page { size: ${w.toFixed(2)}px ${h.toFixed(2)}px; margin: 0; }`)
    }
    s.style.setProperty('page', name)
    // Лист ровно по формату: дробные пиксели не должны порождать пустые страницы.
    if (s.offsetHeight <= h + EPS) {
      s.style.height = `${h}px`
      s.style.overflow = 'hidden'
    }
  }
  const style = document.createElement('style')
  style.textContent = `${rules.join('\n')}
@media print {
  html, body { margin: 0; padding: 0; background: white; }
  .docx-wrapper { background: white !important; padding: 0 !important; display: block !important; }
  .docx-wrapper > section.docx { margin: 0 !important; box-shadow: none !important; break-after: page; }
  .docx-wrapper > section.docx:last-child { break-after: auto; }
}`
  document.head.appendChild(style)
}

async function waitForResources(root: HTMLElement): Promise<void> {
  await Promise.all(
    [...root.querySelectorAll('img')].map((img) => (img.complete ? Promise.resolve() : img.decode().catch(() => undefined)))
  )
  await document.fonts.ready
}

async function main(): Promise<{ pages: number }> {
  const src = new URLSearchParams(location.search).get('src')
  if (!src) throw new Error('не указан файл')
  const res = await fetch(src)
  if (!res.ok) throw new Error(`файл недоступен (${res.status})`)
  const data = await res.arrayBuffer()
  const container = document.getElementById('doc')!
  await renderAsync(data, container, undefined, {
    inWrapper: true,
    hideWrapperOnPrint: true,
    breakPages: true,
    ignoreLastRenderedPageBreak: false,
    renderHeaders: true,
    renderFooters: true,
    renderFootnotes: true,
    renderEndnotes: true,
    renderComments: false,
    renderChanges: false,
    experimental: true,
    useBase64URL: true
  })
  await waitForResources(container)
  const initial = [...container.querySelectorAll<HTMLElement>('.docx-wrapper > section.docx')]
  if (!initial.length) throw new Error('в документе нет содержимого')
  for (const s of initial) for (const part of splitLinear(s)) paginate(part)
  const sections = [...container.querySelectorAll<HTMLElement>('.docx-wrapper > section.docx')]
  applyPrintLayout(sections)
  return { pages: sections.length }
}

window.__docx = main().catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))
