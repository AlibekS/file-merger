// Состояние списка файлов инструмента: добавление, анализ, пароли, порядок, прогресс.

import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react'
import type { CompressPreset, FileEntry, FileInfo, FileKind, FileProgress, FileStatus } from '../../shared/types'

export interface Item extends FileEntry {
  info?: FileInfo
  status: FileStatus
  password?: string
  message?: string
  fraction?: number
  outputSize?: number
  outputPath?: string
  outputCount?: number
  /** Коэффициенты «после/до» по пробному сжатию (null — пробное сжатие невозможно). */
  ratios?: Record<CompressPreset, number> | null
}

interface State {
  order: string[]
  items: Record<string, Item>
}

type Action =
  | { type: 'add'; entries: FileEntry[] }
  | { type: 'remove'; id: string }
  | { type: 'clear' }
  | { type: 'move'; from: number; to: number }
  | { type: 'setOrder'; order: string[] }
  | { type: 'info'; infos: FileInfo[] }
  | { type: 'progress'; list: FileProgress[] }
  | { type: 'patch'; id: string; patch: Partial<Item> }
  | { type: 'cancelQueued' }
  | { type: 'ratios'; list: { id: string; ratios: Record<CompressPreset, number> | null }[] }
  | { type: 'resetForRun'; ids: string[] }

/**
 * Ключ пути для поиска дубликатов: в Windows регистр не значим («Report.pdf» и «report.pdf» — один файл).
 * Пути приходят из main-процесса уже абсолютными.
 */
