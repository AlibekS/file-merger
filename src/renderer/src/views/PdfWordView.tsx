import { useCallback } from 'react'
import { PdfWordIcon } from '../icons'
import { useFiles, isRunnable, type Item } from '../useFiles'
import { useJob } from '../useJob'
import { FileList } from '../components/FileList'
import {
  DropOverlay,
  EmptyState,
  FileIco,
  FilesToolbar,
  OutputPicker,
  ProgressFooter,
  RowActions,
  StatusCell,
  WorkspaceHead,
  pagesLabel,
  plural,
  useWindowDrop
} from '../components/common'
import { PreviewPane, PreviewToggle, useActiveItem, usePreviewOpen } from '../components/Preview'
import { formatBytes } from '../../../shared/estimate'
import type { OutputTarget, ToolsInfo, WordEngine } from '../../../shared/types'
import { usePersistent } from '../persist'

const ENGINES: { id: WordEngine; title: string; desc: string }[] = [
  {
    id: 'word',
    title: 'Microsoft Word',
    desc: 'Лучшее качество: Word сам распознаёт абзацы, списки и таблицы. Нужен Word 2013 или новее.'
  },
  {
    id: 'builtin',
    title: 'Встроенный',
    desc: 'Без внешних программ. Абзацы, шрифты, отступы и изображения; страницы-сканы — картинкой.'
  },
  {
    id: 'libreoffice',
    title: 'LibreOffice',
    desc: 'Внешний вид как в PDF: каждый блок текста во врезке на своём месте — править сложнее.'
  }
]

function engineAvailable(id: WordEngine, tools: ToolsInfo | null): boolean {
  if (!tools) return id === 'builtin'
  if (id === 'word') return tools.msWordPdf
  if (id === 'libreoffice') return !!tools.libreoffice
  return true
}

/** Word установлен, но импорта PDF в нём ещё нет. */
const tooOld = (id: WordEngine, tools: ToolsInfo | null): boolean => id === 'word' && !!tools?.msWord && !tools.msWordPdf

