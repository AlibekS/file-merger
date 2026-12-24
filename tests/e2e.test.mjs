// Сквозные тесты: запускают собранное приложение и проверяют движок через реальный IPC.
// Запуск: npm run build && python3 tests/make_fixtures.py && xvfb-run -a node --test tests/
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, statSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'

const require = createRequire(import.meta.url)
const { _electron } = require('playwright')

const root = resolve(import.meta.dirname, '..')
const fx = join(root, 'tests/.tmp/fixtures')
const outDir = join(root, 'tests/.tmp/out')
let app, page

/**
 * Локальный «сервер релизов» для проверки обновлений: отдаёт latest-linux.yml с версией feed.version
 * (null — 404, как у релиза без файла обновления) и сам файл новой версии.
 */
// Файл «новой версии» — безвредный скрипт: на Linux обновлятор запускает скачанный AppImage.
const feed = { version: null, file: Buffer.from('#!/bin/sh\nexit 0\n' + `# ${randomBytes(48).toString('hex')}\n`.repeat(30_000)) }
let feedServer
const feedSha = createHash('sha512').update(feed.file).digest('base64')
const updaterCache = join(homedir(), '.cache', 'pdf-studio-updater-test')

const pages = (p) => Number(execFileSync('qpdf', ['--show-npages', p]).toString())

/**
 * Запускает задание и ждёт его завершения, собирая прогресс файлов. id задания задаётся заранее,
 * как это делает интерфейс: событие о завершении может прийти раньше ответа startJob.
 */
async function runJob(job) {
  return page.evaluate(
    (job) =>
      new Promise((resolve) => {
        const files = {}
        const id = `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
        const offF = window.pdf.onFileProgress((list) => list.forEach((p) => (files[p.fileId] = p)))
        const offJ = window.pdf.onJobProgress((p) => {
          if (p.jobId === id && p.finished) {
            offF()
            offJ()
            setTimeout(() => resolve({ job: p, files }), 50)
          }
        })
        window.pdf.startJob({ ...job, jobId: id })
      }),
    job
  )
}

async function inspect(paths, passwords = {}, kind = 'pdf') {
  return page.evaluate(
    async ({ paths, passwords, kind }) => {
      const entries = await window.pdf.resolvePaths(paths, kind)
      return new Promise((resolve) => {
        const infos = {}
        const off = window.pdf.onInfo((list) => {
          list.forEach((i) => (infos[i.id] = i))
          if (Object.keys(infos).length === entries.length) {
            off()
            resolve(entries.map((e) => ({ ...e, info: infos[e.id] })))
          }
        })
        window.pdf.inspect(entries.map((e) => ({ id: e.id, path: e.path, password: passwords[e.name] })))
      })
    },
    { paths, passwords, kind }
  )
}

const jf = (e, extra = {}) => ({ id: e.id, path: e.path, name: e.name, size: e.size, pages: e.info?.pages, ...extra })

before(async () => {
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  rmSync(updaterCache, { recursive: true, force: true })
  feedServer = createServer((req, res) => {
    const name = `PDF-Studio-${feed.version}.AppImage`
    const url = req.url.split('?')[0]
    if (feed.version && url === '/latest-linux.yml') {
      res.setHeader('Content-Type', 'text/yaml')
      res.end(
        `version: ${feed.version}\nfiles:\n  - url: ${name}\n    sha512: ${feedSha}\n    size: ${feed.file.length}\n` +
          `path: ${name}\nsha512: ${feedSha}\nreleaseDate: '2026-01-01T00:00:00.000Z'\n`
      )
    } else if (feed.version && url === `/${name}`) {
      res.setHeader('Content-Length', feed.file.length)
      let off = 0
      const tick = () => {
        if (off >= feed.file.length) return res.end()
        res.write(feed.file.subarray(off, (off += 128 * 1024)))
        setTimeout(tick, 120)
      }
      tick()
    } else {
      res.statusCode = 404
      res.end('not found')
    }
  })
  await new Promise((r) => feedServer.listen(0, '127.0.0.1', r))
  // обновлятор Linux заменяет файл AppImage — подставляем заглушку
  const appImage = join(outDir, 'fake.AppImage')
  writeFileSync(appImage, 'old')
  app = await _electron.launch({
    executablePath: require('electron'),
    args: ['--no-sandbox', root],
    env: {
      ...process.env,
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
      PDFSTUDIO_UPDATE_FEED: `http://127.0.0.1:${feedServer.address().port}/`,
      PDFSTUDIO_NO_AUTO_UPDATE_CHECK: '1',
      APPIMAGE: appImage
    }
  })
  page = await app.firstWindow()
  await page.waitForSelector('.tool-card')
})

