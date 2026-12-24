import { app, BrowserWindow, dialog, ipcMain, nativeTheme, powerMonitor, protocol, screen, shell } from 'electron'
import { join, resolve as resolvePath } from 'node:path'
import { release as osRelease } from 'node:os'
import { open, stat, type FileHandle } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { collectFiles, pathKey } from './fsutil'
import { inspect, sampleRatios } from './engine'
import { WORD_PDF_IMPORT_VERSION, cleanupLibreOfficeProfiles, findLibreOffice, findMsWord, inspectDocument, killWordSessions } from './word'
import { EXTENSIONS, isWordFile } from '../shared/formats'
import { hasNativeGlass } from '../shared/platform'
import { findTools } from './tools'
import { startJob, cancelJob, concurrency, hasActiveJobs, isJobOutput, onJobsIdle, abortAllJobs, wasCompressed } from './jobs'
import { cancelPreview, cleanupPreviews, preparePreview, setPreviewBusyCheck } from './preview'
import { run, runPool } from './proc'
import { initUpdater } from './updater'
import type { FileInfo, FileKind, FileStamp, JobRequest, PreviewResult, ToolsInfo } from '../shared/types'

const isMac = process.platform === 'darwin'
const isWin = process.platform === 'win32'

// Схема для чтения выбранных PDF в pdf.js (миниатюры) с поддержкой Range.
protocol.registerSchemesAsPrivileged([
  { scheme: 'pdfstudio', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }
])

/** Пробное сжатие, запущенное прямо сейчас (не привязано к заданиям, отменяется при выходе). */
let sampleAbort = new AbortController()
const activeSamples = new Set<Promise<void>>()
let quitting = false
let readyToQuit = false
/** Сколько ждать остановки фоновой работы и заданий при выходе. */
const QUIT_TIMEOUT_MS = 10_000

/** Только файлы, выбранные пользователем, доступны через протокол (ключи — pathKey). */
const allowedFiles = new Set<string>()

const supportsNativeGlass = (): boolean => hasNativeGlass(process.platform, osRelease())

let win: BrowserWindow | null = null
let glassOn = false
let darkOn = false
let themeSource: 'light' | 'dark' | 'system' = 'system'

function solidBg(dark: boolean): string {
  return dark ? '#0F1115' : '#F5F7FA'
}

// ── Windows 11: когда Acrylic недоступен ──
// Окно с системным материалом прозрачно (#00000000). Если DWM перестаёт рисовать Acrylic — окно
// развёрнуто или вышло за край экрана, включена экономия заряда, в ОС отключены эффекты прозрачности, —
// вместо материала остаётся чёрный фон. В этих состояниях переключаемся на сплошной фон окна
// и встроенную подложку интерфейса.
let glassFallback = false
let transparencyEnabled = true

