import { useEffect, useState } from 'react'
import { formatBytes } from '../../../shared/estimate'
import type { UpdateInfo, UpdateState } from '../../../shared/types'

/** Состояние обновления приложения: одна подписка на всё приложение. */
export function useUpdate(): UpdateInfo | null {
  const [info, setInfo] = useState<UpdateInfo | null>(null)
  useEffect(() => {
    let alive = true
    const off = window.pdf.onUpdateState((status) => setInfo((prev) => (prev ? { ...prev, status } : prev)))
    void window.pdf.updateInfo().then((i) => alive && setInfo(i))
    return () => {
      alive = false
      off()
    }
  }, [])
  return info
}

function versionLabel(v: string): string {
  return `v${v}`
}

/**
 * Что именно пользователь скрыл. Сравнивать сами объекты состояния нельзя: во время загрузки каждое
 * событие прогресса приходит новым объектом, и скрытая плашка тут же появлялась бы снова.
 */
function noticeKey(s: UpdateState): string {
  switch (s.state) {
    case 'available':
    case 'downloading':
    case 'downloaded':
    case 'installing':
      return `${s.state}:${s.version}`
    case 'error':
      return `error:${s.during}:${s.version ?? ''}:${s.message}`
    default:
      return s.state
  }
}

/**
 * Плашка в углу окна: найдена новая версия, идёт загрузка, обновление готово к установке.
 * «Позже» скрывает её до следующего события (повторная проверка, конец загрузки).
 */
export function UpdateNotice({ info }: { info: UpdateInfo | null }) {
  const status = info?.status
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => setBusy(false), [status?.state])
  // Новая проверка (по кнопке или плановая) снова показывает найденную версию.
  useEffect(() => {
    if (status?.state === 'checking') setDismissed(null)
  }, [status?.state])

  if (!info || !status || info.mode === 'none' || noticeKey(status) === dismissed) return null
  const later = () => setDismissed(noticeKey(status))
  const install = async () => {
    setBusy((await window.pdf.installUpdate()) === 'busy')
  }

  let title: string
  let text: React.ReactNode = null
  let actions: React.ReactNode
  let progress: number | null = null

  switch (status.state) {
    case 'available':
      title = `Доступна новая версия ${versionLabel(status.version)}`
      if (info.mode === 'install') {
        text = `У вас ${versionLabel(info.current)}. Обновление скачается в фоне и не помешает работе.`
        actions = (
          <button className="btn primary sm" onClick={() => void window.pdf.downloadUpdate()}>
            Обновить
          </button>
        )
      } else {
        text = 'Portable-версия не обновляется сама: скачайте новую со страницы загрузки.'
        actions = (
          <button className="btn primary sm" onClick={() => void window.pdf.openReleasePage()}>
            Скачать
          </button>
        )
      }
      break
    case 'downloading':
      title = `Загрузка ${versionLabel(status.version)}…`
      progress = status.percent
      text = status.total
        ? `${Math.floor(status.percent)}% · ${formatBytes(status.transferred)} из ${formatBytes(status.total)}`
        : 'Подключаемся…'
      actions = null
      break
    case 'downloaded':
      title = `Обновление ${versionLabel(status.version)} готово`
      text = busy
        ? 'Сейчас идёт обработка файлов — дождитесь её окончания и нажмите ещё раз.'
        : 'Программа перезапустится уже в новой версии. Если не сейчас — обновление установится при выходе.'
      actions = (
        <button className="btn primary sm" onClick={() => void install()}>
          Перезапустить
        </button>
      )
      break
    case 'installing':
      title = 'Устанавливаем обновление…'
      text = 'Программа закроется и откроется снова через несколько секунд.'
      progress = 100
      actions = null
      break
    case 'error':
      // Неудачная фоновая проверка не мешает работе — о ней сообщаем только на главном экране.
      if (status.during === 'check' && !status.manual) return null
      title = status.during === 'check' ? 'Не удалось проверить обновления' : 'Не удалось обновиться'
      text = status.message
      actions =
        status.during === 'check' ? (
          <button className="btn sm" onClick={() => void window.pdf.checkForUpdates(true)}>
            Повторить
          </button>
        ) : status.during === 'download' ? (
          <button className="btn sm" onClick={() => void window.pdf.downloadUpdate()}>
            Повторить
          </button>
        ) : (
          <button className="btn sm" onClick={() => void install()}>
            Повторить
          </button>
        )
      break
    default:
      return null
  }

  const closable = status.state !== 'installing'
  return (
    <div className="update-card surface" role="status" aria-live="polite" data-state={status.state}>
      <div className="update-title">{title}</div>
      {progress !== null && (
        <div className={`track-lg ${status.state === 'installing' ? 'done' : ''}`}>
          <i style={{ width: `${progress}%` }} />
        </div>
      )}
      {text && <div className="update-text">{text}</div>}
      {(actions || closable) && (
        <div className="update-actions">
          {actions}
          {closable && (
            <button className="btn ghost sm" onClick={later}>
              {status.state === 'downloading' ? 'Скрыть' : status.state === 'error' ? 'Закрыть' : 'Позже'}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** Строка на главном экране: версия и кнопка «Проверить обновления». */
export function VersionLine({ info }: { info: UpdateInfo | null }) {
  const [busy, setBusy] = useState(false)
  const state = info?.status.state
  useEffect(() => setBusy(false), [state])
  if (!info) return null
  const { status, mode } = info
  let note: React.ReactNode = null
  let action: React.ReactNode = (
    <button className="link-btn" onClick={() => void window.pdf.checkForUpdates(true)}>
      Проверить обновления
    </button>
  )
  switch (status.state) {
    case 'checking':
      note = 'Проверяем…'
      action = null
      break
    case 'latest':
      note = 'У вас последняя версия'
      break
    case 'available':
      note = `Доступна ${versionLabel(status.version)}`
      action =
        mode === 'install' ? (
          <button className="link-btn" onClick={() => void window.pdf.downloadUpdate()}>
            Обновить
          </button>
        ) : (
          <button className="link-btn" onClick={() => void window.pdf.openReleasePage()}>
            Скачать
          </button>
        )
      break
    case 'downloading':
      note = `Загрузка ${versionLabel(status.version)}: ${Math.floor(status.percent)}%`
      action = null
      break
    case 'downloaded':
      note = busy ? 'Дождитесь окончания обработки файлов' : `${versionLabel(status.version)} загружена`
      action = (
        <button className="link-btn" onClick={async () => setBusy((await window.pdf.installUpdate()) === 'busy')}>
          Перезапустить и обновить
        </button>
      )
      break
    case 'installing':
      note = 'Устанавливаем обновление…'
      action = null
      break
    case 'error':
      note = <span className="err">{status.message}</span>
      break
  }
  if (mode === 'none') {
    note = null
    action = null
  }
  return (
    <div className="version-line">
      <span>PDF Studio {versionLabel(info.current)}</span>
      {note && <span className="note">{note}</span>}
      {action}
    </div>
  )
}
