import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { release } from 'node:os'
import { hasNativeGlass } from '../shared/platform'
import type { PdfApi } from '../shared/types'

function subscribe<T>(channel: string, cb: (v: T) => void): () => void {
  const handler = (_e: unknown, v: T): void => cb(v)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: PdfApi = {
  platform: process.platform,
  nativeGlass: hasNativeGlass(process.platform, release()),
  tools: () => ipcRenderer.invoke('app:tools'),
  pickFiles: (kind) => ipcRenderer.invoke('dialog:files', kind),
  pickFolder: () => ipcRenderer.invoke('dialog:folder'),
  resolvePaths: (paths, kind) => ipcRenderer.invoke('files:resolve', paths, kind),
  inspect: (files, scope) => ipcRenderer.invoke('files:inspect', files, scope),
  onInfo: (cb) => subscribe('files:info', cb),
  sample: (files, scope) => ipcRenderer.invoke('files:sample', files, scope),
  forget: (scope, ids) => ipcRenderer.invoke('files:forget', scope, ids),
  onRatios: (cb) => subscribe('files:ratios', cb),
  preview: (path) => ipcRenderer.invoke('files:preview', path),
  cancelPreview: () => ipcRenderer.invoke('files:preview-cancel'),
  stat: (path) => ipcRenderer.invoke('files:stat', path),
  startJob: (job) => ipcRenderer.invoke('job:start', job),
  cancelJob: (id) => ipcRenderer.invoke('job:cancel', id),
  onFileProgress: (cb) => subscribe('job:file', cb),
  onJobProgress: (cb) => subscribe('job:progress', cb),
  onJobCancelled: (cb) => subscribe('job:cancelled', cb),
  showInFolder: (p) => ipcRenderer.invoke('shell:show', p),
  openPath: (p) => ipcRenderer.invoke('shell:open', p),
  setAppearance: (opts) => ipcRenderer.invoke('app:appearance', opts),
  onGlassFallback: (cb) => subscribe('app:glass-fallback', cb),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  updateInfo: () => ipcRenderer.invoke('update:info'),
  checkForUpdates: (manual) => ipcRenderer.invoke('update:check', !!manual),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  openReleasePage: () => ipcRenderer.invoke('update:open-page'),
  onUpdateState: (cb) => subscribe('update:state', cb),
  fileUrl: (path) => `pdfstudio://file/${encodeURIComponent(path)}`
}

contextBridge.exposeInMainWorld('pdf', api)
