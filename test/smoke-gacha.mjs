/**
 * Wish-history analytics test — pure data in, numbers out:
 *   node test/smoke-gacha.mjs
 */
import { readFileSync } from 'node:fs'
import { analyze, bannerLabel, BANNERS, fiveTierOf, isStandardFive, pityRulesOf } from '../lib/sources/miyoushe-gacha.js'

const fails = []
const check = (name, condition, detail) => {
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

/** Build synthetic records: one 5★ every \`pity\` pulls, oldest first. */
function build({ type, pulls, pity, startMonth }) {
  const items = []
  for (let i = 0; i < pulls; i += 1) {
    const month = startMonth
    const day = String((i % 28) + 1).padStart(2, '0')
    items.push({
      id: type + '-' + i,
      gacha_type: type,
      rank_type: (i + 1) % pity === 0 ? '5' : i % 10 === 0 ? '4' : '3',
      name: 'item' + i,
      time: month + '-' + day + ' 12:00:00',
    })
  }
  return items
}

check('banner labels', bannerLabel('301') === '角色活动祈愿', bannerLabel('999'))
check('six banner ids known', BANNERS.length === 6, String(BANNERS.length))

const records = {
  uid: '1',
  updatedAt: 123,
  items: [
    ...build({ type: '301', pulls: 80, pity: 40, startMonth: '2026-01' }),
    ...build({ type: '200', pulls: 20, pity: 10, startMonth: '2026-02' }),
  ],
}

const a = analyze(records)
check('counts every pull', a.total === 100, String(a.total))
check('counts 5★', a.five === 4, String(a.five))
check('average pulls per 5★', a.averageFive === 25, String(a.averageFive))
check('luck ratio uses the 1.6% expectation', a.luck === 2.5, String(a.luck))
check('two banners reported', a.banners.length === 2, JSON.stringify(a.banners))
// 池子按 pool 聚合：301 与 400 同属角色活动祈愿，共享保底
const limited = a.banners.find((b) => b.pool === 'character')
check('the character banner merges 301 and 400', limited && limited.pulls === 80, JSON.stringify(limited))
check('banner pull count', limited.pulls === 80, String(limited.pulls))
check('banner 5★ count', limited.five === 2, String(limited.five))
check('banner pity resets at the last 5★', limited.sinceFive === 0 || limited.sinceFive < 40, String(limited.sinceFive))
check('5★ list is newest first', a.fiveStars[0].time >= a.fiveStars[a.fiveStars.length - 1].time)
check('each 5★ carries its cost', a.fiveStars.every((s) => s.pity >= 1), JSON.stringify(a.fiveStars.map((s) => s.pity)))
check('pity buckets cover every 5★', a.pityBuckets.reduce((sum, b) => sum + b.count, 0) === a.five, JSON.stringify(a.pityBuckets))
check('monthly activity is ordered', a.monthly.map((m) => m.month).join(',') === '2026-01,2026-02', JSON.stringify(a.monthly))
check('monthly totals', a.monthly[0].pulls === 80 && a.monthly[1].pulls === 20, JSON.stringify(a.monthly))
// 大小保底：歪了之后下一颗必出 UP（大保底），没歪则回到 50/50（小保底）
const guaranteeRecords = {
  uid: '1',
  updatedAt: 1,
  items: [
    { id: 'g1', gacha_type: '301', rank_type: '5', name: '迪卢克', time: '2026-01-01 00:00:00' },
    { id: 'g2', gacha_type: '301', rank_type: '5', name: '胡桃', time: '2026-01-02 00:00:00' },
    { id: 'g3', gacha_type: '302', rank_type: '5', name: '天空之刃', time: '2026-01-03 00:00:00' },
    { id: 'g4', gacha_type: '302', rank_type: '5', name: '护摩之杖', time: '2026-01-04 00:00:00' },
    { id: 'g5', gacha_type: '200', rank_type: '5', name: '琴', time: '2026-01-05 00:00:00' },
  ],
}
const g = analyze(guaranteeRecords)
const charPool = g.banners.find((b) => b.type === 'character')
const weaponPool = g.banners.find((b) => b.type === 'weapon')
const stdPool = g.banners.find((b) => b.type === 'standard')
check('歪了之后下一颗是大保底', g.fiveStars.find((s) => s.name === '胡桃').guaranteed === true)
check('UP 之后回到小保底', g.fiveStars.find((s) => s.name === '迪卢克').guaranteed === false)
check('大保底计数', charPool.guarantee.lost === 1 && charPool.guarantee.big === 1, JSON.stringify(charPool.guarantee))
check('武器池 75/25', weaponPool.guarantee.odds === '75/25', JSON.stringify(weaponPool.guarantee))
check('常驻池没有大小保底', stdPool.guarantee.applies === false, JSON.stringify(stdPool.guarantee))
check('池子状态回到小保底', charPool.guarantee.next === 'small', JSON.stringify(charPool.guarantee))

check('rate limit backoff exists', readFileSync(new URL('../lib/sources/miyoushe-gacha.js', import.meta.url), 'utf8').includes('THROTTLE_BACKOFF'), 'no backoff')

check('empty records analyse to zeros', analyze({ items: [] }).total === 0)
check('no 5★ means no average', analyze({ items: [{ id: '1', gacha_type: '301', rank_type: '3', time: '2026-01-01 00:00:00' }] }).averageFive === null)

// 集录 / 溯光按期次统计、四星平均间隔
const chronicled = analyze({
  uid: '2',
  items: [
    { id: 'c1', gacha_type: '500', gacha_id: '1001', rank_type: '5', name: 'A', time: '2026-01-01 00:00:00' },
    { id: 'c2', gacha_type: '500', gacha_id: '1001', rank_type: '4', name: 'B', time: '2026-01-02 00:00:00' },
    { id: 'c3', gacha_type: '500', gacha_id: '1002', rank_type: '3', name: 'C', time: '2026-03-01 00:00:00' },
    { id: 'c4', gacha_type: '500', gacha_id: '1002', rank_type: '5', name: 'D', time: '2026-03-02 00:00:00' },
  ],
})
check('集录按期次分组', chronicled.periods.length === 2 &&
  chronicled.periods[0].gacha_id === '1001' && chronicled.periods[0].pulls === 2 && chronicled.periods[0].five === 1 && chronicled.periods[0].four === 1 &&
  chronicled.periods[1].gacha_id === '1002' && chronicled.periods[1].pulls === 2 && chronicled.periods[1].five === 1, JSON.stringify(chronicled.periods))
check('四星平均间隔', chronicled.averageFour === 4, String(chronicled.averageFour))
check('非 500 不计入期次', analyze({ items: [{ id: 'x', gacha_type: '301', rank_type: '3', time: '2026-01-01 00:00:00' }] }).periods.length === 0)

// 武器池：80 抽硬保底、63 抽软保底；75/25 与角色池 50/50 分开
check('武器池 80 抽硬保底 / 63 抽软保底', pityRulesOf('weapon').hard === 80 && pityRulesOf('weapon').softStart === 63 && pityRulesOf('character').hard === 90 && pityRulesOf('character').softStart === 74, JSON.stringify([pityRulesOf('weapon'), pityRulesOf('character')]))
check('武器分档按 80 抽走', fiveTierOf(69, 'weapon').key === 'soft' && fiveTierOf(80, 'weapon').key === 'hard' && fiveTierOf(62, 'weapon').key === 'late' && fiveTierOf(69, 'character').key === 'late' && fiveTierOf(74, 'character').key === 'soft' && fiveTierOf(90, 'character').key === 'hard')
const atMinute = (n) => '2026-01-01 ' + String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0') + ':00'
const weaponItems = []
for (let i = 0; i <= 40; i += 1) weaponItems.push({ id: 'w-a-' + i, gacha_type: '302', rank_type: i === 40 ? '5' : (i % 10 === 0 ? '4' : '3'), name: i === 40 ? '天空之卷' : 'w' + i, time: atMinute(i) })
for (let i = 1; i <= 69; i += 1) weaponItems.push({ id: 'w-b-' + i, gacha_type: '302', rank_type: i === 69 ? '5' : (i % 10 === 0 ? '4' : '3'), name: i === 69 ? '银昼' : 'w2' + i, time: atMinute(40 + i) })
const weaponAnalysis = analyze({ uid: '4', items: weaponItems })
const weaponBucket = weaponAnalysis.banners.find((b) => b.type === 'weapon')
const standardW = weaponAnalysis.fiveStars.find((f) => f.name === '天空之卷')
const featuredW = weaponAnalysis.fiveStars.find((f) => f.name === '银昼')
check('武器池硬保底写入分析', weaponBucket && weaponBucket.hardPity === 80 && weaponBucket.softStart === 63 && weaponBucket.sinceFive === 0, JSON.stringify(weaponBucket && { hardPity: weaponBucket.hardPity, softStart: weaponBucket.softStart, sinceFive: weaponBucket.sinceFive }))
check('武器池 41 抽常驻记为歪', standardW && standardW.lost === true && standardW.pity === 41, JSON.stringify(standardW && { lost: standardW.lost, pity: standardW.pity }))
check('武器池 69 抽为 75/25 保底且是软保底', featuredW && featuredW.guaranteed === true && featuredW.lost === false && featuredW.pity === 69 && featuredW.hardPity === 80 && featuredW.tierKey === 'soft', JSON.stringify(featuredW && { guaranteed: featuredW.guaranteed, lost: featuredW.lost, hardPity: featuredW.hardPity, tierKey: featuredW.tierKey }))

if (fails.length) {
  console.error('\nFAILED:\n' + fails.map((f) => ' - ' + f).join('\n'))
  process.exitCode = 1
} else {
  console.log('\nall checks passed')
}
