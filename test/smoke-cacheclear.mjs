/**
 * 重置游戏祈愿缓存：只删 Chromium 的缓存块，不碰游戏本体。
 *   node test/smoke-cacheclear.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearCacheData } from '../lib/sources/gacha-cache.js'

const fails = []
const check = (name, condition, detail) => {
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

const root = mkdtempSync(join(tmpdir(), 'dga-clear-'))
const dirA = join(root, '2.57.0.0', 'Cache', 'Cache_Data')
const dirB = join(root, 'other')
mkdirSync(dirA, { recursive: true })
mkdirSync(dirB, { recursive: true })
for (const name of ['data_0', 'data_1', 'index', 'f_00007c', 'keep-me.json']) {
  writeFileSync(join(dirA, name), 'x')
}
writeFileSync(join(dirB, 'data_9'), 'x')

const result = await clearCacheData([dirA, dirB])
check('清掉了缓存块', result.removed === 5, String(result.removed))
check('没有锁定', result.locked === false)
check('缓存块已删除', !existsSync(join(dirA, 'data_0')) && !existsSync(join(dirA, 'index')) && !existsSync(join(dirB, 'data_9')))
check('不删无关文件', existsSync(join(dirA, 'keep-me.json')), 'keep-me removed')
check('目录仍然存在', existsSync(dirA))

const again = await clearCacheData([dirA])
check('重复调用安全', again.removed === 0, String(again.removed))

const missing = await clearCacheData([join(root, 'nope')])
check('不存在的目录不报错', missing.removed === 0 && missing.locked === false)

if (fails.length) {
  console.error('FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log('cache reset: 7 checks passed')
}
