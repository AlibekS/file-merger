// Типы, общие для main-процесса, preload и интерфейса.

export type ToolKind = 'merge' | 'split' | 'compress' | 'word' | 'pdf2word'
/** Какие файлы принимает инструмент. */
export type FileKind = 'pdf' | 'word'
/** Движок конвертации Word ⇄ PDF. */
export type WordEngine = 'word' | 'libreoffice' | 'builtin'
export type CompressPreset = 'light' | 'medium' | 'ultra'
export type OutputMode = 'folder' | 'source'

/** Статистика по одному растровому изображению внутри PDF (для прогноза веса). */
export interface ImageStat {
  /** Ширина и высота в пикселях. */
  w: number
  h: number
  /** Бит на компонент. */
  bpc: number
  /** Количество цветовых компонент (1 — серый/монохром, 3 — RGB, 4 — CMYK). */
  comps: number
  /** Фильтр сжатия: DCT, Flate, JBIG2, CCITT, JPX, other. */
  filter: string
  /** Суммарный размер потоков в байтах (для всех count изображений группы). */
  bytes: number
  /** Сколько изображений с такими параметрами. */
  count: number
}

/** Агрегированная статистика содержимого PDF. */
export interface ContentStats {
  fileSize: number
  /** Суммарный объём потоков изображений. */
  imageBytes: number
  /** Сводка по изображениям (сгруппировано, чтобы не гонять тысячи записей через IPC). */
  images: ImageStat[]
  /** Число страниц, найденное сканером (может быть 0, если словари сжаты в object streams). */
  pageHint: number
  /** В файле найден словарь /Encrypt. */
  encrypted: boolean
}

export type FileStatus =
  | 'pending' // ещё не проанализирован
  | 'ready' // проанализирован, готов к обработке
  | 'locked' // требуется пароль
  | 'queued'
  | 'processing'
  | 'done'
  | 'optimal' // уже оптимально сжат — сохранена копия оригинала
  | 'skipped'
  | 'cancelled'
  | 'error'

export interface FileEntry {
  id: string
  path: string
  name: string
  size: number
}

/** Результат анализа файла. */
export interface FileInfo {
  id: string
  pages: number | null
  /** true — файл зашифрован и для открытия нужен пароль. */
  needsPassword: boolean
  /** Пароль подошёл (если передавался). */
  passwordOk?: boolean
  stats?: ContentStats
  error?: string
}

export interface JobFile {
  id: string
  path: string
  name: string
  size: number
  password?: string
  pages?: number | null
}

export interface OutputTarget {
  mode: OutputMode
  /** Папка для режима 'folder'. */
  dir?: string
}

export type SplitMode = 'all' | 'ranges' | 'visual'

/** Общие поля задания. */
interface JobBase {
  /**
   * Идентификатор задания, созданный интерфейсом до запуска: события прогресса могут прийти
   * раньше ответа на startJob (задание без единого await завершается мгновенно).
   */
  jobId?: string
}

export interface CompressJob extends JobBase {
  kind: 'compress'
  files: JobFile[]
  preset: CompressPreset
  output: OutputTarget
}

export interface MergeJob extends JobBase {
  kind: 'merge'
  files: JobFile[]
  fileName: string
  output: OutputTarget
}

export interface SplitJob extends JobBase {
  kind: 'split'
  files: JobFile[]
  mode: SplitMode
  /** Для 'ranges' — строка диапазонов, общая для всех файлов. */
  ranges?: string
  /** Для 'visual' — выбранные страницы по id файла (1-based). */
  pagesByFile?: Record<string, number[]>
  /** Сохранить выбранное одним PDF (true) или каждый диапазон/страницу отдельно (false). */
  combine: boolean
  output: OutputTarget
}

export interface ConvertJob extends JobBase {
  kind: 'word'
  files: JobFile[]
  engine: WordEngine
  output: OutputTarget
}

/** PDF → документ Word (.docx). */
export interface PdfToWordJob extends JobBase {
  kind: 'pdf2word'
  files: JobFile[]
  engine: WordEngine
  output: OutputTarget
}

export type JobRequest = CompressJob | MergeJob | SplitJob | ConvertJob | PdfToWordJob

export interface FileProgress {
  jobId: string
  fileId: string
  status: FileStatus
  /** Прогресс конкретного файла 0..1 (если известен). */
  fraction?: number
  outputSize?: number
  outputPath?: string
  outputCount?: number
  message?: string
}

export interface JobProgress {
  jobId: string
  done: number
  total: number
  /** Общая доля выполнения 0..1. */
  fraction: number
  finished: boolean
  cancelled?: boolean
  /** Итог по файлам (в финальном событии): успешно обработано и завершилось ошибкой. */
  succeeded?: number
  failed?: number
  outputDir?: string
  outputPath?: string
  outputSize?: number
}

export interface ToolsInfo {
  platform: string
  ghostscript: string | null
  qpdf: string | null
  nativeGlass: boolean
  cpus: number
  /** Установлен Microsoft Word (только Windows): конвертация через него. */
  msWord: boolean
  /** Установленный Word умеет открывать PDF (Word 2013 и новее). */
  msWordPdf: boolean
  /** Путь к LibreOffice (soffice), если найден. */
  libreoffice: string | null
}