async function readTransparencySetting(): Promise<void> {
  if (!isWin) return
  const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
  const r = await run(reg, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', '/v', 'EnableTransparency']).catch(() => null)
  const m = r && /EnableTransparency\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(r.stdout)
  transparencyEnabled = m ? parseInt(m[1], 16) !== 0 : true
  updateGlassFallback()
}

function computeGlassFallback(): boolean {
  if (!isWin || !win || win.isDestroyed()) return false
  if (!transparencyEnabled || powerMonitor.isOnBatteryPower()) return true
  if (win.isMaximized() || win.isFullScreen()) return true
  const b = win.getBounds()
  const area = screen.getDisplayMatching(b).workArea
  const slack = 8
  return b.x < area.x - slack || b.y < area.y - slack || b.x + b.width > area.x + area.width + slack || b.y + b.height > area.y + area.height + slack
}

function updateGlassFallback(): void {
  const next = computeGlassFallback()
  if (next === glassFallback) return
  glassFallback = next
  applyAppearance()
  if (win && !win.isDestroyed()) win.webContents.send('app:glass-fallback', glassFallback)
}

function applyAppearance(): void {
  if (!win) return
  nativeTheme.themeSource = themeSource
  const native = glassOn && supportsNativeGlass() && !glassFallback
  if (isMac) {
    win.setVibrancy(native ? 'under-window' : null)
  } else if (isWin && supportsNativeGlass()) {
    win.setBackgroundMaterial(native ? 'acrylic' : 'none')
  }
  win.setBackgroundColor(native ? '#00000000' : solidBg(darkOn))
  if (isWin) {
    try {
      win.setTitleBarOverlay({
        color: native ? '#00000000' : solidBg(darkOn),
        symbolColor: darkOn ? '#F3F4F6' : '#1F2937',
        height: 52
      })
    } catch {
      /* старые версии Windows */
    }
  }
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1220,
    height: 820,
    minWidth: 720,
    minHeight: 560,
    show: false,
    title: 'PDF Studio',
    backgroundColor: solidBg(nativeTheme.shouldUseDarkColors),
    ...(isMac ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 18 } } : {}),
    ...(isWin
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            color: solidBg(nativeTheme.shouldUseDarkColors),
            symbolColor: nativeTheme.shouldUseDarkColors ? '#F3F4F6' : '#1F2937',
            height: 52
          }
        }
      : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  win.setMenuBarVisibility(false)
  win.once('ready-to-show', () => win?.show())
  win.on('closed', () => {
    win = null
    // Скрытые окна встроенных конвертеров тоже считаются окнами: без явного выхода событие
    // window-all-closed не наступит и приложение продолжит работу невидимым.
    if (!isMac) app.quit()
  })
  if (isWin && supportsNativeGlass()) {
    let t: NodeJS.Timeout | undefined
    const later = (): void => {
      clearTimeout(t)
      t = setTimeout(updateGlassFallback, 150)
    }
    win.on('maximize', updateGlassFallback)
    win.on('unmaximize', updateGlassFallback)
    win.on('restore', updateGlassFallback)
    win.on('enter-full-screen', updateGlassFallback)
    win.on('leave-full-screen', updateGlassFallback)
    win.on('moved', later)
    win.on('resized', later)
    win.webContents.on('did-finish-load', () => win?.webContents.send('app:glass-fallback', glassFallback))
  }

  // Перетаскивание файла на окно не должно открывать его как страницу.
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win?.webContents.getURL()) e.preventDefault()
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

const textResponse = (status: number, text: string): Response =>
  new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' } })

function registerProtocol(): void {
  protocol.handle('pdfstudio', async (request) => {
    let path: string
    try {
      path = decodeURIComponent(new URL(request.url).pathname.replace(/^\//, ''))
    } catch {
      return textResponse(400, 'Неверный адрес файла')
    }
    if (!allowedFiles.has(pathKey(path))) return textResponse(403, 'Нет доступа к файлу')
    // Файл открывается до ответа: так ошибка чтения (например, EBUSY — файл заблокирован другой
    // программой в Windows) возвращается статусом, а не обрывом потока посреди ответа.
    let fh: FileHandle
    let size: number
    let etag: string
    try {
      fh = await open(path, 'r')
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return textResponse(404, 'Файл не найден — возможно, он удалён или перемещён')
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return textResponse(423, 'Файл занят другой программой или недоступен')
      return textResponse(500, `Не удалось открыть файл (${code ?? 'ошибка'})`)
    }
    try {
      const st = await fh.stat()
      size = st.size
      etag = `"${st.size}-${Math.round(st.mtimeMs)}"`
    } catch {
      await fh.close().catch(() => undefined)
      return textResponse(500, 'Не удалось прочитать файл')
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/pdf',
      'Accept-Ranges': 'bytes',
      // по ETag читатель замечает, что файл пересохранили между запросами частей
      ETag: etag,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Length, ETag'
    }
    const range = request.headers.get('Range')
    const m = range ? /bytes=(\d*)-(\d*)/.exec(range) : null
    if (m) {
      const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
      const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
      if (start >= size || start > end) {
        await fh.close().catch(() => undefined)
        return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } })
      }
      const stream = Readable.toWeb(fh.createReadStream({ start, end })) as ReadableStream
      return new Response(stream, {
        status: 206,
        headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) }
      })
    }
    const stream = Readable.toWeb(fh.createReadStream()) as ReadableStream
    return new Response(stream, { status: 200, headers: { ...headers, 'Content-Length': String(size) } })
  })
}