export function pathKey(p: string): string {
  return window.pdf.platform === 'win32' ? p.replace(/\//g, '\\').toLowerCase() : p
}

function statusFromInfo(info: FileInfo): FileStatus {
  if (info.error) return 'error'
  if (info.needsPassword && !info.passwordOk) return 'locked'
  return 'ready'
}

function reducer(state: State, a: Action): State {
  switch (a.type) {
    case 'add': {
      const known = new Set(state.order.map((id) => pathKey(state.items[id].path)))
      const items = { ...state.items }
      const order = [...state.order]
      for (const e of a.entries) {
        const key = pathKey(e.path)
        if (known.has(key)) continue
        known.add(key)
        items[e.id] = { ...e, status: 'pending' }
        order.push(e.id)
      }
      return { order, items }
    }
    case 'remove': {
      const items = { ...state.items }
      delete items[a.id]
      return { order: state.order.filter((id) => id !== a.id), items }
    }
    case 'clear':
      return { order: [], items: {} }
    case 'move': {
      const order = [...state.order]
      const [x] = order.splice(a.from, 1)
      order.splice(a.to, 0, x)
      return { ...state, order }
    }
    case 'ratios': {
      const items = { ...state.items }
      for (const r of a.list) if (items[r.id]) items[r.id] = { ...items[r.id], ratios: r.ratios }
      return { ...state, items }
    }
    case 'setOrder':
      return { ...state, order: a.order }
    case 'info': {
      let items: Record<string, Item> | null = null
      for (const info of a.infos) {
        const it = state.items[info.id]
        if (!it) continue
        items ??= { ...state.items }
        const status = statusFromInfo(info)
        items[info.id] = {
          ...it,
          info,
          status,
          message:
            info.error ??
            (info.passwordOk === false ? 'Неверный пароль' : info.needsPassword && !info.passwordOk ? 'Защищён паролем' : undefined)
        }
      }
      return items ? { ...state, items } : state
    }
    case 'progress': {
      let items: Record<string, Item> | null = null
      for (const p of a.list) {
        const it = state.items[p.fileId]
        if (!it) continue
        items ??= { ...state.items }
        items[p.fileId] = {
          ...it,
          status: p.status,
          fraction: p.fraction ?? it.fraction,
          outputSize: p.outputSize ?? it.outputSize,
          outputPath: p.outputPath ?? it.outputPath,
          outputCount: p.outputCount ?? it.outputCount,
          message: p.message
        }
      }
      return items ? { ...state, items } : state
    }
    case 'patch': {
      const it = state.items[a.id]
      if (!it) return state
      return { ...state, items: { ...state.items, [a.id]: { ...it, ...a.patch } } }
    }
    case 'cancelQueued': {
      const items = { ...state.items }
      for (const id of state.order) {
        if (items[id].status === 'queued' || items[id].status === 'processing')
          items[id] = { ...items[id], status: 'cancelled', message: 'Отменено' }
      }
      return { ...state, items }
    }
    case 'resetForRun': {
      const items = { ...state.items }
      for (const id of a.ids)
        items[id] = {
          ...items[id],
          status: 'queued',
          fraction: 0,
          message: undefined,
          outputPath: undefined,
          outputSize: undefined,
          outputCount: undefined
        }
      return { ...state, items }
    }
  }
}

let scopeSeq = 0

export function useFiles(kind: FileKind = 'pdf') {
  const [state, dispatch] = useReducer(reducer, { order: [], items: {} })
  const stateRef = useRef(state)
  stateRef.current = state
  // Владелец фоновых задач (анализ, пробное сжатие) в main-процессе: при очистке списка, удалении
  // файла и уходе с экрана они отменяются.
  const scopeRef = useRef<string>('')
  if (!scopeRef.current) scopeRef.current = `scope-${Date.now().toString(36)}-${(scopeSeq++).toString(36)}`
  const scope = scopeRef.current

  useEffect(() => {
    const offInfo = window.pdf.onInfo((infos) => dispatch({ type: 'info', infos }))
    const offProg = window.pdf.onFileProgress((list) => dispatch({ type: 'progress', list }))
    const offRatios = window.pdf.onRatios((list) => dispatch({ type: 'ratios', list }))
    return () => {
      offRatios()
      offInfo()
      offProg()
      void window.pdf.forget(scope)
    }
  }, [scope])

  const addPaths = useCallback(
    async (paths: string[]) => {
      if (!paths.length) return 0
      const entries = await window.pdf.resolvePaths(paths, kind)
      const known = new Set(stateRef.current.order.map((id) => pathKey(stateRef.current.items[id].path)))
      const fresh = entries.filter((e) => !known.has(pathKey(e.path)))
      dispatch({ type: 'add', entries: fresh })
      if (fresh.length) void window.pdf.inspect(fresh.map((e) => ({ id: e.id, path: e.path })), scope)
      return fresh.length
    },
    [kind, scope]
  )

  const setPassword = useCallback(
    (id: string, password: string) => {
      const it = stateRef.current.items[id]
      if (!it) return
      dispatch({ type: 'patch', id, patch: { password, status: 'pending', message: 'Проверка пароля…' } })
      void window.pdf.inspect([{ id, path: it.path, password }], scope)
    },
    [scope]
  )

  const list = useMemo(() => state.order.map((id) => state.items[id]), [state])

  return {
    list,
    items: state.items,
    order: state.order,
    addPaths,
    setPassword,
    scope,
    remove: useCallback(
      (id: string) => {
        dispatch({ type: 'remove', id })
        void window.pdf.forget(scope, [id])
      },
      [scope]
    ),
    clear: useCallback(() => {
      dispatch({ type: 'clear' })
      void window.pdf.forget(scope)
    }, [scope]),
    move: useCallback((from: number, to: number) => dispatch({ type: 'move', from, to }), []),
    setOrder: useCallback((order: string[]) => dispatch({ type: 'setOrder', order }), []),
    skip: useCallback(
      (id: string) => dispatch({ type: 'patch', id, patch: { status: 'skipped', message: 'Пропущен' } }),
      []
    ),
    cancelQueued: useCallback(() => dispatch({ type: 'cancelQueued' }), []),
    resetForRun: useCallback((ids: string[]) => dispatch({ type: 'resetForRun', ids }), [])
  }
}

export type FilesApi = ReturnType<typeof useFiles>

/** Файл можно отправлять в обработку. */
export function isRunnable(it: Item): boolean {
  return ['ready', 'done', 'optimal', 'cancelled', 'queued'].includes(it.status) || (it.status === 'error' && !it.info?.error)
}
