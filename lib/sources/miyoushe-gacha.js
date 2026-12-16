/**
 * Wish history (祈愿记录).
 *
 * The API is `public-operation-hk4e.mihoyo.com/gacha_info/api/getGachaLog`, and
 * it authenticates with an `authkey` that only exists inside the URL the game
 * opens when you view 祈愿 → 历史记录. That key expires in about 24 hours.
 *
 * The plugin used to dig that URL out of the game's `webCaches` files. In
 * practice the cache often holds a link from days ago, so the API answered
 * `retcode -101 authkey timeout` every time and the feature never worked. That
 * path is gone: the caller must pass a freshly copied URL.
 *
 * Nothing leaves this machine except the request to miHoYo's own API.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const API = 'https://public-operation-hk4e.mihoyo.com/gacha_info/api/getGachaLog'

/** Banner list, in the order the game shows them. */
export const BANNERS = [
  { type: '100', label: '新手祈愿' },
  { type: '200', label: '常驻祈愿' },
  { type: '301', label: '角色活动祈愿' },
  { type: '302', label: '武器活动祈愿' },
  // 400 是角色活动祈愿的第二条线（双 UP 的第二期），保底与 301 共享；
  // 集录祈愿与溯光祈愿共用 500（官方祈愿页的类型表：500 = 集录祈愿与溯光祈愿，
// 两者保底完全共享）。早先这里把 400 当成集录，导致把角色池的金算到集录头上。
  { type: '400', label: '角色活动祈愿' },
  { type: '500', label: '集录 / 溯光祈愿' },
]

/** 抽卡类型 → 池子。同一个池子的多条线共享保底（301 与 400）。 */
const POOL_OF_TYPE = {
  '100': 'newbie',
  '200': 'standard',
  '301': 'character',
  '400': 'character',
  '302': 'weapon',
  '500': 'chronicled',
}

export const POOL_LABEL = {
  newbie: '新手祈愿',
  standard: '常驻祈愿',
  character: '角色活动祈愿',
  weapon: '武器活动祈愿',
  chronicled: '集录 / 溯光祈愿',
}
const BANNER_LABEL = Object.fromEntries(BANNERS.map((b) => [b.type, b.label]))

/**
 * 常驻池里的五星。
 *
 * 角色活动祈愿出到这些角色，通常就是「歪了」（小保底没中 UP）；
 * 武器活动祈愿同理，出到常驻武器就是歪。名单只用于标注，不影响概率计算。
 */
const STANDARD_FIVE_CHARACTERS = new Set([
  '迪卢克', '琴', '莫娜', '七七', '刻晴', '提纳里', '迪希雅', '埃洛伊',
])
const STANDARD_FIVE_WEAPONS = new Set([
  '天空之刃', '天空之傲', '天空之卷', '天空之翼', '天空之脊',
  '风鹰剑', '狼的末路', '阿莫斯之弓', '和璞鸢', '四风原典',
])

/**
 * 各祈愿池的保底规则。
 * 角色 / 常驻 / 新手 / 集录：74 抽起软保底，90 抽硬保底。
 * 武器活动祈愿：63 抽起软保底，80 抽硬保底。
 */
export function pityRulesOf(pool) {
  return pool === 'weapon'
    ? { hard: 80, softStart: 63 }
    : { hard: 90, softStart: 74 }
}

/** 单次出金的欧非分档（按垫了多少抽），阈值跟着池子的软保底 / 硬保底走。 */
export function fiveTierOf(pity, pool = 'character') {
  const value = Number(pity) || 0
  const rules = pityRulesOf(pool)
  if (value <= 20) return { key: 'lucky', label: '欧皇' }
  if (value <= 40) return { key: 'good', label: '小欧' }
  if (value <= 60) return { key: 'normal', label: '正常' }
  if (value < rules.softStart) return { key: 'late', label: '有点非' }
  if (value < rules.hard) return { key: 'soft', label: '软保底' }
  return { key: 'hard', label: '硬保底' }
}

/** 这条五星是不是常驻池里的东西（角色活动 / 武器活动里等于「歪了」）。 */
export function isStandardFive(item) {
  if (!item) return false
  const name = String(item.name || '')
  const pool = POOL_OF_TYPE[item.gacha_type]
  if (pool === 'character' || pool === 'weapon') {
    return STANDARD_FIVE_CHARACTERS.has(name) || STANDARD_FIVE_WEAPONS.has(name)
  }
  return false
}

