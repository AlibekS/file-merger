// Сетка миниатюр страниц (pdf.js) одного или нескольких документов подряд. Файлы читаются частями
// через Range-запросы, поэтому даже гигабайтный документ открывается мгновенно. Сетка виртуализирована:
// в DOM — только видимые ряды, миниатюры рисуются для видимых страниц, а готовые
// изображения хранятся в ограниченном общем кэше (см. pdf-docs.ts) — документ
// на десятки тысяч страниц не съедает память.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../icons'
import {
  ClosedError,
  docFacts,
  docKey,
  dropChanged,
  facts,
  renderThumb,
  retainDocs,
  thumbs,
  trimThumbs,
  type PreviewDoc
} from '../pdf-docs'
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
/** Сколько страниц рисовать одновременно: пока одна читается с диска, другая рисуется. */
const PARALLEL = 2
/** Сколько раз подряд открывать заново файл, который меняется на диске во время чтения. */
const MAX_REOPEN = 3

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
  /** Несколько файлов подряд: страницы подписываются номером файла в списке (даже если показан пока один). */
  grouped?: boolean
  /** Режим выбора: щелчок отмечает страницу (номера — в общей нумерации). Без него щелчок открывает страницу крупно. */
  selected?: Set<number>
  onChange?: (pages: Set<number>) => void
  /** Выделить страницу рамкой в режиме просмотра (например, попавшую в диапазоны). */
  marked?: (n: number) => boolean
  /** Документ, выбранный в списке: сетка прокручивается к его первой странице, а его страницы подсвечиваются. */
  activeId?: string | null
}