after(async () => {
  await app?.close()
  feedServer?.close()
  rmSync(updaterCache, { recursive: true, force: true })
})

test('главный экран: пять карточек', async () => {
  const titles = await page.$$eval('.tool-card h2', (els) => els.map((e) => e.textContent))
  assert.deepEqual(titles, ['Объединить PDF', 'Разделить PDF', 'Сжать PDF', 'Word в PDF', 'PDF в Word'])
})

test('анализ: страницы, пароль, повреждённый файл, папки', async () => {
  const res = await inspect([fx])
  const by = Object.fromEntries(res.map((r) => [r.path.replace(fx + '/', ''), r.info]))
  assert.equal(by['text.pdf'].pages, 12)
  assert.equal(by['scan.pdf'].pages, 4)
  assert.ok(by['scan.pdf'].stats.imageBytes > 5_000_000, 'изображения скана найдены')
  assert.equal(by['locked.pdf'].needsPassword, true)
  assert.ok(by['broken.pdf'].error, 'повреждённый файл помечен ошибкой')
  assert.ok(by['folder/a.pdf'] && by['folder/sub/b.pdf'], 'папка обойдена рекурсивно')
  assert.ok(!Object.keys(by).some((k) => k.endsWith('.txt')))

  const [locked] = await inspect([join(fx, 'locked.pdf')], { 'locked.pdf': 'secret' })
  assert.equal(locked.info.passwordOk, true)
  assert.equal(locked.info.pages, 12)
})

test('сжатие: три пресета уменьшают скан', async () => {
  const [scan] = await inspect([join(fx, 'scan.pdf')])
  const { estimateCompressed } = await import('../src/shared/estimate.ts').catch((e) => (console.log(e.message), {}))
  for (const preset of ['light', 'medium', 'ultra']) {
    const dir = join(outDir, `compress-${preset}`)
    mkdirSync(dir, { recursive: true })
    const { files } = await runJob({ kind: 'compress', preset, output: { mode: 'folder', dir }, files: [jf(scan)] })
    const r = files[scan.id]
    assert.ok(['done', 'optimal'].includes(r.status), `${preset}: ${r.status} ${r.message ?? ''}`)
    assert.ok(existsSync(r.outputPath))
    assert.equal(pages(r.outputPath), 4)
    if (estimateCompressed) {
      const est = estimateCompressed(scan.info.stats, preset)
      console.log(`${preset}: ${scan.size} → факт ${r.outputSize}, прогноз ${est}`)
    }
    if (preset !== 'light') assert.ok(r.outputSize < scan.size * 0.5, `${preset} сжал: ${r.outputSize}`)
  }
})

test('сжатие: уже сжатый файл → копия оригинала, зашифрованный без пароля → locked', async () => {
  const dir = join(outDir, 'compress-misc')
  const [text, locked, broken] = await inspect([join(fx, 'text.pdf'), join(fx, 'locked.pdf'), join(fx, 'broken.pdf')])
  const { files, job } = await runJob({
    kind: 'compress',
    preset: 'light',
    output: { mode: 'folder', dir },
    files: [jf(text), jf(locked), jf(broken)]
  })
  assert.equal(job.done, 3)
  assert.ok(['done', 'optimal'].includes(files[text.id].status))
  assert.equal(files[locked.id].status, 'locked')
  assert.equal(files[broken.id].status, 'error')
  // честный итог: не «Готово» для всех, а 1 успешно и 2 с ошибкой
  assert.equal(job.succeeded, 1)
  assert.equal(job.failed, 2)

  const { job: bad } = await runJob({ kind: 'compress', preset: 'light', output: { mode: 'folder', dir }, files: [jf(broken)] })
  assert.equal(bad.succeeded, 0)
  assert.equal(bad.failed, 1)

  const { files: f2 } = await runJob({
    kind: 'compress',
    preset: 'medium',
    output: { mode: 'folder', dir },
    files: [jf(locked, { password: 'secret' })]
  })
  assert.ok(['done', 'optimal'].includes(f2[locked.id].status), f2[locked.id].message)
})

test('сжатие в исходную папку добавляет суффикс _compressed', async () => {
  const src = join(outDir, 'src')
  mkdirSync(src, { recursive: true })
  execFileSync('cp', [join(fx, 'scan.pdf'), join(src, 'doc.pdf')])
  const [e] = await inspect([join(src, 'doc.pdf')])
  const { files } = await runJob({ kind: 'compress', preset: 'ultra', output: { mode: 'source' }, files: [jf(e)] })
  assert.equal(files[e.id].outputPath, join(src, 'doc_compressed.pdf'))
  assert.ok(existsSync(join(src, 'doc.pdf')), 'оригинал не тронут')
})

