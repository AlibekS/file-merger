// Конвертация документов Word в PDF. Три движка, от лучшего к запасному:
//  1. Microsoft Word (Windows, через COM) — вёрстка один в один с Word;
//  2. LibreOffice (soffice --headless) — высокое качество на любой ОС;
//  3. встроенный — docx-preview в скрытом окне + печать Chromium в PDF, без внешних программ
//     (только .docx и родственные форматы, оформление упрощённое).

import { BrowserWindow } from 'electron'
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, lstatSync, rmSync } from 'node:fs'
import { copyFile, mkdir, open, readdir, rm, writeFile } from 'node:fs/promises'
import { delimiter, dirname, extname, join } from 'node:path'
import { cpus, tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import type { FileInfo, WordEngine } from '../shared/types'
import { OOXML_EXTENSIONS, extOf } from '../shared/formats'
import { CancelledError, killPid, killProcessTree, run } from './proc'
import { PasswordError } from './engine'
import { WIN_MAX_PATH, commit, safeRm, stem, tempSibling } from './fsutil'

const isWin = process.platform === 'win32'
const isMac = process.platform === 'darwin'

// ───────────────────────── Поиск движков ─────────────────────────

/** Установленный Microsoft Word; major — основной номер версии (16, 15, 14…), если его удалось узнать. */
export interface WordInfo {
  major: number | null
}

/** Импорт PDF появился в Word 2013. */
export const WORD_PDF_IMPORT_VERSION = 15

let wordCache: Promise<WordInfo | null> | null = null

const SYSTEM32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')

/**
 * Значения по умолчанию разделов реестра (null — раздела или значения нет). Все разделы читаются одним
 * запуском cmd. reg.exe пишет в кодировке консоли (в русской Windows — CP866), поэтому консоль
 * переключается на UTF-8: иначе кириллица в пути к Word превратилась бы в «кракозябры».
 */
function regDefaults(keys: string[]): Promise<(string | null)[]> {
  const mark = '@@pdfstudio@@'
  const reg = `"${join(SYSTEM32, 'reg.exe')}"`
  const script = ['chcp 65001>nul', ...keys.flatMap((k) => [`echo ${mark}`, `${reg} query "${k}" /ve 2>nul`])].join(' & ')
  return new Promise((resolve) => {
    const child = spawn(join(SYSTEM32, 'cmd.exe'), ['/d', '/s', '/c', `"${script}"`], {
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => (out += d))
    child.on('error', () => resolve(keys.map(() => null)))
    child.on('close', () => {
      const parts = out.split(mark).slice(1)
      resolve(keys.map((_, i) => /REG_(?:EXPAND_)?SZ[ \t]+(.+)$/m.exec(parts[i] ?? '')?.[1].trim() ?? null))
    })
  })
}

/** Путь к .exe из командной строки COM-сервера: «"C:\…\WINWORD.EXE" /Automation». */
function exeFromCommand(cmd: string): string | null {
  const m = /^\s*"([^"]+)"/.exec(cmd) ?? /^\s*(.+?\.exe)\b/i.exec(cmd)
  if (!m) return null
  return m[1].replace(/%([^%]+)%/g, (all, name: string) => process.env[name] ?? all)
}

/** Существует ли файл; lstat видит и псевдонимы приложений Microsoft Store, которые existsSync не открывает. */
function exeExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * Установлен ли Microsoft Word. Одного ключа HKCR\Word.Application недостаточно: он остаётся после
 * удаления Office и встречается у предустановленных заглушек Microsoft 365. Поэтому проверяем, что
 * зарегистрированный COM-сервер (или App Paths) указывает на существующий WINWORD.EXE. У Office из
 * Microsoft Store классической регистрации COM нет — его находим по App Paths.
 */
