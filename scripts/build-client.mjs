/**
 * 把 client/src 下的源文件拼成 DSH 加载的单文件 client/client.js。
 *
 * 顺序：head（模块注册）→ chart（Chart.js，由 inline-chart.mjs 生成）→
 *       app-top（exports/React/PKG 等基础）→ styles（CSS 数组）→ app（组件与导出）。
 *
 *   node scripts/inline-chart.mjs && node scripts/build-client.mjs
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const src = join(root, 'client', 'src')
const parts = ['head.js', 'chart.js', 'app-top.js', 'styles.js', 'app.js']
for (const part of parts) {
  if (!existsSync(join(src, part))) {
    console.error('缺少 client/src/' + part + '，先运行 node scripts/inline-chart.mjs')
    process.exit(1)
  }
}
const body = parts.map((part) => readFileSync(join(src, part), 'utf8').replace(/\n$/, '')).join('\n') + '\n'
const target = join(root, 'client', 'client.js')
writeFileSync(target, body, 'utf8')
console.log('构建完成：client/client.js → ' + Math.round(Buffer.byteLength(body) / 1024) + ' KB')