function registerIpc(): void {
  ipcMain.handle('app:tools', async (): Promise<ToolsInfo> => {
    const t = findTools()
    const word = await findMsWord()
    return {
      platform: process.platform,
      ghostscript: t.gs,
      qpdf: t.qpdf,
      nativeGlass: supportsNativeGlass(),
      cpus: concurrency(),
      msWord: !!word,
      // версия неизвестна — разрешаем: сам мост к Word ещё раз проверит её перед открытием PDF
      msWordPdf: !!word && (word.major === null || word.major >= WORD_PDF_IMPORT_VERSION),
      libreoffice: findLibreOffice()
    }
  })

  ipcMain.handle('dialog:files', async (_e, kind: FileKind = 'pdf') => {
    const word = kind === 'word'
    const exts = EXTENSIONS[word ? 'word' : 'pdf']
    const r = await dialog.showOpenDialog(win!, {
      title: word ? 'Выберите документы Word' : 'Выберите PDF файлы',
      properties: ['openFile', 'multiSelections'],
      // На Linux фильтр чувствителен к регистру — добавляем и заглавные расширения.
      filters: [{ name: word ? 'Документы Word' : 'PDF', extensions: [...exts, ...exts.map((x) => x.toUpperCase())] }]
    })
    return r.canceled ? [] : r.filePaths
  })

  ipcMain.handle('dialog:folder', async () => {
    const r = await dialog.showOpenDialog(win!, {
      title: 'Куда сохранить',
      properties: ['openDirectory', 'createDirectory']
    })
    return r.canceled ? null : r.filePaths[0]
  })

  ipcMain.handle('files:resolve', async (_e, paths: string[], kind: FileKind = 'pdf') => {
    const entries = await collectFiles(paths.map((p) => resolvePath(p)), kind)
    for (const f of entries) allowedFiles.add(pathKey(f.path))
    return entries
  })

  // Фоновые анализ и пробное сжатие принадлежат «владельцу» — экрану со списком файлов.
  // При очистке списка, удалении файла или уходе с экрана они отменяются (files:forget):
  // иначе gs и qpdf ещё минутами работали бы над уже убранными файлами.
  interface Scope {
    ac: AbortController
    dropped: Set<string>
  }
  const scopes = new Map<string, Scope>()
  const scopeOf = (name = 'default'): Scope => {
    let sc = scopes.get(name)
    if (!sc || sc.ac.signal.aborted) {
      sc = { ac: new AbortController(), dropped: new Set() }
      scopes.set(name, sc)
    }
    return sc
  }

  ipcMain.handle('files:inspect', (e, files: { id: string; path: string; password?: string }[], scope?: string) => {
    const wc = e.sender
    const sc = scopeOf(scope)
    const signal = AbortSignal.any([sc.ac.signal, sampleAbort.signal])
    let batch: FileInfo[] = []
    let timer: NodeJS.Timeout | null = null
    const flush = (): void => {
      timer = null
      if (batch.length && !wc.isDestroyed() && !signal.aborted) wc.send('files:info', batch)
      batch = []
    }
    // Анализ в фоне: ответ IPC приходит сразу, результаты — пачками.
    void runPool(
      files,
      concurrency() * 2,
      async (f) => {
        if (sc.dropped.has(f.id)) return
        let info: FileInfo
        try {
          info = isWordFile(f.path) ? await inspectDocument(f.id, f.path) : await inspect(f.id, f.path, f.password, signal)
        } catch (err) {
          info = { id: f.id, pages: null, needsPassword: false, error: (err as Error).message }
        }
        if (signal.aborted || sc.dropped.has(f.id)) return
        batch.push(info)
        if (batch.length >= 200) flush()
        else if (!timer) timer = setTimeout(flush, 60)
      },
      signal
    ).then(() => {
      if (timer) clearTimeout(timer)
      flush()
    })
  })

  // Очередь пробного сжатия (уточнение прогноза). Половина ядер, чтобы не мешать работе.
  interface SampleTask {
    id: string
    path: string
    password?: string
    pages: number
    scope: string
    wc: Electron.WebContents
  }
  const sampleQueue: SampleTask[] = []
  const runningSamples = new Map<string, { ac: AbortController; task: SampleTask }>()
  const sampleKey = (scope: string, id: string): string => `${scope}\u0000${id}`
  let sampling = 0
  const pumpSamples = (): void => {
    // Пока идёт основное задание, новые пробы не запускаем — очередь на паузе.
    if (quitting || hasActiveJobs()) return
    const limit = Math.max(1, Math.floor(concurrency() / 2))
    while (sampling < limit && sampleQueue.length) {
      const t = sampleQueue.shift()!
      // уже сжатому файлу прогноз не нужен — его фактический размер известен
      if (t.wc.isDestroyed() || wasCompressed(t.id)) continue
      sampling++
      const key = sampleKey(t.scope, t.id)
      const ac = new AbortController()
      runningSamples.set(key, { ac, task: t })
      const signal = AbortSignal.any([sampleAbort.signal, ac.signal])
      const p = sampleRatios(t.path, t.pages, t.password, signal)
        .then((ratios) => {
          if (!signal.aborted && !t.wc.isDestroyed()) t.wc.send('files:ratios', [{ id: t.id, ratios }])
        })
        .catch(() => undefined)
        .finally(() => {
          sampling--
          if (runningSamples.get(key)?.ac === ac) runningSamples.delete(key)
          activeSamples.delete(p)
          pumpSamples()
        })
      activeSamples.add(p)
    }
  }
  onJobsIdle(pumpSamples)
  /** Задание важнее прогноза: начатые пробы прерываются и возвращаются в начало очереди. */
  const pauseSamples = (): void => {
    for (const { ac, task } of runningSamples.values()) {
      if (ac.signal.aborted) continue
      ac.abort()
      sampleQueue.unshift(task)
    }
  }
  ipcMain.handle('files:sample', (e, files: { id: string; path: string; password?: string; pages: number }[], scope = 'default') => {
    for (const f of files) sampleQueue.push({ ...f, scope, wc: e.sender })
    pumpSamples()
  })

  ipcMain.handle('files:forget', (_e, scope: string, ids?: string[]) => {
    const drop = ids ? new Set(ids) : null
    const hit = (t: { scope: string; id: string }): boolean => t.scope === scope && (!drop || drop.has(t.id))
    for (let i = sampleQueue.length - 1; i >= 0; i--) if (hit(sampleQueue[i])) sampleQueue.splice(i, 1)
    for (const { ac, task } of runningSamples.values()) if (hit(task)) ac.abort()
    const sc = scopes.get(scope)
    if (!sc) return
    if (drop) for (const id of drop) sc.dropped.add(id)
    else {
      sc.ac.abort()
      scopes.delete(scope)
    }
  })

  ipcMain.handle('files:preview', async (_e, path: string): Promise<PreviewResult> => {
    if (!allowedFiles.has(pathKey(path)) && !isJobOutput(path)) return { error: 'Нет доступа к файлу' }
    // результат задания читается через тот же протокол, что и файлы из списка
    allowedFiles.add(pathKey(path))
    const r = await preparePreview(path)
    if ('path' in r) allowedFiles.add(pathKey(r.path))
    return r
  })

  ipcMain.handle('files:preview-cancel', () => cancelPreview())

  ipcMain.handle('files:stat', async (_e, path: string): Promise<FileStamp> => {
    if (!allowedFiles.has(pathKey(path))) return { error: 'Нет доступа к файлу' }
    try {
      const st = await stat(path)
      return { size: st.size, mtimeMs: st.mtimeMs }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      return { error: code === 'ENOENT' ? 'Файл не найден — возможно, он удалён или перемещён' : 'Файл недоступен' }
    }
  })

  setPreviewBusyCheck(hasActiveJobs)
  ipcMain.handle('job:start', (e, req: JobRequest) => {
    const id = startJob(e.sender, req)
    pauseSamples()
    return id
  })
  ipcMain.handle('job:cancel', (_e, id: string) => cancelJob(id))
  ipcMain.handle('shell:show', (_e, p: string) => shell.showItemInFolder(p))
  ipcMain.handle('shell:open', async (_e, p: string) => {
    await shell.openPath(p)
  })
  ipcMain.handle('app:appearance', (_e, opts: { glass: boolean; dark: boolean; theme: 'light' | 'dark' | 'auto' }) => {
    glassOn = opts.glass
    darkOn = opts.dark
    themeSource = opts.theme === 'auto' ? 'system' : opts.theme
    applyAppearance()
  })
}