export function findMsWord(): Promise<WordInfo | null> {
  if (!isWin || process.env.PDFSTUDIO_MSWORD === 'none') return Promise.resolve(null)
  wordCache ??= (async () => {
    const [clsid, curVer, ...paths] = await regDefaults([
      'HKCR\\Word.Application\\CLSID',
      'HKCR\\Word.Application\\CurVer',
      'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Winword.exe',
      'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Winword.exe'
    ])
    const servers =
      clsid && /^\{[0-9a-f-]+\}$/i.test(clsid)
        ? await regDefaults([
            `HKCR\\CLSID\\${clsid}\\LocalServer32`,
            `HKCR\\WOW6432Node\\CLSID\\${clsid}\\LocalServer32`,
            `HKLM\\SOFTWARE\\Microsoft\\Office\\ClickToRun\\REGISTRY\\MACHINE\\Software\\Classes\\CLSID\\${clsid}\\LocalServer32`
          ])
        : []
    const found = [...servers, ...paths].some((value) => {
      const exe = value && exeFromCommand(value)
      return !!exe && /winword\.exe$/i.test(exe) && exeExists(exe)
    })
    if (!found) return null
    const major = Number(/\.(\d+)$/.exec(curVer ?? '')?.[1])
    return { major: major || null }
  })().catch(() => null)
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
// Протокол: «BOOT <pid,…>» (WINWORD.EXE, запущенные до нас) → «READY <pid>» (наш WINWORD.EXE) →
// на каждую команду «OK» или «ERR <код HRESULT> <base64>».
//
// Методы Word с пропусками среди необязательных параметров вызываются только через Invoke-Named:
// [Type]::Missing, переданный из PowerShell позиционно, приходит в COM-сервер не как «параметр не указан»
// (DISP_E_PARAMNOTFOUND), а как пустое значение VT_EMPTY, и Documents.Open завершается ошибкой E_POINTER —
// «Ссылка на объект не указывает на экземпляр объекта». Проверяется в tests/win (заглушка Word).
const WORD_SCRIPT = String.raw`
param([string]$mode = 'pdf')
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
function Send([string]$s) { [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
function B64([string]$s) { [Convert]::ToBase64String($utf8.GetBytes($s)) }
function Invoke-Named($target, [string]$method, $named) {
  # Именованные аргументы IDispatch: неуказанные параметры остаются действительно неуказанными.
  $names = [string[]]@($named.Keys)
  $values = New-Object 'object[]' $names.Length
  for ($i = 0; $i -lt $names.Length; $i++) {
    $v = $named[$names[$i]]
    if ($v -is [System.Management.Automation.PSObject]) { $v = $v.PSObject.BaseObject }
    $values[$i] = $v
  }
  return [System.__ComObject].InvokeMember($method, [Reflection.BindingFlags]::InvokeMethod, $null, $target, $values, $null, $null, $names)
}
function Root-Error($e) {
  while ($e.InnerException -ne $null) { $e = $e.InnerException }
  return $e
}
function Open-Document([string]$src) {
  # Только для чтения; заведомо неверный пароль не даёт Word показать окно ввода пароля;
  # NoEncodingDialog — без окна выбора кодировки для .txt/.rtf/.doc.
  $docs = $word.Documents
  try {
    return Invoke-Named $docs 'Open' ([ordered]@{
      FileName = $src; ConfirmConversions = $false; ReadOnly = $true; AddToRecentFiles = $false
      PasswordDocument = 'pdfstudio-no-password'; PasswordTemplate = 'pdfstudio-no-password'
      Visible = $false; OpenAndRepair = $false; NoEncodingDialog = $true
    })
  } catch {
    # E_POINTER (0x80004003), «несоответствие типа», «параметр не найден», E_INVALIDARG: дело не в документе,
    # а в наборе параметров — повторяем с минимальным. Остальные ошибки (пароль, повреждение) не повторяем.
    $hr = (Root-Error $_.Exception).HResult
    if (@(-2147467261, -2147352571, -2147352572, -2147024809) -notcontains $hr) { throw }
    return $docs.Open($src, $false, $true, $false, 'pdfstudio-no-password')
  }
}
function Save-Document($doc, [string]$dst, [int]$format) {
  # AddToRecentFiles = $false: временный файл не должен попасть в «Последние документы» Word.
  $null = Invoke-Named $doc $(if ((Word-Major) -lt 14) { 'SaveAs' } else { 'SaveAs2' }) ([ordered]@{
    FileName = $dst; FileFormat = $format; AddToRecentFiles = $false
  })
}
function Word-Major {
  $n = 0
  if ([int]::TryParse(([string]$word.Version).Split('.')[0], [ref]$n)) { return $n }
  return 99
}
function WordPids { @(Get-Process -Name WINWORD -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) }
try {
  Add-Type -Namespace PdfStudio -Name Win32 -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
'@
} catch {}
$script:wordPid = 0
$script:pdfWarningOff = $false
function Start-Word {
  $before = WordPids
  $w = New-Object -ComObject Word.Application
  $w.Visible = $false
  $w.DisplayAlerts = 0
  try { $w.AutomationSecurity = 3 } catch {}
  # COM-сервер WINWORD.EXE запускает DCOM, а не этот процесс: узнаём его PID, чтобы при зависании
  # завершить именно его. Окно Word (класс OpusApp) находим по уникальному заголовку.
  $wpid = 0
  try {
    $tag = 'pdfstudio-' + [Guid]::NewGuid().ToString('N')
    $w.Caption = $tag
    $h = [PdfStudio.Win32]::FindWindow('OpusApp', $tag)
    if ($h -ne [IntPtr]::Zero) { $p = [uint32]0; [void][PdfStudio.Win32]::GetWindowThreadProcessId($h, [ref]$p); $wpid = [int]$p }
  } catch {}
  if ($wpid -eq 0) {
    $new = @(WordPids | Where-Object { $before -notcontains $_ })
    if ($new.Count -eq 1) { $wpid = $new[0] }
  }
  $script:wordPid = $wpid
  return $w
}
function Disable-PdfWarning([string]$version) {
  # Word 2013+ при открытии PDF спрашивает «Word преобразует PDF в редактируемый документ…»:
  # DisplayAlerts это окно не подавляет, поэтому отключаем его параметром Word (только этот).
  # Возвращает $true, если параметра ещё не было и он записан.
  try {
    $k = 'HKCU:\Software\Microsoft\Office\' + $version + '\Word\Options'
    # -Force создаёт и недостающие родительские разделы (Word ещё ни разу не запускали).
    if (-not (Test-Path $k)) { New-Item -Path $k -Force | Out-Null }
    $old = (Get-ItemProperty -Path $k -Name DisableConvertPdfWarning -ErrorAction SilentlyContinue).DisableConvertPdfWarning
    if ($old -eq 1) { return $false }
    New-ItemProperty -Path $k -Name DisableConvertPdfWarning -Value 1 -PropertyType DWord -Force | Out-Null
    return $true
  } catch { return $false }
}
function Stop-Word {
  if ($script:word -eq $null) { return }
  try { $script:word.Quit(0) } catch {}
  try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($script:word) } catch {}
  $script:word = $null
}
function Prepare-PdfImport {
  if ((Word-Major) -lt 15) { throw 'открывать PDF умеет только Word 2013 или новее' }
  if ($script:pdfWarningOff) { return }
  $script:pdfWarningOff = $true
  # Обычно параметр уже записан до запуска Word (см. ниже). Если версию узнать не удалось и он появился
  # только сейчас — перезапускаем Word, чтобы тот его прочитал.
  if (Disable-PdfWarning $word.Version) {
    Stop-Word
    $script:word = Start-Word
    Send ('PID ' + $script:wordPid)
  }
}
if ($mode -eq 'docx') {
  try {
    $cur = [string](Get-Item 'Registry::HKEY_CLASSES_ROOT\Word.Application\CurVer').GetValue('')
    if ($cur -match '\.(\d+)$') { [void](Disable-PdfWarning ($Matches[1] + '.0')) }
  } catch {}
}
Send ('BOOT ' + ((WordPids) -join ','))
$word = $null
try { $word = Start-Word; Send ('READY ' + $script:wordPid) } catch { Send ('FATAL ' + (B64 $_.Exception.Message)); exit 1 }
try {
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($line -eq $null -or $line -eq 'QUIT') { break }
    $doc = $null
    try {
      $job = $utf8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
      if ($word -eq $null) { $word = Start-Word; Send ('PID ' + $script:wordPid) }
      if ($job.op -eq 'docx') { Prepare-PdfImport }
      $doc = Open-Document ([string]$job.src)
      if ($doc -eq $null) { throw 'Word не вернул открытый документ' }
      if ($job.op -eq 'docx') {
        # 16 = wdFormatDocumentDefault (.docx)
        Save-Document $doc ([string]$job.dst) 16
      } else {
        # 17 = wdExportFormatPDF; закладки из заголовков, теги структуры, растр для отсутствующих шрифтов.
        try {
          $null = $doc.ExportAsFixedFormat([string]$job.dst, 17, $false, 0, 0, 1, 1, 0, $true, $true, 1, $true, $true, $false)
        } catch {
          # 17 = wdFormatPDF: тот же PDF без закладок — если экспорт с параметрами не удался.
          Save-Document $doc ([string]$job.dst) 17
        }
      }
      Send 'OK'
    } catch {
      $e = Root-Error $_.Exception
      Send ('ERR ' + ('0x{0:X8}' -f $e.HResult) + ' ' + (B64 $e.Message))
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
  Stop-Word
}
`

const fromB64 = (s: string): string => Buffer.from(s, 'base64').toString('utf8')

/** Документ закрыт паролем: другие движки его тоже не откроют, повторять ими бессмысленно. */
export class DocumentLockedError extends Error {}
/** Word не запускается: пробовать его для следующих файлов задания бессмысленно. */
export class WordUnavailableError extends Error {}

/** Ошибка Word по строке ответа «ERR <HRESULT> <base64>». */
function wordError(line: string, op: WordOp): Error {
  const [, code = '', text = ''] = line.split(' ')
  const msg = fromB64(text).trim().replace(/\s+/g, ' ')
  if (op === 'docx') {
    if (/password|парол/i.test(msg)) return new PasswordError('PDF защищён паролем — введите пароль к файлу')
    if (/permission|protect|restrict|разреш|защищ|огранич/i.test(msg)) {
      return new Error('Microsoft Word не открывает этот PDF из-за ограничений на редактирование — выберите встроенный движок или LibreOffice')
    }
  } else if (/password|парол/i.test(msg)) return new DocumentLockedError('Документ защищён паролем — снимите пароль в Word и добавьте файл снова')
  // Код ошибки — для диагностики: сообщения вроде «Ссылка на объект…» сами по себе ничего не объясняют.
  return new Error(msg ? `Microsoft Word: ${msg} (${code})` : `Microsoft Word не смог обработать документ (${code})`)
}

/** Сколько ждать запуска Word (первый запуск Office бывает долгим). */
const WORD_START_TIMEOUT_MS = 120_000
/** Сколько ждать один документ: дольше — почти наверняка Word показал невидимое модальное окно. */
const WORD_DOC_TIMEOUT_MS: Record<WordOp, number> = { pdf: 5 * 60_000, docx: 10 * 60_000 }
const WORD_QUIT_TIMEOUT_MS = 30_000

/** Операция Word: документ → PDF или PDF → .docx. */
export type WordOp = 'pdf' | 'docx'

/** Открытые сеансы — чтобы при выходе из приложения не оставить WINWORD.EXE. */
const liveSessions = new Set<WordSession>()

/** Синхронно завершает Word всех открытых сеансов (вызывается при выходе из приложения). */
export function killWordSessions(): void {
  for (const s of liveSessions) s.killNow(true)
}

/**
 * Сеанс Microsoft Word на одно задание. Документы конвертируются строго по одному.
 * При отмене или зависании (Word показал невидимое модальное окно: активация Office, безопасный режим,
 * недоступный сетевой шаблон) завершаются и PowerShell, и именно наш экземпляр WINWORD.EXE —
 * его запускает DCOM, поэтому taskkill /T по дереву PowerShell его не находит.
 */
export class WordSession {
  private child: ChildProcessWithoutNullStreams | null = null
  private ready: Promise<void> | null = null
  private waiters: ((line: string) => void)[] = []
  private buf = ''
  private exited = false
  private wordPid = 0
  /** WINWORD.EXE, работавшие до запуска сеанса (их не трогаем). */
  private preexisting: number[] | null = null
  private scriptPath = join(tmpdir(), `pdfstudio-word-${randomBytes(6).toString('hex')}.ps1`)

  /** op — для чего нужен сеанс: перед «PDF в Word» параметры импорта PDF ставятся до запуска Word. */
  constructor(private op: WordOp = 'pdf') {}

  private start(): Promise<void> {
    if (this.exited) this.reset()
    if (this.ready) return this.ready
    const ready = (async () => {
      // BOM нужен Windows PowerShell 5.1, иначе файл читается в кодировке ANSI.
      await writeFile(this.scriptPath, '\ufeff' + WORD_SCRIPT, 'utf8')
      const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const child = spawn(
        existsSync(ps) ? ps : 'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath, this.op],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      )
      this.child = child
      this.exited = false
      liveSessions.add(this)
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (d: string) => {
        if (this.child !== child) return
        this.buf += d
        let i: number
        while ((i = this.buf.search(/\r?\n/)) >= 0) {
          const line = this.buf.slice(0, i).trim()
          this.buf = this.buf.slice(this.buf[i] === '\r' ? i + 2 : i + 1)
          if (!line) continue
          // служебные строки: PID нового экземпляра Word (после его аварийного перезапуска)
          if (line.startsWith('PID ')) {
            this.wordPid = Number(line.slice(4)) || 0
            continue
          }
          this.waiters.shift()?.(line)
        }
      })
      child.stderr.on('data', () => undefined)
      child.stdin.on('error', () => undefined)
      const onGone = (): void => {
        if (this.child !== child) return
        this.exited = true
        liveSessions.delete(this)
        for (const w of this.waiters.splice(0)) w('EXIT')
      }
      child.on('error', onGone)
      child.on('close', onGone)

      const boot = await this.next(30_000)
      if (boot.startsWith('BOOT')) {
        this.preexisting = boot.slice(4).split(',').map(Number).filter(Boolean)
      }
      const first = boot.startsWith('BOOT') ? await this.next(WORD_START_TIMEOUT_MS) : boot
      if (first.startsWith('READY')) {
        this.wordPid = Number(first.slice(5).trim()) || 0
        return
      }
      if (first === 'TIMEOUT' || boot === 'TIMEOUT') {
        // Word завис при запуске (окно активации, безопасного режима…) — его PID ещё не известен.
        await this.kill()
        throw new WordUnavailableError('Microsoft Word не запустился за 2 минуты — возможно, он ждёт ответа в окне активации Office или восстановления документов. Откройте Word вручную, закройте окна и повторите.')
      }
      const reason = first.startsWith('FATAL ') ? fromB64(first.slice(6)) : 'не удалось запустить'
      await this.kill()
      throw new WordUnavailableError(`Microsoft Word недоступен: ${reason.trim()}`)
    })()
    this.ready = ready
    // Неудачный запуск не кэшируем: следующий документ попробует запустить Word заново.
    ready.catch(() => {
      if (this.ready === ready) this.reset()
    })
    return ready
  }

  /** Ждёт следующую строку ответа: 'TIMEOUT' по таймауту, 'ABORT' при отмене, 'EXIT' если процесс завершился. */
  private next(timeoutMs?: number, signal?: AbortSignal): Promise<string> {
    if (this.exited) return Promise.resolve('EXIT')
    if (signal?.aborted) return Promise.resolve('ABORT')
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined
      const done = (line: string): void => {
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.waiters = this.waiters.filter((w) => w !== done)
        resolve(line)
      }
      const onAbort = (): void => done('ABORT')
      this.waiters.push(done)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs) timer = setTimeout(() => done('TIMEOUT'), timeoutMs)
    })
  }

  async convert(src: string, dst: string, signal?: AbortSignal, op: WordOp = 'pdf'): Promise<void> {
    if (signal?.aborted) throw new CancelledError()
    await this.start()
    if (signal?.aborted) throw new CancelledError()
    // Word сам добавляет расширение, если у имени другое, — даём временному файлу нужное.
    const tmp = tempSibling(dst) + (op === 'docx' ? '.docx' : '.pdf')
    try {
      const payload = Buffer.from(JSON.stringify({ op, src, dst: tmp }), 'utf8').toString('base64')
      const docTimeout = Number(process.env.PDFSTUDIO_WORD_TIMEOUT_MS) || WORD_DOC_TIMEOUT_MS[op]
      const reply = this.next(docTimeout, signal)
      this.child!.stdin.write(payload + '\n')
      const line = await reply
      if (line === 'ABORT') {
        // Документ ещё в работе: завершаем Word, иначе отмена ждала бы его до конца (или вечно).
        await this.kill()
        throw new CancelledError()
      }
      if (line === 'TIMEOUT') {
        await this.kill()
        throw new Error(
          `Microsoft Word не ответил за ${Math.ceil(docTimeout / 60_000)} мин — вероятно, он ждёт ответа в скрытом окне ` +
            '(активация Office, недоступный сетевой шаблон, восстановление документа). Word перезапущен для следующих файлов.'
        )
      }
      if (line === 'EXIT') throw new Error('Microsoft Word неожиданно завершил работу')
      if (signal?.aborted) throw new CancelledError()
      if (line.startsWith('ERR ')) throw wordError(line, op)
      if (line !== 'OK' || !existsSync(tmp)) throw new Error(`Microsoft Word не создал ${op === 'docx' ? 'документ' : 'PDF'}`)
      await commit(tmp, dst)
    } finally {
      await rm(tmp, { force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
    }
  }

  /** Немедленно завершает PowerShell и наш WINWORD.EXE. sync — при выходе из приложения. */
  killNow(sync = false): void {
    const child = this.child
    const pids = [this.wordPid, child?.pid].filter((p): p is number => !!p)
    if (sync && isWin) {
      for (const pid of pids) {
        try {
          spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 5000
          })
        } catch {
          /* уже завершён */
        }
      }
    } else {
      killPid(this.wordPid)
      if (child) killProcessTree(child.pid, () => child.kill())
    }
    this.exited = true
    liveSessions.delete(this)
  }

  /** Завершает сеанс принудительно; если PID Word не известен — ищет WINWORD.EXE, появившиеся после запуска. */
  private async kill(): Promise<void> {
    const child = this.child
    const knownPid = this.wordPid
    const pre = this.preexisting
    this.killNow()
    if (child && child.exitCode === null) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, 5000)
        child.once('close', () => {
          clearTimeout(t)
          r()
        })
      })
    }
    if (!knownPid && pre && isWin) await killStrayWord(pre)
    this.reset()
  }

  private reset(): void {
    this.child = null
    this.ready = null
    for (const w of this.waiters.splice(0)) w('EXIT')
    this.buf = ''
    this.exited = false
    this.wordPid = 0
    this.preexisting = null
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
      const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), WORD_QUIT_TIMEOUT_MS))
      if ((await Promise.race([gone, timeout])) === 'timeout') await this.kill()
    }
    liveSessions.delete(this)
    await rm(this.scriptPath, { force: true }).catch(() => undefined)
  }
}

