import { CompressIcon, MergeIcon, PdfWordIcon, SplitIcon, WordIcon } from '../icons'
import { VersionLine } from './Update'
import type { ToolKind, UpdateInfo } from '../../../shared/types'

export const TOOLS: { id: ToolKind; title: string; desc: string; Icon: typeof MergeIcon }[] = [
  {
    id: 'merge',
    title: 'Объединить PDF',
    desc: 'Объединяйте PDF файлы и упорядочите их легко и быстро в любом порядке, который вам нравится.',
    Icon: MergeIcon
  },
  {
    id: 'split',
    title: 'Разделить PDF',
    desc: 'Выбирайте диапазон страниц, одну страницу или преобразовывайте каждую страницу документа в независимый PDF-файл.',
    Icon: SplitIcon
  },
  {
    id: 'compress',
    title: 'Сжать PDF',
    desc: 'Уменьшайте размер вашего PDF файла, и при этом сохраняйте качество. Оптимизируйте ваши PDF файлы.',
    Icon: CompressIcon
  },
  {
    id: 'word',
    title: 'Word в PDF',
    desc: 'Конвертируйте документы Word (.docx, .doc, .rtf, .odt) в PDF с сохранением оформления — по одному или пачкой.',
    Icon: WordIcon
  },
  {
    id: 'pdf2word',
    title: 'PDF в Word',
    desc: 'Превращайте PDF в редактируемые документы Word (.docx): текст, шрифты, отступы и изображения — по одному или пачкой.',
    Icon: PdfWordIcon
  }
]

export function Home({ onOpen, update }: { onOpen: (t: ToolKind) => void; update: UpdateInfo | null }) {
  return (
    <div className="home">
      <h1>Всё для работы с PDF</h1>
      <p className="lead">Локально на вашем компьютере. Без загрузки в облако, без лимитов по количеству и размеру файлов.</p>
      <div className="cards">
        {TOOLS.map(({ id, title, desc, Icon }) => (
          <button key={id} className="tool-card surface" onClick={() => onOpen(id)}>
            <Icon />
            <h2>{title}</h2>
            <p>{desc}</p>
          </button>
        ))}
      </div>
      <VersionLine info={update} />
    </div>
  )
}
