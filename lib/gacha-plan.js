/**
 * 抽卡推演 / 战略规划。
 *
 * 只做确定性计算，不依赖任何模型：把「还差几个 UP」拆成每次出货的成本分布，
 * 再做卷积，就能回答“这个预算下能完成到第几步”。
 *
 * 规则（国服 7.x）：
 * - 角色活动：0.6% 基础，第 74 抽起每抽 +6%，90 抽硬保底；首次 50/50，歪了下次必 UP
 * - 武器活动：0.7% 基础，第 63 抽起每抽 +7%，80 抽硬保底；定轨系统（命定值 0/1/2）
 *
 * 每颗 UP 之后，垫抽归零、大小保底归零（定轨命定值也归零），所以同一池子里
 * 连续目标可以拆成「首个目标的分布 ⊗ 若干个从零开始的分布」。
 */

export const CHARACTER = { key: 'character', label: '角色活动祈愿', base: 0.006, softStart: 74, softStep: 0.06, hard: 90, upRate: 0.5 }
export const WEAPON = { key: 'weapon', label: '武器活动祈愿', base: 0.007, softStart: 63, softStep: 0.07, hard: 80, upRate: 0.75 }

const MAX_STEPS = 12
const MAX_COPIES = 7

/** 每抽出货概率：从当前垫抽开始，第 k 抽出金的概率。 */
export function fiveStarChances(startPity, rules) {
  const out = []
  const pity = Math.max(0, Math.min(Number(startPity) || 0, rules.hard - 1))
  for (let k = 1; k <= rules.hard - pity; k += 1) {
    const index = pity + k
    let p = rules.base
    if (index >= rules.softStart) p = Math.min(1, rules.base + rules.softStep * (index - rules.softStart + 1))
    if (index >= rules.hard) p = 1
    out.push(p)
  }
  return out
}

/** PMF: Map<抽数, 概率>。 */
const addTo = (pmf, cost, p) => {
  if (!(p > 0)) return
  pmf.set(cost, (pmf.get(cost) || 0) + p)
}

/**
 * 角色池：从 (垫抽, 是否大保底) 开始，拿到 1 个 UP 的成本分布。
 * @returns {Map<number, number>}
 */
export function characterCopyCost(startPity, guaranteed, rules = CHARACTER) {
  const chances = fiveStarChances(startPity, rules)
  const pmf = new Map()
  let survive = 1
  for (let k = 1; k <= chances.length; k += 1) {
    const hit = survive * chances[k - 1]
    survive *= 1 - chances[k - 1]
    if (!(hit > 1e-12)) continue
    const up = guaranteed ? 1 : rules.upRate
    addTo(pmf, k, hit * up)
    if (!guaranteed) {
      // 歪了：这一次的 k 抽 + 大保底再拿一颗的成本
      for (const [cost, p] of characterCopyCost(0, true, rules)) addTo(pmf, k + cost, hit * (1 - rules.upRate) * p)
    }
  }
  return pmf
}

/**
 * 武器池（定轨）：从 (垫抽, 命定值) 开始，拿到 1 把目标武器的成本分布。
 * 命定值 2 时下一颗五星必是目标；否则 37.5% 目标 / 37.5% 另一把 UP / 25% 常驻。
 * 任何不是目标的五星都会让命定值 +1（上限 2）。
 * @returns {Map<number, number>}
 */
export function weaponCopyCost(startPity, fatePoints, rules = WEAPON) {
  const chances = fiveStarChances(startPity, rules)
  const pmf = new Map()
  const fate = Math.max(0, Math.min(2, Number(fatePoints) || 0))
  let survive = 1
  for (let k = 1; k <= chances.length; k += 1) {
    const hit = survive * chances[k - 1]
    survive *= 1 - chances[k - 1]
    if (!(hit > 1e-12)) continue
    if (fate >= 2) {
      addTo(pmf, k, hit)
      continue
    }
    const targeted = rules.upRate * 0.5 // 0.75 * 0.5 = 0.375
    addTo(pmf, k, hit * targeted)
    // 没拿到目标：命定值 +1（0→1→2），继续用新命定值算后续成本
    const rest = weaponCopyCost(0, Math.min(2, fate + 1), rules)
    const miss = hit * (1 - targeted)
    for (const [cost, p] of rest) addTo(pmf, k + cost, miss * p)
  }
  return pmf
}