export function Thumbs({ docs, grouped = false, selected, onChange, marked, activeId }: Props) {
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [zoomed, setZoomed] = useState<number | null>(null)
  // Миниатюры и сведения о документах лежат в общем хранилище pdf-docs; перерисовка — по счётчикам.
  const [, setDrawn] = useState(0)
  const [factsVersion, setFactsVersion] = useState(0)
  const alive = useRef(false)
  const lastAspect = useRef<number | null>(null)
  /** Страницы, которые сейчас видны (с запасом) — только их и рисуем. */
  const wanted = useRef<{ key: string; doc: PreviewDoc; page: number }[]>([])
  const inFlight = useRef(new Set<string>())
  const reopened = useRef(new Map<string, number>())
  const errorsRef = useRef(errors)
  errorsRef.current = errors
  const lastClicked = useRef<number | null>(null)
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const scroller = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ width: 600, height: 500, top: 0 })

  useEffect(() => {
    alive.current = true
    const release = retainDocs()
    return () => {
      alive.current = false
      release()
    }
  }, [])

  // Готовые миниатюры показываются не чаще раза за кадр: сетка не перерисовывается на каждую.
  const frame = useRef(0)
  const redraw = useCallback(() => {
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      if (alive.current) setDrawn((v) => v + 1)
    })
  }, [])

  const docsRef = useRef(docs)
  docsRef.current = docs
  const first = docs[0]
  const firstKey = first ? docKey(first) : ''
  /** Документы, число страниц которых ещё неизвестно. */
  const unknown = useMemo(() => docs.filter((d) => !d.pages && !facts.has(docKey(d))).map(docKey).join('\u0001'), [docs, factsVersion])

  const learn = useCallback(async (d: PreviewDoc): Promise<void> => {
    const key = docKey(d)
    if (facts.has(key) || errorsRef.current[key]) return
    for (let i = 0; ; i++) {
      try {
        await docFacts(d)
        break
      } catch (e) {
        if (!alive.current) return
        if (e instanceof ClosedError && i < MAX_REOPEN) continue
        setErrors((x) => ({ ...x, [key]: (e as Error).message }))
        return
      }
    }
    if (alive.current) setFactsVersion((v) => v + 1)
  }, [])

  // Пропорции листа берутся по первой странице первого документа. Эффект зависит только от него самого:
  // пока анализируются остальные файлы пачки, открытие не прерывается и не начинается заново.
  useEffect(() => {
    // Shift+клик не должен продолжать диапазон от страницы предыдущего документа.
    lastClicked.current = null
    if (docsRef.current[0]) void learn(docsRef.current[0])
  }, [firstKey, errors, learn])

  useEffect(() => {
    if (!unknown) return
    let cancelled = false
    void (async () => {
      for (const d of docsRef.current) {
        if (cancelled) return
        if (!d.pages) await learn(d)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [unknown, errors, learn])

  // Файл могли пересохранить в другой программе: проверяем при показе и при возврате в окно.
  useEffect(() => {
    const check = async (): Promise<void> => {
      const visible = new Map(wanted.current.map((w) => [docKey(w.doc), w.doc]))
      if (docsRef.current[0]) visible.set(docKey(docsRef.current[0]), docsRef.current[0])
      const changed = await dropChanged([...visible.values()])
      if (!changed.length || !alive.current) return
      setErrors({})
      setFactsVersion((v) => v + 1)
      for (const d of changed) void learn(d)
    }
    void check()
    const onFocus = (): void => void check()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [firstKey, learn])

  const { starts, pages } = useMemo(() => {
    const starts: number[] = []
    let sum = 0
    for (const d of docs) {
      starts.push(sum)
      sum += facts.get(docKey(d))?.pages ?? d.pages ?? 0
    }
    return { starts, pages: sum }
  }, [docs, factsVersion])

  const error = grouped ? undefined : errors[firstKey]
  // Новый первый файл ещё открывается — сетка остаётся на месте с прежними пропорциями.
  const aspect = facts.get(firstKey)?.aspect ?? lastAspect.current ?? (errors[firstKey] ? 1.414 : null)
  lastAspect.current = aspect
  const ready = pages > 0 && aspect !== null && !error
  const failed = docs.filter((d) => errors[docKey(d)])

  const retry = (): void => {
    reopened.current.clear()
    setErrors({})
    redraw()
  }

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

  // Сетка прокручивается к страницам файла, когда его выбрали в списке или передвинули.
  const geometry = useRef({ cols, rowH })
  geometry.current = { cols, rowH }
  const activeIndex = activeId ? docs.findIndex((d) => d.id === activeId) : -1
  const activeStart = activeIndex < 0 ? -1 : starts[activeIndex]
  useEffect(() => {
    const el = scroller.current
    if (!el || activeStart < 0 || !ready) return
    const g = geometry.current
    const top = PAD + Math.floor(activeStart / g.cols) * (g.rowH + GAP_Y)
    if (top < el.scrollTop || top + g.rowH > el.scrollTop + el.clientHeight) el.scrollTo({ top: Math.max(0, top - PAD) })
  }, [activeId, activeStart, ready])

  const pump = useCallback(async (): Promise<void> => {
    while (alive.current) {
      // следующая видимая страница без миниатюры (при прокрутке список меняется на лету)
      const next = wanted.current.find((w) => !thumbs.has(w.key) && !inFlight.current.has(w.key) && !errorsRef.current[docKey(w.doc)])
      if (!next || inFlight.current.size >= PARALLEL) return
      inFlight.current.add(next.key)
      try {
        await renderThumb(next.doc, next.page, THUMB_W * Math.min(2, window.devicePixelRatio || 1))
        trimThumbs(new Set(wanted.current.map((w) => w.key)))
      } catch (e) {
        if (!alive.current) return
        const key = docKey(next.doc)
        const times = (reopened.current.get(key) ?? 0) + 1
        reopened.current.set(key, times)
        // Файл пересохранили или документ закрыт — открываем заново; остальное показываем пользователю.
        if (!(e instanceof ClosedError) || times > MAX_REOPEN) {
          errorsRef.current = { ...errorsRef.current, [key]: (e as Error).message }
          setErrors((x) => ({ ...x, [key]: (e as Error).message }))
        } else void learn(next.doc)
      } finally {
        inFlight.current.delete(next.key)
      }
      redraw()
    }
  }, [learn, redraw])

  const visible = useMemo(() => {
    const out: { n: number; ref: PageRef; key: string; doc: PreviewDoc }[] = []
    for (let n = fromPage; n <= toPage; n++) {
      const ref = locate(starts, n)
      const doc = docs[ref.index]
      if (doc) out.push({ n, ref, doc, key: `${docKey(doc)}#${ref.page}` })
    }
    return out
  }, [fromPage, toPage, starts, docs])

  useEffect(() => {
    wanted.current = visible.map((v) => ({ key: v.key, doc: v.doc, page: v.ref.page }))
    for (let i = 0; i < PARALLEL; i++) void pump()
  }, [visible, factsVersion, errors, pump])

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
      {grouped && failed.length > 0 && (
        <div className="thumbs-errors" role="alert">
          <Icon.Alert />
          <span>
            {failed.slice(0, 3).map((d) => (
              <span key={d.id}>
                <b>{d.name}</b>: {errors[docKey(d)]}
              </span>
            ))}
            {failed.length > 3 && <span>и ещё {failed.length - 3}</span>}
          </span>
          <button className="btn sm" onClick={retry}>
            Повторить
          </button>
        </div>
      )}
      {error ? (
        <div className="empty">
          <Icon.Alert width={40} height={40} />
          <p>Не удалось открыть: {error}</p>
          <button className="btn sm" onClick={retry}>
            Повторить
          </button>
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
                  label={grouped ? `Файл ${doc.no ?? ref.index + 1}, стр. ${ref.page}` : String(n)}
                  title={grouped ? `${doc.name} — страница ${ref.page}` : `Страница ${n}`}
                  aspect={aspect!}
                  url={thumbs.get(key) ?? (errors[docKey(doc)] ? '' : undefined)}
                  on={selected ? selected.has(n) : !!marked?.(n)}
                  selectable={!!selected}
                  active={grouped && doc.id === activeId}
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