export function PdfWordView({ onBack, tools }: { onBack: () => void; tools: ToolsInfo | null }) {
  const files = useFiles('pdf')
  const job = useJob(files)
  const [output, setOutput] = usePersistent<OutputTarget>('pdf2word.output', { mode: 'source' })
  const [chosen, setChosen] = usePersistent<WordEngine | null>('pdf2word.engine', null)

  // Выбранный ранее движок мог исчезнуть (Word удалён) — тогда берём лучший из доступных.
  const best = ENGINES.find((e) => engineAvailable(e.id, tools))!.id
  const engine = chosen && engineAvailable(chosen, tools) ? chosen : best

  const { active, activeId, setActiveId } = useActiveItem(files)
  const [previewOpen, setPreviewOpen] = usePreviewOpen()

  const add = useCallback((paths: string[]) => void files.addPaths(paths), [files.addPaths])
  const dragging = useWindowDrop(add, !job.running)
  const pick = async () => add(await window.pdf.pickFiles('pdf'))

  const runnable = files.list.filter(isRunnable)
  const locked = files.list.filter((f) => f.status === 'locked')
  const analysing = files.list.some((f) => f.status === 'pending')
  const totalSize = runnable.reduce((s, f) => s + f.size, 0)
  const totalPages = runnable.reduce((s, f) => s + (f.info?.pages ?? 0), 0)
  const converted = files.list.filter((f) => f.status === 'done')
  const convertedSize = converted.reduce((s, f) => s + (f.outputSize ?? 0), 0)

  let blocker: string | null = null
  if (files.list.length === 0) blocker = 'Добавьте PDF файлы'
  else if (analysing) blocker = 'Идёт анализ файлов…'
  else if (!runnable.length) blocker = locked.length ? 'Введите пароль к файлам или пропустите их' : 'Нет файлов для конвертации'
  else if (output.mode === 'folder' && !output.dir) blocker = 'Выберите папку для сохранения'

  const start = () =>
    job.start({
      kind: 'pdf2word',
      engine,
      output,
      files: runnable.map((f) => ({ id: f.id, path: f.path, name: f.name, size: f.size, password: f.password, pages: f.info?.pages }))
    })

  const renderRow = (it: Item) => (
    <>
      <FileIco item={it} />
      <div className="meta">
        <div className="name" title={it.path}>
          {it.name}
        </div>
        <div className={`sub ${it.status === 'error' ? 'err' : ''}`} title={it.message ?? it.path}>
          {it.message ?? [pagesLabel(it), formatBytes(it.size)].filter(Boolean).join(' · ')}
        </div>
      </div>
      <div className="right">
        {it.status === 'done' && it.outputSize !== undefined && (
          <div className="size-cell">
            <span className="after">DOCX {formatBytes(it.outputSize)}</span>
          </div>
        )}
        <StatusCell item={it} files={files} running={job.running} />
        <RowActions item={it} files={files} running={job.running} />
      </div>
    </>
  )

  return (
    <div className="workspace">
      <WorkspaceHead title="PDF в Word" icon={<PdfWordIcon />} onBack={onBack} busy={job.running} />

      <section className="files-panel surface">
        {files.list.length === 0 ? (
          <EmptyState icon={<PdfWordIcon />} onPick={pick} />
        ) : (
          <>
            <FilesToolbar
              files={files}
              onAdd={pick}
              disabled={job.running}
              extra={<PreviewToggle open={previewOpen} onChange={setPreviewOpen} />}
            />
            <div className={previewOpen ? 'split-body' : 'list-body'}>
              <FileList items={files.list} renderRow={renderRow} activeId={previewOpen ? activeId : null} onActivate={setActiveId} />
              {previewOpen && <PreviewPane item={active} resultLabel="Готовый DOCX" running={job.running} />}
            </div>
          </>
        )}
      </section>

      <aside className="side">
        <div className="side-scroll">
          <div className="panel surface">
            <h3>Чем конвертировать</h3>
            <div className="presets" role="radiogroup">
              {ENGINES.map((e) => {
                const available = engineAvailable(e.id, tools)
                return (
                  <button
                    key={e.id}
                    className="preset blue"
                    role="radio"
                    aria-checked={engine === e.id}
                    onClick={() => setChosen(e.id)}
                    disabled={job.running || !available}
                    title={available ? undefined : tooOld(e.id, tools) ? 'Word 2010 и старше не умеет открывать PDF' : 'Программа не найдена на этом компьютере'}
                  >
                    <span className="radio" />
                    <b>{e.title}</b>
                    <span className={`pct ${available ? '' : 'muted'}`}>
                      {available ? (e.id === best ? 'лучший' : '') : tooOld(e.id, tools) ? 'нужен 2013+' : 'не установлен'}
                    </span>
                    <span className="desc">{e.desc}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <OutputPicker
            value={output}
            onChange={setOutput}
            suffix=""
            sourceHint="Рядом с PDF, с тем же именем и расширением .docx"
            disabled={job.running}
          />
        </div>
        <div className="panel surface action">
          <h3>Итого</h3>
          <dl className="totals">
            <dt>Файлов</dt>
            <dd>
              {runnable.length.toLocaleString('ru-RU')} · {formatBytes(totalSize)}
            </dd>
            {totalPages > 0 && (
              <>
                <dt>Страниц</dt>
                <dd>{totalPages.toLocaleString('ru-RU')}</dd>
              </>
            )}
            {converted.length > 0 && (
              <>
                <dt>Готово DOCX</dt>
                <dd>
                  {converted.length.toLocaleString('ru-RU')} · {formatBytes(convertedSize)}
                </dd>
              </>
            )}
          </dl>
          <button className="btn primary blue big" disabled={!!blocker || job.running} onClick={start}>
            <PdfWordIcon width={18} height={18} /> Конвертировать в Word
            {runnable.length > 1 ? ` (${runnable.length.toLocaleString('ru-RU')})` : ''}
          </button>
          {blocker && !job.running && <p className="hint">{blocker}</p>}
          {locked.length > 0 && runnable.length > 0 && !job.running && (
            <p className="hint">
              {locked.length === 1
                ? 'Файл с паролем будет пропущен, пока не введён пароль.'
                : `${locked.length} ${plural(locked.length, 'файл', 'файла', 'файлов')} с паролем будут пропущены, пока не введён пароль.`}
            </p>
          )}
        </div>
      </aside>

      <ProgressFooter
        progress={job.progress}
        running={job.running}
        onCancel={job.cancel}
        onDismiss={job.dismiss}
        doneText={converted.length ? `${converted.length.toLocaleString('ru-RU')} DOCX · ${formatBytes(convertedSize)}` : undefined}
      />
      {dragging && <DropOverlay />}
    </div>
  )
}
