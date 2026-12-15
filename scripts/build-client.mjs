/**
 * 把 client/src 下的源文件拼成 DSH 加载的单文件 client/client.js。
 *
 * 顺序：head（模块注册）→ app-top（exports/React/PKG 等基础）→ styles（CSS 数组）→
 *       app（组件与导出）。Chart.js 不在这里：它在首次画图时由 host 的
 *       /asset/chart.js 路由按需下发（见 scripts/inline-chart.mjs）。
 *
 *   node scripts/build-client.mjs
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const src = join(root, 'client', 'src')
const parts = ['head.js', 'app-top.js', 'styles.js', 'app.js']
for (const part of parts) {
  if (!existsSync(join(src, part))) {
    console.error('缺少 client/src/' + part)
    process.exit(1)
  }
}
const body = parts.map((part) => readFileSync(join(src, part), 'utf8').replace(/\n$/, '')).join('\n') + '\n'
const target = join(root, 'client', 'client.js')
writeFileSync(target, body, 'utf8')
console.log('构建完成：client/client.js → ' + Math.round(Buffer.byteLength(body) / 1024) + ' KB')
