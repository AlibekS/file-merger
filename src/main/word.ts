// Конвертация документов Word в PDF. Три движка, от лучшего к запасному:
//  1. Microsoft Word (Windows, через COM) — вёрстка один в один с Word;
//  2. LibreOffice (soffice --headless) — высокое качество на любой ОС;
//  3. встроенный — docx-preview в скрытом окне + печать Chromium в PDF, без внешних программ
//     (только .docx и родственные форматы, оформление упрощённое).

import { BrowserWindow } from 'electron'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { mkdir, open, readdir, rm, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { cpus, tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import type { FileInfo, WordEngine } from '../shared/types'
import { OOXML_EXTENSIONS, extOf } from '../shared/formats'
import { CancelledError, killProcessTree, run } from './proc'
import { commit, safeRm, stem, tempSibling } from './fsutil'

const isWin = process.platform === 'win32'
const isMac = process.platform === 'darwin'

// ───────────────────────── Поиск движков ─────────────────────────

let wordCache: Promise<boolean> | null = null

/** Установлен ли Microsoft Word (зарегистрирован COM-объект Word.Application). */
export function hasMsWord(): Promise<boolean> {
  if (!isWin || process.env.PDFSTUDIO_MSWORD === 'none') return Promise.resolve(false)
  wordCache ??= run('reg', ['query', 'HKCR\\Word.Application\\CLSID'])
    .then((r) => r.code === 0)
    .catch(() => false)
  return wordCache
}

let sofficeCache: string | null | undefined

/** Путь к LibreOffice: PDFSTUDIO_SOFFICE → стандартные пути установки → PATH. */
export function findLibreOffice(): string | null {
  if (sofficeCache !== undefined) return sofficeCache
  const env = process.env.PDFSTUDIO_SOFFICE
  if (env) return (sofficeCache = env === 'none' ? null : env)
  const candidates: string[] = []
  if (isWin) {
    for (const root of [process.env['ProgramFiles'], process.env['ProgramFiles(x86)'], 'C:\\Program Files']) {
      if (!root) continue
      // soffice.com — консольный вариант: дожидается окончания конвертации.
      candidates.push(join(root, 'LibreOffice', 'program', 'soffice.com'), join(root, 'LibreOffice', 'program', 'soffice.exe'))
    }
  } else if (isMac) {
    candidates.push('/Applications/LibreOffice.app/Contents/MacOS/soffice')
  }
  const dirs = [...(process.env.PATH ?? '').split(delimiter), ...(isWin ? [] : ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/snap/bin'])]
  const names = isWin ? ['soffice.com', 'soffice.exe'] : ['soffice', 'libreoffice']
  for (const d of dirs) if (d) for (const n of names) candidates.push(join(d, n))
  if (!isWin) candidates.push('/opt/libreoffice/program/soffice')
  sofficeCache = candidates.find((p) => existsSync(p)) ?? null
  return sofficeCache
}

/** Сколько документов конвертировать одновременно данным движком. */
export function engineConcurrency(engine: WordEngine): number {
  if (engine === 'word') return 1 // один экземпляр Word, документы по очереди
  if (engine === 'libreoffice') return Math.min(4, Math.max(1, Math.floor(cpus().length / 2)))
  return 2
}

// ───────────────────────── Анализ файла ─────────────────────────

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const CFB = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

/**
 * Быстрая проверка документа по сигнатуре. Зашифрованный .docx хранится не как zip,
 * а как контейнер OLE (CFB) — такие файлы нужно сначала открыть в Word и снять пароль.
 */
export async function inspectDocument(id: string, path: string): Promise<FileInfo> {
  const fh = await open(path, 'r')
  try {
    const head = Buffer.alloc(8)
    const { bytesRead } = await fh.read(head, 0, 8, 0)
    if (bytesRead === 0) return { id, pages: null, needsPassword: false, error: 'Пустой файл' }
    const ext = extOf(path)
    if (OOXML_EXTENSIONS.includes(ext) || ext === 'odt') {
      if (head.subarray(0, 8).equals(CFB)) {
        return { id, pages: null, needsPassword: false, error: 'Документ защищён паролем — снимите пароль в Word и добавьте файл снова' }
      }
      if (!head.subarray(0, 4).equals(ZIP)) {
        return { id, pages: null, needsPassword: false, error: 'Файл повреждён или это не документ Word' }
      }
    }
    return { id, pages: null, needsPassword: false }
  } finally {
    await fh.close()
  }
}

// ───────────────────────── Microsoft Word ─────────────────────────

// Сценарий PowerShell держит один экземпляр Word на всё задание и принимает команды через stdin.
// Пути и сообщения передаются в base64 (UTF-8), чтобы кириллица не зависела от кодовой страницы консоли.
const WORD_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
$m = [Type]::Missing
function Send([string]$s) { [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
function B64([string]$s) { [Convert]::ToBase64String($utf8.GetBytes($s)) }
function Start-Word {
  $w = New-Object -ComObject Word.Application
  $w.Visible = $false
  $w.DisplayAlerts = 0
  try { $w.AutomationSecurity = 3 } catch {}
  return $w
}
$word = $null
try { $word = Start-Word; Send 'READY' } catch { Send ('FATAL ' + (B64 $_.Exception.Message)); exit 1 }
try {
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($line -eq $null -or $line -eq 'QUIT') { break }
    $doc = $null
    try {
      $job = $utf8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
      if ($word -eq $null) { $word = Start-Word }
      # Открываем только для чтения; заведомо неверный пароль не даёт Word показать окно ввода пароля.
      $doc = $word.Documents.Open($job.src, $false, $true, $false, 'pdfstudio-no-password', 'pdfstudio-no-password', $false, $m, $m, 0, $m, $false)
      # 17 = wdExportFormatPDF; закладки из заголовков, теги структуры, растр для отсутствующих шрифтов.
      $doc.ExportAsFixedFormat($job.dst, 17, $false, 0, 0, 1, 1, 0, $true, $true, 1, $true, $true, $false)
      Send 'OK'
    } catch {
      Send ('ERR ' + (B64 $_.Exception.Message))
      # Если Word аварийно завершился, следующий документ откроется в новом экземпляре.
      try { $null = $word.Version } catch { $word = $null }
    } finally {
      if ($doc -ne $null) {
        try { $doc.Close(0) } catch {}
        try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($doc) } catch {}
      }
    }
  }
} finally {
  if ($word -ne $null) {
    try { $word.Quit(0) } catch {}
    try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($word) } catch {}
  }
}
`

const fromB64 = (s: string): string => Buffer.from(s, 'base64').toString('utf8')

function wordMessage(raw: string): string {
  const msg = raw.trim().replace(/\s+/g, ' ')
  if (/password|парол/i.test(msg)) return 'Документ защищён паролем — снимите пароль в Word и добавьте файл снова'
  return msg ? `Microsoft Word: ${msg}` : 'Microsoft Word не смог открыть документ'
}

/**
 * Сеанс Microsoft Word на одно задание. Документы конвертируются строго по одному.
 * Прервать Word посреди документа нельзя без риска оставить «висящий» WINWORD.EXE,
 * поэтому при отмене текущий документ дописывается, после чего Word закрывается штатно.
 */
export class WordSession {
  private child: ChildProcessWithoutNullStreams | null = null
  private ready: Promise<void> | null = null
  private waiters: ((line: string) => void)[] = []
  private buf = ''
  private exited = false
  private scriptPath = join(tmpdir(), `pdfstudio-word-${randomBytes(6).toString('hex')}.ps1`)

  private start(): Promise<void> {
    this.ready ??= (async () => {
      // BOM нужен Windows PowerShell 5.1, иначе файл читается в кодировке ANSI.
      await writeFile(this.scriptPath, '\ufeff' + WORD_SCRIPT, 'utf8')
      const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const child = spawn(
        existsSync(ps) ? ps : 'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      )
      this.child = child
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (d: string) => {
        this.buf += d
        let i: number
        while ((i = this.buf.search(/\r?\n/)) >= 0) {
          const line = this.buf.slice(0, i).trim()
          this.buf = this.buf.slice(this.buf[i] === '\r' ? i + 2 : i + 1)
          if (line) this.waiters.shift()?.(line)
        }
      })
      child.stderr.on('data', () => undefined)
      child.stdin.on('error', () => undefined)
      const onGone = (): void => {
        this.exited = true
        for (const w of this.waiters.splice(0)) w('EXIT')
      }
      child.on('error', onGone)
      child.on('close', onGone)
      const first = await this.next(120_000)
      if (first !== 'READY') {
        const reason = first.startsWith('FATAL ') ? fromB64(first.slice(6)) : 'не удалось запустить'
        throw new Error(`Microsoft Word недоступен: ${reason.trim()}`)
      }
    })()
    return this.ready
  }

  private next(timeoutMs?: number): Promise<string> {
    if (this.exited) return Promise.resolve('EXIT')
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined
      const done = (line: string): void => {
        if (timer) clearTimeout(timer)
        resolve(line)
      }
      this.waiters.push(done)
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== done)
          resolve('TIMEOUT')
        }, timeoutMs)
      }
    })
  }

  async convert(src: string, dst: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new CancelledError()
    await this.start()
    // Word сам добавляет «.pdf», если у имени другое расширение, — даём временному файлу нужное.
    const tmp = tempSibling(dst) + '.pdf'
    try {
      const payload = Buffer.from(JSON.stringify({ src, dst: tmp }), 'utf8').toString('base64')
      const reply = this.next()
      this.child!.stdin.write(payload + '\n')
      const line = await reply
      if (line === 'EXIT') throw new Error('Microsoft Word неожиданно завершил работу')
      if (signal?.aborted) throw new CancelledError()
      if (line.startsWith('ERR ')) throw new Error(wordMessage(fromB64(line.slice(4))))
      if (line !== 'OK' || !existsSync(tmp)) throw new Error('Microsoft Word не создал PDF')
      await commit(tmp, dst)
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined)
    }
  }

  /** Закрывает Word; если он не ответил за отведённое время — завершает процесс принудительно. */
  async close(): Promise<void> {
    const child = this.child
    if (child && !this.exited) {
      const gone = new Promise<void>((r) => child.once('close', () => r()))
      try {
        child.stdin.end('QUIT\n')
      } catch {
        /* stdin уже закрыт */
      }
      const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 30_000))
      if ((await Promise.race([gone, timeout])) === 'timeout') killProcessTree(child.pid)
    }
    await rm(this.scriptPath, { force: true }).catch(() => undefined)
  }
}

// ───────────────────────── LibreOffice ─────────────────────────

/**
 * Каждому одновременно работающему soffice нужен собственный профиль, иначе второй процесс
 * передаёт задание первому и сразу завершается. Профили переиспользуются между файлами
 * (первый запуск с новым профилем заметно дольше) и удаляются при выходе.
 */
const freeProfiles: string[] = []
const allProfiles = new Set<string>()
let profileCounter = 0

function takeProfile(): string {
  const p = freeProfiles.pop() ?? join(tmpdir(), `pdfstudio-lo-${process.pid}-${profileCounter++}`)
  allProfiles.add(p)
  return p
}

export function cleanupLibreOfficeProfiles(): void {
  for (const p of allProfiles) {
    try {
      rmSync(p, { recursive: true, force: true })
    } catch {
      /* занят — останется во временной папке */
    }
  }
  allProfiles.clear()
  freeProfiles.length = 0
}

const LO_TIMEOUT_MS = 10 * 60_000

export async function convertWithLibreOffice(soffice: string, src: string, dst: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new CancelledError()
  const profile = takeProfile()
  // Отдельная папка вывода рядом с целевым файлом: soffice называет результат по имени исходника.
  const outDir = tempSibling(dst) + 'd'
  let reusable = false
  try {
    await mkdir(outDir, { recursive: true })
    const timeout = AbortSignal.timeout(LO_TIMEOUT_MS)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    let res
    try {
      res = await run(
        soffice,
        [
          '--headless',
          '--invisible',
          '--nologo',
          '--nodefault',
          '--norestore',
          '--nolockcheck',
          `-env:UserInstallation=${pathToFileURL(profile).href}`,
          '--convert-to',
          'pdf',
          '--outdir',
          outDir,
          src
        ],
        { signal: combined, killTree: true }
      )
    } catch (e) {
      if (e instanceof CancelledError && !signal?.aborted) throw new Error('LibreOffice не ответил за 10 минут')
      throw e
    }
    const names = await readdir(outDir).catch(() => [] as string[])
    const pdf = names.find((n) => n === `${stem(src)}.pdf`) ?? names.find((n) => n.toLowerCase().endsWith('.pdf'))
    if (!pdf) {
      const out = `${res.stdout}\n${res.stderr}`
      if (/could not be loaded|password/i.test(out)) throw new Error('LibreOffice не смог открыть документ: файл повреждён или защищён паролем')
      const detail = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop()
      throw new Error(`LibreOffice не создал PDF${detail ? `: ${detail}` : ''}`)
    }
    await commit(join(outDir, pdf), dst)
    reusable = true
  } finally {
    await safeRm(outDir)
    // Профиль процесса, прерванного на середине, может быть повреждён — больше его не используем.
    if (reusable) freeProfiles.push(profile)
    else {
      allProfiles.delete(profile)
      await safeRm(profile)
    }
  }
}

// ───────────────────────── Встроенный движок ─────────────────────────

const BUILTIN_TIMEOUT_MS = 3 * 60_000

function abortable<T>(p: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number, onTimeout: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(onTimeout)), timeoutMs)
    const onAbort = (): void => reject(new CancelledError())
    signal?.addEventListener('abort', onAbort, { once: true })
    p.then(resolve, reject).finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    })
  })
}

/**
 * Документ отрисовывается библиотекой docx-preview на странице docx.html в скрытом окне,
 * страница сама разбивает текст на листы, а Chromium печатает её в PDF с размерами листов из документа.
 * Файл читается через протокол pdfstudio:// — доступ только к файлам, выбранным пользователем.
 */
export async function convertBuiltin(src: string, dst: string, fileUrl: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new CancelledError()
  if (!OOXML_EXTENSIONS.includes(extOf(src))) {
    throw new Error(`Формат .${extOf(src)} встроенный конвертер не поддерживает — нужен Microsoft Word или LibreOffice`)
  }
  const win = new BrowserWindow({
    show: false,
    width: 1400,
    height: 1000,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true, spellcheck: false }
  })
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const tmp = tempSibling(dst)
  try {
    const loading = process.env.ELECTRON_RENDERER_URL
      ? win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/docx.html?src=${encodeURIComponent(fileUrl)}`)
      : win.loadFile(join(__dirname, '../renderer/docx.html'), { query: { src: fileUrl } })
    const result = (await abortable(
      loading.then(() => win.webContents.executeJavaScript('window.__docx', true)),
      signal,
      BUILTIN_TIMEOUT_MS,
      'Документ слишком долго обрабатывается встроенным конвертером'
    )) as { pages?: number; error?: string } | undefined
    if (!result || result.error) throw new Error(`Не удалось прочитать документ: ${result?.error ?? 'неизвестная ошибка'}`)
    const data = await abortable(
      win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true, margins: { top: 0, bottom: 0, left: 0, right: 0 } }),
      signal,
      BUILTIN_TIMEOUT_MS,
      'Печать в PDF заняла слишком много времени'
    )
    if (signal?.aborted) throw new CancelledError()
    await mkdir(dirname(dst), { recursive: true })
    await writeFile(tmp, data)
    await commit(tmp, dst)
  } finally {
    if (!win.isDestroyed()) win.destroy()
    await rm(tmp, { force: true }).catch(() => undefined)
  }
}
