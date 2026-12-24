// Просмотр страницы крупно: листание стрелками, масштаб, в режиме выбора — отметка страницы.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../icons'
import { ClosedError, docKey, withDoc, type PreviewDoc } from '../pdf-docs'

const ZOOMS = [1, 1.5, 2, 3, 4]
/** Предел стороны холста: крупнее Chromium может не выделить память. */
const MAX_SIDE = 8000

interface Props {
  total: number
  n: number
  resolve: (n: number) => { doc: PreviewDoc; page: number }
  onNavigate: (n: number) => void
  onClose: () => void
  selected?: boolean
  onToggle?: () => void
}

export function Lightbox({ total, n, resolve, onNavigate, onClose, selected, onToggle }: Props) {
  const { doc, page } = resolve(n)
  const root = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [zoom, setZoom] = useState(0)
  const [area, setArea] = useState({ w: 0, h: 0 })
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // Фокус — в окно просмотра, после закрытия — обратно на миниатюру.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    root.current?.focus()
    return () => before?.focus?.()
  }, [])

  useLayoutEffect(() => {
    const el = root.current!
    const sync = (): void => setArea({ w: el.clientWidth, h: el.clientHeight })
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    sync()
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    if (!area.w) return
    let cancelled = false
    let stop: (() => void) | undefined
    setBusy(true)
    setError(null)
    const draw = (): Promise<void> =>
      withDoc(doc, async (pdf) => {
        const p = await pdf.getPage(page)
        if (cancelled) return
        const base = p.getViewport({ scale: 1 })
        // «По размеру окна»: лист целиком, с полями под панель и кнопки листания.
        const fit = Math.min((area.w - 160) / base.width, (area.h - 96) / base.height)
        const css = Math.max(0.05, fit * ZOOMS[zoom])
        const ratio = Math.min(window.devicePixelRatio || 1, MAX_SIDE / (Math.max(base.width, base.height) * css))
        const vp = p.getViewport({ scale: css * ratio })
        // Рисуем в стороне и переносим готовое: при листании не мелькает пустой лист.
        const off = document.createElement('canvas')
        off.width = Math.ceil(vp.width)
        off.height = Math.ceil(vp.height)
        const ctx = off.getContext('2d')!
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, off.width, off.height)
        const task = p.render({ canvasContext: ctx, viewport: vp })
        stop = () => task.cancel()
        await task.promise
        const c = canvas.current
        if (cancelled || !c) return
        c.width = off.width
        c.height = off.height
        c.style.width = `${base.width * css}px`
        c.style.height = `${base.height * css}px`
        c.getContext('2d')!.drawImage(off, 0, 0)
        c.dataset.page = String(n)
      })
    void (async () => {
      try {
        // файл пересохранили, пока он был открыт, — читаем новую версию
        await draw().catch((e) => {
          if (e instanceof ClosedError && !cancelled) return draw()
          throw e
        })
      } catch (e) {
        if (!cancelled) setError((e as Error).message)
      }
      if (!cancelled) setBusy(false)
    })()
    return () => {
      cancelled = true
      stop?.()
    }
  }, [docKey(doc), page, zoom, area.w, area.h])

  // Новая страница — с начала листа.
  useEffect(() => {
    stage.current?.scrollTo({ top: 0, left: 0 })
  }, [n])

  const go = (d: number): void => {
    const next = n + d
    if (next >= 1 && next <= total) onNavigate(next)
  }
  const scale = (d: number): void => setZoom((z) => Math.min(ZOOMS.length - 1, Math.max(0, z + d)))

  const onKey = (e: React.KeyboardEvent): void => {
    if (e.key === 'Tab') {
      // фокус не уходит под окно просмотра
      const items = [...root.current!.querySelectorAll<HTMLElement>('button:not(:disabled)')]
      const i = items.indexOf(document.activeElement as HTMLElement)
      e.preventDefault()
      items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length]?.focus()
      return
    }
    if (e.key === 'Escape') onClose()
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') go(-1)
    else if (e.key === 'ArrowRight' || e.key === 'PageDown') go(1)
    else if (e.key === 'Home') onNavigate(1)
    else if (e.key === 'End') onNavigate(total)
    else if (e.key === '+' || e.key === '=') scale(1)
    else if (e.key === '-') scale(-1)
    else return
    e.preventDefault()
  }

  return createPortal(
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={`${doc.name}, страница ${page}`} tabIndex={-1} ref={root} onKeyDown={onKey}>
      <div className="lightbox-bar">
        <span className="name" title={doc.path}>
          {doc.name}
        </span>
        <span className="pos">
          {n.toLocaleString('ru-RU')} из {total.toLocaleString('ru-RU')}
        </span>
        {onToggle && (
          <button className={`btn sm ${selected ? 'primary' : ''}`} aria-pressed={!!selected} onClick={onToggle}>
            <Icon.Check /> {selected ? 'Выбрана' : 'Выбрать'}
          </button>
        )}
        <button className="icon-btn" onClick={() => scale(-1)} disabled={zoom === 0} title="Уменьшить (−)">
          <Icon.Minus />
        </button>
        <span className="zoom">{zoom === 0 ? 'Лист' : `${ZOOMS[zoom] * 100}%`}</span>
        <button className="icon-btn" onClick={() => scale(1)} disabled={zoom === ZOOMS.length - 1} title="Увеличить (+)">
          <Icon.Plus />
        </button>
        <button className="icon-btn" onClick={onClose} title="Закрыть (Esc)">
          <Icon.X />
        </button>
      </div>
      <div className="lightbox-stage" ref={stage} onClick={(e) => e.target === e.currentTarget && onClose()}>
        {error ? <p className="lightbox-error">Не удалось показать страницу: {error}</p> : <canvas ref={canvas} />}
      </div>
      {busy && <span className="spinner lightbox-busy" />}
      <button className="lightbox-nav prev" onClick={() => go(-1)} disabled={n <= 1} title="Предыдущая страница (←)">
        <Icon.Back />
      </button>
      <button className="lightbox-nav next" onClick={() => go(1)} disabled={n >= total} title="Следующая страница (→)">
        <Icon.Back />
      </button>
    </div>,
    document.body
  )
}