const storeFile = (uid) => {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'data', 'dsh-genshin-account', `gacha-${uid || 'unknown'}.json`)
}

export function readRecords(uid) {
  try {
    const stored = JSON.parse(readFileSync(storeFile(uid), 'utf8'))
    if (stored && Array.isArray(stored.items)) return stored
  } catch {
    /* nothing stored yet */
  }
  return { uid: uid || '', updatedAt: 0, items: [] }
}

function writeRecords(uid, items) {
  const target = storeFile(uid)
  mkdirSync(dirname(target), { recursive: true })
  const payload = { uid: uid || '', updatedAt: Date.now(), items }
  writeFileSync(target, JSON.stringify(payload), 'utf8')
  return payload
}

/** One page of one banner. */
/** 限流重试的等待时间（毫秒）；-110 是米游社的「访问过于频繁」。 */
const THROTTLE_BACKOFF = [1500, 4000, 8000]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function fetchPage(base, params, gachaType, endId) {
  const query = new URLSearchParams(params)
  query.set('gacha_type', gachaType)
  query.set('size', '20')
  query.set('page', '1')
  query.set('end_id', endId || '0')

  for (let attempt = 0; ; attempt += 1) {
    const res = await fetch(`${API}?${query.toString()}`, {
      headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' },
    })
    const json = await res.json().catch(() => null)
    if (!json) throw new Error('祈愿接口返回了非 JSON 内容')
    if (json.retcode === -110 && attempt < THROTTLE_BACKOFF.length) {
      // 一次全量同步会翻几十页，账号历史长的玩家很容易撞上限流。
      // 先退避等待再重试同一页，避免整次同步前功尽弃。
      await sleep(THROTTLE_BACKOFF[attempt])
      continue
    }
    if (json.retcode !== 0) {
      const hint =
        json.retcode === -101
          ? '链接里的 authkey 过期了。请回到游戏里打开一次「祈愿 → 历史记录」，再点同步；插件会重新读缓存里的新链接。'
          : json.retcode === 10001
            ? '需要先在游戏里打开一次「祈愿 → 历史记录」，让缓存里出现新的 authkey。'
            : json.retcode === -110
              ? '米游社限流了：等 5–10 分钟再点一次同步，已抓到的记录会保留。'
              : ''
      const error = new Error(`祈愿接口报错 retcode=${json.retcode}：${json.message || '(无)'}${hint ? '\n' + hint : ''}`)
      error.retcode = json.retcode
      error.throttled = json.retcode === -110
      throw error
    }
    return (json.data && json.data.list) || []
  }
}

/**
 * Pull every banner until it stops returning new records.
 * @param {{ url: string, uid?: string, full?: boolean }} options
 */
