// Предпросмотр страниц во всех инструментах — через настоящий интерфейс собранного приложения.
// PDFSTUDIO_SHOTS=<папка> — сохранить снимки экранов.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { _electron } = require('playwright')

const root = resolve(import.meta.dirname, '..')
const fx = join(root, 'tests/.tmp/fixtures')
const dir = join(root, 'tests/.tmp/preview')
const shots = process.env.PDFSTUDIO_SHOTS
let app, page

before(async () => {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  app = await _electron.launch({
    executablePath: require('electron'),
    args: ['--no-sandbox', `--user-data-dir=${join(dir, 'profile')}`, root],
    env: { ...process.env, PDFSTUDIO_NO_AUTO_UPDATE_CHECK: '1' }
  })
  page = await app.firstWindow()
  page.on('pageerror', (e) => assert.fail(e))
  await page.waitForSelector('.tool-card')
})
after(async () => {
  await app?.close()
})

/** Копии исходников: результаты пишутся рядом с ними. */
const file = (name, as = name.split('/').pop()) => {
  copyFileSync(join(fx, name), join(dir, as))
  return join(dir, as)
}
async function open(tool, files, button) {
  await app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: f })
  }, files)
  await page.click(`.tool-card:has(h2:text-is("${tool}"))`)
  await page.click(`text=${button ?? 'Выбрать PDF файлы'}`)
}
const back = async () => {
  await page.click('text=Назад')
  await page.waitForSelector('.tool-card')
}
const thumbs = (n) => page.waitForFunction((n) => document.querySelectorAll('.thumb img').length >= n, n, { timeout: 30_000 })
const caps = () => page.$$eval('.thumb .cap', (els) => els.map((e) => e.textContent))
const shot = async (name) => shots && page.screenshot({ path: join(shots, `${name}.png`) })

test('объединение: страницы всех файлов в порядке итогового документа', async () => {
  await open('Объединить PDF', [file('scan.pdf'), file('rich.pdf'), file('locked.pdf')])
  await thumbs(5)
  const before = await caps()
  assert.deepEqual(before.slice(0, 5), ['Файл 1, стр. 1', 'Файл 1, стр. 2', 'Файл 1, стр. 3', 'Файл 1, стр. 4', 'Файл 2, стр. 1'])
  assert.ok(!before.some((c) => c.startsWith('Файл 3')), 'файл без пароля не показан')
  await page.click('.row:has-text("rich.pdf")')
  await page.waitForSelector('.thumb.active')
  await shot('merge')
  // перестановка файлов меняет порядок страниц
  const firstTitle = () => page.$eval('.thumb', (e) => e.title)
  assert.match(await firstTitle(), /^scan\.pdf/)
  await page.click('.row:has-text("rich.pdf") [title="Вверх"]')
  await page.waitForFunction(() => document.querySelector('.thumb').title.startsWith('rich.pdf'))
  // пароль введён — страницы появляются
  await page.fill('.row:has-text("locked.pdf") input', 'secret')
  await page.click('.row:has-text("locked.pdf") button:text("Открыть")')
  await page.waitForFunction(() => [...document.querySelectorAll('.thumb .cap')].some((e) => e.textContent.startsWith('Файл 3')))
})

test('просмотр крупно: листание между файлами, масштаб, закрытие', async () => {
  await page.click('.thumb >> nth=0')
  await page.waitForSelector('.lightbox canvas[data-page="1"]')
  await shot('lightbox')
  const width = () => page.$eval('.lightbox canvas', (c) => c.getBoundingClientRect().width)
  const w = await width()
  await page.keyboard.press('ArrowRight')
  await page.waitForSelector('.lightbox canvas[data-page="2"]')
  await page.keyboard.press('+')
  await page.waitForFunction((w) => document.querySelector('.lightbox canvas').getBoundingClientRect().width > w * 1.3, w)
  await page.keyboard.press('End')
  const last = await page.$eval('.lightbox .pos', (e) => e.textContent)
  const [n, total] = last.split(' из ')
  assert.equal(n, total)
  assert.equal(await page.$eval('.lightbox .name', (e) => e.textContent), 'locked.pdf')
  await page.waitForSelector(`.lightbox canvas[data-page="${n}"]`)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.lightbox', { state: 'detached' })
  // предпросмотр скрывается и возвращается
  await page.click('.preview-toggle')
  assert.equal(await page.$('.thumbs'), null)
  await page.click('.preview-toggle')
  await thumbs(3)
  await back()
})

