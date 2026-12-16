/**
 * 祈愿增量同步：某个池子扫到旧记录后，不能跳过其它池子的新记录。
 * 复现过的 bug：新手池（100）第一页全是旧记录 → 旧代码 break 整个 BANNERS 循环
 * → 角色 / 武器池的新抽卡永远抓不到，文件时间在变、内容不变。
 *   node test/smoke-gacha-sync.mjs
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncGacha, readRecords } from '../lib/sources/miyoushe-gacha.js'

const home = mkdtempSync(join(tmpdir(), 'dsh-gacha-sync-'))
process.env.DSH_HOME = home
const uid = '100000001'
const dir = join(home, 'data', 'dsh-genshin-account')
mkdirSync(dir, { recursive: true })
writeFileSync(
  join(dir, 'gacha-' + uid + '.json'),
  JSON.stringify({
    uid,
    updatedAt: 1,
    items: [
      { id: 'old-100', uid, gacha_type: '100', rank_type: '3', name: '旧记录', time: '2026-01-01 00:00:00' },
    ],
  }),
  'utf8',
)

const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  const q = new URL(String(url)).searchParams
  const type = q.get('gacha_type')
  const endId = q.get('end_id')
  // 100 池第一页全是旧记录（已知）；301 池有两条新记录
  const lists = {
    '100': endId === '0' ? [{ id: 'old-100', gacha_type: '100', rank_type: '3', name: '旧记录', time: '2026-01-01 00:00:00' }] : [],
    '301': endId === '0'
      ? [
          { id: 'new-301a', gacha_type: '301', rank_type: '5', name: '新角色', time: '2026-12-16 10:00:00' },
          { id: 'new-301b', gacha_type: '301', rank_type: '3', name: '新三星', time: '2026-12-16 09:59:00' },
        ]
      : [],
    '302': endId === '0' ? [{ id: 'new-302', gacha_type: '302', rank_type: '5', name: '银昼', time: '2026-12-16 10:01:00' }] : [],
  }
  return { json: async () => ({ retcode: 0, data: { list: lists[type] || [] } }) }
}

const fails = []
const check = (name, condition, detail) => {
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

const result = await syncGacha({
  url: 'https://public-operation-hk4e.mihoyo.com/gacha_info/api/getGachaLog?authkey=test&authkey_ver=1&sign_type=2&game_biz=hk4e_cn',
  uid,
})
globalThis.fetch = realFetch

check('saw new records in later banners despite an earlier all-known banner', result.added === 3, JSON.stringify(result))
const stored = readRecords(uid)
check('old record kept', stored.items.some((item) => item.id === 'old-100'), String(stored.items.length))
check('new 301 records added', stored.items.filter((item) => item.id.startsWith('new-301')).length === 2, String(stored.items.length))
check('new 302 record added', stored.items.some((item) => item.id === 'new-302'), String(stored.items.length))
check('records are newest-first', stored.items[0] && stored.items[0].id === 'new-302', stored.items.map((i) => i.id).join(','))
try { rmSync(home, { recursive: true, force: true }) } catch {}

if (fails.length) {
  console.error('FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log('gacha sync: 5 checks passed')
}
