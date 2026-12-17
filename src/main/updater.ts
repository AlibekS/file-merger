import { app, ipcMain, shell, type BrowserWindow } from 'electron'
import { autoUpdater } from 'electron-updater'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { hasActiveJobs } from './jobs'
import type { UpdateInfo, UpdateMode, UpdateState } from '../shared/types'

/**
 * Обновление приложения из GitHub Releases (electron-updater).
 *
 * Установленная версия для Windows по кнопке скачивает новый установщик (только изменившиеся блоки,
 * если в релизе есть .blockmap), проверяет SHA-512 из latest.yml и после перезапуска ставит его
 * в тихом режиме в ту же папку. Portable-версия так обновиться не может — ей открываем страницу загрузки.
 *
 * Репозиторий должен совпадать с build.publish в package.json: по нему сборка пишет app-update.yml.
 */
const REPO = { owner: 'AlibekS', repo: 'file-merger' }
const RELEASES_URL = `https://github.com/${REPO.owner}/${REPO.repo}/releases`

/** Первая автоматическая проверка — через несколько секунд после запуска, затем раз в 6 часов. */
const FIRST_CHECK_DELAY_MS = 8_000
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

let mode: UpdateMode = 'none'
let status: UpdateState = { state: 'idle' }
let getWindow: () => BrowserWindow | null = () => null
let downloading: Promise<unknown> | null = null

function setStatus(next: UpdateState): void {
  status = next
  const win = getWindow()
  if (win && !win.isDestroyed()) win.webContents.send('update:state', status)
}

function detectMode(): UpdateMode {
  // Только для e2e-тестов непакованного приложения: локальный сервер вместо GitHub.
  const testFeed = !app.isPackaged ? process.env.PDFSTUDIO_UPDATE_FEED : undefined
  if (testFeed) {
    const config = join(tmpdir(), `pdfstudio-dev-app-update-${process.pid}.yml`)
    writeFileSync(config, `provider: generic\nurl: ${testFeed}\nupdaterCacheDirName: pdf-studio-updater-test\n`)
    autoUpdater.forceDevUpdateConfig = true
    autoUpdater.updateConfigPath = config
    return 'install'
  }
  if (!app.isPackaged || process.platform !== 'win32') return 'none'
  // Portable-сборка electron-builder распаковывается во временную папку и задаёт эту переменную.
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    // app-update.yml пишется только для установщика — источник указываем явно.
    autoUpdater.setFeedURL({ provider: 'github', ...REPO })
    return 'manual'
  }
  return 'install'
}

/** Понятный пользователю текст ошибки electron-updater. */
function describeError(err: unknown, during: 'check' | 'download' | 'install'): string {
  const raw = err instanceof Error ? err.message : String(err)
  if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN|ERR_CONNECTION|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_TIMED_OUT|ERR_NETWORK|ERR_PROXY|socket hang up/i.test(raw)) {
    return 'Нет соединения с интернетом или GitHub недоступен. Попробуйте позже.'
  }
  if (/sha512 checksum mismatch|checksum/i.test(raw)) {
    return 'Загруженный файл повреждён. Попробуйте обновиться ещё раз.'
  }
  if (/ENOSPC/i.test(raw)) return 'Недостаточно места на диске для загрузки обновления.'
  if (/latest(-\w+)?\.yml|HttpError: 404|status code 404|\b404\b|valid semver|Cannot parse update info/i.test(raw)) {
    return 'Сведения о новой версии пока недоступны: релиз ещё публикуется или собран без файла обновления.'
  }
  if (/rate limit|HttpError: 403|\b403\b/i.test(raw)) return 'GitHub временно ограничил запросы. Попробуйте через час.'
  const first = raw.split('\n')[0].slice(0, 200)
  const what = during === 'check' ? 'проверить обновления' : during === 'download' ? 'загрузить обновление' : 'установить обновление'
  return `Не удалось ${what}: ${first}`
}

