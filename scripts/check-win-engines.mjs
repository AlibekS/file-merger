// Проверка перед сборкой установщика Windows: встроенные движки должны быть на месте,
// иначе electron-builder без ошибок соберёт установщик с пустой папкой resources/bin.
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const dest = join(root, 'resources/bin/win')
const required = ['gs/bin/gswin64c.exe', 'gs/bin/gsdll64.dll', 'gs/lib', 'qpdf/bin/qpdf.exe']
const missing = required.filter((f) => !existsSync(join(dest, f)))
if (missing.length) {
  console.error(`✗ В resources/bin/win нет встроенных движков: ${missing.join(', ')}`)
  console.error('  Сначала выполните: npm run fetch:win-engines')
  process.exit(1)
}
console.log('✓ встроенные движки Windows на месте')
