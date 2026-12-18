/**
 * dsh-genshin-account — host entry.
 *
 * Reads one Genshin Impact account into a single canonical snapshot, then
 * exposes it twice:
 *  - five agent tools (`genshin_*`) so the model can answer questions about a
 *    build in conversation,
 *  - a set of same-origin JSON routes the browser half renders as a page.
 *
 * Three interchangeable sources, chosen by `config.source`:
 *  - `miyoushe` the CN record API behind a QR-login session (+ one geetest)
 *  - `miyoushe` miHoYo record API with the user's own cookie → showcase, 国服
 *
 * Snapshot caching is deliberate: every source is a network or file read that
 * can fail, so a good snapshot is kept in memory and on disk and served even
 * after a later refresh fails.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import * as miyousheSource from './sources/miyoushe.js'
import { readFileSync } from 'node:fs'
import * as miyousheCalc from './sources/miyoushe-calc.js'
import { fetchExtras } from './sources/miyoushe-extras.js'
import * as miyousheGacha from './sources/miyoushe-gacha.js'
import { candidateGameDirs, cacheDataDirs, clearCacheData, maskGachaUrl, readCachedAuth, rootsFromGameDir } from './sources/gacha-cache.js'
import { parseAiPlanReply } from './ai-json.js'
import { estimateCost, gemsToFates } from './cost.js'
import { wishesToCsv, wishesToJson } from './wishes-export.js'
import { formatPercent, plan } from './gacha-plan.js'
import { selectAccountFiles } from './storage-clean.js'
import * as miyousheLogin from './sources/miyoushe-login.js'
import * as microggSource from './sources/microgg.js'
import { renderVerifyPage } from './verify-page.js'
import {
  activeSetEffects,
  applyLevelHints,
  catalogFromDict,
  characterCodex,
  charactersFromDict,
  weaponCodex,
  carryForwardShowcase,
  levelHintsOf,
  rescoreSnapshot,
  characterView,
  getCharacter,
  listArtifacts,
  listCharacters,
  listWeapons,
  overview,
  publicArtifact,
  setSummary,
} from './model.js'

export const name = 'dsh-genshin-account'

/** 插件版本，直接读 package.json，避免两处手改不同步。 */
const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || ''
  } catch {
    return ''
  }
})()

const ROUTE_PREFIX = '/dsh-genshin-account'

/** 角色标签（体型 / 地区）与收藏分组，随包数据，读一次缓存。 */
let tagsCache = null
function characterTags() {
  if (tagsCache) return tagsCache
  try {
    tagsCache = JSON.parse(readFileSync(new URL('../data/character-tags.json', import.meta.url), 'utf8'))
  } catch {
    tagsCache = {}
  }
  return tagsCache
}

let collectionsCache = null
function characterCollections() {
  if (collectionsCache) return collectionsCache
  try {
    collectionsCache = JSON.parse(readFileSync(new URL('../data/character-collections.json', import.meta.url), 'utf8'))
  } catch {
    collectionsCache = { groups: [] }
  }
  return collectionsCache
}

/**
 * 图表库：Chart.js（MIT，可以自由隐藏任何品牌标识）。
 * 直接用它自带的 UMD 构建，客户端不需要打包步骤。
 */
const CHART_FILE = (() => {
  try {
    const require = createRequire(import.meta.url)
    // chart.js 的 exports 不暴露 package.json，用主入口反推 dist 目录
    const entry = require.resolve('chart.js')
    return join(dirname(entry), 'chart.umd.js')
  } catch {
    return ''
  }
})()

/** Cap on any JSON body this plugin accepts (login/verify payloads are tiny). */
const MAX_BODY_BYTES = 64 * 1024 * 1024

