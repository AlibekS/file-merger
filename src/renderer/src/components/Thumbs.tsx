// Сетка миниатюр страниц (pdf.js). Файл читается частями через Range-запросы,
// поэтому даже гигабайтный документ открывается мгновенно. Сетка виртуализирована:
// в DOM — только видимые ряды, миниатюры рисуются для видимых страниц, а готовые
// изображения хранятся в ограниченном кэше (дальние освобождаются) — документ
// на десятки тысяч страниц не съедает память.

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { Icon } from '../icons'
import { RangeTransport } from '../pdf-range'
import type { Item } from '../useFiles'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

type Doc = pdfjs.PDFDocumentProxy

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

export function Thumbs({
  item,
  selected,
  onChange
}: {
  item: Item
  selected: Set<number>
  onChange: (pages: Set<number>) => void
}) {
  const [doc, setDoc] = useState<Doc | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [aspect, setAspect] = useState(1.414)
  // Готовые миниатюры: Map в ref (без копирования объекта на каждую), перерисовка — по счётчику.
  const cache = useRef(new Map<number, string>())
  const [, setVersion] = useState(0)
  // Занятость отслеживается для конкретного документа: при смене файла старый
  // цикл отрисовки может «зависнуть» на уничтоженном документе.
  const busy = useRef<Doc | null>(null)
  const docRef = useRef<Doc | null>(null)
  docRef.current = doc
  /** Страницы, которые сейчас видны (с запасом) — только их и рисуем. */
  const wanted = useRef<{ from: number; to: number }>({ from: 1, to: 0 })
  const lastClicked = useRef<number | null>(null)
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const scroller = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ width: 600, height: 500, top: 0 })

  const releaseAll = (): void => {
    for (const u of cache.current.values()) URL.revokeObjectURL(u)
    cache.current.clear()
  }

  useEffect(() => {
    let cancelled = false
    setDoc(null)
    setError(null)
    releaseAll()
    // Shift+клик не должен продолжать диапазон от страницы предыдущего документа.
    lastClicked.current = null
    setVersion((v) => v + 1)
    const fail = (message: string): void => {
      if (!cancelled) setError(`Не удалось открыть: ${message}`)
    }
    const task = pdfjs.getDocument({
      range: new RangeTransport(window.pdf.fileUrl(item.path), item.size, (m) => {
        fail(m)
        void task.destroy()
      }),
      password: item.password,
      disableAutoFetch: true,
      disableStream: true,
      rangeChunkSize: 512 * 1024
    })
    task.onPassword = () => {
      if (!cancelled) setError('Требуется пароль — введите его в списке файлов')
      void task.destroy()
    }
    task.promise.then(
      async (d) => {
        if (cancelled) return
        const p1 = await d.getPage(1)
        const vp = p1.getViewport({ scale: 1 })
        setAspect(vp.height / vp.width)
        setDoc(d)
      },
      (e: Error) => fail(e.message)
    )
    return () => {
      cancelled = true
      void task.destroy()
      // смена файла или размонтирование — освобождаем все созданные миниатюры
      releaseAll()
    }
  }, [item.path, item.size, item.password])

  const pages = item.info?.pages ?? doc?.numPages ?? 0

  // ── геометрия сетки ──
  const inner = Math.max(COL_MIN, viewport.width - PAD * 2)
  const cols = Math.max(1, Math.floor((inner + GAP_X) / (COL_MIN + GAP_X)))
  const colW = (inner - GAP_X * (cols - 1)) / cols
  const rowH = colW * aspect + LABEL_H
  const rows = Math.ceil(pages / cols)
  const firstRow = Math.max(0, Math.floor((viewport.top - PAD) / (rowH + GAP_Y)) - OVERSCAN_ROWS)
  const lastRow = Math.min(rows - 1, Math.ceil((viewport.top + viewport.height - PAD) / (rowH + GAP_Y)) + OVERSCAN_ROWS)
  const fromPage = firstRow * cols + 1
  const toPage = Math.min(pages, (lastRow + 1) * cols)

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const sync = (): void => setViewport({ width: el.clientWidth, height: el.clientHeight, top: el.scrollTop })
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    sync()
    return () => ro.disconnect()
  }, [doc, error])

  /** Освобождает миниатюры, далёкие от видимой области, если кэш переполнен. */
  const trim = useCallback(() => {
    const c = cache.current
    if (c.size <= CACHE_LIMIT) return
    const { from, to } = wanted.current
    const mid = (from + to) / 2
    const far = [...c.keys()].filter((n) => n < from || n > to).sort((a, b) => Math.abs(b - mid) - Math.abs(a - mid))
    for (const n of far.slice(0, c.size - CACHE_LIMIT)) {
      URL.revokeObjectURL(c.get(n)!)
      c.delete(n)
    }
  }, [])

  const pump = useCallback(
    async (d: Doc) => {
      if (busy.current === d) return
      busy.current = d
      try {
        while (docRef.current === d) {
          // следующая видимая страница без миниатюры (при прокрутке список меняется на лету)
          const { from, to } = wanted.current
          let n = 0
          for (let p = from; p <= to; p++) {
            if (!cache.current.has(p)) {
              n = p
              break
            }
          }
          if (!n) break
          try {
            const page = await d.getPage(n)
            const base = page.getViewport({ scale: 1 })
            const scale = (THUMB_W * Math.min(2, window.devicePixelRatio || 1)) / base.width
            const vp = page.getViewport({ scale })
            const canvas = document.createElement('canvas')
            canvas.width = Math.ceil(vp.width)
            canvas.height = Math.ceil(vp.height)
            const ctx = canvas.getContext('2d')!
            ctx.fillStyle = '#fff'
            ctx.fillRect(0, 0, canvas.width, canvas.height)
            await page.render({ canvasContext: ctx, viewport: vp }).promise
            page.cleanup()
            const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.82))
            if (docRef.current !== d) break
            // пустая строка — «не удалось»: не пытаемся снова, показываем заглушку
            cache.current.set(n, blob ? URL.createObjectURL(blob) : '')
          } catch (e) {
            if (docRef.current !== d) break
            console.warn('thumbnail', n, e)
            cache.current.set(n, '')
          }
          trim()
          setVersion((v) => v + 1)
        }
      } finally {
        if (busy.current === d) busy.current = null
      }
    },
    [trim]
  )

  useEffect(() => {
    wanted.current = { from: fromPage, to: toPage }
    if (doc) void pump(doc)
  }, [doc, fromPage, toPage, pump])

  const toggle = useCallback((n: number, shift: boolean) => {
    const selected = selectedRef.current
    const next = new Set(selected)
    if (shift && lastClicked.current !== null) {
      const [a, b] = [Math.min(lastClicked.current, n), Math.max(lastClicked.current, n)]
      const on = !selected.has(n)
      for (let p = a; p <= b; p++) on ? next.add(p) : next.delete(p)
    } else if (next.has(n)) next.delete(n)
    else next.add(n)
    lastClicked.current = n
    onChangeRef.current(next)
  }, [])

  const visible: number[] = []
  for (let n = fromPage; n <= toPage; n++) visible.push(n)

  return (
    <div className="thumbs-wrap">
      <div className="thumbs-tools">
        <span className="name">{item.name}</span>
        <span style={{ color: 'var(--text-2)' }}>
          Выбрано: {selected.size} из {pages}
        </span>
        <button className="btn sm" onClick={() => onChange(new Set(Array.from({ length: pages }, (_, i) => i + 1)))}>
          Все
        </button>
        <button className="btn sm" onClick={() => onChange(new Set(Array.from({ length: pages }, (_, i) => i + 1).filter((p) => p % 2 === 1)))}>
          Нечётные
        </button>
        <button className="btn sm" onClick={() => onChange(new Set(Array.from({ length: pages }, (_, i) => i + 1).filter((p) => p % 2 === 0)))}>
          Чётные
        </button>
        <button className="btn sm ghost" onClick={() => onChange(new Set())}>
          Сбросить
        </button>
      </div>
      {error ? (
        <div className="empty">
          <Icon.Lock width={40} height={40} />
          <p>{error}</p>
        </div>
      ) : !doc ? (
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
            {visible.map((n) => {
              const row = Math.floor((n - 1) / cols)
              const col = (n - 1) % cols
              return (
                <Thumb
                  key={n}
                  n={n}
                  aspect={aspect}
                  url={cache.current.get(n)}
                  on={selected.has(n)}
                  onToggle={toggle}
                  style={{ left: PAD + col * (colW + GAP_X), top: PAD + row * (rowH + GAP_Y), width: colW }}
                />
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

const Thumb = memo(function Thumb({
  n,
  aspect,
  url,
  on,
  onToggle,
  style
}: {
  n: number
  aspect: number
  /** undefined — ещё рисуется, '' — не удалось нарисовать. */
  url?: string
  on: boolean
  onToggle: (n: number, shift: boolean) => void
  style: { left: number; top: number; width: number }
}) {
  return (
    <button className="thumb" style={style} aria-pressed={on} onClick={(e) => onToggle(n, e.shiftKey)} title={`Страница ${n}`}>
      <div className="paper" style={{ aspectRatio: `1 / ${aspect}` }}>
        {url ? (
          <img src={url} alt="" draggable={false} />
        ) : (
          <div className="ph">{url === undefined && <span className="spinner" />}</div>
        )}
        <span className="tick">
          <Icon.Check />
        </span>
      </div>
      {n}
    </button>
  )
}, (a, b) => a.n === b.n && a.aspect === b.aspect && a.url === b.url && a.on === b.on && a.onToggle === b.onToggle && a.style.left === b.style.left && a.style.top === b.style.top && a.style.width === b.style.width)