test('разделение: предпросмотр, выделение диапазонов, визуальный выбор', async () => {
  await open('Разделить PDF', [file('text.pdf'), file('broken.pdf')])
  await thumbs(6)
  await shot('split')
  await page.click('text=По диапазонам страниц')
  await page.fill('[aria-label="Диапазоны страниц"]', '2-3, 5')
  await page.waitForFunction(() => [...document.querySelectorAll('.thumb.on .cap')].map((e) => e.textContent).join() === '2,3,5')
  await shot('split-ranges')
  await page.click('.row:has-text("broken.pdf")')
  await page.waitForSelector('text=Страницы не показать')
  await page.click('.row:has-text("text.pdf")')
  await page.click('text=Визуальный выбор')
  await thumbs(3)
  await page.click('.thumb >> nth=1')
  await page.waitForSelector('.thumb[aria-pressed="true"]')
  await page.hover('.thumb-cell >> nth=2')
  await page.click('.thumb-zoom >> nth=2')
  await page.waitForSelector('.lightbox canvas[data-page="3"]')
  await page.click('.lightbox button:has-text("Выбрать")')
  await page.keyboard.press('Escape')
  assert.equal(await page.$$eval('.thumb[aria-pressed="true"]', (e) => e.length), 2)
  await back()
})

test('сжатие: исходный и сжатый файл', async () => {
  await open('Сжать PDF', [file('docscan.pdf')])
  await thumbs(1)
  await page.click('.btn.big')
  await page.waitForSelector('.progress-bar .done', { timeout: 60_000 })
  await page.waitForFunction(() => /_compressed\.pdf$/.test(document.querySelector('.thumbs-tools .name').textContent))
  await thumbs(1)
  await shot('compress')
  await page.click('.seg.small button:text("Исходный")')
  await page.waitForFunction(() => document.querySelector('.thumbs-tools .name').textContent === 'docscan.pdf')
  await thumbs(1)
  await back()
})

test('Word в PDF: предпросмотр документа и готового PDF', async () => {
  await open('Word в PDF', [file('word/report.docx'), file('word/letter.rtf')], 'Выбрать документы Word')
  await thumbs(1)
  await page.waitForSelector('text=Упрощённый вид')
  await shot('word')
  await page.click('.row:has-text("letter.rtf")')
  await page.waitForFunction(() => document.querySelector('.thumbs-tools .name').textContent === 'letter.rtf' && document.querySelector('.thumb img'), null, { timeout: 60_000 })
  await page.click('.row:has-text("report.docx")')
  await page.click('.btn.big')
  await page.waitForSelector('.progress-bar .done', { timeout: 60_000 })
  await page.waitForFunction(() => document.querySelector('.thumbs-tools .name').textContent === 'report.pdf' && document.querySelector('.thumb img'))
  await back()
})

test('PDF в Word: предпросмотр PDF и готового документа', async () => {
  await open('PDF в Word', [file('rich.pdf', 'rich2.pdf')])
  await thumbs(1)
  await page.click('.preset:has-text("Встроенный")')
  await page.click('.btn.big')
  await page.waitForSelector('.progress-bar .done', { timeout: 60_000 })
  await page.waitForFunction(() => document.querySelector('.thumbs-tools .name').textContent === 'rich2.docx' && document.querySelector('.thumb img'), null, { timeout: 30_000 })
  await shot('pdf2word')
  await back()
})

test('чужой файл через предпросмотр не открыть', async () => {
  const r = await page.evaluate(() => window.pdf.preview('/etc/hostname'))
  assert.deepEqual(r, { error: 'Нет доступа к файлу' })
})