export async function syncGacha({ url, uid, full = false, maxPages = 200 } = {}) {
  // 只接受手动粘贴的链接。游戏缓存里那条往往是几天前的，authkey 早就过期，
  // 自动读取只会稳定地拿到 -101，所以这条路径已经移除。
  if (!url || !String(url).trim()) {
    throw new Error('需要一条祈愿历史链接：在游戏里打开「祈愿 → 历史记录」，把那段地址整段复制过来。')
  }
  const target = String(url).trim()
  let parsed
  try {
    parsed = new URL(target)
  } catch {
    throw new Error('祈愿链接格式不对，需要以 https://public-operation-hk4e.mihoyo.com/gacha_info/api/getGachaLog? 开头')
  }
  const params = {}
  for (const key of ['authkey_ver', 'sign_type', 'auth_appid', 'init_type', 'gacha_id', 'timestamp', 'lang', 'game_biz', 'region', 'authkey']) {
    const value = parsed.searchParams.get(key)
    if (value) params[key] = value
  }
  if (!params.authkey) throw new Error('祈愿链接里没有 authkey，请在游戏里重新打开一次祈愿历史。')

  const stored = readRecords(uid)
  const known = new Set(stored.items.map((item) => item.id))
  const added = []
  let reachedKnown = false

  let stoppedByThrottle = false
  try {
    for (const banner of BANNERS) {
      let endId = '0'
      for (let page = 0; page < maxPages; page += 1) {
        const list = await fetchPage(target, params, banner.type, endId)
        if (!list.length) break
        let fresh = 0
        for (const item of list) {
          if (!item || !item.id) continue
          if (known.has(item.id)) continue
          known.add(item.id)
          fresh += 1
          added.push({
            id: String(item.id),
            uid: String(item.uid || uid || ''),
            gacha_id: String(item.gacha_id || ''),
            gacha_type: String(item.gacha_type || banner.type),
            item_id: String(item.item_id || ''),
            count: String(item.count || '1'),
            time: String(item.time || ''),
            name: String(item.name || ''),
            lang: String(item.lang || 'zh-cn'),
            item_type: String(item.item_type || ''),
            rank_type: String(item.rank_type || ''),
          })
        }
        if (!fresh) {
          reachedKnown = true
          // 增量模式下这个池子扫到已知记录就可以停；full 模式继续把整段历史扫完
          if (!full) break
        }
        endId = list[list.length - 1].id
        if (list.length < 20) break
        // 官方对 getGachaLog 有明显限流：每页之间留 350–500ms
        await sleep(350 + Math.floor(Math.random() * 150))
      }
      // 注意：不要因为某个池子已经扫到旧记录就跳出「所有池子」的循环——
      // 新手池等不活跃池子的第一页全是旧记录，会直接跳过角色/武器池的新抽卡。
    }
  } catch (error) {
    if (!added.length) throw error
    // 已经抓到一部分：先落盘，剩下下次再补
    stoppedByThrottle = Boolean(error && error.throttled)
    reachedKnown = true
    if (!stoppedByThrottle) throw error
  }

  const merged = [...stored.items, ...added]
  // Newest first, and deduplicated by id.
  const seen = new Set()
  const items = merged
    .filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)))
    .sort((a, b) => String(b.time).localeCompare(String(a.time)) || String(b.id).localeCompare(String(a.id)))
  const saved = writeRecords(uid || (items[0] && items[0].uid) || '', items)
  return {
    added: added.length,
    total: items.length,
    updatedAt: saved.updatedAt,
    partial: reachedKnown,
    throttled: stoppedByThrottle,
  }
}

/** Chinese banner label for a gacha_type string. */
export function bannerLabel(type) {
  return BANNER_LABEL[String(type)] || String(type)
}

/**
 * Turn raw records into the numbers people actually want:
 * how many pulls, which 5★ came when, how far into pity each banner is.
 */
