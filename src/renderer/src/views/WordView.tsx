import { useCallback } from 'react'
import { WordIcon } from '../icons'
import { useFiles, isRunnable, type Item } from '../useFiles'
import { useJob } from '../useJob'
import { FileList } from '../components/FileList'
import {
  DropOverlay,
  EmptyState,
  FileIco,
  FilesToolbar,
  MissingEngineBanner,
  OutputPicker,
  ProgressFooter,
  RowActions,
  StatusCell,
  WorkspaceHead,
  plural,
  useWindowDrop
} from '../components/common'
import { PreviewPane, PreviewToggle, useActiveItem, usePreviewOpen } from '../components/Preview'
import { formatBytes } from '../../../shared/estimate'
import { OOXML_EXTENSIONS, extOf } from '../../../shared/formats'
import type { OutputTarget, ToolsInfo, WordEngine } from '../../../shared/types'
import { usePersistent } from '../persist'

const ENGINES: { id: WordEngine; title: string; desc: string }[] = [
  {
    id: 'word',
    title: 'Microsoft Word',
    desc: 'Точная копия оформления: PDF создаёт установленный Word. Заголовки становятся закладками.'
  },
  {
    id: 'libreoffice',
    title: 'LibreOffice',
    desc: 'Высокое качество, бесплатно. Таблицы, колонтитулы, сноски; форматы .doc, .docx, .rtf, .odt.'
  },
  {
    id: 'builtin',
    title: 'Встроенный',
    desc: 'Без внешних программ, только .docx. Сложная вёрстка может немного отличаться от Word.'
  }
]

function engineAvailable(id: WordEngine, tools: ToolsInfo | null): boolean {
  if (!tools) return id === 'builtin'
  if (id === 'word') return tools.msWord
  if (id === 'libreoffice') return !!tools.libreoffice
  return true
}