test('объединение сохраняет порядок и число страниц', async () => {
  const list = await inspect([join(fx, 'text.pdf'), join(fx, 'scan.pdf'), join(fx, 'locked.pdf')], { 'locked.pdf': 'secret' })
  const { job } = await runJob({
    kind: 'merge',
    fileName: 'merged_document.pdf',
    output: { mode: 'folder', dir: outDir },
    files: list.map((e) => jf(e, e.name === 'locked.pdf' ? { password: 'secret' } : {}))
  })
  assert.equal(job.outputPath, join(outDir, 'merged_document.pdf'))
  assert.equal(pages(job.outputPath), 12 + 4 + 12)
})

test('разделение: все страницы, диапазоны, визуальный выбор', async () => {
  const [text] = await inspect([join(fx, 'text.pdf')])
  const d1 = join(outDir, 'split-all')
  await runJob({ kind: 'split', mode: 'all', combine: false, output: { mode: 'folder', dir: d1 }, files: [jf(text)] })
  const names = readdirSync(join(d1, 'text_split'))
  assert.equal(names.length, 12)
  assert.ok(names.includes('page_001.pdf') && names.includes('page_012.pdf'))

  const d2 = join(outDir, 'split-ranges')
  await runJob({ kind: 'split', mode: 'ranges', ranges: '1-3, 5, 10-', combine: false, output: { mode: 'folder', dir: d2 }, files: [jf(text)] })
  const r = readdirSync(join(d2, 'text_split')).sort()
  assert.deepEqual(r, ['text_pages_1-3.pdf', 'text_pages_10-12.pdf', 'text_pages_5.pdf'])
  assert.equal(pages(join(d2, 'text_split', 'text_pages_10-12.pdf')), 3)

  const d3 = join(outDir, 'split-combined')
  await runJob({ kind: 'split', mode: 'ranges', ranges: '1-3, 5', combine: true, output: { mode: 'folder', dir: d3 }, files: [jf(text)] })
  assert.equal(pages(join(d3, 'text_split.pdf')), 4)

  const d4 = join(outDir, 'split-visual')
  await runJob({ kind: 'split', mode: 'visual', combine: true, pagesByFile: { [text.id]: [2, 4, 6] }, output: { mode: 'folder', dir: d4 }, files: [jf(text)] })
  assert.equal(pages(join(d4, 'text_split.pdf')), 3)

  // страницы за пределами документа (выбраны на другом, длинном файле) отбрасываются, а не роняют qpdf
  const d5 = join(outDir, 'split-visual-clamp')
  const pagesOut = [2, 3, ...Array.from({ length: 70 }, (_, i) => i + 11)]
  const { files } = await runJob({ kind: 'split', mode: 'visual', combine: true, pagesByFile: { [text.id]: pagesOut }, output: { mode: 'folder', dir: d5 }, files: [jf(text)] })
  assert.equal(files[text.id].status, 'done', files[text.id].message)
  assert.equal(pages(join(d5, 'text_split.pdf')), 4)
})

test('отмена останавливает пакет', async () => {
  const many = Array.from({ length: 40 }, () => join(fx, 'scan.pdf'))
  const [scan] = await inspect([join(fx, 'scan.pdf')])
  const dir = join(outDir, 'cancel')
  const files = many.map((p, i) => jf({ ...scan, id: `c${i}` }))
  const result = page.evaluate(
    (job) =>
      new Promise((resolve) => {
        let id = null
        const off = window.pdf.onJobProgress((p) => {
          if (p.jobId === id && p.finished) {
            off()
            resolve(p)
          }
        })
        window.pdf.startJob(job).then((x) => {
          id = x
          setTimeout(() => window.pdf.cancelJob(x), 400)
        })
      }),
    { kind: 'compress', preset: 'medium', output: { mode: 'folder', dir }, files }
  )
  const p = await result
  assert.equal(p.cancelled, true)
  const produced = existsSync(dir) ? readdirSync(dir) : []
  assert.ok(produced.length < 40, `обработано до отмены: ${produced.length}`)
  assert.ok(!produced.some((n) => n.endsWith('.part')), 'нет недописанных файлов')
})

