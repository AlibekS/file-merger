// Предпросмотр под списком файлов: страницы выбранного файла (или всех файлов подряд при объединении).

import { useEffect, useState, type ReactNode } from 'react'
import { Icon } from '../icons'
import { usePersistent } from '../persist'
import type { PreviewDoc } from '../pdf-docs'
import type { FilesApi, Item } from '../useFiles'
import type { PreviewSource } from '../../../shared/types'
import { isWordFile } from '../../../shared/formats'
import { Thumbs } from './Thumbs'
import { plural } from './common'

/** Файл проанализирован и может быть открыт (не повреждён, пароль известен). */
export function isPreviewable(it: Item): boolean {
  return it.status !== 'pending' && !!it.info && !it.info.error && !(it.info.needsPassword && !it.info.passwordOk) && it.status !== 'locked'
}

export function toPreviewDoc(it: Item): PreviewDoc {
  return { id: it.id, name: it.name, path: it.path, size: it.size, password: it.password, pages: it.info?.pages }
}

/** Показан ли предпросмотр (общая настройка всех экранов). */
export function usePreviewOpen(): [boolean, (v: boolean) => void] {
  return usePersistent<boolean>('preview.open', true)
}

export function PreviewToggle({ open, onChange }: { open: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      className={`btn sm ghost preview-toggle ${open ? 'on' : ''}`}
      aria-pressed={open}
      onClick={() => onChange(!open)}
      title={open ? 'Скрыть предпросмотр страниц' : 'Показать предпросмотр страниц'}
    >
      <Icon.Eye /> Предпросмотр
    </button>
  )
}

/** Файл, выбранный в списке; пока не выбран или удалён — первый, который можно показать. */
export function useActiveItem(files: FilesApi): { active: Item | undefined; activeId: string | null; setActiveId: (id: string) => void } {
  const [chosen, setActiveId] = useState<string | null>(null)
  const active = (chosen && files.items[chosen]) || files.list.find(isPreviewable)
  return { active, activeId: active?.id ?? null, setActiveId }
}

type Prepared = { path: string; state: 'loading' } | { path: string; state: 'error'; message: string } | { path: string; state: 'ready'; source: PreviewSource }

/** Документ Word и результат задания готовит main-процесс (Word → временный PDF). */
function usePrepared(path: string | null): Prepared | null {
  const [res, setRes] = useState<Prepared | null>(null)
  useEffect(() => {
    if (!path) return
    let stale = false
    setRes({ path, state: 'loading' })
    window.pdf.preview(path).then(
      (r) => {
        if (stale || 'cancelled' in r) return
        setRes('error' in r ? { path, state: 'error', message: r.error } : { path, state: 'ready', source: r })
      },
      (e: Error) => !stale && setRes({ path, state: 'error', message: e.message })
    )
    return () => {
      stale = true
    }
  }, [path])
  if (!path) return null
  return res?.path === path ? res : { path, state: 'loading' }
}

export function PreviewPane({
  item,
  marked,
  resultLabel
}: {
  item: Item | undefined
  marked?: (n: number) => boolean
  /** Подпись переключателя на результат обработки (сжатый файл, готовый PDF или DOCX). Без неё показывается только исходник. */
  resultLabel?: string
}) {
  const [view, setView] = useState<'source' | 'result' | null>(null)
  const result = resultLabel && item && (item.status === 'done' || item.status === 'optimal') ? item.outputPath : undefined
  // Готовый результат показываем сразу: его и хотят проверить после обработки.
  const showResult = !!result && view !== 'source'
  const usable = !!item && isPreviewable(item)
  const prepared = usePrepared(!usable ? null : showResult ? result! : isWordFile(item!.name) ? item!.path : null)

  let body: ReactNode
  let doc: PreviewDoc | null = null
  if (!item || !usable) {
    body = (
      <div className="empty">
        <p>
          {item?.status === 'pending'
            ? 'Анализ файла…'
            : item && (item.status === 'locked' || item.info?.needsPassword)
              ? 'Введите пароль в строке файла, чтобы увидеть страницы'
              : item?.info?.error
                ? `Страницы не показать: ${item.info.error}`
                : 'Выберите файл в списке, чтобы увидеть его страницы'}
        </p>
      </div>
    )
  } else if (!prepared) {
    doc = toPreviewDoc(item)
  } else if (prepared.state === 'loading') {
    body = (
      <div className="empty">
        <span className="spinner" />
        <p>Готовим предпросмотр…</p>
      </div>
    )
  } else if (prepared.state === 'error') {
    body = (
      <div className="empty">
        <Icon.Alert width={36} height={36} />
        <p>{prepared.message}</p>
      </div>
    )
  } else {
    const name = showResult ? prepared.path.split(/[\\/]/).pop()! : item.name
    doc = { id: item.id, name, path: prepared.source.path, size: prepared.source.size, password: item.password }
  }
  const approximate = prepared?.state === 'ready' && prepared.source.approximate

  return (
    <div className="thumbs-wrap">
      <div className="thumbs-tools">
        <span className="name">{doc?.name ?? item?.name ?? 'Предпросмотр'}</span>
        {approximate && <span className="note" title="Показано встроенным просмотром — в Word вёрстка может немного отличаться">Упрощённый вид</span>}
        {result && (
          <div className="seg small" role="group" aria-label="Что показывать">
            <button aria-pressed={!showResult} onClick={() => setView('source')}>
              Исходный
            </button>
            <button aria-pressed={showResult} onClick={() => setView('result')}>
              {resultLabel}
            </button>
          </div>
        )}
      </div>
      {doc ? <Thumbs key={doc.path} docs={[doc]} marked={showResult ? undefined : marked} /> : body}
    </div>
  )
}

/** Предпросмотр объединения: страницы всех файлов в том порядке, в котором они попадут в итоговый PDF. */
export function MergePreview({ items, activeId }: { items: Item[]; activeId: string | null }) {
  const shown = items.filter(isPreviewable)
  const total = shown.reduce((s, f) => s + (f.info?.pages ?? 0), 0)
  const hidden = items.length - shown.length
  return (
    <div className="thumbs-wrap">
      <div className="thumbs-tools">
        <span className="name">Итоговый документ</span>
        <span className="note">
          {total.toLocaleString('ru-RU')} {plural(total, 'страница', 'страницы', 'страниц')}
          {hidden > 0 && ` · без ${hidden} ${plural(hidden, 'файла', 'файлов', 'файлов')}`}
        </span>
      </div>
      {shown.length ? (
        <Thumbs docs={shown.map(toPreviewDoc)} activeId={activeId} />
      ) : (
        <div className="empty">
          <p>{items.some((f) => f.status === 'pending') ? 'Анализ файлов…' : 'Нет файлов, которые можно показать'}</p>
        </div>
      )}
    </div>
  )
}
