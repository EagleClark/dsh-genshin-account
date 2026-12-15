/**
 * 氪金估算：把"还差多少抽"换算成人民币。
 *
 * 国服标价（2026）：60/300/980/1980/3280/6480 原石，对应 ¥6/30/98/198/328/648，
 * 每元 10 原石；每档首次购买双倍（各一次，不刷新就一直在）。
 * 1 纠缠之缘 = 160 原石。
 *
 * 估算不含任何折扣、代金券、月卡；月卡明显更划算，但它有时间门槛，不放进一次性估算。
 */

export const GEM_PACKS = [
  { gems: 60, cost: 6, name: '¥6 / 60 原石' },
  { gems: 300, cost: 30, name: '¥30 / 300 原石' },
  { gems: 980, cost: 98, name: '¥98 / 980 原石' },
  { gems: 1980, cost: 198, name: '¥198 / 1980 原石' },
  { gems: 3280, cost: 328, name: '¥328 / 3280 原石' },
  { gems: 6480, cost: 648, name: '¥648 / 6480 原石' },
]

export const GEMS_PER_FATE = 160
const INF = Number.MAX_SAFE_INTEGER

/** 只买普通档（无首充）时，凑够 gems 原石的最优组合。 */
function solveNormal(gems) {
  const target = Math.max(0, Math.ceil(gems))
  if (target === 0) return { cost: 0, counts: GEM_PACKS.map(() => 0), gems: 0 }
  // 多留一档，避免"必须刚好超一点"时越界
  const cap = target + Math.max(...GEM_PACKS.map((pack) => pack.gems))
  const cost = new Array(cap + 1).fill(INF)
  const choice = new Array(cap + 1).fill(-1)
  cost[0] = 0
  for (let g = 1; g <= cap; g += 1) {
    for (let i = GEM_PACKS.length - 1; i >= 0; i -= 1) {
      const pack = GEM_PACKS[i]
      if (g < pack.gems) continue
      const previous = cost[g - pack.gems]
      if (previous === INF) continue
      const next = previous + pack.cost
      if (next < cost[g]) {
        cost[g] = next
        choice[g] = i
      }
    }
  }
  // 在"至少 target"的所有终点里挑最便宜的
  let bestG = target
  for (let g = target; g <= cap; g += 1) {
    if (cost[g] < cost[bestG] || (cost[g] === cost[bestG] && g > bestG)) bestG = g
  }
  const counts = GEM_PACKS.map(() => 0)
  let cursor = bestG
  while (cursor > 0 && choice[cursor] >= 0) {
    const index = choice[cursor]
    counts[index] += 1
    cursor -= GEM_PACKS[index].gems
  }
  return { cost: cost[bestG], counts, gems: bestG }
}

/**
 * 估算：凑够 pulls 抽需要多少钱。
 *
 * @param {{ pulls?: number, currentFates?: number, doubleFirst?: boolean }} input
 *   pulls 是目标抽数；currentFates 是已持有的纠缠之缘，只买差额。
 */
export function estimateCost(input) {
  const pulls = Math.max(0, Math.ceil(Number(input && input.pulls) || 0))
  const currentFates = Math.max(0, Math.floor(Number(input && input.currentFates) || 0))
  const currentGems = Math.max(0, Math.floor(Number(input && input.currentGems) || 0))
  const neededPulls = Math.max(0, pulls - currentFates)
  const gemsNeeded = neededPulls * GEMS_PER_FATE
  // 手里已有的原石先抵扣，剩下的才是要买的
  const gems = Math.max(0, gemsNeeded - currentGems)
  const doubleFirst = Boolean(input && input.doubleFirst)
  // 哪些档位的首充双倍还没用掉：没显式给就按总开关处理
  const doublePacks = Array.isArray(input && input.doublePacks)
    ? [...new Set(input.doublePacks.map(Number).filter((index) => Number.isInteger(index) && index >= 0 && index < GEM_PACKS.length))].sort((a, b) => a - b)
    : doubleFirst
      ? GEM_PACKS.map((_, index) => index)
      : []

  let best = null
  if (gems === 0) {
    best = { cost: 0, counts: GEM_PACKS.map(() => 0), gems: 0 }
  } else if (!doublePacks.length) {
    const normal = solveNormal(gems)
    best = { cost: normal.cost, counts: normal.counts, gems: normal.gems }
  } else {
    // 首充双倍：只枚举还没用掉的那些档位（最多 2^6 种），其余用普通档补
    for (let mask = 0; mask < 1 << doublePacks.length; mask += 1) {
      const counts = GEM_PACKS.map(() => 0)
      let cost = 0
      let boughtGems = 0
      for (let bit = 0; bit < doublePacks.length; bit += 1) {
        if (!(mask & (1 << bit))) continue
        const index = doublePacks[bit]
        counts[index] += 1
        cost += GEM_PACKS[index].cost
        boughtGems += GEM_PACKS[index].gems * 2
      }
      const rest = Math.max(0, gems - boughtGems)
      const normal = solveNormal(rest)
      const total = cost + normal.cost
      if (!best || total < best.cost) {
        const merged = counts.map((count, index) => count + normal.counts[index])
        best = { cost: total, counts: merged, gems: boughtGems + normal.gems }
      }
    }
  }

  const breakdown = GEM_PACKS.map((pack, index) => ({
    name: pack.name,
    count: best.counts[index],
    cost: best.counts[index] * pack.cost,
    gems: best.counts[index] * pack.gems,
  })).filter((item) => item.count > 0)

  // 月卡对比：¥30 买 300 创世结晶 + 30 天每天 90 原石 = 3000 原石，但需要每天登录
  const monthlyCards = gems > 0 ? Math.ceil(gems / 3000) : 0
  const monthly = {
    cards: monthlyCards,
    cost: monthlyCards * 30,
    gems: monthlyCards * 3000,
    note: '月卡 ¥30 = 300 创世结晶 + 30 天每天 90 原石（共 3000 原石），需每天登录领取',
  }

  return {
    ok: true,
    pulls,
    currentFates,
    currentGems,
    neededPulls,
    gemsNeeded,
    gems,
    cost: best.cost,
    boughtGems: best.gems,
    doubleFirst,
    doublePacks,
    breakdown,
    monthly,
    note:
      neededPulls === 0
        ? '当前纠缠之缘已经够这个目标，不用买。'
        : gems === 0
          ? '当前原石已经够这个目标，不用买。'
          : '按国服标价估算，不含折扣与代金券；首充双倍按每档首次各一次计算；月卡另列，不并入一次性花费。',
  }
}