export function analyze(records) {
  const items = (records && records.items) || []
  const fiveStars = []
  const byBanner = new Map()

  // Oldest first, so "pulls since last 5★" is meaningful.
  const ordered = items.slice().sort((a, b) => String(a.time).localeCompare(String(b.time)) || String(a.id).localeCompare(String(b.id)))
  for (const item of ordered) {
    const pool = POOL_OF_TYPE[item.gacha_type] || 'standard'
    const rules = pityRulesOf(pool)
    const bucket = byBanner.get(pool) || { type: pool, pool, label: POOL_LABEL[pool], pulls: 0, five: 0, four: 0, sinceFive: 0, next: null, guaranteed: false, lost: 0, guaranteedFive: 0, hardPity: rules.hard, softStart: rules.softStart }
    bucket.pulls += 1
    bucket.sinceFive += 1
    if (item.rank_type === '5') {
      bucket.five += 1
      const tier = fiveTierOf(bucket.sinceFive, pool)
      // 大保底：上一颗五星歪了，这一颗必出 UP；小保底：仍是 50/50（武器 75/25）
      const wasGuaranteed = bucket.guaranteed === true
      const lost = isStandardFive(item)
      fiveStars.push({
        ...item,
        banner: bucket.label,
        pool,
        bannerType: String(item.gacha_type),
        pity: bucket.sinceFive,
        hardPity: rules.hard,
        softStart: rules.softStart,
        tier: tier.label,
        tierKey: tier.key,
        standard: lost,
        // 只有角色 / 武器活动祈愿才谈得上「歪」
        lost,
        // 这一颗是不是靠大保底拿到的
        guaranteed: wasGuaranteed,
      })
      if (wasGuaranteed) bucket.guaranteedFive += 1
      if (lost) bucket.lost += 1
      // 歪了 → 下一颗必出 UP；没歪 → 回到 50/50
      bucket.guaranteed = lost
      bucket.sinceFive = 0
    } else if (item.rank_type === '4') {
      bucket.four += 1
    }
    byBanner.set(pool, bucket)
  }

  const banners = [...byBanner.values()]
    .filter((bucket) => bucket.pulls > 0)
    .map((bucket) => {
      // 只有角色 / 武器活动祈愿有大小保底；常驻、新手、集录没有
      const applies = bucket.type === 'character' || bucket.type === 'weapon'
      return {
        ...bucket,
        guarantee: {
          applies,
          odds: bucket.type === 'weapon' ? '75/25' : '50/50',
          // 下一颗五星是大保底（必出 UP）还是小保底（看运气）
          next: applies && bucket.guaranteed ? 'big' : 'small',
          lost: bucket.lost,
          big: bucket.guaranteedFive,
        },
      }
    })
  const total = items.length
  const five = fiveStars.length
  const four = items.filter((item) => item.rank_type === '4').length
  const rates = banners.map((bucket) => bucket.pulls)

  // 集录 / 溯光祈愿：官方接口的 gacha_type 都是 500，用 gacha_id 区分期次
  const periodMap = new Map()
  for (const item of ordered) {
    if (String(item.gacha_type) !== '500') continue
    const key = String(item.gacha_id || '')
    const bucket = periodMap.get(key) || { gacha_id: key, pulls: 0, five: 0, four: 0, first: '', last: '' }
    bucket.pulls += 1
    if (item.rank_type === '5') bucket.five += 1
    else if (item.rank_type === '4') bucket.four += 1
    if (item.time) {
      if (!bucket.first || item.time < bucket.first) bucket.first = item.time
      if (item.time > bucket.last) bucket.last = item.time
    }
    periodMap.set(key, bucket)
  }
  const periods = [...periodMap.values()].sort((a, b) => a.first.localeCompare(b.first))

  // Monthly activity, oldest month first, for the little bar chart.
  const monthCounts = new Map()
  for (const item of ordered) {
    const month = String(item.time || '').slice(0, 7)
    if (!/^\d{4}-\d{2}$/.test(month)) continue
    const bucket = monthCounts.get(month) || { pulls: 0, five: 0 }
    bucket.pulls += 1
    if (item.rank_type === '5') bucket.five += 1
    monthCounts.set(month, bucket)
  }
  const monthly = [...monthCounts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, bucket]) => ({ month, pulls: bucket.pulls, five: bucket.five }))

  // How expensive the 5★ actually were: a histogram of "pulls since last 5★".
  const bucketDefs = [
    { label: '1-20', min: 1, max: 20 },
    { label: '21-40', min: 21, max: 40 },
    { label: '41-60', min: 41, max: 60 },
    { label: '61-80', min: 61, max: 80 },
    { label: '81+', min: 81, max: Number.POSITIVE_INFINITY },
  ]
  const pityBuckets = bucketDefs.map((bucket) => ({
    label: bucket.label,
    count: fiveStars.filter((entry) => entry.pity >= bucket.min && entry.pity <= bucket.max).length,
  }))

  // 1.6% is the published base rate; 62.5 pulls per 5★ at that rate.
  const expectedAverage = 62.5
  const luck = five > 0 && total > 0 ? Math.round((expectedAverage / (total / five)) * 100) / 100 : null

  return {
    total,
    five,
    four,
    averageFive: five > 0 ? Math.round((total / five) * 10) / 10 : null,
    averageFour: four > 0 ? Math.round((total / four) * 10) / 10 : null,
    periods,
    expectedAverage,
    // >1 means luckier than the base rate, <1 means unluckier.
    luck,
    updatedAt: records ? records.updatedAt : 0,
    uid: records ? records.uid : '',
    banners,
    // Newest 5★ first for display; each carries how many pulls it took.
    fiveStars: fiveStars.slice().reverse(),
    biggestBanner: rates.length ? Math.max(...rates) : 0,
    monthly,
    pityBuckets,
    lastPullAt: ordered.length ? ordered[ordered.length - 1].time : '',
  }
}