test('прогноз по пробному сжатию точен (±35%)', async () => {
  for (const name of ['scan.pdf', 'docscan.pdf']) {
    const [e] = await inspect([join(fx, name)])
    const ratios = await page.evaluate(
      (f) =>
        new Promise((resolve) => {
          const off = window.pdf.onRatios((list) => {
            const r = list.find((x) => x.id === f.id)
            if (r) {
              off()
              resolve(r.ratios)
            }
          })
          window.pdf.sample([f])
        }),
      { id: e.id, path: e.path, pages: e.info.pages }
    )
    assert.ok(ratios, 'пробное сжатие выполнено')
    for (const preset of ['medium', 'ultra']) {
      const dir = join(outDir, `acc-${preset}`)
      const { files } = await runJob({ kind: 'compress', preset, output: { mode: 'folder', dir }, files: [jf(e)] })
      const actual = files[e.id].outputSize
      const predicted = e.size * ratios[preset]
      console.log(`${name} ${preset}: прогноз ${Math.round(predicted)}, факт ${actual}`)
      assert.ok(Math.abs(predicted - actual) / actual < 0.35, `${name}/${preset}: ${predicted} vs ${actual}`)
    }
  }
})

const wfx = join(fx, 'word')
const pdfInfo = (p) => execFileSync('qpdf', ['--json', '--json-key=pages', p]).toString()
const pageBoxes = (p) => {
  const out = execFileSync('gs', ['-q', '-dNODISPLAY', '-dNOSAFER', '-c', `(${p}) (r) file runpdfbegin 1 1 pdfpagecount { pdfgetpage /MediaBox pget pop == } for quit`]).toString()
  return out.trim().split(/\n/).map((l) => l.replace(/[\[\]]/g, '').trim().split(/\s+/).map(Number))
}

test('Word в PDF: поиск документов и проверка файлов', async () => {
  const res = await inspect([wfx], {}, 'word')
  const by = Object.fromEntries(res.map((r) => [r.path.replace(wfx + '/', ''), r.info]))
  assert.deepEqual(Object.keys(by).sort(), ['broken.docx', 'letter.rtf', 'locked.docx', 'report.docx', 'sub/short.docx'])
  assert.ok(!by['report.docx'].error)
  assert.match(by['broken.docx'].error, /повреждён/)
  assert.match(by['locked.docx'].error, /паролем/)
  const tools = await page.evaluate(() => window.pdf.tools())
  assert.equal(tools.msWord, false)
  assert.ok(tools.libreoffice, 'LibreOffice найден')
})

test('Word в PDF: LibreOffice', async () => {
  const list = await inspect([join(wfx, 'report.docx'), join(wfx, 'letter.rtf'), join(wfx, 'sub/short.docx')], {}, 'word')
  const dir = join(outDir, 'word-lo')
  const { files, job } = await runJob({ kind: 'word', engine: 'libreoffice', output: { mode: 'folder', dir }, files: list.map((e) => jf(e)) })
  assert.equal(job.done, 3)
  for (const e of list) assert.equal(files[e.id].status, 'done', `${e.name}: ${files[e.id].message ?? ''}`)
  const report = files[list[0].id].outputPath
  assert.equal(report, join(dir, 'report.pdf'))
  assert.ok(pages(report) >= 4, `страниц: ${pages(report)}`)
  assert.equal(pages(join(dir, 'letter.pdf')), 1)
  const boxes = pageBoxes(report)
  assert.ok(boxes.at(-1)[2] > boxes.at(-1)[3], 'последняя страница альбомная')
  assert.ok(boxes[0][2] < boxes[0][3], 'первая страница книжная')
  assert.ok(!readdirSync(dir).some((n) => n.startsWith('.pdfstudio')), 'временные файлы убраны')

  // В исходную папку: рядом с документом, существующий PDF не перезаписывается.
  const src = join(outDir, 'word-src')
  mkdirSync(src, { recursive: true })
  execFileSync('cp', [join(wfx, 'sub/short.docx'), join(src, 'short.docx')])
  const [e] = await inspect([join(src, 'short.docx')], {}, 'word')
  const r1 = await runJob({ kind: 'word', engine: 'libreoffice', output: { mode: 'source' }, files: [jf(e)] })
  const r2 = await runJob({ kind: 'word', engine: 'libreoffice', output: { mode: 'source' }, files: [jf(e)] })
  assert.equal(r1.files[e.id].outputPath, join(src, 'short.pdf'))
  assert.equal(r2.files[e.id].outputPath, join(src, 'short (2).pdf'))
})

