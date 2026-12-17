#!/usr/bin/env node
// Проверка версии перед выпуском релиза. Версия приложения — только поле version в package.json:
// по ней собираются имена файлов, app.getVersion() и latest.yml, а обновлятор сравнивает её
// с версией последнего релиза. Поэтому тег релиза обязан ей совпадать, а сама версия — расти.
//
//   node scripts/check-release-version.mjs [--tag v1.2.0] [--released "v1.0.4 v1.1.0"]
//
// --tag       тег, из которого собирается релиз (refs/tags/… тоже подойдёт): должен быть v<version>;
// --released  теги опубликованных релизов через пробел (кроме собираемого): новая версия должна быть
//             больше наибольшей из них — по номеру версии, а не по дате публикации.
// Печатает версию; в GitHub Actions также пишет version=… и tag=… в $GITHUB_OUTPUT.
import { appendFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

function fail(msg) {
  console.error(`✖ ${msg}`)
  process.exit(1)
}

function arg(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? (process.argv[i + 1] ?? '').trim() : ''
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/
const m = SEMVER.exec(version ?? '')
if (!m) fail(`package.json: version «${version}» — нужна версия вида 1.2.3 (без «v» и суффиксов)`)

const tag = arg('--tag').replace(/^refs\/tags\//, '')
if (tag && tag !== `v${version}`) {
  fail(
    `Тег ${tag} не совпадает с версией в package.json (${version}).\n` +
      `  Выпускайте релиз командой «npm version patch|minor|major» и «git push --follow-tags»:\n` +
      `  она сама меняет version и ставит тег v<version>.`
  )
}

const cmp = (a, b) => [1, 2, 3].map((i) => Math.sign(Number(a[i]) - Number(b[i]))).find((d) => d !== 0) ?? 0
const released = arg('--released')
  .split(/\s+/)
  .map((t) => SEMVER.exec(t.replace(/^v/, '')))
  .filter(Boolean)
  .sort(cmp)
const latest = released[released.length - 1]
if (latest && cmp(m, latest) <= 0) {
  fail(
    `Версия ${version} не больше последнего релиза ${latest[0]}: установленные программы не увидят обновления.\n` +
      `  Увеличьте version в package.json (npm version patch|minor|major).`
  )
}

console.log(version)
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\ntag=v${version}\n`)
}
