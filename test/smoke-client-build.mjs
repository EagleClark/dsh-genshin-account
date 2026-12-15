/**
 * 构建一致性：client/client.js 必须等于 client/src 各源文件按顺序拼出的结果。
 * 改了源文件忘记 build 时，这里会先拦住。
 *   node test/smoke-client-build.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'client', 'src')
const parts = ['head.js', 'app-top.js', 'styles.js', 'app.js']
let fails = 0
const check = (name, condition, detail) => {
  if (condition) return
  fails += 1
  console.error('FAILED: ' + name + (detail ? ' :: ' + detail : ''))
}

const expected = parts.map((part) => readFileSync(join(src, part), 'utf8').replace(/\n$/, '')).join('\n') + '\n'
const built = readFileSync(join(root, 'client', 'client.js'), 'utf8')
check('client.js 与 src 一致（改完记得 npm run build:client）', built === expected, 'len ' + built.length + ' vs ' + expected.length)

const app = readFileSync(join(src, 'app.js'), 'utf8')
const styles = readFileSync(join(src, 'styles.js'), 'utf8')
check('样式已拆分到 styles.js', styles.includes('var CSS = [') && styles.length > 30000, String(styles.length))
check('app.js 不再包含 Chart.js 本体', !app.includes('Chart.js v') && !built.includes('Chart.js v'), String(app.length))
check('Chart.js 作为独立资产存在', readFileSync(join(root, 'client', 'chart.umd.js'), 'utf8').includes('Chart.js v'))
check('首次画图时按需加载', app.includes('asset/chart.js') && app.includes('function loadChartLib'), 'lazy loader missing')
check('模块注册在 head.js', readFileSync(join(src, 'head.js'), 'utf8').includes('__ModuleLoader__.load'))

if (fails) {
  process.exitCode = 1
} else {
  console.log('client build: 4 checks passed')
}
