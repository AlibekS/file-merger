// Мост к Microsoft Word на Windows: приложение → PowerShell → COM. Настоящего Word в CI нет, поэтому
// используется заглушка с такими же сигнатурами методов (FakeWord.cs, ставится install-fake-word.ps1).
// Запуск: npx electron-vite build && node --test tests/win/word.test.mjs
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { PDFDocument } from 'pdf-lib'
import JSZip from 'jszip'

const require = createRequire(import.meta.url)
const { _electron } = require('playwright')

const root = resolve(import.meta.dirname, '../..')
const fake = join(root, 'tests/.tmp/Заглушка Word')
const dir = join(root, 'tests/.tmp/Документы Word')
const calls = join(fake, 'calls.log')
let app, page

async function makePdf(text) {
  const doc = await PDFDocument.create()
  doc.addPage([595, 842]).drawText(text)
  return doc.save()
}

async function makeDocx(text) {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
  )
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
  )
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`
  )
  return zip.generateAsync({ type: 'nodebuffer' })
}

/** Конвертирует файлы одним заданием через интерфейсный API и возвращает итог по каждому. */
const convertAll = (kind, engine, paths) =>
  page.evaluate(
    async ({ kind, engine, paths }) => {
      const files = await window.pdf.resolvePaths(paths, kind === 'word' ? 'word' : 'pdf')
      return new Promise((done) => {
        const last = {}
        const jobId = `t${Math.random().toString(36).slice(2)}`
        const offF = window.pdf.onFileProgress((l) => l.forEach((p) => p.jobId === jobId && (last[p.fileId] = p)))
        const offJ = window.pdf.onJobProgress((p) => {
          if (p.jobId !== jobId || !p.finished) return
          offF()
          offJ()
          done(files.map((f) => last[f.id]))
        })
        void window.pdf.startJob({ jobId, kind, engine, output: { mode: 'source' }, files: files.map(({ id, path, name, size }) => ({ id, path, name, size })) })
      })
    },
    { kind, engine, paths }
  )
const convert = async (kind, engine, path) => (await convertAll(kind, engine, [path]))[0]

before(async () => {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  rmSync(calls, { force: true })
  rmSync(join(fake, 'version.txt'), { force: true })
  // образцы, которые заглушка отдаёт вместо настоящей конвертации
  writeFileSync(join(fake, 'sample.pdf'), await makePdf('from fake word'))
  writeFileSync(join(fake, 'sample.docx'), await makeDocx('from fake word'))
  for (const n of ['Отчёт за год', 'fail', 'locked', 'broken', 'hang', 'next']) {
    writeFileSync(join(dir, `${n}.docx`), await makeDocx(`source ${n.replace(/\W/g, '')}`))
    writeFileSync(join(dir, `${n} scan.pdf`), await makePdf('source pdf'))
  }
  app = await _electron.launch({
    executablePath: require('electron'),
    args: [root],
    env: { ...process.env, PDFSTUDIO_NO_AUTO_UPDATE_CHECK: '1', PDFSTUDIO_SOFFICE: 'none', PDFSTUDIO_WORD_TIMEOUT_MS: '12000' }
  })
  page = await app.firstWindow()
  await page.waitForSelector('.tool-card')
})

after(async () => {
  await app?.close()
})

const log = () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '')

test('Word найден', async () => {
  const tools = await page.evaluate(() => window.pdf.tools())
  assert.equal(tools.msWord, true)
  assert.equal(tools.msWordPdf, true)
})

test('Word в PDF: документ открывается и экспортируется', async () => {
  const r = await convert('word', 'word', join(dir, 'Отчёт за год.docx'))
  assert.equal(r.status, 'done', r.message)
  assert.equal(r.message, undefined, 'сделано самим Word, без запасного движка')
  assert.deepEqual(readFileSync(r.outputPath), readFileSync(join(fake, 'sample.pdf')))
  assert.match(log(), /^ExportAsFixedFormat\(/m)
})

test('PDF в Word: документ открывается и сохраняется в .docx', async () => {
  const r = await convert('pdf2word', 'word', join(dir, 'Отчёт за год scan.pdf'))
  assert.equal(r.status, 'done', r.message)
  assert.equal(r.message, undefined, 'сделано самим Word, без запасного движка')
  assert.deepEqual(readFileSync(r.outputPath), readFileSync(join(fake, 'sample.docx')))
  // пятый параметр AddToRecentFiles = false: временный файл не попадает в «Последние документы»
  assert.match(log(), /^SaveAs2\(String:[^,]*, Int32:16, <missing>, <missing>, Boolean:False\)/m)
  const reg = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Office\\16.0\\Word\\Options', '/v', 'DisableConvertPdfWarning']).toString()
  assert.match(reg, /REG_DWORD\s+0x1/)
})

test('неуказанные параметры Open не приходят в Word пустыми значениями', () => {
  const opens = log().split(/\r?\n/).filter((l) => l.startsWith('Open('))
  assert.equal(opens.length, 2, 'каждый документ открыт с первой попытки')
  for (const l of opens) {
    assert.ok(!l.includes('<empty>'), l)
    assert.ok(l.includes('<missing>'), l)
  }
})

test('Word отказал — результат делает встроенный конвертер, с пояснением', async () => {
  for (const [kind, name] of [['word', 'fail.docx'], ['pdf2word', 'fail scan.pdf'], ['word', 'broken.docx']]) {
    const r = await convert(kind, 'word', join(dir, name))
    assert.equal(r.status, 'done', `${name}: ${r.message}`)
    assert.match(r.message, /^Сделано встроенным конвертером\. Microsoft Word/)
    assert.ok(existsSync(r.outputPath))
  }
})

test('документ с паролем не отправляется запасному движку', async () => {
  const r = await convert('word', 'word', join(dir, 'locked.docx'))
  assert.equal(r.status, 'error')
  assert.match(r.message, /защищён паролем/)
})

test('PDF с паролем: строка файла просит пароль', async () => {
  const r = await convert('pdf2word', 'word', join(dir, 'locked scan.pdf'))
  assert.equal(r.status, 'locked')
  assert.match(r.message, /введите пароль/)
})

test('Word завис на одном документе — следующий снова делает Word', async () => {
  const [hang, next] = await convertAll('word', 'word', [join(dir, 'hang.docx'), join(dir, 'next.docx')])
  assert.equal(hang.status, 'done', hang.message)
  assert.match(hang.message, /встроенным конвертером\. Microsoft Word не ответил/)
  assert.equal(next.status, 'done', next.message)
  assert.equal(next.message, undefined)
  assert.deepEqual(readFileSync(next.outputPath), readFileSync(join(fake, 'sample.pdf')))
})

test('Word 2010 не получает PDF', async () => {
  const before = log().split('Open(').length
  writeFileSync(join(fake, 'version.txt'), '14.0')
  const r = await convert('pdf2word', 'word', join(dir, 'next scan.pdf'))
  rmSync(join(fake, 'version.txt'))
  assert.equal(r.status, 'done')
  assert.match(r.message, /Word 2013/)
  assert.equal(log().split('Open(').length, before)
})