/** 两个独立成本分布的卷积。 */
export function convolve(a, b) {
  const out = new Map()
  for (const [ca, pa] of a) for (const [cb, pb] of b) addTo(out, ca + cb, pa * pb)
  return out
}

export function cdf(pmf, budget) {
  let sum = 0
  for (const [cost, p] of pmf) if (cost <= budget) sum += p
  return Math.min(1, sum)
}

export function expected(pmf) {
  let sum = 0
  for (const [cost, p] of pmf) sum += cost * p
  return sum
}

/** 最小的预算，使累计概率 >= q。 */
export function quantile(pmf, q) {
  const entries = [...pmf.entries()].sort((a, b) => a[0] - b[0])
  let acc = 0
  for (const [cost, p] of entries) {
    acc += p
    if (acc >= q) return cost
  }
  return entries.length ? entries[entries.length - 1][0] : 0
}

/**
 * 规划：按优先级顺序的目标列表，算每一步的完成概率与总成本。
 *
 * @param {{
 *   fates?: number,
 *   steps: Array<{pool: 'character'|'weapon', copies?: number}>,
 *   character?: {pity?: number, guaranteed?: boolean},
 *   weapon?: {pity?: number, fatePoints?: number},
 * }} input
 */
export function plan(input) {
  const fates = Math.max(0, Math.floor(Number(input && input.fates) || 0))
  const rawSteps = Array.isArray(input && input.steps) ? input.steps : []
  const steps = rawSteps.slice(0, MAX_STEPS).map((step, index) => {
    const pool = step && step.pool === 'weapon' ? 'weapon' : 'character'
    const copies = Math.max(1, Math.min(MAX_COPIES, Math.floor(Number(step && step.copies) || 1)))
    return { index, pool, copies }
  })
  if (!steps.length) {
    return { ok: false, error: '至少需要一个目标：角色池几命，或武器池几把。' }
  }

  const characterPity = Math.max(0, Math.min(89, Math.floor(Number(input.character && input.character.pity) || 0)))
  const characterGuaranteed = Boolean(input.character && input.character.guaranteed)
  const weaponPity = Math.max(0, Math.min(79, Math.floor(Number(input.weapon && input.weapon.pity) || 0)))
  const weaponFate = Math.max(0, Math.min(2, Math.floor(Number(input.weapon && input.weapon.fatePoints) || 0)))

  // 每个池子第一次用当前状态，之后从零开始
  const used = { character: false, weapon: false }
  let worstCase = 0
  let cumulative = new Map([[0, 1]])
  const stages = []
  for (const step of steps) {
    const first = !used[step.pool]
    used[step.pool] = true
    let cost
    if (step.pool === 'character') {
      const pity = first ? characterPity : 0
      const guaranteed = first ? characterGuaranteed : false
      cost = characterCopyCost(pity, guaranteed)
      // 最坏：第一颗吃满硬保底（没大保底还要再吃一次），之后每个 UP 最坏 2 个保底
      worstCase += (CHARACTER.hard - pity) + (guaranteed ? 0 : CHARACTER.hard) + (step.copies - 1) * 2 * CHARACTER.hard
      for (let i = 1; i < step.copies; i += 1) cost = convolve(cost, characterCopyCost(0, false))
    } else {
      const pity = first ? weaponPity : 0
      const fate = first ? weaponFate : 0
      cost = weaponCopyCost(pity, fate)
      // 定轨满值只要 1 个保底，命定 1 要 2 个，命定 0 要 3 个
      const extraPities = fate >= 2 ? 0 : fate === 1 ? 1 : 2
      worstCase += (WEAPON.hard - pity) + extraPities * WEAPON.hard + (step.copies - 1) * 3 * WEAPON.hard
      for (let i = 1; i < step.copies; i += 1) cost = convolve(cost, weaponCopyCost(0, 0))
    }
    cumulative = convolve(cumulative, cost)
    stages.push({
      index: step.index,
      pool: step.pool,
      copies: step.copies,
      p: fates >= worstCase ? 1 : cdf(cumulative, fates),
      expected: expected(cumulative),
    })
  }

  const all = {
    p: fates >= worstCase ? 1 : cdf(cumulative, fates),
    expected: expected(cumulative),
    median: quantile(cumulative, 0.5),
    p80: quantile(cumulative, 0.8),
    p95: quantile(cumulative, 0.95),
    worst: quantile(cumulative, 0.999),
    worstCase,
  }
  const best = stages[stages.length - 1]
  return {
    ok: true,
    fates,
    steps,
    stages,
    all,
    reached: best ? best.p : 0,
    verdict: verdict(all.p, planSeed(fates, steps, all.p)),
    odds: oddsOf(all.p),
    advice: advice({ fates, stages, all }),
  }
}

