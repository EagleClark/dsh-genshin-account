/**
 * 氪金估算：按国服标价 + 首充双倍算最优组合。
 *   node test/smoke-cost.mjs
 */
import { estimateCost, GEMS_PER_FATE } from '../lib/cost.js'

const fails = []
let total = 0
const check = (name, condition, detail) => {
  total += 1
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

const plain = estimateCost({ pulls: 90, currentFates: 0, doubleFirst: false })
check('90 抽 = 14400 原石', plain.gems === 90 * GEMS_PER_FATE, String(plain.gems))
check('无首充 90 抽 = ¥1440', plain.cost === 1440, String(plain.cost))
check('组合金额等于总价', plain.breakdown.reduce((sum, item) => sum + item.cost, 0) === plain.cost)

const doubled = estimateCost({ pulls: 90, currentFates: 0, doubleFirst: true })
check('首充更便宜', doubled.cost < plain.cost, doubled.cost + ' vs ' + plain.cost)
check('首充组合也自洽', doubled.breakdown.reduce((sum, item) => sum + item.cost, 0) === doubled.cost)

const partial = estimateCost({ pulls: 330, currentFates: 120, doubleFirst: false })
check('只买差额', partial.neededPulls === 210, String(partial.neededPulls))
check('差额原石正确', partial.gems === 210 * GEMS_PER_FATE, String(partial.gems))

const enough = estimateCost({ pulls: 120, currentFates: 200, doubleFirst: false })
check('已够则 0 元', enough.cost === 0 && enough.neededPulls === 0, JSON.stringify(enough))

check('0 抽 0 元', estimateCost({ pulls: 0, currentFates: 0 }).cost === 0)

// 每元 10 原石，价格应当等于原石数 / 10（整除时）
check('按 10 原石/元定价', plain.cost === plain.gems / 10, plain.cost + ' vs ' + plain.gems / 10)
check('买到足够原石', plain.breakdown.reduce((sum, item) => sum + item.gems, 0) >= plain.gems, JSON.stringify(plain.breakdown))
check('组合里没有负数/零项', plain.breakdown.every((item) => item.count > 0 && item.cost > 0), JSON.stringify(plain.breakdown))

const withGems = estimateCost({ pulls: 90, currentFates: 0, currentGems: 5000, doubleFirst: false })
check('已有原石抵扣', withGems.gems === 90 * GEMS_PER_FATE - 5000 && withGems.gemsNeeded === 90 * GEMS_PER_FATE, JSON.stringify({ gems: withGems.gems, needed: withGems.gemsNeeded }))
check('原石已够则 0 元', estimateCost({ pulls: 10, currentFates: 0, currentGems: 5000 }).cost === 0)
check('月卡对比按 3000 原石一张', estimateCost({ pulls: 90, currentFates: 0, currentGems: 5000 }).monthly.cards === Math.ceil(9400 / 3000), String(estimateCost({ pulls: 90, currentFates: 0, currentGems: 5000 }).monthly.cards))
check('月卡 30 元一张', estimateCost({ pulls: 90, currentFates: 0, currentGems: 5000 }).monthly.cost === estimateCost({ pulls: 90, currentFates: 0, currentGems: 5000 }).monthly.cards * 30)

const allDouble = estimateCost({ pulls: 90, currentFates: 0, doublePacks: [0, 1, 2, 3, 4, 5] })
const only648 = estimateCost({ pulls: 90, currentFates: 0, doublePacks: [5] })
const noneDouble = estimateCost({ pulls: 90, currentFates: 0, doublePacks: [] })
check('逐档：全双倍最便宜', allDouble.cost < only648.cost && only648.cost < noneDouble.cost, [allDouble.cost, only648.cost, noneDouble.cost].join(' / '))
check('逐档：无可用双倍 = 无首充价', noneDouble.cost === estimateCost({ pulls: 90, currentFates: 0, doubleFirst: false }).cost)
check('逐档：输出回传可用档位', JSON.stringify(allDouble.doublePacks) === '[0,1,2,3,4,5]' && JSON.stringify(only648.doublePacks) === '[5]', JSON.stringify(allDouble.doublePacks))
check('逐档：越界/重复档位被清理', JSON.stringify(estimateCost({ pulls: 90, currentFates: 0, doublePacks: [5, 5, 9, -1] }).doublePacks) === '[5]')

if (fails.length) {
  console.error('FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log('cost estimate: ' + total + ' checks passed')
}