test('Word в PDF: встроенный движок', async () => {
  const [report, rtf] = await inspect([join(wfx, 'report.docx'), join(wfx, 'letter.rtf')], {}, 'word')
  const dir = join(outDir, 'word-builtin')
  const { files } = await runJob({ kind: 'word', engine: 'builtin', output: { mode: 'folder', dir }, files: [jf(report), jf(rtf)] })
  assert.equal(files[report.id].status, 'done', files[report.id].message)
  assert.equal(files[rtf.id].status, 'error')
  const out = files[report.id].outputPath
  const n = pages(out)
  assert.ok(n >= 5 && n <= 12, `страниц: ${n}`)
  const boxes = pageBoxes(out)
  // шаблон python-docx — формат Letter
  assert.ok(Math.abs(boxes[0][2] - 612) < 3 && Math.abs(boxes[0][3] - 792) < 3, `Letter: ${boxes[0]}`)
  assert.ok(boxes.at(-1)[2] > boxes.at(-1)[3], 'последняя страница альбомная')
  const text = execFileSync('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=txtwrite', '-sOutputFile=-', out]).toString()
  assert.match(text, /Отчёт о проверке конвертации/)
  assert.match(text, /Позиция 80/)
  assert.match(text, /Альбомная страница/)
})

test('мгновенно завершённое задание (диапазон вне документа) не теряет событие о завершении', async () => {
  const [text] = await inspect([join(fx, 'text.pdf')])
  const dir = join(outDir, 'split-outside')
  // Задание без единого await: прогресс «finished» уходит раньше ответа на startJob.
  const r = await page.evaluate(
    (job) =>
      new Promise((resolve) => {
        const id = 'race-test-1'
        let finished = null
        let replied = null
        const off = window.pdf.onJobProgress((p) => {
          if (p.jobId === id && p.finished) {
            finished = p
            off()
            if (replied) resolve({ finished, replied })
          }
        })
        window.pdf.startJob({ ...job, jobId: id }).then((x) => {
          replied = x
          if (finished) resolve({ finished, replied })
        })
        setTimeout(() => resolve({ finished, replied, timeout: true }), 10_000)
      }),
    { kind: 'split', mode: 'ranges', ranges: '50-60', combine: false, output: { mode: 'folder', dir }, files: [jf(text)] }
  )
  assert.ok(!r.timeout, 'задание завершилось')
  assert.equal(r.replied, 'race-test-1', 'main-процесс принял id интерфейса')
  assert.equal(r.finished.finished, true)
  assert.equal(r.finished.succeeded, 0)
})

test('объединение: файл без пароля помечается «locked», а не ошибкой', async () => {
  const list = await inspect([join(fx, 'text.pdf'), join(fx, 'locked.pdf')])
  const { files, job } = await runJob({
    kind: 'merge',
    fileName: 'merged_locked.pdf',
    output: { mode: 'folder', dir: join(outDir, 'merge-locked') },
    files: list.map((e) => jf(e))
  })
  const [text, locked] = list
  assert.equal(files[locked.id].status, 'locked', files[locked.id].message)
  assert.equal(files[text.id].status, 'ready')
  assert.equal(job.failed, 1)
})

test('имена: «%d» и точки в путях, имена устройств Windows', async () => {
  const src = join(outDir, '100%done')
  mkdirSync(src, { recursive: true })
  execFileSync('cp', [join(fx, 'text.pdf'), join(src, 'Договор 1.2.pdf')])
  const [e] = await inspect([join(src, 'Договор 1.2.pdf')])
  const r1 = await runJob({ kind: 'split', mode: 'all', combine: false, output: { mode: 'source' }, files: [jf(e)] })
  assert.equal(r1.files[e.id].status, 'done', r1.files[e.id].message)
  assert.equal(r1.files[e.id].outputPath, join(src, 'Договор 1.2_split'))
  assert.equal(readdirSync(join(src, 'Договор 1.2_split')).length, 12)
  // повторно — папка с суффиксом в конце имени, а не «Договор 1 (2).2_split»
  const r2 = await runJob({ kind: 'split', mode: 'all', combine: false, output: { mode: 'source' }, files: [jf(e)] })
  assert.equal(r2.files[e.id].outputPath, join(src, 'Договор 1.2_split (2)'))

  const dir = join(outDir, 'names')
  const [a, b] = await inspect([join(fx, 'text.pdf'), join(fx, 'scan.pdf')])
  const m1 = await runJob({ kind: 'merge', fileName: 'nul', output: { mode: 'folder', dir }, files: [jf(a), jf(b)] })
  assert.equal(m1.job.outputPath, join(dir, '_nul.pdf'))
  const m2 = await runJob({ kind: 'merge', fileName: '.pdf', output: { mode: 'folder', dir }, files: [jf(a), jf(b)] })
  assert.equal(m2.job.outputPath, join(dir, 'merged_document.pdf'))
  const m3 = await runJob({ kind: 'merge', fileName: '.pdf', output: { mode: 'folder', dir }, files: [jf(a), jf(b)] })
  assert.equal(m3.job.outputPath, join(dir, 'merged_document (2).pdf'))
})