app.whenReady().then(() => {
  // Поиск Word (реестр) — заранее, параллельно с открытием окна.
  void findMsWord()
  registerProtocol()
  registerIpc()
  initUpdater(() => win, {
    isBusy: hasActiveJobs,
    prepareQuit: prepareQuitForUpdate,
    cancelQuit: () => {
      // установщик не запустился — снова разрешаем фоновую работу и обычный выход
      quitting = false
      readyToQuit = false
      if (sampleAbort.signal.aborted) sampleAbort = new AbortController()
    }
  })
  createWindow()
  // Скрытые окна конвертеров тоже входят в getAllWindows — проверяем именно главное окно.
  app.on('activate', () => {
    if (!win) createWindow()
  })
  if (isWin && supportsNativeGlass()) {
    void readTransparencySetting()
    nativeTheme.on('updated', () => void readTransparencySetting())
    powerMonitor.on('on-battery', updateGlassFallback)
    powerMonitor.on('on-ac', updateGlassFallback)
    screen.on('display-metrics-changed', updateGlassFallback)
    screen.on('display-removed', updateGlassFallback)
  }
})

app.on('will-quit', () => {
  // Временные профили LibreOffice больше не нужны; Word, не успевший закрыться штатно, — завершаем.
  cleanupPreviews()
  cleanupLibreOfficeProfiles()
  killWordSessions()
})