/** 概率 → 档位与调侃。分档是产品口径，不是统计结论。 */
/** 把 1/N 说成人话：2,116 万、3.2 亿。 */
function compactOdds(odds) {
  if (!odds || !isFinite(odds)) return '-'
  const n = Math.round(odds)
  if (n >= 1e8) return (n / 1e8).toFixed(1) + ' 亿'
  if (n >= 1e4) return Math.round(n / 1e4).toLocaleString('zh-CN') + ' 万'
  return n.toLocaleString('zh-CN')
}

/** 向下取整到指定小数位。 */
function floorTo(value, digits) {
  const factor = 10 ** digits
  return Math.floor(value * factor) / factor
}

/** 去掉末尾多余的 0，但至少保留一位小数。 */
function trimZeros(text) {
  if (!text.includes('.')) return text + '.0'
  const trimmed = text.replace(/0+$/, '')
  return trimmed.endsWith('.') ? trimmed + '0' : trimmed
}

/** 概率格式化：永远向下取整，没到 100% 就不会显示 100%。 */
export function formatPercent(probability) {
  const p = Math.max(0, Number(probability) || 0)
  const pct = p * 100
  if (pct === 0) return '0%'
  if (p >= 1) return '100%'
  if (pct >= 1) return trimZeros(floorTo(pct, 2).toFixed(2)) + '%'
  if (pct >= 0.01) return trimZeros(floorTo(pct, 3).toFixed(3)) + '%'
  return '约 1 / ' + compactOdds(p > 0 ? 1 / p : 0)
}

/** 人话版概率：与界面同一套向下取整规则。 */
export function describeChance(probability) {
  return formatPercent(probability)
}

/**
 * 概率 → 档位与调侃。
 *
 * 文案按档位分组，每组十几句；用输入的哈希做种子挑一句，所以同一个计划
 * 永远同一句，不同计划之间不会千篇一律。纯离线，不调用模型。
 */
/**
 * 生成候选方案：按优先级从"全要"一路砍到"只保第一金"，各自评分。
 *
 * 顺序不影响"全部达成"的总概率（成本相加、互相独立），所以这里不排列顺序，
 * 只枚举"砍到第几步"——这才是真正能改变命运旋钮的决策。
 */
export function buildCandidates(input) {
  const rawSteps = Array.isArray(input && input.steps) ? input.steps : []
  const steps = rawSteps.slice(0, 6).map((step) => ({
    pool: step && step.pool === 'weapon' ? 'weapon' : 'character',
    copies: Math.max(1, Math.min(7, Math.floor(Number(step && step.copies) || 1))),
  }))
  if (!steps.length) return []
  const out = []
  for (let keep = steps.length; keep >= 1 && out.length < 5; keep -= 1) {
    const subset = steps.slice(0, keep)
    const result = plan({ fates: input.fates, steps: subset, character: input.character, weapon: input.weapon })
    if (!result.ok) continue
    if (out.some((candidate) => Math.abs(candidate.p - result.all.p) < 1e-12)) continue
    out.push({
      id: String.fromCharCode(65 + out.length),
      keep,
      total: steps.length,
      steps: subset,
      p: result.all.p,
      expected: result.all.expected,
      p95: result.all.p95,
      worstCase: result.all.worstCase,
      frontP: result.stages[keep - 2] ? result.stages[keep - 2].p : result.all.p,
      label: keep === steps.length ? '全部目标' : '只保前 ' + keep + ' 步',
    })
  }
  return out
}