/** Структура .docx через python-docx: абзацы, разделы, рисунки. */
function readDocx(p) {
  const script = `
import json, sys, docx
d = docx.Document(sys.argv[1])
paras = [{"text": p.text, "align": str(p.alignment), "bold": any(r.bold for r in p.runs if r.text.strip())} for p in d.paragraphs if p.text.strip()]
secs = [{"w": s.page_width.pt, "h": s.page_height.pt} for s in d.sections]
print(json.dumps({"paras": paras, "sections": secs, "images": len(d.inline_shapes), "title": d.core_properties.title}))
`
  return JSON.parse(execFileSync('python3', ['-c', script, p]).toString())
}

/** Документ открывается LibreOffice — проверка, что .docx корректен. */
function docxPages(p, dir) {
  execFileSync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', dir, p], { stdio: 'ignore', timeout: 120_000 })
  return pages(join(dir, p.split('/').pop().replace(/\.docx$/, '.pdf')))
}

test('PDF в Word: встроенный движок', async () => {
  const [rich, text, scan] = await inspect([join(fx, 'rich.pdf'), join(fx, 'text.pdf'), join(fx, 'scan.pdf')])
  const dir = join(outDir, 'pdf2word-builtin')
  const { files, job } = await runJob({
    kind: 'pdf2word',
    engine: 'builtin',
    output: { mode: 'folder', dir },
    files: [jf(rich), jf(text), jf(scan)]
  })
  for (const e of [rich, text, scan]) assert.equal(files[e.id].status, 'done', `${e.name}: ${files[e.id].message ?? ''}`)
  assert.equal(job.succeeded, 3)
  assert.equal(files[rich.id].outputPath, join(dir, 'rich.docx'))

  const d = readDocx(join(dir, 'rich.docx'))
  const all = d.paras.map((p) => p.text).join('\n')
  assert.equal(d.sections.length, 2, 'раздел на каждую страницу')
  assert.ok(d.sections[1].w > d.sections[1].h, 'вторая страница альбомная')
  assert.ok(Math.abs(d.sections[0].w - 595.3) < 1, `A4: ${d.sections[0].w}`)
  const title = d.paras.find((p) => /Отчёт о конвертации|Conversion report/.test(p.text))
  assert.ok(title, all)
  assert.ok(title.bold, 'заголовок жирный')
  assert.match(title.align, /CENTER/)
  assert.ok(d.paras.some((p) => /Важный вывод|Key finding/.test(p.text) && p.bold), 'жирный подзаголовок')
  // абзац собран из нескольких строк, а не разбит построчно
  const first = d.paras.find((p) => /^(Первый абзац|The first paragraph)/.test(p.text))
  assert.ok(first && first.text.length > 200 && /#1\.$/.test(first.text), first?.text)
  assert.ok(/Текст после рисунка|Text after the picture/.test(all))
  assert.equal(d.images, 1, 'рисунок перенесён')
  assert.match(d.title ?? '', /Отчёт для конвертации|Conversion report/)

  const t = readDocx(join(dir, 'text.docx'))
  assert.equal(t.sections.length, 12)
  assert.ok(t.paras.some((p) => /Line 39: lorem ipsum dolor sit amet, consectetur adipiscing elit 11-39/.test(p.text)))
  const s = readDocx(join(dir, 'scan.docx'))
  assert.equal(s.images, 4, 'страницы-сканы сохранены картинками')

  const check = join(dir, 'check')
  assert.ok(docxPages(join(dir, 'rich.docx'), check) >= 2, 'документ открывается в LibreOffice')
  assert.ok(!readdirSync(dir).some((n) => n.startsWith('.pdfstudio')), 'временные файлы убраны')
})

test('PDF в Word: пароль и LibreOffice', async () => {
  const [locked] = await inspect([join(fx, 'rich-locked.pdf')])
  assert.equal(locked.info.needsPassword, true)
  const dir = join(outDir, 'pdf2word-locked')
  const r0 = await runJob({ kind: 'pdf2word', engine: 'builtin', output: { mode: 'folder', dir }, files: [jf(locked)] })
  assert.equal(r0.files[locked.id].status, 'locked', r0.files[locked.id].message)
  for (const engine of ['builtin', 'libreoffice']) {
    const { files } = await runJob({
      kind: 'pdf2word',
      engine,
      output: { mode: 'folder', dir: join(dir, engine) },
      files: [jf(locked, { password: 'secret' })]
    })
    assert.equal(files[locked.id].status, 'done', `${engine}: ${files[locked.id].message ?? ''}`)
    const xml = execFileSync('unzip', ['-p', files[locked.id].outputPath, 'word/document.xml']).toString()
    assert.match(xml, /Важный вывод|Key finding/, engine)
    assert.ok(!readdirSync(join(dir, engine)).some((n) => n.startsWith('.pdfstudio')), `${engine}: временные файлы убраны`)
  }
})

test('PDF в Word: список с выступом, крупный рисунок с подписью, пароль владельца', async () => {
  const [layout, owner] = await inspect([join(fx, 'layout.pdf'), join(fx, 'owner-locked.pdf')])
  assert.equal(owner.info.needsPassword, false, 'пароль владельца не требует ввода')
  const dir = join(outDir, 'pdf2word-layout')
  const { files } = await runJob({ kind: 'pdf2word', engine: 'builtin', output: { mode: 'folder', dir }, files: [jf(layout)] })
  assert.equal(files[layout.id].status, 'done', files[layout.id].message)
  const xml = execFileSync('unzip', ['-p', files[layout.id].outputPath, 'word/document.xml']).toString()
  // пункт списка: маркер на поле, текст — на 18 пт правее (360 twip), а не на 36 пт
  const para = xml.split('</w:p>').find((p) => /#1\./.test(p))
  const ind = /<w:ind w:left="(\d+)" w:hanging="(\d+)"/.exec(para ?? '')
  assert.ok(ind, `выступ у пункта списка: ${para?.slice(0, 300)}`)
  assert.ok(Math.abs(Number(ind[1]) - 360) <= 40, `w:left=${ind[1]}`)
  assert.ok(Math.abs(Number(ind[2]) - 360) <= 40, `w:hanging=${ind[2]}`)
  // схема почти на весь лист с подписью под ней сохраняется
  assert.equal((xml.match(/<pic:pic\b/g) ?? []).length, 1, 'крупный рисунок не потерян')
  assert.match(xml, /Рис\. 1\.|Figure 1\./)

  // PDF только с паролем владельца: перед Word/LibreOffice снимается шифрование
  for (const engine of ['builtin', 'libreoffice']) {
    const { files: f2 } = await runJob({ kind: 'pdf2word', engine, output: { mode: 'folder', dir: join(dir, engine) }, files: [jf(owner)] })
    assert.equal(f2[owner.id].status, 'done', `${engine}: ${f2[owner.id].message ?? ''}`)
    const x = execFileSync('unzip', ['-p', f2[owner.id].outputPath, 'word/document.xml']).toString()
    assert.match(x, /Пункт списка|A list item/, engine)
    assert.ok(!readdirSync(join(dir, engine)).some((n) => n.startsWith('.pdfstudio')), `${engine}: временные файлы убраны`)
  }
})

test('PDF в Word: повторяющаяся картинка хранится в документе один раз', async () => {
  const [e] = await inspect([join(fx, 'extra/logos.pdf')])
  const { files } = await runJob({ kind: 'pdf2word', engine: 'builtin', output: { mode: 'folder', dir: join(outDir, 'logos') }, files: [jf(e)] })
  const out = files[e.id].outputPath
  const list = execFileSync('unzip', ['-Z1', out]).toString()
  assert.equal(list.match(/word\/media\//g).length, 1, list)
  const xml = execFileSync('unzip', ['-p', out, 'word/document.xml']).toString()
  assert.equal(xml.match(/<a:blip /g).length, 12)
  execFileSync('unzip', ['-tq', out])
})

test('Word в PDF: длинный документ без разрывов делится на листы целиком и по порядку', async () => {
  const [e] = await inspect([join(fx, 'extra/long.docx')], {}, 'word')
  const { files } = await runJob({ kind: 'word', engine: 'builtin', output: { mode: 'folder', dir: join(outDir, 'long') }, files: [jf(e)] })
  assert.equal(files[e.id].status, 'done', files[e.id].message)
  const text = execFileSync('pdftotext', ['-layout', files[e.id].outputPath, '-'], { maxBuffer: 1e8 }).toString()
  const order = [...text.matchAll(/Paragraph-(\d+)|Row-(\d+)|The-End/g)].map((m) => (m[1] ? Number(m[1]) : m[2] ? 1000 + Number(m[2]) : 9999))
  assert.deepEqual(order, [...Array(600).keys(), ...Array.from({ length: 200 }, (_, i) => 1000 + i), 9999])
  assert.ok(pages(files[e.id].outputPath) > 30)
})

test('пробное сжатие уступает заданию и не продолжается для сжатых файлов', async () => {
  const src = join(outDir, 'sampling')
  mkdirSync(src, { recursive: true })
  for (let i = 0; i < 6; i++) writeFileSync(join(src, `s${i}.pdf`), readFileSync(join(fx, 'scan.pdf')))
  const list = await inspect([src])
  await page.evaluate((l) => {
    window.__ratios = []
    window.pdf.onRatios((r) => window.__ratios.push(...r.map((x) => x.id)))
    void window.pdf.sample(l, 'sampling')
  }, list.map((e) => ({ id: e.id, path: e.path, pages: e.info.pages })))
  const { job } = await runJob({ kind: 'compress', preset: 'ultra', output: { mode: 'folder', dir: join(outDir, 'sampled') }, files: list.map((e) => jf(e)) })
  assert.equal(job.succeeded, 6)
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(await page.evaluate(() => window.__ratios.length), 0)
  assert.ok(!readdirSync(tmpdir()).some((n) => n.startsWith('pdfstudio-sample-')), 'пробных файлов не осталось')
})

test('миниатюры: документ на 5000 страниц — в DOM только видимые', async () => {
  const big = join(outDir, 'big.pdf')
  execFileSync('qpdf', ['--empty', '--pages', ...Array(417).fill(join(fx, 'text.pdf')), '--', big])
  await app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] })
  }, big)
  await page.click('.tool-card:has-text("Разделить PDF")')
  await page.click('text=Визуальный выбор')
  await page.click('text=Выбрать PDF файлы')
  await page.waitForSelector('.thumb img', { timeout: 30_000 })
  await page.$eval('.thumbs', (el) => (el.scrollTop = el.scrollHeight / 2))
  // после прокрутки: видны и нарисованы страницы середины документа
  await page.waitForFunction(() => Number(document.querySelector('.thumb').textContent) > 2000 && document.querySelectorAll('.thumb img').length > 5, null, { timeout: 30_000 })
  const { nodes, first } = await page.$$eval('.thumb', (els) => ({ nodes: els.length, first: Number(els[0].textContent) }))
  assert.ok(nodes > 0 && nodes < 120, `узлов в DOM: ${nodes}`)
  assert.ok(first > 2000, `видна середина документа: ${first}`)
  await page.click('text=Назад')
  await page.waitForSelector('.tool-card')
})

