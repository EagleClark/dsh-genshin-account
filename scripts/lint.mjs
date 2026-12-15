/**
 * 轻量 lint：对所有手写 JS 做 node --check，对 JSON 数据做解析校验。
 * 不替代测试，只是把"语法写坏 / JSON 写坏"挡在提交前。
 *   node scripts/lint.mjs
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const walk = (dir, exts) => {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, exts))
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full)
  }
  return out
}

const jsFiles = [
  ...walk(join(root, 'lib'), ['.js']),
  ...walk(join(root, 'scripts'), ['.mjs']),
  ...walk(join(root, 'test'), ['.mjs']),
  join(root, 'client', 'client.js'),
]
const jsonFiles = [
  join(root, 'package.json'),
  ...walk(join(root, 'data'), ['.json']),
]

const fails = []
for (const file of jsFiles) {
  if (!statSync(file).isFile()) continue
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
  if (result.status !== 0) fails.push(relative(root, file) + ': ' + (result.stderr || '').split('\n').slice(0, 2).join(' '))
}
for (const file of jsonFiles) {
  try {
    JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    fails.push(relative(root, file) + ': ' + error.message)
  }
}

if (fails.length) {
  console.error('lint FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log(`lint: ${jsFiles.length} JS files + ${jsonFiles.length} JSON files ok`)
}