export function WordView({ onBack, tools }: { onBack: () => void; tools: ToolsInfo | null }) {
  const files = useFiles('word')
  const job = useJob(files)
  const [output, setOutput] = usePersistent<OutputTarget>('word.output', { mode: 'source' })
  const [chosen, setChosen] = usePersistent<WordEngine | null>('word.engine', null)

  // Выбранный ранее движок мог исчезнуть (Word удалён) — тогда берём лучший из доступных.
  const best = ENGINES.find((e) => engineAvailable(e.id, tools))!.id
  const engine = chosen && engineAvailable(chosen, tools) ? chosen : best

  const { active, activeId, setActiveId } = useActiveItem(files)
  const [previewOpen, setPreviewOpen] = usePreviewOpen()

  const add = useCallback((paths: string[]) => void files.addPaths(paths), [files.addPaths])
  const dragging = useWindowDrop(add, !job.running)
  const pick = async () => add(await window.pdf.pickFiles('word'))

  const runnable = files.list.filter(isRunnable)
  // Встроенный движок понимает только .docx и родственные форматы — остальные отметим заранее.
  const unsupported = engine === 'builtin' ? runnable.filter((f) => !OOXML_EXTENSIONS.includes(extOf(f.name))) : []
  const toRun = runnable.filter((f) => !unsupported.includes(f))
  const analysing = files.list.some((f) => f.status === 'pending')
  const totalSize = toRun.reduce((s, f) => s + f.size, 0)
  const converted = files.list.filter((f) => f.status === 'done')
  const convertedSize = converted.reduce((s, f) => s + (f.outputSize ?? 0), 0)

  let blocker: string | null = null
  if (files.list.length === 0) blocker = 'Добавьте документы Word'
  else if (analysing) blocker = 'Идёт проверка файлов…'
  else if (!toRun.length) blocker = unsupported.length ? 'Выберите Microsoft Word или LibreOffice для этих форматов' : 'Нет файлов для конвертации'
  else if (output.mode === 'folder' && !output.dir) blocker = 'Выберите папку для сохранения'

  const start = () =>
    job.start({
      kind: 'word',
      engine,
      output,
      files: toRun.map((f) => ({ id: f.id, path: f.path, name: f.name, size: f.size }))
    })

  const renderRow = (it: Item) => {
    const notSupported = unsupported.includes(it)
    const message = it.message ?? (notSupported ? 'Этот формат встроенный движок не поддерживает' : undefined)
    return (
      <>
        <FileIco item={it} />
        <div className="meta">
          <div className="name" title={it.path}>
            {it.name}
          </div>
          <div className={`sub ${it.status === 'error' || notSupported ? 'err' : ''}`} title={message ?? it.path}>
            {message ?? it.path}
          </div>
        </div>
        <div className="right">
          <div className="size-cell">
            <span>{formatBytes(it.size)}</span>
            {it.status === 'done' && it.outputSize !== undefined && (
              <>
                <span className="arrow">→</span>
                <span className="after">PDF {formatBytes(it.outputSize)}</span>
              </>
            )}
          </div>
          <StatusCell item={it} files={files} running={job.running} />
          <RowActions item={it} files={files} running={job.running} />
        </div>
      </>
    )
  }

  const noOffice = tools && !tools.msWord && !tools.libreoffice

  return (
    <div className="workspace">
      <WorkspaceHead title="Word в PDF" icon={<WordIcon />} onBack={onBack} busy={job.running} />
      {noOffice && (
        <MissingEngineBanner text="Microsoft Word и LibreOffice не найдены — работает встроенный конвертер (только .docx, упрощённое оформление). Для точного результата установите бесплатный LibreOffice (см. README) и перезапустите приложение." />
      )}

      <section className="files-panel surface">
        {files.list.length === 0 ? (
          <EmptyState icon={<WordIcon />} onPick={pick} kind="word" />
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
              {previewOpen && <PreviewPane item={active} resultLabel="Готовый PDF" running={job.running} />}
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
                    title={available ? undefined : 'Программа не найдена на этом компьютере'}
                  >
                    <span className="radio" />
                    <b>{e.title}</b>
                    <span className={`pct ${available ? '' : 'muted'}`}>
                      {available ? (e.id === best ? 'лучший' : '') : 'не установлен'}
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
            sourceHint="Рядом с документами, с тем же именем и расширением .pdf"
            disabled={job.running}
          />
        </div>
        <div className="panel surface action">
          <h3>Итого</h3>
          <dl className="totals">
            <dt>Документов</dt>
            <dd>
              {toRun.length.toLocaleString('ru-RU')} · {formatBytes(totalSize)}
            </dd>
            {converted.length > 0 && (
              <>
                <dt>Готово PDF</dt>
                <dd>
                  {converted.length.toLocaleString('ru-RU')} · {formatBytes(convertedSize)}
                </dd>
              </>
            )}
          </dl>
          <button className="btn primary blue big" disabled={!!blocker || job.running} onClick={start}>
            <WordIcon width={18} height={18} /> Конвертировать в PDF
            {toRun.length > 1 ? ` (${toRun.length.toLocaleString('ru-RU')})` : ''}
          </button>
          {blocker && !job.running && <p className="hint">{blocker}</p>}
          {unsupported.length > 0 && toRun.length > 0 && !job.running && (
            <p className="hint err">
              {unsupported.length} {plural(unsupported.length, 'файл', 'файла', 'файлов')} (.doc, .rtf, .odt) встроенный движок
              пропустит — для них нужен Word или LibreOffice.
            </p>
          )}
        </div>
      </aside>

      <ProgressFooter
        progress={job.progress}
        running={job.running}
        onCancel={job.cancel}
        onDismiss={job.dismiss}
        doneText={converted.length ? `${converted.length.toLocaleString('ru-RU')} PDF · ${formatBytes(convertedSize)}` : undefined}
      />
      {dragging && <DropOverlay kind="word" />}
    </div>
  )
}