async function check(manual: boolean): Promise<void> {
  if (mode === 'none') return
  // Пока обновление скачивается или уже скачано, повторная проверка ничего не даст.
  if (['checking', 'downloading', 'downloaded', 'installing'].includes(status.state)) return
  setStatus({ state: 'checking', manual })
  try {
    const result = await autoUpdater.checkForUpdates()
    const info = result?.updateInfo
    if (result?.isUpdateAvailable && info) {
      setStatus({ state: 'available', version: info.version, manual })
    } else {
      setStatus({ state: 'latest', checkedAt: Date.now() })
    }
  } catch (err) {
    setStatus({ state: 'error', message: describeError(err, 'check'), during: 'check', manual })
  }
}

async function download(): Promise<void> {
  if (mode !== 'install') return
  if (downloading) return void (await downloading.catch(() => undefined))
  const version = status.state === 'available' || status.state === 'error' ? status.version : undefined
  if (!version) return
  setStatus({ state: 'downloading', version, percent: 0, transferred: 0, total: 0 })
  downloading = autoUpdater.downloadUpdate()
  try {
    await downloading
    setStatus({ state: 'downloaded', version })
  } catch (err) {
    setStatus({ state: 'error', message: describeError(err, 'download'), during: 'download', manual: true, version })
  } finally {
    downloading = null
  }
}

function install(): 'ok' | 'busy' {
  const version =
    status.state === 'downloaded' || (status.state === 'error' && status.during === 'install') ? status.version : undefined
  if (!version) return 'ok'
  // Перезапуск прервал бы обработку файлов: пусть пользователь дождётся окончания.
  if (hasActiveJobs()) return 'busy'
  setStatus({ state: 'installing', version })
  // Тихая установка в ту же папку и запуск новой версии; приложение закрывается само.
  // Окно мастера установки не показываем: обновление должно занимать один клик.
  setImmediate(() => autoUpdater.quitAndInstall(true, true))
  return 'ok'
}

export function initUpdater(windowGetter: () => BrowserWindow | null): void {
  getWindow = windowGetter
  mode = detectMode()

  autoUpdater.autoDownload = false
  // Если пользователь скачал обновление, но не перезапустил программу, — ставим его при выходе.
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowPrerelease = false
  autoUpdater.logger = {
    info: () => undefined,
    debug: () => undefined,
    warn: (m: unknown) => console.warn('[updater]', m),
    error: (m: unknown) => console.error('[updater]', m)
  }
  autoUpdater.on('download-progress', (p) => {
    if (status.state !== 'downloading') return
    setStatus({ ...status, percent: Math.max(0, Math.min(100, p.percent)), transferred: p.transferred, total: p.total })
  })
  // Ошибки проверки и загрузки отражаются в состоянии через отклонённые промисы; здесь — только ошибка
  // запуска установщика (без обработчика EventEmitter к тому же бросил бы исключение).
  autoUpdater.on('error', (err) => {
    if (status.state !== 'installing') return
    setStatus({ state: 'error', message: describeError(err, 'install'), during: 'install', manual: true, version: status.version })
  })

  ipcMain.handle('update:info', (): UpdateInfo => ({ mode, current: app.getVersion(), status }))
  ipcMain.handle('update:check', (_e, manual: boolean) => check(!!manual))
  ipcMain.handle('update:download', () => download())
  ipcMain.handle('update:install', () => install())
  ipcMain.handle('update:open-page', () => {
    const version = 'version' in status ? status.version : undefined
    return shell.openExternal(version ? `${RELEASES_URL}/tag/v${version}` : `${RELEASES_URL}/latest`)
  })

  if (mode === 'none' || process.env.PDFSTUDIO_NO_AUTO_UPDATE_CHECK) return
  setTimeout(() => void check(false), FIRST_CHECK_DELAY_MS).unref()
  setInterval(() => void check(false), CHECK_INTERVAL_MS).unref()
}