app.on('window-all-closed', () => {
  if (!isMac) app.quit()
})

/**
 * Перед установкой обновления: останавливаем пробное сжатие и анализ, ждём удаления их временных
 * файлов и убираем профили LibreOffice и Word — установщик вскоре принудительно завершит программу.
 */
async function prepareQuitForUpdate(): Promise<void> {
  quitting = true
  sampleAbort.abort()
  const stopped = Promise.all([...activeSamples]).catch(() => undefined)
  await Promise.race([stopped, new Promise<void>((r) => setTimeout(r, QUIT_TIMEOUT_MS))])
  cleanupPreviews()
  cleanupLibreOfficeProfiles()
  killWordSessions()
  readyToQuit = true
}

// Перед выходом останавливаем всё, что запущено: отменяем задания и пробное сжатие,
// ждём завершения дочерних gs/qpdf и удаления их .part-файлов, и только потом выходим.
app.on('before-quit', (e) => {
  if (readyToQuit) return
  if (!quitting && !hasActiveJobs() && activeSamples.size === 0) return
  e.preventDefault()
  if (quitting) return
  quitting = true
  sampleAbort.abort()
  const stopped = Promise.all([abortAllJobs(), ...activeSamples]).catch(() => undefined)
  const timeout = new Promise<void>((r) => setTimeout(r, QUIT_TIMEOUT_MS))
  void Promise.race([stopped, timeout]).then(() => {
    readyToQuit = true
    app.quit()
  })
})
