/**
 * 祈愿缓存解析：纯函数 + 临时目录，不碰真实游戏目录、不发网络请求。
 *   node test/smoke-gacha-cache.mjs
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractGachaUrls, isGachaUrl, maskGachaUrl, readCachedAuth, urlTimestamp } from '../lib/sources/gacha-cache.js'

const fails = []
const check = (name, condition, detail) => {
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

const base = 'https://public-operation-hk4e.mihoyo.com/gacha_info/api/getGachaLog?authkey_ver=1&sign_type=2&auth_appid=webview_gacha&game_biz=hk4e_cn&region=cn_gf01&lang=zh-cn'

check('识别祈愿接口', isGachaUrl(base + '&authkey=abc&timestamp=100'), 'isGachaUrl')
check('非祈愿接口不算', !isGachaUrl('https://public-operation-hk4e.mihoyo.com/other/api?x=1'), 'isGachaUrl other')

// 缓存是二进制：URL 后面跟着别的字节，要被截断
const blob = 'xxx' + base + '&authkey=KEY&timestamp=1700000000&gacha_type=301' + '\u0000\u0001binary' + base + '&authkey=KEY2&timestamp=1600000000'
const urls = extractGachaUrls(blob)
check('抽出两条链接', urls.length === 2, JSON.stringify(urls.length))
check('链接不含二进制尾巴', urls.every((u) => !/[\u0000-\u001f]/.test(u)), urls[0])
check('时间戳可读', urlTimestamp(urls[0]) === 1700000000, String(urlTimestamp(urls[0])))
check('遮掉 authkey', !maskGachaUrl(urls[0]).includes('KEY'), maskGachaUrl(urls[0]))

// 临时缓存目录：旧文件 + 新文件，取时间戳更新的那条
const root = mkdtempSync(join(tmpdir(), 'dga-cache-'))
const cacheDir = join(root, '1.0.0', 'Cache', 'Cache_Data')
mkdirSync(cacheDir, { recursive: true })
writeFileSync(join(cacheDir, 'data_1'), base + '&authkey=OLD&timestamp=1600000000', 'latin1')
writeFileSync(join(cacheDir, 'data_2'), base + '&authkey=NEW&timestamp=1700000000', 'latin1')
writeFileSync(join(cacheDir, 'f_000001'), base + '&authkey=BODYFILE&timestamp=1800000000', 'latin1')
// 让 data_2 的 mtime 更新，模拟最新会话
const now = Date.now() / 1000
utimesSync(join(cacheDir, 'data_1'), now - 3600, now - 3600)
utimesSync(join(cacheDir, 'data_2'), now, now)

const hit = readCachedAuth({ dirs: [cacheDir], now: 1700000000 * 1000 })
check('找到缓存链接', Boolean(hit), 'null')
check('取到更新的那条', hit && hit.url.includes('authkey=NEW'), hit && maskGachaUrl(hit.url))
check('不会去读 f_* 响应体', hit && !hit.url.includes('BODYFILE'), hit && maskGachaUrl(hit.url))
check('报告缓存年龄', hit && hit.ageMs === 0, hit && String(hit.ageMs))

rmSync(root, { recursive: true, force: true })

if (fails.length) {
  console.error('FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log('gacha-cache: ' + 9 + ' checks passed')
}