/**
 * 校验模型返回的推荐：必须选中真实存在的候选，且不能引入候选表以外的百分比。
 * @returns {{ pick: string, why: string, risk: string } | null}
 */
export function validateAiPick(candidates, payload) {
  if (!Array.isArray(candidates) || !candidates.length || !payload || typeof payload !== 'object') return null
  const pick = String(payload.pick || '').trim().toUpperCase()
  if (!candidates.some((candidate) => candidate.id === pick)) return null
  const why = String(payload.why || '').replace(/\s+/g, ' ').trim()
  const risk = String(payload.risk || '').replace(/\s+/g, ' ').trim()
  if (!why) return null
  if (why.length > 80 || risk.length > 80) return null
  const allowed = candidates.map((candidate) => (candidate.p * 100).toFixed(2))
  const badPercent = (text) =>
    [...text.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].some((match) => !allowed.includes(Number(match[1]).toFixed(2)))
  if (badPercent(why) || badPercent(risk)) return null
  return { pick, why, risk }
}

export function verdict(probability, seed = 0) {
  const p = Math.max(0, Math.min(1, Number(probability) || 0))
  const pick = (lines) => lines[Math.abs(Math.floor(seed)) % lines.length]
  const tails = [
    '祝你别把保底吃满。',
    '抽之前记得先把钱包放远一点。',
    '出了记得截图，没出就当没这回事。',
    '这种事，玄学比概率好使。',
    '反正垫抽还在，问题不大。',
    '建议先看看自己的纠缠之缘，再看这段话。',
  ]
  const tail = pick(tails)
  if (p === 0) {
    return { band: '空手', key: 'zero', text: pick(['零抽也想出货？这属于行为艺术。', '预算为 0，建议先攒钱，再谈运气。', '这不是抽卡，这是看别人的抽卡。', '抽空气不要钱，但也不会出金。']) + tail }
  }
  if (p < 1e-6) {
    return { band: '理论上存在', key: 'epsilon', text: pick([
      '概率小到需要科学计数法，但数学不承认它是零。',
      '这已经不是抽卡，是在给概率论写案例。',
      '四舍五入等于零，严格来说等于"你开心就好"。',
      '理论上可行，建议先给米哈游磕一个再说。',
      '建议把这段截图留着，以后当励志故事讲。',
      '这不是计划，是写给未来自己的一封信。',
    ]) + tail }
  }
  if (p < 1e-4) {
    return { band: '千万里挑一', key: 'once', text: pick([
      '千万里挑一的运气，抽到了建议去买彩票。',
      '这概率比中还离谱，属于祖坟冒青烟。',
      '数学上可行，现实中建议先睡一觉。',
      '出门左转买彩票，性价比更高。',
      '你这不是计划，是行为艺术 + 概率论。',
      '建议先查查自己最近有没有做什么亏心事。',
    ]) + tail }
  }
  if (p < 0.005) {
    return { band: '痴心妄想', key: 'wild', text: pick([
      '痴心妄想。这抽数连个响都听不见。',
      '建议把钱留着，抽空气不要钱。',
      '你这不是推演，是许愿池投币。',
      '梦想还是要有的，但钱包不一定扛得住。',
      '这份计划唯一的确定收益，是让你认清现实。',
      '建议改成"攒钱计划"，成功率能翻十倍。',
    ]) + tail }
  }
  if (p < 0.15) {
    return { band: '希望渺茫', key: 'slim', text: pick([
      '希望渺茫，但至少有零有整。',
      '建议先烧香，再抽。',
      '这点抽数，属于给卡池随份子。',
      '属于"抽到了发朋友圈，抽不到当没抽过"的水平。',
      '尽力了，剩下的交给天意。',
      '数学没站在你这边，但玄学不一定。',
    ]) + tail }
  }
  if (p < 0.4) {
    return { band: '悬', key: 'risky', text: pick([
      '玄学时间。抽之前先许个愿。',
      '三分之一的希望，七分的心态。',
      '能成，但你得先接受它可能不成。',
      '这概率，适合抽之前先跟朋友打个赌。',
      '有戏，但别把武器池的预算挪过来。',
      '可以抽，抽完别回来问我为什么没出。',
    ]) + tail }
  }
  if (p < 0.7) {
    return { band: '五五开', key: 'even', text: pick([
      '掷硬币流派：出了算你欧，没出算你命。',
      '这不叫计划，这叫许愿。',
      '一半概率，剩下的一半看心情。',
      '建议抽之前先掷个硬币，省点纠缠之缘。',
      '成与不成，五五开；心态好，四六开。',
      '这把握，适合发个"我尽力了"的朋友圈。',
    ]) + tail }
  }
  if (p < 0.9) {
    return { band: '有戏', key: 'likely', text: pick([
      '八成就稳，剩下两成交给玄学。',
      '大概率能出，但别把结尾交给 50/50。',
      '基本稳，留点余量更安心。',
      '可以抽了，最好别在最后十抽心态崩。',
      '这把握，属于抽完还能请朋友喝奶茶的级别。',
      '稳中带一点玄，建议抽完立刻下线。',
    ]) + tail }
  }
  if (p < 0.9999) {
    return { band: '差一口气', key: 'close', text: pick([
      '就差一口气，但没到 100% 就是没到。',
      '基本稳了，除非你把把保底。',
      '这概率，抽不到才是新闻。',
      '再攒一点就到"闭眼"级别了。',
      '稳，但别浪；浪了就是别人的素材。',
      '差的那点概率，正好够你失眠一晚上。',
    ]) + tail }
  }
  return {
    band: '稳当',
    key: 'solid',
    text: pick([
      '稳当。这抽数闭眼都能出，别磨叽了。',
      '属于抽卡，不属于赌博。',
      '运气差点也就多花二十抽。',
      '可以开始规划下一个池子了。',
      '这把握，建议直接抽，别在这儿算到天亮。',
      '稳到可以先去洗个手再回来。',
    ]) + tail,
  }
}

