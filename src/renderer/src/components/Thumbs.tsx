// Сетка миниатюр страниц (pdf.js) одного или нескольких документов подряд. Файлы читаются частями
// через Range-запросы, поэтому даже гигабайтный документ открывается мгновенно. Сетка виртуализирована:
// в DOM — только видимые ряды, миниатюры рисуются для видимых страниц, а готовые
// изображения хранятся в ограниченном кэше (дальние освобождаются) — документ
// на десятки тысяч страниц не съедает память.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../icons'
import { DocPool, docKey, renderThumb, type PreviewDoc } from '../pdf-docs'
import { Lightbox } from './Lightbox'

const THUMB_W = 150
/** Минимальная ширина колонки и промежутки — как в CSS (.thumbs). */
const COL_MIN = 128
const GAP_X = 14
const GAP_Y = 18
const PAD = 16
/** Высота подписи с номером страницы под листом. */
const LABEL_H = 24
const OVERSCAN_ROWS = 2
/** Сколько готовых миниатюр держать в памяти. */
const CACHE_LIMIT = 300

/** Страница общей нумерации (1-based) → документ и страница в нём. */
export interface PageRef {
  index: number
  page: number
}

/** Начала документов в общей нумерации: starts[i] — сколько страниц перед документом i. */
function locate(starts: number[], n: number): PageRef {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] < n) lo = mid
    else hi = mid - 1
  }
  return { index: lo, page: n - starts[lo] }
}

interface Props {
  docs: PreviewDoc[]
  /** Режим выбора: щелчок отмечает страницу (номера — в общей нумерации). Без него щелчок открывает страницу крупно. */
  selected?: Set<number>
  onChange?: (pages: Set<number>) => void
  /** Выделить страницу рамкой в режиме просмотра (например, попавшую в диапазоны). */
  marked?: (n: number) => boolean
  /** Документ, выбранный в списке: сетка прокручивается к его первой странице, а его страницы подсвечиваются. */
  activeId?: string | null
}

