/**
 * 生成 client/chart.umd.js：Chart.js 4 的 UMD 构建（全局 Chart），由 host 在
 * /dsh-genshin-account/asset/chart.js 按需发给浏览器。
 *
 * 为什么不再内联进客户端：Chart.js 约 200KB，多数时间用不到；改为首次渲染图表时
 * 再加载，插件面板首屏更轻。失败时图表退回纯 CSS 版本（ChartCard 已有兜底）。
 *
 *   node scripts/inline-chart.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const chartUmd = readFileSync(join(dirname(require.resolve('chart.js')), 'chart.umd.js'), 'utf8')
const target = join(root, 'client', 'chart.umd.js')
writeFileSync(target, chartUmd, 'utf8')
console.log('chart 已生成：client/chart.umd.js → ' + Math.round(Buffer.byteLength(chartUmd) / 1024) + ' KB')