/** 概率的另一种说法：约 1 / N。 */
export function oddsOf(probability) {
  const p = Number(probability) || 0
  return p > 0 ? 1 / p : null
}

/** 计划签名 → 稳定种子，保证同输入同文案、不同输入不同句子。 */
export function planSeed(fates, steps, probability) {
  let hash = 2166136261
  const text = String(fates) + '|' + (steps || []).map((step) => step.pool + ':' + step.copies).join(',')
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) + Math.round((Number(probability) || 0) * 1e6)
}

/** 同样的输入给同样的句子：按概率取模，不引入随机。 */
function pick(p, lines) {
  const index = Math.floor(p * 1e6) % lines.length
  return lines[index]
}

/** 预算分析：卡在哪一步、还差多少抽。 */
export function advice({ fates, stages, all }) {
  const list = []
  if (!stages.length) return list
  const passed = stages.filter((s) => s.p >= 0.8).length
  if (passed === stages.length) {
    list.push(`按当前预算，${stages.length} 步全部达成的把握超过 80%，可以按计划走。`)
  } else if (passed === 0) {
    list.push(`按当前预算，连第一步都不到 80%：先把第一金保住，再谈后面的。`)
  } else {
    const next = stages[passed]
    list.push(`稳妥能完成前 ${passed} 步；第 ${passed + 1} 步（${poolLabel(next.pool)} ${next.copies} 金）还差一点。`)
  }
  if (all.p < 0.5) list.push(`全部达成的概率只有${describeChance(all.p)}，建议把后面的目标当"抽到就赚"。`)
  const need80 = Math.max(0, all.p80 - fates)
  const need95 = Math.max(0, all.p95 - fates)
  list.push('顺序不影响「全部达成」的总概率：两个池子的成本各自独立、相加；顺序只决定预算不够时先保住谁。')
  if (need80 > 0) list.push(`想把全部目标做到 80% 把握，还差约 ${need80} 抽；95% 把握要 ${need95} 抽。`)
  else list.push(`当前预算已经超过 80% 把握线，多出来的 ${fates - all.p80} 抽可以留着。`)
  return list
}

export function poolLabel(pool) {
  return pool === 'weapon' ? '武器池' : '角色池'
}