export function Thumbs({ docs, selected, onChange, marked, activeId }: Props) {
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [aspect, setAspect] = useState<number | null>(null)
  const [zoomed, setZoomed] = useState<number | null>(null)
  // Готовые миниатюры: Map в ref (без копирования объекта на каждую), перерисовка — по счётчику.
  // Ключ включает документ, поэтому перестановка файлов не заставляет рисовать страницы заново.
  const cache = useRef(new Map<string, string>())
  const [, setVersion] = useState(0)
  const pool = useRef<DocPool | null>(null)
  const pumping = useRef(false)
  /** Страницы, которые сейчас видны (с запасом) — только их и рисуем. */
  const wanted = useRef<{ key: string; doc: PreviewDoc; page: number }[]>([])
  const lastClicked = useRef<number | null>(null)
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const scroller = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ width: 600, height: 500, top: 0 })

  useEffect(() => {
    const p = new DocPool()
    pool.current = p
    const c = cache.current
    return () => {
      if (pool.current === p) pool.current = null
      p.destroy()
      for (const u of c.values()) if (u) URL.revokeObjectURL(u)
      c.clear()
    }
  }, [])

  // Состав документов как строка: сам массив docs создаётся заново при каждой отрисовке экрана.
  const docsKey = docs.map((d) => docKey(d)).join('\u0001')
  const firstKey = docs[0] ? docKey(docs[0]) : ''
  const docsRef = useRef(docs)
  docsRef.current = docs

  // Пропорции листа берутся по первой странице; у документов без известного числа страниц узнаём его.
  useEffect(() => {
    // Shift+клик не должен продолжать диапазон от страницы предыдущего документа.
    lastClicked.current = null
    let cancelled = false
    const probe = async (d: PreviewDoc, first: boolean): Promise<void> => {
      const key = docKey(d)
      try {
        const doc = await pool.current!.get(d)
        if (cancelled) return
        setCounts((c) => (c[key] === doc.numPages ? c : { ...c, [key]: doc.numPages }))
        if (first) {
          const vp = (await doc.getPage(1)).getViewport({ scale: 1 })
          if (!cancelled) setAspect(Math.min(2.2, Math.max(0.5, vp.height / vp.width)))
        }
      } catch (e) {
        if (cancelled) return
        setErrors((x) => ({ ...x, [key]: (e as Error).message }))
        if (first) setAspect((a) => a ?? 1.414)
      }
    }
    void (async () => {
      const list = docsRef.current
      for (let i = 0; i < list.length && !cancelled; i++) {
        if (i === 0 || !list[i].pages) await probe(list[i], i === 0)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [docsKey, firstKey])

  const { starts, pages } = useMemo(() => {
    const starts: number[] = []
    let sum = 0
    for (const d of docsRef.current) {
      starts.push(sum)
      sum += d.pages || counts[docKey(d)] || 0
    }
    return { starts, pages: sum }
    // docsKey не включает число страниц: оно приходит вместе с анализом файла
  }, [docsKey, counts, docs.reduce((s, d) => s + (d.pages ?? 0), 0)])

  const single = docs.length === 1
  const error = single ? errors[firstKey] : undefined
  const ready = pages > 0 && aspect !== null && !error

  // ── геометрия сетки ──
  const inner = Math.max(COL_MIN, viewport.width - PAD * 2)
  const cols = Math.max(1, Math.floor((inner + GAP_X) / (COL_MIN + GAP_X)))
  const colW = (inner - GAP_X * (cols - 1)) / cols
  const rowH = colW * (aspect ?? 1.414) + LABEL_H
  const rows = Math.ceil(pages / cols)
  const firstRow = Math.max(0, Math.floor((viewport.top - PAD) / (rowH + GAP_Y)) - OVERSCAN_ROWS)
  const lastRow = Math.min(rows - 1, Math.ceil((viewport.top + viewport.height - PAD) / (rowH + GAP_Y)) + OVERSCAN_ROWS)
  const fromPage = firstRow * cols + 1
  const toPage = ready ? Math.min(pages, (lastRow + 1) * cols) : 0

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const sync = (): void => setViewport({ width: el.clientWidth, height: el.clientHeight, top: el.scrollTop })
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    sync()
    return () => ro.disconnect()
  }, [ready])

  // Выбор файла в списке прокручивает сетку к его страницам (но не при каждом изменении списка).
  const geometry = useRef({ cols, rowH })
  geometry.current = { cols, rowH }
  useEffect(() => {
    const el = scroller.current
    if (!el || !activeId || !ready) return
    const i = docsRef.current.findIndex((d) => d.id === activeId)
    if (i < 0) return
    const g = geometry.current
    const top = PAD + Math.floor(starts[i] / g.cols) * (g.rowH + GAP_Y)
    if (top < el.scrollTop || top + g.rowH > el.scrollTop + el.clientHeight) el.scrollTo({ top: Math.max(0, top - PAD) })
  }, [activeId, ready])

  /** Освобождает невидимые миниатюры, если кэш переполнен (старые — первыми). */
  const trim = useCallback(() => {
    const c = cache.current
    if (c.size <= CACHE_LIMIT) return
    const keep = new Set(wanted.current.map((w) => w.key))
    for (const [k, u] of c) {
      if (c.size <= CACHE_LIMIT) break
      if (keep.has(k)) continue
      if (u) URL.revokeObjectURL(u)
      c.delete(k)
    }
  }, [])

  const pump = useCallback(async () => {
    if (pumping.current) return
    pumping.current = true
    try {
      for (;;) {
        // следующая видимая страница без миниатюры (при прокрутке список меняется на лету)
        const p = pool.current
        const next = wanted.current.find((w) => !cache.current.has(w.key))
        if (!p || !next) break
        let url = ''
        try {
          url = await renderThumb(await p.get(next.doc), next.page, THUMB_W * Math.min(2, window.devicePixelRatio || 1))
        } catch (e) {
          // сетка размонтирована или открыта заново — документ закрыт не из-за ошибки
          if (pool.current !== p) continue
          console.warn('thumbnail', next.doc.name, next.page, e)
        }
        if (pool.current !== p) {
          if (url) URL.revokeObjectURL(url)
          continue
        }
        // пустая строка — «не удалось»: не пытаемся снова, показываем заглушку
        cache.current.set(next.key, url)
        trim()
        setVersion((v) => v + 1)
      }
    } finally {
      pumping.current = false
    }
  }, [trim])

  const visible = useMemo(() => {
    const out: { n: number; ref: PageRef; key: string; doc: PreviewDoc }[] = []
    for (let n = fromPage; n <= toPage; n++) {
      const ref = locate(starts, n)
      const doc = docsRef.current[ref.index]
      if (doc) out.push({ n, ref, doc, key: `${docKey(doc)}#${ref.page}` })
    }
    return out
  }, [fromPage, toPage, starts, docsKey])

  useEffect(() => {
    wanted.current = visible.map((v) => ({ key: v.key, doc: v.doc, page: v.ref.page }))
    void pump()
  }, [visible, pump])

  const toggle = useCallback((n: number, shift: boolean) => {
    const selected = selectedRef.current
    if (!selected) {
      setZoomed(n)
      return
    }
    const next = new Set(selected)
    if (shift && lastClicked.current !== null) {
      const [a, b] = [Math.min(lastClicked.current, n), Math.max(lastClicked.current, n)]
      const on = !selected.has(n)
      for (let p = a; p <= b; p++) on ? next.add(p) : next.delete(p)
    } else if (next.has(n)) next.delete(n)
    else next.add(n)
    lastClicked.current = n
    onChangeRef.current?.(next)
  }, [])

  const all = (keep: (p: number) => boolean): Set<number> => new Set(Array.from({ length: pages }, (_, i) => i + 1).filter(keep))

  return (
    <>
      {selected && onChange && (
        <div className="thumbs-tools">
          <span className="name">{docs[0]?.name}</span>
          <span style={{ color: 'var(--text-2)' }}>
            Выбрано: {selected.size} из {pages}
          </span>
          <button className="btn sm" onClick={() => onChange(all(() => true))}>
            Все
          </button>
          <button className="btn sm" onClick={() => onChange(all((p) => p % 2 === 1))}>
            Нечётные
          </button>
          <button className="btn sm" onClick={() => onChange(all((p) => p % 2 === 0))}>
            Чётные
          </button>
          <button className="btn sm ghost" onClick={() => onChange(new Set())}>
            Сбросить
          </button>
        </div>
      )}
      {error ? (
        <div className="empty">
          <Icon.Alert width={40} height={40} />
          <p>Не удалось открыть: {error}</p>
        </div>
      ) : !ready ? (
        <div className="empty">
          <span className="spinner" />
          <p>Открываем документ…</p>
        </div>
      ) : (
        <div
          className="thumbs"
          ref={scroller}
          onScroll={(e) => {
            // значение читается сразу: к моменту вызова updater'а currentTarget уже сброшен
            const top = e.currentTarget.scrollTop
            setViewport((v) => (v.top === top ? v : { ...v, top }))
          }}
        >
          <div className="thumbs-inner" style={{ height: PAD * 2 + rows * rowH + Math.max(0, rows - 1) * GAP_Y }}>
            {visible.map(({ n, ref, doc, key }) => {
              const row = Math.floor((n - 1) / cols)
              const col = (n - 1) % cols
              return (
                <Thumb
                  key={n}
                  n={n}
                  label={single ? String(n) : `Файл ${ref.index + 1}, стр. ${ref.page}`}
                  title={single ? `Страница ${n}` : `${doc.name} — страница ${ref.page}`}
                  aspect={aspect!}
                  url={cache.current.get(key)}
                  on={selected ? selected.has(n) : !!marked?.(n)}
                  selectable={!!selected}
                  active={!single && doc.id === activeId}
                  onToggle={toggle}
                  onZoom={setZoomed}
                  left={PAD + col * (colW + GAP_X)}
                  top={PAD + row * (rowH + GAP_Y)}
                  width={colW}
                />
              )
            })}
          </div>
        </div>
      )}
      {zoomed !== null && zoomed <= pages && (
        <Lightbox
          total={pages}
          n={zoomed}
          resolve={(n) => {
            const ref = locate(starts, n)
            return { doc: docs[ref.index], page: ref.page }
          }}
          onNavigate={setZoomed}
          onClose={() => setZoomed(null)}
          selected={selected?.has(zoomed)}
          onToggle={selected ? () => toggle(zoomed, false) : undefined}
        />
      )}
    </>
  )
}

const Thumb = memo(function Thumb({
  n,
  label,
  title,
  aspect,
  url,
  on,
  selectable,
  active,
  onToggle,
  onZoom,
  left,
  top,
  width
}: {
  n: number
  label: string
  title: string
  aspect: number
  /** undefined — ещё рисуется, '' — не удалось нарисовать. */
  url?: string
  on: boolean
  selectable: boolean
  active: boolean
  onToggle: (n: number, shift: boolean) => void
  onZoom: (n: number) => void
  left: number
  top: number
  width: number
}) {
  return (
    <div className="thumb-cell" style={{ left, top, width }}>
      <button
        className={`thumb ${on ? 'on' : ''} ${active ? 'active' : ''}`}
        aria-pressed={selectable ? on : undefined}
        onClick={(e) => onToggle(n, e.shiftKey)}
        title={title}
      >
        <div className="paper" style={{ aspectRatio: `1 / ${aspect}` }}>
          {url ? (
            <img src={url} alt="" draggable={false} />
          ) : (
            <div className="ph">{url === undefined ? <span className="spinner" /> : <Icon.Alert width={20} height={20} />}</div>
          )}
          <span className="tick">
            <Icon.Check />
          </span>
        </div>
        <span className="cap">{label}</span>
      </button>
      {selectable && (
        <button className="thumb-zoom" onClick={() => onZoom(n)} title="Показать крупно" aria-label={`Показать страницу ${n} крупно`}>
          <Icon.Zoom />
        </button>
      )}
    </div>
  )
})