export type ThemeSetting = 'light' | 'dark' | 'auto'

/**
 * Как приложение обновляется: install — скачивает и ставит новую версию само (установленная версия для Windows);
 * manual — только сообщает о новой версии и открывает страницу загрузки (portable-версия);
 * none — проверка недоступна (режим разработки, macOS/Linux: релизы выпускаются только для Windows).
 */
export type UpdateMode = 'install' | 'manual' | 'none'

export type UpdateState =
  | { state: 'idle' }
  | { state: 'checking'; manual: boolean }
  | { state: 'latest'; checkedAt: number }
  | { state: 'available'; version: string; manual: boolean }
  | { state: 'downloading'; version: string; percent: number; transferred: number; total: number }
  | { state: 'downloaded'; version: string }
  | { state: 'installing'; version: string }
  /** during: на каком шаге ошибка; manual — проверку запустил пользователь (иначе ошибку не показываем навязчиво). */
  | { state: 'error'; message: string; during: 'check' | 'download' | 'install'; manual: boolean; version?: string }

export interface UpdateInfo {
  mode: UpdateMode
  /** Текущая версия приложения. */
  current: string
  status: UpdateState
}

/** Документ, готовый к показу в pdf.js: сам PDF или временная PDF-копия документа Word. */
export interface PreviewSource {
  path: string
  size: number
  /** Копия сделана встроенным конвертером — вёрстка может немного отличаться от Word. */
  approximate?: boolean
}
/** busy — Word занят заданием, предпросмотр этого формата возможен после его завершения. */
export type PreviewResult = PreviewSource | { error: string } | { cancelled: true } | { busy: true }
/** Текущее состояние файла на диске. */
export type FileStamp = { size: number; mtimeMs: number } | { error: string }

export interface PdfApi {
  /** process.platform: в Windows сравнение путей не учитывает регистр. */
  platform: string
  /** ОС умеет системное стекло (известно сразу, без запроса к main-процессу). */
  nativeGlass: boolean
  tools(): Promise<ToolsInfo>
  pickFiles(kind?: FileKind): Promise<string[]>
  pickFolder(): Promise<string | null>
  /** Разворачивает папки рекурсивно, отбрасывает файлы не того типа (по умолчанию — не-PDF). */
  resolvePaths(paths: string[], kind?: FileKind): Promise<FileEntry[]>
  /**
   * Анализирует файлы; результаты приходят пачками через onInfo. scope — владелец (экран со списком):
   * его фоновые анализ и пробное сжатие отменяются через forget.
   */
  inspect(files: { id: string; path: string; password?: string }[], scope?: string): Promise<void>
  onInfo(cb: (infos: FileInfo[]) => void): () => void
  /** Пробное сжатие 1–2 страниц для точного прогноза; результаты — через onRatios. */
  sample(files: { id: string; path: string; password?: string; pages: number }[], scope?: string): Promise<void>
  /** Отменяет фоновый анализ и пробное сжатие: файлов ids или (без ids) всего scope. */
  forget(scope: string, ids?: string[]): Promise<void>
  onRatios(cb: (r: { id: string; ratios: Record<CompressPreset, number> | null }[]) => void): () => void
  /**
   * Готовит файл из списка или результат задания к предпросмотру. Документы Word переводятся во
   * временный PDF; новый вызов отменяет незаконченную подготовку предыдущего документа.
   */
  preview(path: string): Promise<PreviewResult>
  /** Отменяет подготовку предпросмотра (панель закрыта, экран сменился). */
  cancelPreview(): Promise<void>
  /** Размер и время изменения файла сейчас: после добавления в список он мог измениться. */
  stat(path: string): Promise<FileStamp>
  startJob(job: JobRequest): Promise<string>
  cancelJob(jobId: string): Promise<void>
  onFileProgress(cb: (p: FileProgress[]) => void): () => void
  onJobProgress(cb: (p: JobProgress) => void): () => void
  onJobCancelled(cb: (jobId: string) => void): () => void
  showInFolder(path: string): Promise<void>
  openPath(path: string): Promise<void>
  setAppearance(opts: { glass: boolean; dark: boolean; theme: ThemeSetting }): Promise<void>
  /**
   * Системное стекло временно недоступно (окно развёрнуто, экономия заряда, прозрачность отключена в ОС):
   * Windows рисовала бы вместо Acrylic чёрный фон — интерфейс переключается на встроенную подложку.
   */
  onGlassFallback(cb: (fallback: boolean) => void): () => void
  getPathForFile(file: File): string
  /** Версия приложения и состояние обновления. */
  updateInfo(): Promise<UpdateInfo>
  /** Проверяет наличие новой версии (manual — по кнопке «Проверить обновления»). */
  checkForUpdates(manual?: boolean): Promise<void>
  /** Скачивает найденное обновление (режим install). */
  downloadUpdate(): Promise<void>
  /** Перезапускает приложение и устанавливает скачанное обновление; busy — идёт обработка файлов. */
  installUpdate(): Promise<'ok' | 'busy'>
  /** Открывает страницу загрузки новой версии (режим manual). */
  openReleasePage(): Promise<void>
  onUpdateState(cb: (s: UpdateState) => void): () => void
  /** URL для чтения PDF в pdf.js (поддерживает Range-запросы). */
  fileUrl(path: string): string
}
