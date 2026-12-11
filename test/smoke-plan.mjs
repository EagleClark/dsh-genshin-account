/**
 * 抽卡推演：多目标、按优先级、带当前保底状态的预算推演。
 *   node test/smoke-plan.mjs
 */
import { plan, verdict, characterCopyCost, weaponCopyCost, cdf, convolve, formatPercent, buildCandidates, validateAiPick } from '../lib/gacha-plan.js'

const fails = []
const check = (name, condition, detail) => {
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

const sum = (pmf) => [...pmf.values()].reduce((a, b) => a + b, 0)
const approx = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol

// 成本分布本身是概率分布
const one = characterCopyCost(0, false)
check('角色单金分布归一', approx(sum(one), 1, 1e-3), String(sum(one)))
const weaponOne = weaponCopyCost(0, 0)
check('武器单金分布归一', approx(sum(weaponOne), 1, 1e-3), String(sum(weaponOne)))
check('卷积归一', approx(sum(convolve(one, one)), 1, 1e-3))

// 大保底：90 抽内必出
const guaranteed = plan({ fates: 90, steps: [{ pool: 'character', copies: 1 }], character: { pity: 0, guaranteed: true } })
check('大保底 90 抽必出', guaranteed.all.p > 0.999, String(guaranteed.all.p))
check('小保底 90 抽不是必出', plan({ fates: 90, steps: [{ pool: 'character', copies: 1 }] }).all.p < 0.99)

// 预算单调性
const p0 = plan({ fates: 0, steps: [{ pool: 'character', copies: 1 }] }).all.p
const p80 = plan({ fates: 80, steps: [{ pool: 'character', copies: 1 }] }).all.p
const p200 = plan({ fates: 200, steps: [{ pool: 'character', copies: 1 }] }).all.p
check('0 抽为 0', p0 === 0, String(p0))
check('预算越多概率越高', p0 <= p80 && p80 <= p200 && p200 > 0.99, [p0, p80, p200].join(','))

// 多目标：阶段概率不增，全部目标不高于最后一阶段
const steps = [
  { pool: 'character', copies: 1 },
  { pool: 'character', copies: 1 },
  { pool: 'weapon', copies: 1 },
  { pool: 'character', copies: 2 },
]
const multi = plan({ fates: 300, steps, character: { pity: 40, guaranteed: true }, weapon: { pity: 10, fatePoints: 1 } })
check('阶段概率递减', multi.stages.every((stage, i) => i === 0 || stage.p <= multi.stages[i - 1].p + 1e-9), JSON.stringify(multi.stages.map((s) => s.p)))
check('最后一步等于全部', approx(multi.stages[multi.stages.length - 1].p, multi.all.p, 1e-9))
check('期望与分位递增', multi.all.expected <= multi.all.median && multi.all.median <= multi.all.p80 && multi.all.p80 <= multi.all.p95)

// 复制目标 = 逐个卷积
const twice = convolve(characterCopyCost(0, false), characterCopyCost(0, false))
const twoCopies = plan({ fates: 400, steps: [{ pool: 'character', copies: 2 }] })
check('两金目标等于两次卷积', approx(twoCopies.all.p, cdf(twice, 400), 1e-6))

// 武器定轨：满命定 80 抽内必出
const fateTwo = plan({ fates: 80, steps: [{ pool: 'weapon', copies: 1 }], weapon: { pity: 0, fatePoints: 2 } })
check('定轨满值 80 抽必出', fateTwo.all.p > 0.999, String(fateTwo.all.p))
check('定轨 0 不是必出', plan({ fates: 80, steps: [{ pool: 'weapon', copies: 1 }] }).all.p < 0.9)

// 评价分档
const bands = [
  [0, '空手'],
  [1e-9, '理论上存在'],
  [1e-5, '千万里挑一'],
  [0.001, '痴心妄想'],
  [0.05, '希望渺茫'],
  [0.3, '悬'],
  [0.55, '五五开'],
  [0.8, '有戏'],
  [0.97, '差一口气'],
  [0.9999, '稳当'],
]
check('评价分档覆盖', bands.every(([p, band]) => verdict(p).band === band), bands.map(([p]) => p + ':' + verdict(p).band).join(','))
check('极小概率不判为零', plan({ fates: 3, steps: [{ pool: 'character', copies: 1 }, { pool: 'character', copies: 1 }, { pool: 'weapon', copies: 1 }] }).all.p > 0)
check('odds 是概率的倒数', Math.abs(plan({ fates: 120, steps: [{ pool: 'character', copies: 1 }] }).odds - 1 / plan({ fates: 120, steps: [{ pool: 'character', copies: 1 }] }).all.p) < 1e-6)
check('同样输入同样文案', verdict(0.05).text === verdict(0.05).text)

// 空目标报错
check('最坏情况：武器 40 垫 0 命定 = 200 抽', plan({ fates: 1, steps: [{ pool: 'weapon', copies: 1 }], weapon: { pity: 40, fatePoints: 0 } }).all.worstCase === 200)
check('最坏情况：命定 2 = 80 抽', plan({ fates: 1, steps: [{ pool: 'weapon', copies: 1 }], weapon: { pity: 0, fatePoints: 2 } }).all.worstCase === 80)
check('最坏情况：大保底 33 垫 = 57 抽', plan({ fates: 1, steps: [{ pool: 'character', copies: 1 }], character: { pity: 33, guaranteed: true } }).all.worstCase === 57)
check('最坏情况：小保底 0 垫 = 180 抽', plan({ fates: 1, steps: [{ pool: 'character', copies: 1 }] }).all.worstCase === 180)
check('最坏情况：两把武器 = 440 抽', plan({ fates: 1, steps: [{ pool: 'weapon', copies: 2 }], weapon: { pity: 40, fatePoints: 0 } }).all.worstCase === 440)
check('接近 100% 不显示成 100.0%', plan({ fates: 170, steps: [{ pool: 'weapon', copies: 1 }], weapon: { pity: 40, fatePoints: 0 } }).all.p < 1)
check('175 抽显示 99.99%（向下取整）', formatPercent(plan({ fates: 175, steps: [{ pool: 'weapon', copies: 1 }], weapon: { pity: 40, fatePoints: 0 } }).all.p) === '99.99%')
check('99.999% 也显示 99.99%', formatPercent(0.999999) === '99.99%')
check('8.57% 不被进位', formatPercent(0.0857) === '8.57%')
check('向下取整不会出现 100.0%', formatPercent(0.9999999) !== '100.0%' && formatPercent(0.9999999) !== '100%')
check('预算达到最坏情况时恰好 100%', plan({ fates: 200, steps: [{ pool: 'weapon', copies: 1 }], weapon: { pity: 40, fatePoints: 0 } }).all.p === 1)
check('预算达到最坏时每一步也是 100%', (() => { const r = plan({ fates: 437, steps: [{ pool: 'character', copies: 1 }, { pool: 'character', copies: 1 }, { pool: 'weapon', copies: 1 }], character: { pity: 33, guaranteed: true }, weapon: { pity: 40, fatePoints: 0 } }); return r.all.p === 1 && r.stages.every((s) => s.p === 1) })())
check('预算不足时最后一步仍不是 100%', (() => { const r = plan({ fates: 400, steps: [{ pool: 'character', copies: 1 }, { pool: 'character', copies: 1 }, { pool: 'weapon', copies: 1 }], character: { pity: 33, guaranteed: true }, weapon: { pity: 40, fatePoints: 0 } }); return r.stages[r.stages.length - 1].p < 1 })())
check('候选按步数裁剪', (() => {
  const cs = buildCandidates({ fates: 240, steps: [{ pool: 'character', copies: 1 }, { pool: 'character', copies: 1 }, { pool: 'weapon', copies: 1 }], character: { pity: 33, guaranteed: true }, weapon: { pity: 40, fatePoints: 0 } })
  return cs.length >= 2 && cs[0].label === '全部目标' && cs[0].keep === 3
})())
check('候选概率单调不减', (() => {
  const cs = buildCandidates({ fates: 120, steps: [{ pool: 'character', copies: 1 }, { pool: 'character', copies: 1 }, { pool: 'weapon', copies: 1 }] })
  return cs.every((c, i) => i === 0 || c.p >= cs[i - 1].p - 1e-12)
})())
check('校验合法推荐', (() => {
  const cs = buildCandidates({ fates: 240, steps: [{ pool: 'character', copies: 1 }] })
  return Boolean(validateAiPick(cs, { pick: cs[0].id, why: '先保住这一金。', risk: '后面没了。' }))
})())
check('拒绝不存在的方案', (() => {
  const cs = buildCandidates({ fates: 240, steps: [{ pool: 'character', copies: 1 }] })
  return validateAiPick(cs, { pick: 'Z', why: 'x', risk: '' }) === null
})())
check('拒绝编造百分比', (() => {
  const cs = buildCandidates({ fates: 240, steps: [{ pool: 'character', copies: 1 }] })
  return validateAiPick(cs, { pick: cs[0].id, why: '有 55% 把握。', risk: '' }) === null
})())
check('空目标报错', plan({ fates: 100, steps: [] }).ok === false)

if (fails.length) {
  console.error('FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log('gacha plan: ' + (9 + bands.length) + ' checks passed')
}