/** Завершает WINWORD.EXE, запущенные через COM (/Automation) после старта сеанса. */
async function killStrayWord(preexisting: number[]): Promise<void> {
  const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script =
    `$pre = @(${preexisting.join(',') || '0'}); ` +
    `Get-CimInstance Win32_Process -Filter "Name='WINWORD.EXE'" | ` +
    `Where-Object { $_.CommandLine -match 'Automation|Embedding' -and $pre -notcontains [int]$_.ProcessId } | ` +
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  await run(existsSync(ps) ? ps : 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    signal: AbortSignal.timeout(20_000)
  }).catch(() => undefined)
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

/** Во что конвертирует LibreOffice: документ → PDF или PDF → .docx (импорт PDF в Writer). */
export type LibreOfficeTarget = 'pdf' | 'docx'

const LO_ARGS: Record<LibreOfficeTarget, string[]> = {
  pdf: ['--convert-to', 'pdf'],
  docx: ['--infilter=writer_pdf_import', '--convert-to', 'docx:MS Word 2007 XML']
}

export async function convertWithLibreOffice(
  soffice: string,
  src: string,
  dst: string,
  signal?: AbortSignal,
  to: LibreOfficeTarget = 'pdf'
): Promise<void> {
  if (signal?.aborted) throw new CancelledError()
  const profile = takeProfile()
  // Отдельная папка вывода рядом с целевым файлом: soffice называет результат по имени исходника.
  const outDir = tempSibling(dst) + 'd'
  let inputDir: string | null = null
  let reusable = false
  try {
    await mkdir(outDir, { recursive: true })
    // soffice сохраняет результат под полным именем исходника — в Windows путь «папка\длинное имя.pdf»
    // может превысить MAX_PATH. Тогда конвертируем копию с коротким именем.
    let input = src
    if (isWin && (outDir.length + 1 + stem(src).length + 1 + to.length > WIN_MAX_PATH || src.length > WIN_MAX_PATH)) {
      inputDir = join(tmpdir(), `pdfstudio-lo-${randomBytes(4).toString('hex')}`)
      await mkdir(inputDir, { recursive: true })
      input = join(inputDir, `in${extname(src)}`)
      await copyFile(src, input)
    }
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
          ...LO_ARGS[to],
          '--outdir',
          outDir,
          input
        ],
        { signal: combined, killTree: true }
      )
    } catch (e) {
      if (e instanceof CancelledError && !signal?.aborted) throw new Error('LibreOffice не ответил за 10 минут')
      throw e
    }
    const names = await readdir(outDir).catch(() => [] as string[])
    const out = names.find((n) => n === `${stem(input)}.${to}`) ?? names.find((n) => n.toLowerCase().endsWith(`.${to}`))
    if (!out) {
      const log = `${res.stdout}\n${res.stderr}`
      if (/could not be loaded|password/i.test(log)) throw new Error('LibreOffice не смог открыть документ: файл повреждён или защищён паролем')
      if (to === 'docx' && /no export filter|source file could not be loaded/i.test(log)) {
        throw new Error('LibreOffice не смог импортировать PDF — установите компонент Draw (libreoffice-draw)')
      }
      const detail = log.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop()
      throw new Error(`LibreOffice не создал ${to === 'docx' ? 'документ' : 'PDF'}${detail ? `: ${detail}` : ''}`)
    }
    await commit(join(outDir, out), dst)
    reusable = true
  } finally {
    await safeRm(outDir)
    if (inputDir) await safeRm(inputDir)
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

export function abortable<T>(p: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number, onTimeout: string): Promise<T> {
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