test('обновление: проверка, ошибка, новая версия, загрузка', async () => {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  await page.waitForSelector('.version-line')
  assert.match(await page.textContent('.version-line'), new RegExp(`PDF Studio v${version.replace(/\./g, '\\.')}`))

  // в релизе нет latest.yml → понятная ошибка, а не зависание
  feed.version = null
  await page.click('.version-line >> text=Проверить обновления')
  await page.waitForSelector('.update-card[data-state="error"]')
  assert.match(await page.textContent('.update-card'), /Не удалось проверить обновления.*Сведения о новой версии пока недоступны/s)
  await page.click('.update-card >> text=Закрыть')
  await page.waitForSelector('.update-card', { state: 'detached' })

  // на сервере та же или более старая версия
  feed.version = '1.0.0'
  await page.click('.version-line >> text=Проверить обновления')
  await page.waitForSelector('.version-line:has-text("У вас последняя версия")')
  assert.equal(await page.$('.update-card'), null)

  // новая версия: плашка → «Обновить» → загрузка → «Перезапустить»
  feed.version = '9.9.9'
  await page.click('.version-line >> text=Проверить обновления')
  await page.waitForSelector('.update-card:has-text("Доступна новая версия v9.9.9")')
  await page.click('.update-card >> text=Обновить')
  // «Скрыть» во время загрузки: события прогресса не должны возвращать плашку
  await page.waitForSelector('.update-card[data-state="downloading"]:has-text("%")')
  await page.click('.update-card >> text=Скрыть')
  await page.waitForSelector('.update-card', { state: 'detached' })
  await new Promise((r) => setTimeout(r, 800))
  assert.equal(await page.$('.update-card[data-state="downloading"]'), null, 'плашка загрузки осталась скрытой')
  assert.match(await page.textContent('.version-line'), /Загрузка v9\.9\.9: \d+%/)
  // конец загрузки — новое событие: плашка «готово» появляется снова
  await page.waitForSelector('.update-card:has-text("Обновление v9.9.9 готово")', { timeout: 60_000 })
  assert.ok(await page.$('.update-card >> text=Перезапустить'))
  const pending = join(updaterCache, 'pending')
  const downloaded = readdirSync(pending).find((n) => n.endsWith('.AppImage'))
  assert.ok(downloaded, 'файл обновления скачан')
  assert.equal(createHash('sha512').update(readFileSync(join(pending, downloaded))).digest('base64'), feedSha)
  await page.click('.update-card >> text=Позже')
  await page.waitForSelector('.update-card', { state: 'detached' })
  assert.match(await page.textContent('.version-line'), /v9\.9\.9 загружена/)
})
