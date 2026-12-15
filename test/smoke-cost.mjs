/**
 * 氪金估算：按国服标价 + 首充双倍算最优组合。
 *   node test/smoke-cost.mjs
 */
import { estimateCost, GEMS_PER_FATE, gemsToFates } from '../lib/cost.js'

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

check('原石折算成纠缠之缘', gemsToFates(160) === 1 && gemsToFates(319) === 1 && gemsToFates(5000) === 31 && gemsToFates(0) === 0, String(gemsToFates(5000)))
check('原石折算向下取整', gemsToFates(159) === 0 && gemsToFates(321) === 2)
check('月卡对比按 3000 原石一张', estimateCost({ pulls: 90, currentFates: 0 }).monthly.cards === Math.ceil(14400 / 3000))
check('月卡 30 元一张', estimateCost({ pulls: 90, currentFates: 0 }).monthly.cost === estimateCost({ pulls: 90, currentFates: 0 }).monthly.cards * 30)
check('原石折算后再算缺口', estimateCost({ pulls: 90, currentFates: 31 }).neededPulls === 59, String(estimateCost({ pulls: 90, currentFates: 31 }).neededPulls))

if (fails.length) {
  console.error('FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log('cost estimate: ' + total + ' checks passed')
}