/** Collect a request body with a hard size ceiling (413 past it). */
async function readBodyText(req, limit) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw new Error(`上传内容超过 ${Math.round(limit / 1024 / 1024)}MB 上限`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const SOURCES = {
  miyoushe: miyousheSource,
}

/**
 * Every field is `volatile()`: a settings write is committed into the running
 * references instead of remounting the entry, so the next sync picks it up and
 * the browser page can render the same values through `ctx.configForms`.
 */
export const Config = z.object({
  miyousheUid: z
    .string()
    .description('国服 UID（1/2 开头天空岛，5 开头世界树）')
    .default('')
    .volatile(),
  miyousheServer: z
    .union([z.const('cn_gf01'), z.const('cn_qd01')])
    .description('国服服务器：cn_gf01 = 天空岛，cn_qd01 = 世界树')
    .default('cn_gf01')
    .volatile(),
  commentProvider: z.string().description('AI 点评用的 provider，留空用 DSH 默认模型').default('').volatile(),
  commentModel: z.string().description('AI 点评用的模型 id，留空用 DSH 默认模型').default('').volatile(),
  miyousheCookie: z
    .string()
    .description('扫码登录写入的会话 Cookie（ltuid_v2 / ltoken_v2 / ltmid_v2）。敏感凭据，只保存在本机 profile 配置里')
    .default('')
    .volatile(),
  gamePath: z
    .string()
    .description('原神安装目录（含 YuanShen_Data）。留空则自动在常见路径里找，用于读取祈愿记录链接')
    .default('')
    .volatile(),
  gachaUrl: z
    .string()
    .description('祈愿历史链接（可选）。一般不用填：插件会自己从游戏缓存里取')
    .default('')
    .volatile(),
  miyousheDsSalt: z
    .string()
    .description('米游社接口签名盐；官方改版后如果报签名错误，可在此更新')
    .default('')
    .volatile(),
  miyousheAppVersion: z
    .string()
    .description('米游社接口要求的 app_version；与签名盐配套')
    .default('')
    .volatile(),
  cacheSeconds: z
    .number()
    .description('快照缓存时间（秒）：这段时间内重复查询直接用缓存')
    .default(600)
    .volatile(),
})

/** Volatile refs arrive as live handles; read at use time. */
const readRef = (ref, fallback) => {
  try {
    const value = ref !== null && typeof ref === 'object' && typeof ref.get === 'function' ? ref.get() : ref
    return value === undefined || value === null ? fallback : value
  } catch {
    return fallback
  }
}
const readString = (ref, fallback) => {
  const value = readRef(ref, fallback)
  return typeof value === 'string' ? value : fallback
}
const readNumber = (ref, fallback) => {
  const value = readRef(ref, fallback)
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 用户填了安装目录就优先用它，否则退回自动探测。 */
function cacheDirsFor(gamePath) {
  const extra = rootsFromGameDir(gamePath)
  const roots = [...new Set([...extra, ...candidateGameDirs()])]
  return cacheDataDirs(roots)
}

export function apply(ctx, config) {
  let llmService = null
  let defaultModelService = null
  let modelDirectory = null
  let chartAssetCache = null
  ctx.inject(['llm'], (host) => {
    llmService = host.llm
    return () => {
      llmService = null
    }
  })
  ctx.inject(['agentDefaultModel'], (host) => {
    defaultModelService = host.agentDefaultModel
    return () => {
      defaultModelService = null
    }
  })

  const readConfig = () => ({
    source: 'miyoushe',
    miyousheUid: readString(config && config.miyousheUid, ''),
    gamePath: readString(config && config.gamePath, ''),
    miyousheServer: readString(config && config.miyousheServer, 'cn_gf01'),
    miyousheCookie: readString(config && config.miyousheCookie, ''),
    miyousheDsSalt: readString(config && config.miyousheDsSalt, ''),
    miyousheAppVersion: readString(config && config.miyousheAppVersion, ''),
    cacheSeconds: Math.max(0, readNumber(config && config.cacheSeconds, 600)),
  })

  
function planPayload(body) {
  const cfg = readConfig()
  const analysis = cachedAnalysis(cfg.miyousheUid)
  const banners = analysis.banners || []
  const charBucket = banners.find((bucket) => bucket.pool === 'character')
  const weaponBucket = banners.find((bucket) => bucket.pool === 'weapon')
  const real = {
    character: {
      pity: charBucket ? charBucket.sinceFive : 0,
      guaranteed: Boolean(charBucket && charBucket.guarantee && charBucket.guarantee.next === 'big'),
    },
    weapon: { pity: weaponBucket ? weaponBucket.sinceFive : 0 },
  }
  const imported = {
    character: {
      pity: body && body.characterPity != null ? Number(body.characterPity) : real.character.pity,
      guaranteed:
        body && body.characterGuaranteed != null ? Boolean(body.characterGuaranteed) : real.character.guaranteed,
    },
    weapon: {
      pity: body && body.weaponPity != null ? Number(body.weaponPity) : real.weapon.pity,
      fatePoints: Number(body && body.weaponFate) || 0,
    },
  }
  // 已有原石按 160 原石 = 1 纠缠之缘折算后，直接并入可用抽数里计算
  const rawFates = Math.max(0, Math.floor(Number(body && body.fates) || 0))
  const gemsFates = gemsToFates(body && body.currentGems)
  const totalFates = rawFates + gemsFates
  const result = plan({
    fates: totalFates,
    steps: body && body.steps,
    character: imported.character,
    weapon: imported.weapon,
  })
  // 氪金估算跟着推演一起返回，客户端不用再发第二次请求
  let cost = null
  if (result && result.ok) {
    const pulls = [Math.round(result.all.expected), result.all.p95, result.all.worstCase]
    const doublePacks = Array.isArray(body && body.doublePacks) ? body.doublePacks.slice(0, 6) : undefined
    cost = {
      targets: pulls.map((target) => estimateCost({ pulls: target, currentFates: totalFates, doublePacks })),
    }
  }
  return { result, imported, real, analysis, cost, gemsFates, totalFates }
}


let analysisCache = null
/** 记录没变就复用上次的分析结果：/gacha/plan、/gacha/cost 等路由不必重复统计。 */
function cachedAnalysis(uid) {
  const records = miyousheGacha.readRecords(uid)
  const signature = [uid || '', records.updatedAt || 0, records.items ? records.items.length : 0].join('|')
  if (analysisCache && analysisCache.signature === signature) return analysisCache.analysis
  const analysis = miyousheGacha.analyze(records)
  analysisCache = { signature, analysis }
  return analysis
}

const storageDir = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'data', 'dsh-genshin-account')

  /**
   * 展柜报过的真实等级，按 uid 存一份。
   *
   * 计算器的 levels 封顶在 90；角色移出展柜后计算器会把它报回 90，
   * 等级和概览里的等级分布就一起错了。这里把展柜见过的等级记下来兜底。
   */
  const levelHints = new Map()
  const levelHintsFile = (uid) => (uid ? join(storageDir(), `levels-${uid}.json`) : '')

  async function readLevelHints(uid) {
    if (!uid) return {}
    if (levelHints.has(uid)) return levelHints.get(uid)
    let hints = {}
    try {
      const text = await readFile(levelHintsFile(uid), 'utf8')
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object') hints = parsed
    } catch {}
    levelHints.set(uid, hints)
    return hints
  }

  async function rememberLevels(snapshot) {
    if (!snapshot) return snapshot
    const uid = snapshot.uid
    if (!uid) return snapshot
    const next = { ...(await readLevelHints(uid)), ...levelHintsOf(snapshot) }
    levelHints.set(uid, next)
    try {
      await mkdir(storageDir(), { recursive: true })
      await writeFile(levelHintsFile(uid), JSON.stringify(next), 'utf8')
    } catch {}
    return snapshot
  }

  /**
   * Read the account.
   *
   * Two paths, and the order matters:
   *  - the **record API** carries artifact sub-stats (and so CV/efficiency) but
   *    answers `retcode 1034` until a geetest is solved, so it is only worth
   *    calling once a challenge token is held;
   *  - the **calculator API** is ungated and returns the roster with levels,
   *    constellations, talents and weapons, but no sub-stats.
   *
   * So: use the record path when a token exists, otherwise go straight to the
   * calculator (calling the gated one first would just burn 600ms to learn what
   * we already know). Whatever ran is recorded in the snapshot's note.
   */
  let recordBlockedAt = 0
  const RECORD_RETRY_MS = 10 * 60 * 1000

  /**
   * 官方记录接口有全部角色的圣遗物，但不含进度/成就/展柜名单。
   * 补上这些，否则概览的「进度」和「展柜」会空白。
   */
  async function enrichRecordSnapshot(snapshot, cfg) {
    try {
      const creds = miyousheSource.credentialOf(cfg)
      const extras = await fetchExtras(creds)
      if (extras) {
        snapshot.challenges = {
          ...(snapshot.challenges || {}),
          card: extras.card || null,
          hardChallenge: extras.hardChallenge || null,
          roleCombat: extras.roleCombat || null,
        }
        const player = { ...(snapshot.player || {}) }
        if (!player.activeDays && extras.card && extras.card.matched && extras.card.activeDays) player.activeDays = extras.card.activeDays
        if (!player.achievements && extras.card && extras.card.matched && extras.card.achievements) player.achievements = extras.card.achievements
        snapshot.player = player
      }
    } catch {
      /* 进度拿不到不影响角色数据 */
    }
    try {
      const showcaseUid = snapshot.uid || cfg.miyousheUid
      const showcase = await microggSource.fetchShowcase(showcaseUid, {
        cacheFile: showcaseUid ? join(storageDir(), `showcase-${showcaseUid}.json`) : '',
      })
      if (showcase && showcase.builds && showcase.builds.length) {
        microggSource.annotateShowcase(snapshot, showcase)
        snapshot.note = (snapshot.note || '') + ` · 展柜 ${showcase.builds.length} 个` + (showcase.host === 'cache' && showcase.note ? ` · ${showcase.note}` : '')
      } else if (showcase && showcase.note) {
        snapshot.note = `${snapshot.note || ''} · ${showcase.note}`
      }
    } catch (error) {
      snapshot.note = `${snapshot.note || ''} · 展柜读取跳过：${(error && error.message) || error}`
    }
    return snapshot
  }

  async function readSource(cfg) {
    // 官方记录接口数据最全（含全部角色的圣遗物副词条）。有验证 token 时优先走它；
    // 没有 token 也先试一次——实测未验证时也可能直接成功（用户刚完成过验证、
    // 或接口暂时不要求）。失败（retcode 1034/网络）则 10 分钟内不再尝试，
    // 直接用养成计算器 + 展柜，避免每次同步都白等。
    const hasToken = Boolean(miyousheSource.getXrpcChallenge('index'))
    if (hasToken || Date.now() - recordBlockedAt >= RECORD_RETRY_MS) {
      try {
        const snapshot = await miyousheSource.fetchSnapshot(cfg)
        recordBlockedAt = 0
        return rememberLevels(await enrichRecordSnapshot(snapshot, cfg))
      } catch (error) {
        miyousheSource.clearXrpcChallenge()
        recordBlockedAt = Date.now()
        // 不中断同步：退回计算器 + 展柜
      }
    }
    const fallback = await miyousheCalc.fetchSnapshot(cfg)
    // 计算器把等级封顶在 90，先用展柜见过的等级补齐
    applyLevelHints(fallback, await readLevelHints(fallback.uid || cfg.miyousheUid))
    fallback.note =
      (fallback.note || '') +
      ' · 完整账号来自养成计算器（不需要验证）；圣遗物副词条只看游戏内角色展柜'

    // The showcase is the one route to sub-stats that needs no verification:
    // a player puts up to eight characters in the in-game showcase and the
    // build becomes public by UID. Merging it upgrades those characters from
    // "piece names" to full main/sub stats, which is what scoring needs.
    try {
      const showcaseUid = fallback.uid || cfg.miyousheUid
      const showcase = await microggSource.fetchShowcase(showcaseUid, {
        // Keep the last good raw payload: the community mirror answers 424 or
        // times out now and then, and losing every artifact to one hiccup is
        // worse than showing yesterday's numbers.
        cacheFile: showcaseUid ? join(storageDir(), `showcase-${showcaseUid}.json`) : '',
      })
      if (showcase && showcase.builds && showcase.builds.length) {
        const merged = microggSource.mergeShowcase(fallback, showcase, {
          elapsedMs: Date.now() - (fallback.fetchedAt || Date.now()),
        })
        if (merged && merged !== fallback) {
          // 两个源都没拉到新展柜、退到本机缓存时，把原因带上，别让用户以为已经刷新了
          if (showcase.host === 'cache' && showcase.note) merged.note = `${merged.note} · ${showcase.note}`
          return rememberLevels(merged)
        }
      }
      if (showcase && showcase.note) fallback.note = `${fallback.note} · ${showcase.note}`
      const carried = carryForwardShowcase(state.snapshot, fallback)
      if (carried) return rememberLevels(carried)
    } catch (error) {
      // A showcase problem must never break the sync that already succeeded.
      fallback.note = `${fallback.note} · 展柜读取跳过：${(error && error.message) || error}`
    }
    return rememberLevels(fallback)
  }

  /** @type {{ snapshot: any, error: string, at: number }} */
  const state = { snapshot: null, error: '', at: 0 }
  let inflight = null

  const sourceOrDefault = () => 'miyoushe'

  async function readDiskSnapshot(source, uid) {
    const safeUid = String(uid || '').replace(/[^0-9a-zA-Z_-]/g, '')
    const names = []
    if (safeUid) names.push(`snapshot-${source}-${safeUid}.json`)
    names.push(`snapshot-${source}.json`)
    for (const name of names) {
      try {
        const text = await readFile(join(storageDir(), name), 'utf8')
        const snapshot = JSON.parse(text)
        if (!snapshot || typeof snapshot !== 'object' || !snapshot.fetchedAt) continue
        // 旧版全局快照可能属于另一个角色，UID 对不上就不能用
        if (safeUid && snapshot.uid && String(snapshot.uid) !== safeUid) continue
        // Scores live inside the stored artifacts; recompute them under the current
        // rules so a scoring change does not require a new network sync.
        return rescoreSnapshot(snapshot)
      } catch {
        /* try the next file */
      }
    }
    return null
  }

  async function writeDiskSnapshot(source, snapshot) {
    try {
      await mkdir(storageDir(), { recursive: true })
      const uid = String((snapshot && snapshot.uid) || readConfig().miyousheUid || '').replace(/[^0-9a-zA-Z_-]/g, '')
      // 多角色切换：每个 UID 一份快照，切回来不用重新同步
      const name = uid ? `snapshot-${source}-${uid}.json` : `snapshot-${source}.json`
      await writeFile(join(storageDir(), name), JSON.stringify(snapshot))
    } catch (error) {
      console.error('[dsh-genshin-account] could not persist snapshot:', error)
    }
  }

  /** Shape version of a stored snapshot; see SNAPSHOT_VERSION below. */
  const SNAPSHOT_VERSION = 3

  function isFresh(snapshot, cacheSeconds) {
    if (!snapshot || !snapshot.fetchedAt) return false
    if (snapshot.version !== SNAPSHOT_VERSION) return false
    return Date.now() - snapshot.fetchedAt < cacheSeconds * 1000
  }

  /**
   * The panel's auto-refresh threshold.
   *
   * Opening the panel must not kick off a 15-second sync every time: an account
   * snapshot (levels, talents, artifacts) simply does not change that fast. One
   * hour is the agreed window — inside it the cached snapshot is served and only
   * the header's 同步 button refreshes.
   */
  const AUTO_SYNC_MS = 60 * 60 * 1000

  function isFreshForAuto(snapshot) {
    if (!snapshot || !snapshot.fetchedAt) return false
    if (snapshot.version !== SNAPSHOT_VERSION) return false
    return Date.now() - snapshot.fetchedAt < AUTO_SYNC_MS
  }

  /**
   * Return a snapshot, refreshing from the source when needed.
   * A failed refresh never throws away a usable snapshot: the previous one is
   * returned together with the error, so the page keeps rendering.
   */
  async function ensureSnapshot({ force = false, auto = false } = {}) {
    const cfg = readConfig()
    const source = sourceOrDefault()
    const fresh = (snapshot) => (auto ? isFreshForAuto(snapshot) : isFresh(snapshot, cfg.cacheSeconds))
    const uid = String(cfg.miyousheUid || '')
    const sameAccount = (snapshot) => !uid || String(snapshot.uid || '') === uid
    if (!force && state.snapshot && state.snapshot.source === source && sameAccount(state.snapshot) && fresh(state.snapshot)) {
      return state.snapshot
    }
    if (inflight) return inflight

    inflight = (async () => {
      if (!force) {
        const disk = await readDiskSnapshot(source, uid)
        if (fresh(disk)) {
          state.snapshot = disk
          state.error = ''
          state.at = disk.fetchedAt
          return disk
        }
      }
      try {
        const snapshot = await readSource(cfg)
        snapshot.version = SNAPSHOT_VERSION
        state.snapshot = snapshot
        state.error = ''
        state.at = snapshot.fetchedAt
        await writeDiskSnapshot(source, snapshot)
        return snapshot
      } catch (error) {
        const message = error && error.message ? error.message : String(error)
        state.error = message
        if (state.snapshot && state.snapshot.source === source && sameAccount(state.snapshot)) return state.snapshot
        const disk = await readDiskSnapshot(source, uid)
        if (disk) {
          state.snapshot = disk
          state.at = disk.fetchedAt
          return disk
        }
        throw error
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  /** A snapshot or a structured "why not" both travel as data, never a throw. */
  async function snapshotOrProblem(options) {
    try {
      const snapshot = await ensureSnapshot(options)
      return { snapshot }
    } catch (error) {
      return { problem: error && error.message ? error.message : String(error) }
    }
  }

  // --- tools -------------------------------------------------------------

  const text = (value) => [{ type: 'text', text: String(value) }]

  /** One shared tool prologue: turn a failed read into a readable result. */
  const withSnapshot = (run) => async (args) => {
    const { snapshot, problem } = await snapshotOrProblem({ force: args && args.refresh === true })
    if (problem) {
      return {
        ok: false,
        error: problem,
        hint: '在「设置 → 插件 → dsh-genshin-account」里选择数据源并填写查询所需信息，然后重新调用本工具。',
      }
    }
    try {
      const value = await run(snapshot, args || {})
      // 强制刷新失败时 ensureSnapshot 会退回上次缓存——把原因带出来，别假装刷新成功
      if (args && args.refresh === true && state.error && value && typeof value === 'object') {
        value.refreshError = String(state.error)
      }
      return value
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) }
    }
  }


  const tools = [
    {
      name: 'genshin_account_overview',
      description:
        '读取并汇总当前配置的原神账号：数据源、UID/昵称、角色数量与各元素人数、武器与圣遗物总数、最佳圣遗物。回答任何账号整体问题前先用它。传 refresh:true 可强制重新同步。',
      parameters: {
        type: 'object',
        properties: { refresh: { type: 'boolean', description: '跳过缓存，强制重新读取数据源' } },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => text(formatOverview(value)),
      },
      execute: withSnapshot(async (snapshot) => ({ ok: true, overview: overview(snapshot) })),
    },
    {
      name: 'genshin_characters',
      description:
        '列出账号里的角色，可按元素（火/水/风/雷/草/冰/岩 或 pyro/hydro…）、武器类型（单手剑/双手剑/长柄武器/弓/法器）与最低等级过滤，并指定排序。',
      parameters: {
        type: 'object',
        properties: {
          element: { type: 'string', description: '元素：火/水/风/雷/草/冰/岩，或 pyro/hydro/anemo/electro/dendro/cryo/geo' },
          weapon: { type: 'string', description: '武器类型：单手剑/双手剑/长柄武器/弓/法器，或 sword/claymore/polearm/bow/catalyst' },
          minLevel: { type: 'number', description: '最低等级' },
          sort: { type: 'string', enum: ['level', 'rarity', 'name', 'cv'], description: '排序方式，默认 level' },
          limit: { type: 'number', description: '最多返回几个角色，默认 40' },
          refresh: { type: 'boolean', description: '强制重新同步' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => text(formatCharacters(value)),
      },
      execute: withSnapshot(async (snapshot, args) => {
        const rows = listCharacters(snapshot, args)
        const limit = Number(args.limit) > 0 ? Number(args.limit) : 40
        return { ok: true, total: rows.length, characters: rows.slice(0, limit), source: snapshot.source }
      }),
    },
    {
      name: 'genshin_character',
      description:
        '读取单个角色的完整练度：等级、命座、三段天赋等级、面板（若数据源提供）、武器（精炼/等级）、五件圣遗物（套装、主词条、副词条、暴击值 CV 与词条效率）以及生效的套装效果文本。圣遗物主副词条优先来自米游社记录接口（全部公开角色）；记录接口不可用时才退回游戏内「角色展柜」。角色名支持中文、英文或别名。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '角色名：胡桃 / HuTao / hutao / 10000046' },
          refresh: { type: 'boolean', description: '强制重新同步' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => text(formatCharacter(value)),
      },
      execute: withSnapshot(async (snapshot, args) => {
        const found = getCharacter(snapshot, args.name)
        if (found.error) return { ok: false, error: found.error }
        return { ok: true, character: characterView(snapshot, found) }
      }),
    },
    {
      name: 'genshin_artifacts',
      description:
        '查询圣遗物：按套装、部位（生之花/死之羽/时之沙/空之杯/理之冠）、装备角色、最低暴击值过滤，按 CV / 词条效率 / 等级排序取前 N 件。CV = 暴击率×2 + 暴击伤害（仅副词条）。优先来自米游社记录接口（可覆盖全部公开角色）；记录接口不可用时退回游戏内「角色展柜」（最多 8 个）。',
      parameters: {
        type: 'object',
        properties: {
          set: { type: 'string', description: '套装名，如 炽烈的炎之魔女 / CrimsonWitchOfFlames' },
          slot: { type: 'string', description: '部位：flower/plume/sands/goblet/circlet 或 生之花/死之羽/时之沙/空之杯/理之冠' },
          owner: { type: 'string', description: '只查某个角色装备的圣遗物' },
          minCv: { type: 'number', description: '最低暴击值，默认 0' },
          sort: { type: 'string', enum: ['cv', 'efficiency', 'level', 'set'], description: '默认 cv' },
          limit: { type: 'number', description: '最多返回几件，默认 20' },
          refresh: { type: 'boolean', description: '强制重新同步' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => text(formatArtifacts(value)),
      },
      execute: withSnapshot(async (snapshot, args) => {
        const rows = listArtifacts(snapshot, args)
        if (rows && rows.error) return { ok: false, error: rows.error }
        return { ok: true, total: rows.length, artifacts: rows, source: snapshot.source }
      }),
    },
    {
      name: 'genshin_gacha',
      description:
        '祈愿（抽卡）记录分析：总抽数、五星/四星数量、平均出金、欧非比、各祈愿池的抽数与保底进度（角色/常驻 90 硬保底、武器 80 硬保底；软保底与大小保底状态）、五星出货区间、每月抽卡量、五星记录（角色池「小保底歪」「大保底」；武器池「75/25 歪」「75/25 保底」）。数据来自本机已同步的祈愿历史。',
      parameters: {
        type: 'object',
        properties: {
          banner: {
            type: 'string',
            description: '只看某个祈愿池：新手/常驻/角色活动/武器活动/集录·溯光，或 100/200/301/302/500',
          },
          limit: { type: 'number', description: '五星记录最多返回几条，默认 20' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => text(formatGacha(value)),
      },
      async execute(args) {
        const cfg = readConfig()
        const records = miyousheGacha.readRecords(cfg.miyousheUid)
        const analysis = cachedAnalysis(cfg.miyousheUid)
        if (!analysis.total) {
          return {
            ok: false,
            total: 0,
            error:
              '还没有祈愿记录。请先在游戏里打开一次「祈愿 → 历史记录」（让游戏把带 authkey 的链接写进本地缓存），' +
              '然后在插件的「抽卡」页点一次「同步抽卡」。',
          }
        }
        const wanted = String((args && args.banner) || '').trim()
        const limit = Number(args && args.limit) > 0 ? Number(args.limit) : 20
        if (!wanted) {
          return { ok: true, ...analysis, fiveStars: analysis.fiveStars.slice(0, limit) }
        }
        // Narrow to one banner: recompute from the stored records so pity and
        // averages describe that banner only.
        const match = miyousheGacha.BANNERS.find((banner) => banner.label === wanted || banner.type === wanted)
        const type = match ? match.type : wanted
        const scoped = {
          uid: records.uid,
          updatedAt: records.updatedAt,
          items: (records.items || []).filter((item) => String(item.gacha_type) === String(type)),
        }
        const scopedAnalysis = miyousheGacha.analyze(scoped)
        return {
          ok: true,
          banner: miyousheGacha.bannerLabel(type),
          ...scopedAnalysis,
          fiveStars: scopedAnalysis.fiveStars.slice(0, limit),
        }
      },
    },
    {
      name: 'genshin_gacha_plan',
      description:
        '抽卡策略推演：按优先级给出多个目标（某个角色池要几金、武器池要几把），结合当前垫抽/大保底/武器定轨（命定值 0/1；角色小保底按含捕获明光的综合 55% 计），算出每一步与全部目标的达成概率、期望抽数、还差多少抽，以及一句评价。纯概率计算，不调用模型。',
      parameters: {
        type: 'object',
        properties: {
          fates: { type: 'number', description: '当前可用纠缠之缘数量' },
          steps: {
            type: 'array',
            description: '按优先级排列的目标，最多 12 个',
            items: {
              type: 'object',
              properties: {
                pool: { type: 'string', enum: ['character', 'weapon'], description: '角色池还是武器池' },
                copies: { type: 'number', description: '需要几个 UP（金）：1 金填 1，3 金填 3；武器 1 把填 1' },
              },
              required: ['pool'],
              additionalProperties: false,
            },
          },
          weaponFate: { type: 'number', description: '武器定轨命定值 0/1（0=未定轨保底，1=下一颗五星必为目标），默认 0' },
        },
        required: ['fates', 'steps'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => text(formatGachaPlan(value)),
      },
      async execute(args) {
        const cfg = readConfig()
        const analysis = cachedAnalysis(cfg.miyousheUid)
        const charBucket = (analysis.banners || []).find((bucket) => bucket.pool === 'character')
        const weaponBucket = (analysis.banners || []).find((bucket) => bucket.pool === 'weapon')
        const imported = {
          character: {
            pity: charBucket ? charBucket.sinceFive : 0,
            guaranteed: Boolean(charBucket && charBucket.guarantee && charBucket.guarantee.next === 'big'),
          },
          weapon: {
            pity: weaponBucket ? weaponBucket.sinceFive : 0,
            fatePoints: Number(args && args.weaponFate) || 0,
          },
        }
        return { ...plan({ fates: args && args.fates, steps: args && args.steps, character: imported.character, weapon: imported.weapon }), imported }
      },
    },
    {
      name: 'genshin_weapons',
      description:
        '查询武器：按类型、最低稀有度过滤，可只看已装备的，按稀有度/等级排序。',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', description: '武器类型：单手剑/双手剑/长柄武器/弓/法器' },
          rarity: { type: 'number', description: '最低稀有度，如 5' },
          sort: { type: 'string', enum: ['rarity', 'level', 'name'], description: '默认 rarity' },
          limit: { type: 'number', description: '最多返回几把，默认 30' },
          equippedOnly: { type: 'boolean', description: '只看被角色装备的武器' },
          refresh: { type: 'boolean', description: '强制重新同步' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => text(formatWeapons(value)),
      },
      execute: withSnapshot(async (snapshot, args) => {
        const rows = listWeapons(snapshot, args)
        return { ok: true, total: rows.length, weapons: rows.slice(0, Number(args.limit) > 0 ? Number(args.limit) : 30), source: snapshot.source }
      }),
    },
  ]

  ctx.inject(['tools'], (host) => {
    const disposers = tools.map((tool) =>
      host.tools.register({
        ...tool,
        isConcurrencySafe: () => true,
      }),
    )
    return () => {
      for (const dispose of disposers) dispose()
    }
  })

  // --- HTTP routes for the browser half ----------------------------------

  ctx.inject(['webServer'], (host) => {
    const json = (res, status, value) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    const sameOrigin = (req) => {
      const origin = req.headers.origin
      if (typeof origin !== 'string' || origin === '') return true
      try {
        return new URL(origin).host === req.headers.host
      } catch {
        return false
      }
    }

    // Everything the setup wizard needs to prefill its form. The cookie is
    // never echoed back — only whether one is stored.
    const configView = () => {
      const cfg = readConfig()
      return {
        source: 'miyoushe',
        miyousheUid: cfg.miyousheUid,
        miyousheServer: cfg.miyousheServer || '',
        hasCookie: cfg.miyousheCookie.trim() !== '',
        miyousheAppVersion: cfg.miyousheAppVersion || '',
        miyousheDsSalt: cfg.miyousheDsSalt || '',
        cacheSeconds: cfg.cacheSeconds,
        // 只暴露「有没有存过」，不把带 authkey 的链接送到界面上
        hasGachaUrl: Boolean(cfg.gachaUrl && String(cfg.gachaUrl).trim()),
      }
    }

    const sourceStates = () => {
      const cfg = readConfig()
      return {
        miyoushe: {
          configured: /^\d{5,12}$/.test(cfg.miyousheUid.trim()) && cfg.miyousheCookie.trim() !== '',
          detail:
            cfg.miyousheUid.trim() !== ''
              ? 'UID ' + cfg.miyousheUid.trim() + (cfg.miyousheCookie.trim() !== '' ? ' · 已扫码登录' : ' · 尚未扫码登录')
              : '还没有填写 UID',
        },
      }
    }

    // Small ring buffer of client-side lifecycle events. The browser half cannot
    // be attached to a debugger on the user's machine, so it reports `apply` /
    // `register` / `heal` events here and they are visible through /state.
    // Bounded and in-memory: nothing is persisted and nothing is personal.
    const diagnostics = []

    const recordDiagnostic = (entry) => {
      if (!entry || typeof entry !== 'object') return
      diagnostics.push({
        at: Date.now(),
        instance: typeof entry.instance === 'string' ? entry.instance.slice(0, 16) : '',
        event: typeof entry.event === 'string' ? entry.event.slice(0, 40) : '',
        detail: entry.detail === undefined ? null : entry.detail,
        url: typeof entry.url === 'string' ? entry.url.slice(0, 200) : '',
      })
      if (diagnostics.length > 80) diagnostics.splice(0, diagnostics.length - 80)
    }

    const stateOf = () => {
      const cfg = readConfig()
      const snapshot = state.snapshot
      return {
        source: 'miyoushe',
        configured: configuredEnough(cfg),
        hasSnapshot: Boolean(snapshot),
        fetchedAt: snapshot ? snapshot.fetchedAt : 0,
        error: state.error,
        stale: snapshot ? !isFresh(snapshot, cfg.cacheSeconds) : true,
        cacheSeconds: cfg.cacheSeconds,
        note: snapshot ? snapshot.note || '' : '',
        uid: snapshot ? snapshot.uid : '',
        config: configView(),
        sources: sourceStates(),
        diagnostics,
        version: PLUGIN_VERSION,
        chartlib: Boolean(CHART_FILE) && existsSync(CHART_FILE),
        repo: 'https://github.com/EagleClark/dsh-genshin-account',
        blog: 'https://eagle90.com',
      }
    }

    const disposers = [
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/state`,
        handler: (req, res) => json(res, 200, stateOf()),
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/summary`,
        handler: async (req, res) => {
          const { snapshot, problem } = await snapshotOrProblem({ auto: true })
          if (!snapshot) return json(res, 200, { ok: false, error: problem, state: stateOf() })
          json(res, 200, {
            ok: true,
            state: stateOf(),
            overview: overview(snapshot),
            characters: listCharacters(snapshot, {}),
          })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/character`,
        handler: async (req, res) => {
          const url = new URL(req.url, 'http://localhost')
          const wanted = url.searchParams.get('name') || url.searchParams.get('id') || ''
          const { snapshot, problem } = await snapshotOrProblem({})
          if (!snapshot) return json(res, 200, { ok: false, error: problem })
          const found = getCharacter(snapshot, wanted)
          if (found.error) return json(res, 200, { ok: false, error: found.error })
          json(res, 200, { ok: true, character: characterView(snapshot, found) })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/artifacts`,
        handler: async (req, res) => {
          const url = new URL(req.url, 'http://localhost')
          const { snapshot, problem } = await snapshotOrProblem({})
          if (!snapshot) return json(res, 200, { ok: false, error: problem })
          const rows = listArtifacts(snapshot, {
            set: url.searchParams.get('set') || undefined,
            slot: url.searchParams.get('slot') || undefined,
            owner: url.searchParams.get('owner') || undefined,
            minCv: Number(url.searchParams.get('minCv') || 0),
            sort: url.searchParams.get('sort') || 'cv',
            limit: Number(url.searchParams.get('limit') || 60),
          })
          if (rows && rows.error) return json(res, 200, { ok: false, error: rows.error })
          json(res, 200, { ok: true, artifacts: rows })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/weaponCodex`,
        handler: async (req, res) => {
          const url = new URL(req.url, 'http://localhost')
          const cfg = readConfig()
          const { snapshot, problem } = await snapshotOrProblem({})
          if (!snapshot) return json(res, 200, { ok: false, error: problem })
          let catalog = null
          let warning = ''
          try {
            catalog = await miyousheCalc.fetchWeaponCatalog(cfg, {
              // 图鉴很稳定，缓存一天；同步按钮会顺手刷新它。
              ttlMs: 24 * 60 * 60 * 1000,
              cacheFile: join(storageDir(), `weapon-catalog-${snapshot.uid || cfg.miyousheUid || 'account'}.json`),
            })
            if (catalog && catalog.note) warning = catalog.note
          } catch (error) {
            // 拿不到官方目录时退回本地字典：至少还能列出全部武器，只是没有图标。
            warning = `图鉴刷新失败：${(error && error.message) || error}`
            catalog = catalogFromDict()
          }
          const codex = weaponCodex(snapshot, catalog, { sort: url.searchParams.get('sort') || 'rarity' })
          json(res, 200, { ok: true, ...codex, warning })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/characterCodex`,
        handler: async (req, res) => {
          const url = new URL(req.url, 'http://localhost')
          const cfg = readConfig()
          const { snapshot, problem } = await snapshotOrProblem({})
          if (!snapshot) return json(res, 200, { ok: false, error: problem })
          let catalog = null
          let warning = ''
          try {
            catalog = await miyousheCalc.fetchAvatarCatalog(cfg, {
              ttlMs: 24 * 60 * 60 * 1000,
              cacheFile: join(storageDir(), `character-catalog-${snapshot.uid || cfg.miyousheUid || 'account'}.json`),
            })
          } catch (error) {
            warning = `图鉴刷新失败：${(error && error.message) || error}`
            catalog = { at: 0, characters: charactersFromDict() }
          }
          const tags = characterTags()
          const codex = characterCodex(snapshot, catalog, tags, characterCollections(), { sort: url.searchParams.get('sort') || 'rarity' })
          json(res, 200, { ok: true, ...codex, warning: warning || codex.warning })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/weapons`,
        handler: async (req, res) => {
          const url = new URL(req.url, 'http://localhost')
          const { snapshot, problem } = await snapshotOrProblem({})
          if (!snapshot) return json(res, 200, { ok: false, error: problem })
          json(res, 200, {
            ok: true,
            weapons: listWeapons(snapshot, {
              type: url.searchParams.get('type') || undefined,
              rarity: Number(url.searchParams.get('rarity') || 0) || undefined,
              sort: url.searchParams.get('sort') || 'rarity',
              limit: Number(url.searchParams.get('limit') || 100),
            }),
          })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/login/qr`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          try {
            const qr = await miyousheLogin.createQr()
            return json(res, 200, { ok: true, ticket: qr.ticket, svg: qr.svg, url: qr.url })
          } catch (error) {
            return json(res, 200, { ok: false, error: (error && error.message) || String(error) })
          }
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/login/poll`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          let ticket = ''
          try {
            const text = await readBodyText(req, 8 * 1024)
            const body = JSON.parse(text || '{}')
            ticket = String((body && body.ticket) || '')
          } catch {
            ticket = ''
          }
          if (!ticket) return json(res, 200, { ok: false, error: '缺少 ticket' })
          try {
            const result = await miyousheLogin.pollQr(ticket)
            // 登录确认后顺手列出账号绑定的游戏角色：米游社账号 id 不等于游戏 UID，
            // 只回 uid 的话用户还得手填一次。
            let roles = []
            if (result.status === 'Confirmed' && result.cookie) {
              roles = await miyousheSource.listGameRoles({ miyousheCookie: result.cookie }).catch(() => [])
            }
            // The cookie goes back to the page only so the wizard can write it
            // through the settings document; it is never logged here.
            return json(res, 200, {
              ok: true,
              status: result.status,
              cookie: result.cookie || '',
              uid: result.uid || '',
              roles,
            })
          } catch (error) {
            return json(res, 200, { ok: false, error: (error && error.message) || String(error) })
          }
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/probe-miyoushe`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          const cfg = readConfig()
          let results
          try {
            results = await miyousheSource.probeEndpoints(cfg)
          } catch (error) {
            results = [{ step: 'probe', ok: false, message: String((error && error.message) || error) }]
          }
          recordDiagnostic({ instance: 'host', event: 'probe', detail: results })
          return json(res, 200, { ok: true, uid: cfg.miyousheUid, server: cfg.miyousheServer, results })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/diag`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false })
          try {
            const text = await readBodyText(req, 64 * 1024)
            const payload = JSON.parse(text || '{}')
            const events = Array.isArray(payload) ? payload : Array.isArray(payload.events) ? payload.events : [payload]
            for (const event of events.slice(0, 20)) recordDiagnostic(event)
          } catch (error) {
            /* diagnostics must never fail the page */
          }
          return json(res, 200, { ok: true })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/verify/widget`,
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { allow: 'GET' })
            res.end()
            return
          }
          let purpose = 'index'
          try {
            const url = new URL(req.url, 'http://localhost')
            purpose = url.searchParams.get('purpose') || 'index'
          } catch {
            /* default purpose */
          }
          const html = renderVerifyPage(purpose)
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            // Deliberately no CSP here: this page only embeds the geetest
            // widget, and a strict policy can break it silently.
            'x-content-type-options': 'nosniff',
          })
          res.end(html)
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/verify/start`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          let purpose = 'index'
          try {
            const body = JSON.parse((await readBodyText(req, 8 * 1024)) || '{}')
            if (body && body.purpose === 'characters') purpose = 'characters'
          } catch {
            /* default purpose */
          }
          try {
            const task = await miyousheSource.createVerification(readConfig(), purpose)
            return json(res, 200, {
              ok: true,
              purpose: task.purpose,
              gt: task.gt,
              challenge: task.challenge,
              newCaptcha: task.newCaptcha,
            })
          } catch (error) {
            return json(res, 200, { ok: false, error: (error && error.message) || String(error) })
          }
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/verify/finish`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          let challenge = ''
          let validate = ''
          let seccode = ''
          let original = ''
          let shapeIndex = 0
          let useSeccode = false
          let omitCookie = false
          let headerMode = false
          let purpose = 'index'
          try {
            const body = JSON.parse((await readBodyText(req, 32 * 1024)) || '{}')
            challenge = String((body && body.challenge) || '')
            validate = String((body && body.validate) || '')
            seccode = String((body && body.seccode) || '')
            original = String((body && body.originalChallenge) || '')
            shapeIndex = Number.isFinite(Number(body && body.shapeIndex)) ? Number(body.shapeIndex) : 0
            useSeccode = body && body.useSeccode === true
            omitCookie = body && body.omitCookie === true
            headerMode = body && body.headerMode === true
            if (body && body.purpose === 'characters') purpose = 'characters'
          } catch {
            /* reported below */
          }
          if (!validate) {
            return json(res, 200, { ok: false, error: '缺少 validate（滑块还没完成）' })
          }

          // miHoYo does not document which challenge/seccode combination it wants,
          // and a wrong guess answers retcode 10306. Try the plausible shapes in
          // order and keep the first token that comes back.
          const candidates = []
          const pushCandidate = (label, payload) => {
            const key = JSON.stringify(payload)
            if (candidates.some((item) => item.key === key)) return
            candidates.push({ label, key, payload })
          }
          // The challenge pair is settled (geetest returns the same challenge we
          // asked with), so the only remaining variable is whether miHoYo wants
          // the seccode alongside the validate.
          const target = original || challenge
          if (!target) {
            return json(res, 200, { ok: false, error: '缺少 challenge（滑块结果不完整）' })
          }
          if (useSeccode) {
            pushCandidate('challenge + validate + seccode', { challenge: target, validate, seccode: seccode || validate + '|jordan' })
          } else {
            pushCandidate('challenge + validate', { challenge: target, validate })
          }
          if (!candidates.length) {
            return json(res, 200, { ok: false, error: '缺少 challenge（滑块结果不完整）' })
          }

          // A solved geetest validate is single-use, so trying several shapes with
          // one drag would burn it. The page therefore sends a shapeIndex and this
          // endpoint tests exactly one shape per drag.
          const wanted = Number(shapeIndex) >= 0 && Number(shapeIndex) < candidates.length ? Number(shapeIndex) : 0
          const candidate = candidates[wanted]
          const cfg = readConfig()
          let lastError = ''
          if (headerMode) {
            // The reference client's other shape: no verifyVerification call at
            // all, the triple rides on the record request.
            try {
              await miyousheSource.tryHeaderChallenge(cfg, { challenge: candidates[0].payload.challenge, validate })
              recordDiagnostic({ instance: 'host', event: 'verify-accepted', detail: { shape: 'headers', index: wanted } })
            } catch (error) {
              lastError = (error && error.message) || String(error)
              recordDiagnostic({ instance: 'host', event: 'verify-rejected', detail: { shape: 'headers', index: wanted, message: String(lastError).split('\n')[0].slice(0, 90) } })
              return json(res, 200, { ok: false, shape: 'headers', shapeIndex: wanted, shapesTotal: 6, error: lastError })
            }
          }
          try {
            const token = await miyousheSource.verifyVerificationRaw(cfg, candidate.payload, purpose, { omitCookie })
            if (token) {
              recordDiagnostic({ instance: 'host', event: 'verify-accepted', detail: { shape: candidate.label, index: wanted } })
            } else {
              lastError = '验证提交后没有返回 token'
            }
          } catch (error) {
            lastError = (error && error.message) || String(error)
            recordDiagnostic({
              instance: 'host',
              event: 'verify-rejected',
              detail: { shape: candidate.label, index: wanted, message: String(lastError).split('\n')[0].slice(0, 90) },
            })
          }
          if (!miyousheSource.getXrpcChallenge(purpose)) {
            return json(res, 200, {
              ok: false,
              shape: candidate.label,
              shapeIndex: wanted,
              shapesTotal: candidates.length,
              error: lastError || '验证没有通过，请重新拖一次滑块。',
            })
          }
          // The token is purpose-specific and now held in memory: read straight
          // away so the user sees the point of passing it.
          try {
            const snapshot = await ensureSnapshot({ force: true })
            return json(res, 200, {
              ok: true,
              purpose,
              state: stateOf(),
              overview: overview(snapshot),
              characters: listCharacters(snapshot, {}),
            })
          } catch (error) {
            const message = (error && error.message) || String(error)
            // Still gated on the *other* purpose: ask for that verification
            // instead of showing a dead end.
            if (error && error.needsVerification) {
              const next = miyousheSource.purposeOf(error.step || '')
              if (next && next !== purpose) {
                return json(res, 200, { ok: true, purpose, needNext: next, error: message, state: stateOf() })
              }
            }
            return json(res, 200, { ok: false, error: message, state: stateOf() })
          }
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/gacha`,
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { allow: 'GET' })
            res.end()
            return
          }
          const cfg = readConfig()
          return json(res, 200, { ok: true, analysis: cachedAnalysis(cfg.miyousheUid) })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/gacha/authlink`,
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { allow: 'GET' })
            res.end()
            return
          }
          const hit = readCachedAuth({ dirs: cacheDirsFor(readConfig().gamePath) })
          if (!hit) {
            return json(res, 200, {
              ok: true,
              found: false,
              hint: '本机缓存里没有祈愿链接。需要：①这台电脑装了原神并登录过；②打开过一次「祈愿 → 历史记录」。游戏装在非常规目录时，请到设置里填写「原神安装目录」。',
            })
          }
          return json(res, 200, {
            ok: true,
            found: true,
            savedAt: hit.savedAt,
            ageMinutes: Math.round(hit.ageMs / 60000),
            cacheDir: hit.cacheDir,
          })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/gacha/sync`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          const cfg = readConfig()
          let url = cfg.gachaUrl
          let full = false
          let auto = false
          try {
            const body = JSON.parse((await readBodyText(req, 64 * 1024)) || '{}')
            if (body && typeof body.url === 'string' && body.url.trim()) url = body.url.trim()
            if (body && body.full === true) full = true
            if (body && body.auto === true) auto = true
          } catch {
            /* fall back to the stored url */
          }
          // 自动模式：从本机游戏缓存读 authkey，不经过任何第三方站点
          let cacheAgeMinutes = null
          let cacheSavedAt = 0
          if (auto || !url) {
            const hit = readCachedAuth({ dirs: cacheDirsFor(cfg.gamePath) })
            if (hit) {
              url = hit.url
              cacheAgeMinutes = Math.round(hit.ageMs / 60000)
              cacheSavedAt = hit.savedAt
            } else if (auto) {
              return json(res, 200, {
                ok: false,
                error: '本机缓存里没有祈愿链接。需要：①这台电脑装了原神并登录过；②打开过一次「祈愿 → 历史记录」。游戏装在非常规目录时，请到设置里填写「原神安装目录」。',
              })
            }
          }
          try {
            const result = await miyousheGacha.syncGacha({
              url: url || undefined,
              uid: cfg.miyousheUid,
              full,
            })
            return json(res, 200, {
              ok: true,
              ...result,
              analysis: cachedAnalysis(cfg.miyousheUid),
              // 回填到界面输入框用；含 authkey，只在内存里传一次
              auth: cacheSavedAt ? { url, savedAt: cacheSavedAt, ageMinutes: cacheAgeMinutes } : null,
            })
          } catch (error) {
            const base = (error && error.message) || String(error)
            let staleHint = ''
            if (cacheAgeMinutes != null && /1034|10001|-101/.test(base)) {
              const days = Math.floor(cacheAgeMinutes / 1440)
              staleHint =
                days >= 3
                  ? `（缓存里的链接是 ${days} 天前签发的：游戏这次复用了旧链接、没有重新生成 authkey。先完全退出游戏，再点「重置游戏祈愿缓存」，然后回游戏打开一次「祈愿 → 历史记录」）`
                  : `（缓存里的链接是 ${cacheAgeMinutes} 分钟前的，可能已过期：回游戏里重新打开一次「祈愿 → 历史记录」）`
            }
            return json(res, 200, {
              ok: false,
              error: base + staleHint,
              analysis: cachedAnalysis(cfg.miyousheUid),
            })
          }
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/gacha/export`,
        handler: (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { allow: 'GET' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          let format = 'json'
          try {
            format = new URL(req.url || '/', 'http://localhost').searchParams.get('format') === 'csv' ? 'csv' : 'json'
          } catch {
            format = 'json'
          }
          const cfg = readConfig()
          const records = miyousheGacha.readRecords(cfg.miyousheUid)
          if (!records.items || !records.items.length) {
            return json(res, 409, { ok: false, error: '还没有祈愿记录可导出，先在游戏里翻一下祈愿历史再点「同步抽卡」。' })
          }
          const uid = String(cfg.miyousheUid || records.uid || 'unknown')
          const filename = `genshin-wishes-${uid}.${format}`
          const body = format === 'csv' ? '\ufeff' + wishesToCsv(records.items) : JSON.stringify(wishesToJson(records), null, 2)
          res.writeHead(200, {
            'content-type':
              format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
            'content-disposition': `attachment; filename="${filename}"`,
            'cache-control': 'no-store',
          })
          res.end(body)
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/gacha/plan`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          let body = {}
          try {
            body = JSON.parse((await readBodyText(req, 64 * 1024)) || '{}')
          } catch {
            body = {}
          }
          const { result, imported, real, analysis, cost, gemsFates, totalFates } = planPayload(body)
          if (!result.ok) return json(res, 200, result)
          return json(res, 200, { ...result, imported, real, cost, gemsFates, totalFates, dataAt: analysis.updatedAt || 0 })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/asset/chart.js`,
        handler: (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { allow: 'GET, HEAD' })
            res.end()
            return
          }
          try {
            if (!chartAssetCache) chartAssetCache = readFileSync(new URL('../client/chart.umd.js', import.meta.url))
            res.writeHead(200, {
              'content-type': 'application/javascript; charset=utf-8',
              'cache-control': 'public, max-age=3600',
            })
            if (req.method === 'HEAD') res.end()
            else res.end(chartAssetCache)
          } catch {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('chart asset missing')
          }
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/gacha/models`,
        handler: async (req, res) => {
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          if (!llmService) return json(res, 200, { ok: false, error: '没有可用的模型服务。', providers: [] })
          const now = Date.now()
          if (modelDirectory && now - modelDirectory.at < 60_000) {
            return json(res, 200, { ok: true, providers: modelDirectory.providers })
          }
          const providers = []
          for (const provider of llmService.listProviders()) {
            let models = []
            try {
              models = await llmService.listModels(provider.id)
            } catch {
              models = []
            }
            providers.push({
              id: provider.id,
              name: provider.name || provider.id,
              models: models.map((model) => ({ id: model.id, name: model.name || model.id })),
            })
          }
          modelDirectory = { at: now, providers }
          const cfg = readConfig()
          const fallback = defaultModelService ? defaultModelService.currentSelection() : null
          return json(res, 200, {
            ok: true,
            providers,
            current: {
              provider: String(cfg.commentProvider || (fallback && fallback.provider) || ''),
              model: String(cfg.commentModel || (fallback && fallback.model) || ''),
            },
          })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/gacha/ai-plan`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          let body = {}
          try {
            body = JSON.parse((await readBodyText(req, 64 * 1024)) || '{}')
          } catch {
            body = {}
          }
          const imported = planPayload(body).imported
          if (!llmService) return json(res, 200, { ok: false, error: '没有可用的模型服务。' })
          let provider = String(body.provider || readConfig().commentProvider || '').trim()
          let model = String(body.model || readConfig().commentModel || '').trim()
          if (!provider || !model) {
            const selection = defaultModelService ? defaultModelService.currentSelection() : null
            provider = provider || String((selection && selection.provider) || '')
            model = model || String((selection && selection.model) || '')
          }
          if (!provider || !model) return json(res, 200, { ok: false, error: '请先选择一个模型。' })

          const describeSteps = (steps) =>
            (steps || [])
              .map((step, index) => `${index + 1}. ${step.pool === 'weapon' ? '武器池' : '角色池'} ${step.copies} 金`)
              .join('；')
          const seedSteps = Array.isArray(body.steps) && body.steps.length
            ? body.steps.slice(0, 8).map((step) => ({
                pool: step && step.pool === 'weapon' ? 'weapon' : 'character',
                copies: Math.max(1, Math.min(7, Math.floor(Number(step && step.copies) || 1))),
              }))
            : []
          if (!seedSteps.length) return json(res, 200, { ok: false, error: '请先填写目标。' })

          const fallbackFates = Math.max(0, Math.min(9999, Math.floor(Number(body.fates) || 0)))
          const evaluate = (candidate) => {
            const requested = Number(candidate && candidate.fates)
            const fates = Number.isFinite(requested)
              ? Math.max(0, Math.min(9999, Math.floor(requested)))
              : fallbackFates
            const steps = Array.isArray(candidate && candidate.steps) && candidate.steps.length
              ? candidate.steps.slice(0, 8)
              : seedSteps
            const normalized = steps.map((step) => ({
              pool: step && step.pool === 'weapon' ? 'weapon' : 'character',
              copies: Math.max(1, Math.min(7, Math.floor(Number(step && step.copies) || 1))),
            }))
            const result = plan({ fates, steps: normalized, character: imported.character, weapon: imported.weapon })
            return { fates, steps: normalized, result }
          }

          const system =
            '你是原神抽卡规划助手。你可以调用本地计算引擎来评估方案，但绝不能自己编造概率数字。\n' +
            '每次回复只输出一个 JSON 对象：不要代码块、不要解释、不要前后缀、不要换行外的任何文字：\n' +
            '{"action":"evaluate","plan":{"fates":数字,"steps":[{"pool":"character|weapon","copies":数字}]},"why":"为什么试这套"}\n' +
            '或\n' +
            '{"action":"final","plan":{"fates":数字,"steps":[...]},"comment":"一句话点评","risk":"一句话风险"}\n' +
            '规则：最多 evaluate 4 次；final 的方案必须是你评估过或明确要推荐的方案；' +
            '如果初始目标概率太低，可以尝试砍掉后面的目标、调整预算，再给出 final。'
          let context =
            `用户目标（按优先级）：${describeSteps(seedSteps)}\n` +
            `预算：${Math.max(0, Math.floor(Number(body.fates) || 0))} 抽\n` +
            `当前垫抽：角色 ${imported.character.pity}（${imported.character.guaranteed ? '大保底' : '小保底'}）、` +
            `武器 ${imported.weapon.pity}（定轨 ${imported.weapon.fatePoints}）\n` +
            '请先评估初始方案，或直接给出一套你认为更合理的方案。'
          let reasoningEffort = null
          try {
            const info = await llmService.resolveModelInfo(provider, model)
            const efforts = info && info.reasoning && Array.isArray(info.reasoning.efforts) ? info.reasoning.efforts : []
            const low = efforts.find((effort) => /low|minimal|none|off/i.test(String(effort.id) + ' ' + String(effort.name)))
            reasoningEffort = (low || efforts[0] || null) && (low || efforts[0]).id
          } catch {
            reasoningEffort = null
          }

          const localFallback = () => {
            try {
              const snapshot = evaluate({ fates: body.fates, steps: seedSteps })
              return {
                fates: snapshot.fates,
                steps: snapshot.steps,
                analysis: {
                  p: snapshot.result.all.p,
                  expected: snapshot.result.all.expected,
                  p95: snapshot.result.all.p95,
                  worstCase: snapshot.result.all.worstCase,
                  stages: snapshot.result.stages,
                },
                comment: snapshot.result.verdict.text,
                risk: '',
              }
            } catch {
              return null
            }
          }

          const trace = []
          let lastRaw = ''
          let lastFailure = ''
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 90_000)
          try {
            for (let round = 0; round < 4; round += 1) {
              const budgetTokens = Math.min(2400, 900 * (round + 1))
              const chunks = llmService.stream({
                provider,
                model,
                system,
                messages: [{ role: 'user', content: [{ type: 'text', text: context }] }],
                temperature: 0.4,
                maxTokens: budgetTokens,
                ...(reasoningEffort ? { reasoningEffort } : {}),
                signal: controller.signal,
              })
              let text = ''
              let blockText = ''
              let reasoning = ''
              let finishKind = ''
              for await (const chunk of chunks) {
                if (!chunk) continue
                if (chunk.type === 'text-delta') text += chunk.text
                if (chunk.type === 'reasoning-delta') reasoning += chunk.text || ''
                if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text') {
                  blockText += chunk.block.text || ''
                }
                if (chunk.type === 'finish' && chunk.reason) {
                  finishKind = chunk.reason.kind
                  if (chunk.reason.kind === 'error' && chunk.reason.failure) {
                    lastFailure = String((chunk.reason.failure && chunk.reason.failure.message) || '')
                  }
                  break
                }
              }
              // 有的适配器只发 block-end、不发增量，取更完整的那份
              if (!text.trim() && blockText.trim()) text = blockText
              const parsed = parseAiPlanReply(text)
              if (!parsed) {
                lastRaw = String(text || '').slice(0, 240)
                if (round < 3) {
                  context +=
                    '\n\n你上一条回复不是合法 JSON' + (lastRaw ? '' : '（甚至没有文本，可能被思考过程占满）') +
                    '。请立刻只输出一个 JSON 对象，不要思考过程、不要解释、不要代码块、不要前后缀。' +
                    '不要解释、不要代码块、不要前后缀。格式：' +
                    '{"action":"evaluate","plan":{...}} 或 {"action":"final","plan":{...},"comment":"...","risk":"..."}'
                  continue
                }
                const details = [
                  finishKind ? '结束原因=' + finishKind : '',
                  reasoning ? '思考过程 ' + reasoning.length + ' 字' : '',
                  lastFailure ? '错误=' + lastFailure.slice(0, 80) : '',
                ].filter(Boolean).join('；')
                return json(res, 200, {
                  ok: false,
                  error: lastRaw
                    ? '模型没有返回可解析的 JSON。它最后一条回复开头是：' + lastRaw.slice(0, 120) + '（' + details + '）'
                    : '模型没有返回任何文本' + (finishKind === 'max-tokens' ? '（输出被 max tokens 截断，思考占满了预算）' : '') +
                      '。' + (details || '换一个模型，或把思考强度调低再试。'),
                  trace,
                  fallback: localFallback(),
                })
              }

              if (parsed.action === 'evaluate') {
                const snapshot = evaluate(parsed.plan)
                trace.push({
                  fates: snapshot.fates,
                  steps: snapshot.steps,
                  p: snapshot.result.all.p,
                  worstCase: snapshot.result.all.worstCase,
                })
                context +=
                  `\n\n评估结果（第 ${trace.length} 次）：预算 ${snapshot.fates} 抽，` +
                  `${describeSteps(snapshot.steps)} → 全部达成 ${formatPercent(snapshot.result.all.p)}，` +
                  `最坏 ${snapshot.result.all.worstCase} 抽。\n` +
                  `还可以 evaluate ${Math.max(0, 3 - trace.length)} 次；也可以直接给 final。`
                continue
              }

              if (parsed.action === 'final') {
                const snapshot = evaluate(parsed.plan)
                const comment = String(parsed.comment || '').replace(/\s+/g, ' ').trim().slice(0, 120)
                const risk = String(parsed.risk || '').replace(/\s+/g, ' ').trim().slice(0, 120)
                const allowedPercents = trace.map((item) => (item.p * 100).toFixed(2)).concat([(snapshot.result.all.p * 100).toFixed(2)])
                const badPercent = [...(comment + risk).matchAll(/(\d+(?:\.\d+)?)\s*%/g)].some(
                  (match) => !allowedPercents.includes(Number(match[1]).toFixed(2)),
                )
                if (badPercent) return json(res, 200, { ok: false, error: '模型引入了引擎没有算出的百分比，已丢弃。', trace })
                return json(res, 200, {
                  ok: true,
                  fates: snapshot.fates,
                  steps: snapshot.steps,
                  analysis: {
                    p: snapshot.result.all.p,
                    expected: snapshot.result.all.expected,
                    p95: snapshot.result.all.p95,
                    worstCase: snapshot.result.all.worstCase,
                    stages: snapshot.result.stages,
                  },
                  comment,
                  risk,
                  trace,
                  provider,
                  model,
                })
              }

              return json(res, 200, { ok: false, error: '模型没有按约定返回 evaluate / final。', trace })
            }
            return json(res, 200, { ok: false, error: '推演轮次用尽，没有得到最终方案。', trace })
          } catch (error) {
            return json(res, 200, {
              ok: false,
              error: 'AI 推演失败：' + ((error && error.message) || String(error)),
              trace,
              fallback: localFallback(),
            })
          } finally {
            clearTimeout(timer)
          }
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/gacha/reset-cache`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          const cfg = readConfig()
          const dirs = cacheDirsFor(cfg.gamePath)
          const result = await clearCacheData(dirs).catch(() => ({ removed: 0, locked: false, dirs: [] }))
          if (result.locked) {
            return json(res, 200, {
              ok: false,
              error: '游戏的缓存文件正被占用：请先完全退出原神（含后台进程），再点一次。',
              ...result,
            })
          }
          return json(res, 200, { ok: true, ...result })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/login/roles`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          const cfg = readConfig()
          if (!String(cfg.miyousheCookie || '').trim()) {
            return json(res, 200, { ok: false, error: '还没有登录米游社：先扫码登录，UID 才能查出来。' })
          }
          const roles = await miyousheSource.listGameRoles({ miyousheCookie: cfg.miyousheCookie })
          if (!roles.length) {
            return json(res, 200, {
              ok: false,
              error: '这次没查到账号绑定的原神角色：确认这个米游社账号绑定了游戏角色，或稍后再试。',
              roles: [],
            })
          }
          return json(res, 200, { ok: true, roles })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/logout`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          const cfg = readConfig()
          const uid = String(cfg.miyousheUid || '').replace(/[^0-9a-zA-Z_-]/g, '')
          const dir = storageDir()
          let names = []
          try {
            names = await readdir(dir)
          } catch {
            names = []
          }
          // 账号快照是全局的；其余缓存按 UID 命名（选择逻辑见 storage-clean.js）
          const removed = []
          for (const name of selectAccountFiles(names, uid)) {
            try {
              await unlink(join(dir, name))
              removed.push(name)
            } catch {
              /* 删不掉就跳过，别让退出登录整体失败 */
            }
          }
          // 内存里的快照也要丢掉，否则面板还会显示刚删掉的账号
          state.snapshot = null
          state.error = ''
          state.at = 0
          return json(res, 200, { ok: true, uid, removed, removedCount: removed.length })
        },
      }),
      host.webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/sync`,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'untrusted origin' })
          const { snapshot, problem } = await snapshotOrProblem({ force: true })
          if (!snapshot) return json(res, 200, { ok: false, error: problem, state: stateOf() })
          // 刷新失败但还有旧快照：如实返回错误，界面会提示；旧数据仍随 overview 返回
          if (state.error) {
            return json(res, 200, {
              ok: false,
              error: state.error,
              state: stateOf(),
              overview: overview(snapshot),
              characters: listCharacters(snapshot, {}),
            })
          }
          json(res, 200, { ok: true, state: stateOf(), overview: overview(snapshot), characters: listCharacters(snapshot, {}) })
        },
      }),
    ]
    host.effect(() => () => {
      for (const dispose of disposers) dispose()
    }, 'dsh-genshin-account: http routes')
  })

  // Warm the cache once at startup so the first question is fast, but never
  // let a cold source break plugin activation.
  ctx.effect(() => {
    const timer = setTimeout(() => {
      ensureSnapshot({}).catch(() => {})
    }, 3000)
    return () => clearTimeout(timer)
  }, 'dsh-genshin-account: warm-up')
}

/** The only source left is the miHoYo record API behind a QR-login session. */
function configuredEnough(cfg) {
  return /^\d{5,12}$/.test(cfg.miyousheUid.trim()) && cfg.miyousheCookie.trim() !== ''
}

// --- text rendering ------------------------------------------------------

/** Wish-history analysis as a readable block. */
function formatGachaPlan(value) {
  if (!value || value.ok === false) return '抽卡推演失败：' + ((value && value.error) || '未知原因')
  const lines = []
  const pct = (n) => (Math.max(0, Math.min(1, Number(n) || 0)) * 100).toFixed(1) + '%'
  lines.push('预算 ' + value.fates + ' 抽 · 全部达成 ' + pct(value.all.p) + '（期望 ' + Math.round(value.all.expected) + ' 抽，50% 线 ' + value.all.median + '，95% 线 ' + value.all.p95 + '）')
  for (const stage of value.stages || []) {
    lines.push('  第 ' + (stage.index + 1) + ' 步：' + (stage.pool === 'weapon' ? '武器池' : '角色池') + ' ' + stage.copies + ' 金 → ' + pct(stage.p))
  }
  if (value.verdict) lines.push('评价：' + value.verdict.band + ' · ' + value.verdict.text)
  for (const line of value.advice || []) lines.push('  · ' + line)
  return lines.join('\n')
}

function formatGacha(value) {
  if (!value || value.ok === false) return '读取失败：' + String((value && value.error) || '未知原因')
  const lines = []
  lines.push(
    (value.banner ? '祈愿池：' + value.banner + ' · ' : '') +
      '共 ' + value.total + ' 抽 · 五星 ' + value.five + ' · 四星 ' + value.four,
  )
  if (value.averageFive != null) {
    lines.push('平均出金：' + value.averageFive + ' 抽/五星' + (value.luck == null ? '' : ' · 欧非比 ×' + value.luck))
  }
  if (value.lastPullAt) lines.push('最近一抽：' + value.lastPullAt)
  if (value.banners && value.banners.length) {
    lines.push('')
    lines.push('各池进度：')
    for (const bucket of value.banners) {
      const g = bucket.guarantee
      const weapon = bucket.type === 'weapon' || bucket.pool === 'weapon'
      const guaranteeText =
        g && g.applies
          ? (g.next === 'big'
              ? (weapon ? ' · 下次 75/25 保底（必为两把 UP 之一）' : ' · 下次大保底（必出 UP）')
              : ' · 下次小保底（UP ' + (weapon ? 75 : 55) + '%）') +
            (g.lost
              ? (weapon
                  ? ' · 75/25 歪 ' + g.lost + ' 次 · 75/25 保底 ' + g.big + ' 次'
                  : ' · 小保底歪 ' + g.lost + ' 次 · 大保底 ' + g.big + ' 次')
              : '')
          : ''
      const hardLimit = bucket.hardPity || (weapon ? 80 : 90)
      lines.push(
        '· ' + bucket.label + '：' + bucket.pulls + ' 抽 · 五星 ' + bucket.five +
          ' · 四星 ' + bucket.four + ' · 已垫 ' + bucket.sinceFive + ' / ' + hardLimit + guaranteeText,
      )
    }
  }
  if (value.pityBuckets && value.five) {
    lines.push('')
    lines.push('五星出货区间：' + value.pityBuckets.map((bucket) => bucket.label + ' ' + bucket.count).join(' · '))
  }
  if (value.monthly && value.monthly.length) {
    lines.push('每月抽卡量：' + value.monthly.map((row) => row.month + ' ' + row.pulls).join(' · '))
  }
  if (value.fiveStars && value.fiveStars.length) {
    lines.push('')
    lines.push('五星记录（最新在前）：')
    for (const item of value.fiveStars) {
      const weapon = item.pool === 'weapon' || String(item.gacha_type) === '302'
      const hardLimit = item.hardPity || (weapon ? 80 : 90)
      lines.push(
        '· ' + item.name +
          (item.lost ? (weapon ? '（75/25 歪）' : '（小保底歪）') : '') +
          (item.guaranteed && !item.lost ? (weapon ? '（75/25 保底）' : '（大保底）') : '') +
          ' · ' + (item.banner || item.gacha_type) + ' · 第 ' + item.pity + ' / ' + hardLimit + ' 抽 · ' + item.time,
      )
    }
  }
  return lines.join('\n')
}


const elementLine = (elements) =>
  Object.entries(elements || {})
    .map(([zh, count]) => `${zh}${count}`)
    .join(' · ')

function formatOverview(value) {
  if (!value || value.ok === false) return `读取失败：${(value && value.error) || '未知错误'}${value && value.hint ? '\n' + value.hint : ''}`
  const o = value.overview
  const lines = []
  lines.push(`数据源：${o.source}${o.uid ? ' · UID ' + o.uid : ''}`)
  if (o.player.nickname) lines.push(`账号：${o.player.nickname}` + (o.player.level ? ` · 冒险等级 ${o.player.level}` : '') + (o.player.worldLevel ? ` · 世界等级 ${o.player.worldLevel}` : ''))
  if (o.player.region) lines.push(`服务器：${o.player.region}`)
  lines.push(`角色 ${o.counts.characters} · 武器 ${o.counts.weapons} · 圣遗物 ${o.counts.artifacts}（其中五星 ${o.counts.fiveStarArtifacts}）`)
  if (elementLine(o.elements)) lines.push(`元素分布：${elementLine(o.elements)}`)
  if (o.bestArtifact) lines.push(`最佳圣遗物：${o.bestArtifact.setName} ${o.bestArtifact.slotZh} · CV ${o.bestArtifact.cv} · 效率 ${o.bestArtifact.efficiency}%` + (o.bestArtifact.owner ? ` · ${o.bestArtifact.owner}` : ''))
  if (o.note) lines.push(`说明：${o.note}`)
  lines.push(`同步时间：${new Date(o.fetchedAt).toLocaleString('zh-CN')}`)
  return lines.join('\n')
}

function formatCharacters(value) {
  if (!value || value.ok === false) return `读取失败：${(value && value.error) || '未知错误'}${value && value.hint ? '\n' + value.hint : ''}`
  if (!value.total) return '没有符合条件的角色。'
  const lines = value.characters.map(
    (c) =>
      `${c.name} Lv.${c.level}  ${c.elementZh}  ${c.weaponTypeZh}  ${c.rarity}★  命${c.constellation}` +
      (c.talents ? `  天赋 ${c.talents.auto}/${c.talents.skill}/${c.talents.burst}` : '') +
      (c.weaponName ? `  ${c.weaponName}` : '') +
      (c.artifactCount ? `  圣遗物×${c.artifactCount} CV${c.cv}` : ''),
  )
  return [`共 ${value.total} 个角色：`, ...lines].join('\n')
}

function formatCharacter(value) {
  if (!value || value.ok === false) return `读取失败：${(value && value.error) || '未知错误'}${value && value.hint ? '\n' + value.hint : ''}`
  const c = value.character
  const lines = []
  lines.push(`${c.name}  Lv.${c.level}  ${c.rarity}★  ${c.element}  ${c.weaponType}  命之座 ${c.constellation}`)
  if (c.talents) lines.push(`天赋：普通攻击 ${c.talents.auto} / 元素战技 ${c.talents.skill} / 元素爆发 ${c.talents.burst}`)
  if (c.stats) {
    const parts = []
    if (c.stats.hp) parts.push(`生命 ${c.stats.hp}`)
    if (c.stats.atk) parts.push(`攻击 ${c.stats.atk}`)
    if (c.stats.def) parts.push(`防御 ${c.stats.def}`)
    if (c.stats.critRate_ != null) parts.push(`暴击 ${c.stats.critRate_}%`)
    if (c.stats.critDMG_ != null) parts.push(`爆伤 ${c.stats.critDMG_}%`)
    if (c.stats.enerRech_ != null) parts.push(`充能 ${c.stats.enerRech_}%`)
    if (c.stats.eleMas) parts.push(`精通 ${c.stats.eleMas}`)
    if (parts.length) lines.push('面板：' + parts.join('  '))
  }
  if (c.weapon) lines.push(`武器：${c.weapon.name} Lv.${c.weapon.level} ${c.weapon.refinement == null ? '' : ' 精' + c.weapon.refinement} ${c.weapon.rarity}★`)
  if (c.sets && c.sets.length) lines.push('套装：' + c.sets.map((s) => `${s.setName}×${s.count}`).join(' + '))
  if (c.artifacts && c.artifacts.length) {
    lines.push('圣遗物：')
    for (const a of c.artifacts) {
      lines.push(`  ${a.slotZh} ${a.setName}${a.rarity ? ' ' + a.rarity + '★' : ''} +${a.level}  [${a.main}]  ${a.subs.join(' / ')}  → CV ${a.cv}${a.cvGrade ? ' ' + a.cvGrade : ''} · 效率 ${a.efficiency}%`)
    }
  }
  if (c.setEffects && c.setEffects.length) {
    lines.push('生效套装效果：')
    for (const effect of c.setEffects) lines.push('  · ' + effect)
  }
  return lines.join('\n')
}

function formatArtifacts(value) {
  if (!value || value.ok === false) return `读取失败：${(value && value.error) || '未知错误'}${value && value.hint ? '\n' + value.hint : ''}`
  if (!value.total) return '没有符合条件的圣遗物。'
  const lines = value.artifacts.map(
    (a) => `${a.slotZh} ${a.setName} ${a.rarity}★ +${a.level}  [${a.main}]  CV ${a.cv}${a.cvGrade ? ' ' + a.cvGrade : ''} · 效率 ${a.efficiency}%${a.owner ? '  (' + a.owner + ')' : ''}`,
  )
  return [`共 ${value.total} 件，前 ${value.artifacts.length} 件：`, ...lines].join('\n')
}

function formatWeapons(value) {
  if (!value || value.ok === false) return `读取失败：${(value && value.error) || '未知错误'}${value && value.hint ? '\n' + value.hint : ''}`
  if (!value.total) return '没有符合条件的武器。'
  const lines = value.weapons.map(
    (w) => `${w.name} ${w.rarity}★ ${w.typeZh} Lv.${w.level}` + (w.refinement ? ` 精${w.refinement}` : '') + (w.owner ? `  (${w.owner})` : ''),
  )
  return [`共 ${value.total} 把，前 ${value.weapons.length} 把：`, ...lines].join('\n')
}
