// Мост к Microsoft Word на Windows: приложение → PowerShell → COM. Настоящего Word в CI нет, поэтому
// используется заглушка с такими же сигнатурами методов (FakeWord.cs, ставится install-fake-word.ps1).
// Запуск: npx electron-vite build && node --test tests/win/word.test.mjs
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { PDFDocument } from 'pdf-lib'
import JSZip from 'jszip'

const require = createRequire(import.meta.url)
const { _electron } = require('playwright')

const root = resolve(import.meta.dirname, '../..')
const fake = join(root, 'tests/.tmp/fakeword')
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

/** Конвертирует файл через интерфейсный API и возвращает итог по нему. */
const convert = (kind, engine, path) =>
  page.evaluate(
    async ({ kind, engine, path }) => {
      const [f] = await window.pdf.resolvePaths([path], kind === 'word' ? 'word' : 'pdf')
      return new Promise((done) => {
        let file
        const jobId = `t${Math.random().toString(36).slice(2)}`
        const offF = window.pdf.onFileProgress((l) => l.forEach((p) => (file = p.jobId === jobId ? p : file)))
        const offJ = window.pdf.onJobProgress((p) => {
          if (p.jobId !== jobId || !p.finished) return
          offF()
          offJ()
          done(file)
        })
        void window.pdf.startJob({ jobId, kind, engine, output: { mode: 'source' }, files: [{ id: f.id, path: f.path, name: f.name, size: f.size }] })
      })
    },
    { kind, engine, path }
  )

before(async () => {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  rmSync(calls, { force: true })
  // образцы, которые заглушка отдаёт вместо настоящей конвертации
  writeFileSync(join(fake, 'sample.pdf'), await makePdf('from fake word'))
  writeFileSync(join(fake, 'sample.docx'), await makeDocx('from fake word'))
  for (const n of ['Отчёт за год', 'fail', 'locked', 'broken']) {
    writeFileSync(join(dir, `${n}.docx`), await makeDocx(`source ${n.replace(/\W/g, '')}`))
    writeFileSync(join(dir, `${n} scan.pdf`), await makePdf('source pdf'))
  }
  app = await _electron.launch({
    executablePath: require('electron'),
    args: [root],
    env: { ...process.env, PDFSTUDIO_NO_AUTO_UPDATE_CHECK: '1', PDFSTUDIO_SOFFICE: 'none' }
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
  assert.match(log(), /^SaveAs2\(String:.*Int32:16/m)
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
