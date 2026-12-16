/**
 * Client bundle test — loads client/client.js the way the web boot protocol
 * does, with a stub React, and checks:
 *   1. the bundle registers itself under the package name,
 *   2. apply() registers exactly `main` + `sidebar.panellist` with the same key,
 *   3. the icon renders an SVG and the page renders without throwing,
 *   4. every field the page reads actually exists in the host's JSON payload
 *      (the most likely bug class in a two-half plugin).
 *
 *   node test/smoke-client.mjs
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-genshin-client-'))

const fails = []
const check = (name, condition, detail) => {
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

// --- stub React -------------------------------------------------------------
// Components are called directly, so hooks only need to be callable and stable.
function createElement(type, props, ...children) {
  return { type, props: props || {}, children: children.flat() }
}
const tabOverride = () => process.env.DSH_TEST_TAB || ''
const stubReact = {
  createElement,
  useState: (initial) => {
    const value = typeof initial === 'function' ? initial() : initial
    const forced = tabOverride()
    if (forced && (value === 'overview' || value === 'settings')) return [forced, () => {}]
    return [value, () => {}]
  },
  // Effects run so the form-resolution path is exercised, not just rendering.
  useEffect: (fn) => {
    try {
      fn()
    } catch (error) {
      /* a stubbed transport may reject; rendering is what this test checks */
    }
  },
  useMemo: (factory) => factory(),
  useRef: (value) => ({ current: value }),
  Fragment: "Fragment",
}

// --- load the bundle the way the boot protocol does --------------------------
let factoryCapture = null
globalThis.window = {
  __ModuleLoader__: {
    load: (entry) => {
      factoryCapture = entry
    },
  },
}

await import('../client/client.js')

check('bundle called __ModuleLoader__.load', Boolean(factoryCapture))
check('bundle id is the package name', factoryCapture && factoryCapture.id === 'dsh-genshin-account', factoryCapture && factoryCapture.id)

const requireStub = (spec) => {
  if (spec === 'react') return stubReact
  if (spec === 'react/jsx-runtime') return { jsx: createElement, jsxs: createElement, Fragment: 'Fragment' }
  throw new Error('unexpected require: ' + spec)
}
const mod = factoryCapture.factory(requireStub)
check('exports.apply exists', typeof mod.apply === 'function')
check('exports.inject lists slots', Array.isArray(mod.inject) && mod.inject.includes('slots'), JSON.stringify(mod.inject))
// Cordis throws `cannot get property "configForms" without inject` on mere
// property access, so this must be a declared dependency — reading it lazily
// "just in case" is a render crash, not a graceful degradation.
check('declares configForms in inject', Array.isArray(mod.inject) && mod.inject.includes('configForms'), JSON.stringify(mod.inject))

// The wizard writes through the shared Config form of this bundle's entry.
const getCalls = []
let subscribed = false
const fakeForm = {
  getSnapshot: () => ({ status: 'ready', writable: true, revision: 7, value: { source: 'miyoushe' } }),
  subscribe: () => {
    subscribed = true
    return () => {}
  },
  mutate: () => Promise.resolve(true),
  set: () => Promise.resolve(true),
  unset: () => Promise.resolve(true),
}

// Keep the effects' summary fetch harmless: it resolves to a failed payload
// (no network, no DOM), and the page falls back to the wizard.
globalThis.fetch = () =>
  Promise.resolve({
    ok: true,
    json: () => Promise.resolve({ ok: false, error: 'stubbed transport' }),
  })

// --- fake ctx: record slot registrations ------------------------------------
const registrations = []
let disposed = 0
const ctx = {
  slots: {
    inject(key, callback) {
      return callback()
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => {
        disposed += 1
      }
    },
  },
  configForms: {
    get(entryId) {
      getCalls.push(entryId)
      return fakeForm
    },
  },
}

mod.apply(ctx)

check('two registrations', registrations.length === 2, String(registrations.length))
const main = registrations.find((entry) => entry.options.name === 'main')
const icon = registrations.find((entry) => entry.options.name === 'sidebar.panellist')
check('main registered', Boolean(main))
check('sidebar.panellist registered', Boolean(icon))
check('main has a key', main && typeof main.options.key === 'string' && main.options.key.length > 0, main && main.options.key)
check('key is not the reserved conversation panel', main && main.options.key !== 'conversation', main && main.options.key)
check('panellist id matches main key', main && icon && icon.options.id === main.options.key, (main && main.options.key) + ' vs ' + (icon && icon.options.id))
check('panellist has an order', icon && typeof icon.options.order === 'number')
check('panellist label is exactly 原神启动', (typeof icon.options.label === 'function' ? icon.options.label() : icon.options.label) === '原神启动', typeof icon.options.label === 'function' ? icon.options.label() : icon.options.label)
check('panellist label resolves', typeof icon.options.label === 'function' ? typeof icon.options.label() === 'string' : typeof icon.options.label === 'string')
check('icon component is a function', typeof icon.component === 'function')
check('page component is a function', typeof main.component === 'function')

// --- render the icon --------------------------------------------------------
const svg = icon.component({ size: 18, active: false })
check('icon renders an svg', svg && svg.type === 'svg', svg && String(svg.type))
check('icon uses the requested size', svg && svg.props.width === 18 && svg.props.height === 18, JSON.stringify(svg && svg.props.width))
const svgActive = icon.component({ size: 16, active: true })
check('icon renders when active', svgActive && svgActive.type === 'svg')

// --- render the page with no data (nothing fetched) --------------------------
// The registered component is the error-boundary wrapper, so expand it before
// asserting on the tree the user actually sees.
let pageTree
try {
  pageTree = flatten(expand(main.component({})))
  pageTree = flatten(pageTree)
} catch (error) {
  fails.push('page render threw :: ' + (error && error.message))
}
check('page renders a root element', pageTree && pageTree.type === 'div', pageTree && String(pageTree.type))

// The Host registers a bundle's Config under `include:<patch row id>`; the bare
// package name is only a fallback. Getting this wrong makes every write report
// "配置暂不可写" while reads keep working — exactly the bug this guards.
check(
  'resolves the include: entry id first',
  getCalls.length > 0 && getCalls[0] === 'include:dsh-genshin-account',
  getCalls.join(','),
)
check('subscribes to the config form snapshot', subscribed === true)

// The client module table can re-apply a bundle in one session (recomposition /
// HMR). Registering the same keyed cell twice abdicates the first occupant and,
// once the second is disposed, leaves a dead entry: selecting that panel key
// renders an empty column. Re-applying must therefore dispose the previous pair.
const beforeReapply = registrations.length
mod.apply(ctx)
check('re-apply disposes the previous registrations', disposed === 2, String(disposed))
check('re-apply registers one fresh pair', registrations.length === beforeReapply + 2, String(registrations.length))
check(
  'the fresh pair still covers both seats',
  registrations.slice(-2).map((entry) => entry.options.name).join(',') === 'main,sidebar.panellist',
  registrations.slice(-2).map((entry) => entry.options.name).join(','),
)

// --- the setup pane is login-only -------------------------------------------
/**
 * Resolve a rendered tree into plain intrinsic nodes.
 *
 * Component elements (like the `<SetupTab>` the page renders) are invoked here,
 * so class assertions see what the browser would actually build.
 */
function flatten(node) {
  if (node == null || node === false || node === true) return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) {
    const items = []
    for (const item of node) {
      const resolved = flatten(item)
      if (resolved != null) items.push(resolved)
    }
    return items
  }
  if (typeof node !== 'object') return null
  if (typeof node.type === 'function') return flatten(expand(node))
  const children = []
  for (const child of node.children || []) {
    const resolved = flatten(child)
    if (resolved != null) children.push(resolved)
  }
  return { type: node.type, props: node.props || {}, children }
}

/** Depth-first walk over a rendered tree, calling back with every node. */
function walk(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const child of node.children || []) walk(child, visit)
}

/** All text inside a node (strings, numbers, and nested children). */
function textOf(node) {
  if (node == null || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.children)
  return ''
}

/** The class attribute of a rendered element. */
function className(node) {
  return (node && node.props && node.props.className) || ''
}

/**
 * Unwrap a registered component down to real host elements.
 *
 * `main` is the error-boundary wrapper (a class component), so rendering it
 * yields another component element. Instantiate class components / call function
 * components until an intrinsic element (`div`, …) comes out.
 */
function expand(element) {
  let node = element
  for (let depth = 0; depth < 10 && node && typeof node === 'object'; depth += 1) {
    const type = node.type
    if (typeof type === 'string') return node
    if (typeof type === 'function' && type.prototype && typeof type.prototype.render === 'function') {
      node = new type(node.props || {}).render()
      continue
    }
    if (typeof type === 'function') {
      node = type(node.props || {})
      continue
    }
    return node
  }
  return node
}

const inputs = []
const buttons = []
walk(pageTree, (node) => {
  if (node.type === 'input') inputs.push(node)
  if (node.type === 'button') buttons.push(textOf(node))
})
const pageText = textOf(pageTree)

check('uid is not an input anymore', !inputs.some((input) => input.props && input.props.id === 'dga-uid'), 'uid input came back')
check('settings pane explains the UID', pageText.includes('UID'), pageText.slice(0, 200))
check('settings pane has the QR button', buttons.some((label) => label.includes('生成二维码')), buttons.join(' / '))
// The slider does render (bind + appendTo), so the entry must stay reachable.
// The verification entry was removed after six payload/flag combinations and
// both http and https were rejected with 10306; offering the button would be a
// promise the plugin cannot keep.
// Sub-stats come from the in-game showcase now, so the pane explains that
// instead of offering a captcha retry that never worked.
check('settings pane no longer offers a verification retry', !buttons.some((label) => label.includes('验证')), buttons.join(' / '))
check('settings pane has no dead save buttons', !buttons.includes('保存并同步') && !buttons.includes('仅保存'), buttons.join(' / '))
check('settings pane no longer offers diagnostics', !buttons.some((label) => label.includes('诊断')), buttons.join(' / '))
check('settings pane explains the session stays local', pageText.includes('只存在本机'), pageText.slice(0, 240))
check('settings pane points at the in-game showcase', pageText.includes('角色展柜') && pageText.includes('显示详情'), pageText.slice(0, 300))
check('the default tab is the login pane on a cold start', className(pageTree).includes('dga-root') && pageText.includes('扫码登录'), pageText.slice(0, 120))

// --- field contract: what the page reads must exist in the host payload -----
const { apply: hostApply } = await import('../lib/index.js')
const hostTools = new Map()
const hostRoutes = new Map()
const fixture = (name) => JSON.parse(readFileSync(new URL('./' + name, import.meta.url), 'utf8'))
const indexFixture = fixture('fixture-miyoushe-index.json')
const detailFixture = fixture('fixture-miyoushe-detail.json')
const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  const target = String(url)
  const respond = (body) => ({ status: 200, text: async () => JSON.stringify(body), json: async () => body, headers: { getSetCookie: () => [] } })
  if (target.includes('/device-fp/api/getFp')) return respond({ retcode: 0, data: { device_fp: 'fp' } })
  if (target.includes('/card/wapi/createVerification')) return respond({ retcode: 0, data: { gt: 'GT', challenge: 'CH', new_captcha: 1 } })
  if (target.includes('/card/wapi/verifyVerification')) return respond({ retcode: 0, data: { challenge: 'XRPC-OK' } })
  if (target.includes('/character/detail')) return respond(detailFixture)
  if (target.includes('/sync/avatar/detail')) {
    const id = Number((target.match(/avatar_id=(\d+)/) || [])[1])
    if (id === 10000046) {
      return respond({
        retcode: 0,
        data: {
          level: 90,
          avatar: { id, name: '胡桃', constellation_num: 1 },
          skill_list: [{ id: 10461, level_current: 9 }, { id: 10462, level_current: 10 }, { id: 10463, level_current: 8 }],
          weapon: { id: 13501, name: '护摩之杖', level_current: 90 },
          reliquary_list: [{ id: 8054 }],
        },
      })
    }
    if (id === 10000002) {
      return respond({
        retcode: 0,
        data: {
          level: 80,
          avatar: { id, name: '神里绫华', constellation_num: 0 },
          skill_list: [{ id: 10024, level_current: 8 }],
          weapon: { id: 11432, name: '厄水之祸', level_current: 80 },
          reliquary_list: [],
        },
      })
    }
    return respond({ retcode: 0, data: {} })
  }
  if (target.includes('/roleBasicInfo')) return respond({ retcode: 0, data: { nickname: '测试旅行者', level: 58, region: 'cn_gf01' } })
  return respond(indexFixture)
}
hostApply(
  {
    on() {},
    effect: (fn) => fn(),
    inject: (names, callback) =>
      callback({
        effect: (fn) => fn(),
        tools: { register: (definition) => (hostTools.set(definition.name, definition), () => {}) },
        webServer: { register: (route) => (hostRoutes.set(route.path, route.handler), () => {}) },
      }),
  },
  { miyousheUid: '188337967', miyousheCookie: 'ltuid_v2=1; ltoken_v2=v2_x; ltmid_v2=m', cacheSeconds: 0 },
)

function fakeRes() {
  return {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      if (body !== undefined) this.body += String(body)
    },
  }
}

async function postRoute(target, text) {
  const pathname = target.split('?')[0]
  const req = {
    url: '/dsh-genshin-account' + pathname,
    method: 'POST',
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(text, 'utf8')
    },
  }
  const res = fakeRes()
  await hostRoutes.get('/dsh-genshin-account' + pathname)(req, res)
  return JSON.parse(res.body)
}

async function fetchRoute(target) {
  // The router matches the pathname only; the browser helper keeps the query.
  const pathname = target.split('?')[0]
  const res = fakeRes()
  await hostRoutes.get('/dsh-genshin-account' + pathname)({ url: '/dsh-genshin-account' + target, method: 'GET', headers: {} }, res)
  return JSON.parse(res.body)
}

const summary = await fetchRoute('/summary')
check('summary ok for contract check', summary.ok === true, JSON.stringify(summary).slice(0, 120))

// The page reads: state.{source,uid,fetchedAt,configured}, overview.*, characters[].{id,name,level,element}
check('state.source', typeof summary.state.source === 'string')
check('state.uid', 'uid' in summary.state)
check('state.fetchedAt', typeof summary.state.fetchedAt === 'number')
check('state.configured', typeof summary.state.configured === 'boolean')
check('overview.player', summary.overview.player && typeof summary.overview.player === 'object')
check('overview.counts', summary.overview.counts && typeof summary.overview.counts.characters === 'number')
check('overview.fiveStarArtifacts', typeof summary.overview.counts.fiveStarArtifacts === 'number')
check('overview.elements', summary.overview.elements && typeof summary.overview.elements === 'object')
check('overview.elementList carries ids for the glyphs', Array.isArray(summary.overview.elementList) && summary.overview.elementList.every((e) => 'key' in e && 'count' in e), JSON.stringify(summary.overview.elementList).slice(0, 160))
check('overview.progress block', summary.overview.progress && typeof summary.overview.progress === 'object', JSON.stringify(summary.overview.progress).slice(0, 160))
check('overview.counts.showcase', typeof summary.overview.counts.showcase === 'number')
check('overview.noteShort is one line', typeof summary.overview.noteShort === 'string' && summary.overview.noteShort.length < 60, summary.overview.noteShort)
check('overview no longer carries a best artifact', !('bestArtifact' in summary.overview), JSON.stringify(Object.keys(summary.overview)))
check('overview.note', typeof summary.overview.note === 'string')
const listItem = summary.characters[0]
check('character list item fields', ['id', 'name', 'level', 'element', 'elementZh', 'rarity', 'constellation'].every((key) => key in listItem), JSON.stringify(listItem))

// Per-character artifacts only exist on the record path; pass one verification
// (stubbed) so the contract below is checked against the full snapshot.
const verified = await postRoute('/verify/finish', JSON.stringify({ purpose: 'index', challenge: 'CH', validate: 'VAL' }))
check('stubbed verification yields the full snapshot', verified.ok === true && verified.overview.counts.artifacts > 0, JSON.stringify(verified.overview && verified.overview.counts))

const character = (await fetchRoute('/character?name=' + encodeURIComponent('胡桃'))).character
check('character.name', typeof character.name === 'string')
check('character.level', typeof character.level === 'number')
check('character.rarity', typeof character.rarity === 'number')
check('character.element', typeof character.element === 'string')
check('character.weaponType', typeof character.weaponType === 'string')
check('character.constellation', typeof character.constellation === 'number')
check('character.talents', character.talents && typeof character.talents.auto === 'number' && 'skill' in character.talents && 'burst' in character.talents)
check('character.stats key exists', 'stats' in character)
check('character.weapon fields', character.weapon && ['name', 'level', 'rarity'].every((key) => key in character.weapon), JSON.stringify(character.weapon))
check('character.sets fields', Array.isArray(character.sets) && character.sets.every((s) => 'setName' in s && 'count' in s))
check('character.setEffects', Array.isArray(character.setEffects))
const artifact = character.artifacts[0]
check(
  'artifact fields the cards read',
  ['slotZh', 'setName', 'rarity', 'level', 'main', 'subs', 'cv', 'efficiency', 'grade', 'icon', 'mainStat', 'subStats'].every((key) => key in artifact),
  JSON.stringify(Object.keys(artifact)),
)
check('artifact subs is an array', Array.isArray(artifact.subs))
check('mainStat carries label + value', artifact.mainStat && typeof artifact.mainStat.label === 'string' && 'value' in artifact.mainStat, JSON.stringify(artifact.mainStat))
check('subStats carry key + value for colouring', Array.isArray(artifact.subStats) && artifact.subStats.every((sub) => 'key' in sub && 'value' in sub), JSON.stringify(artifact.subStats).slice(0, 160))

const artifacts = await fetchRoute('/artifacts?limit=5')
check('artifacts route shape', artifacts.ok === true && Array.isArray(artifacts.artifacts), JSON.stringify(artifacts).slice(0, 120))
check('artifact row owner present', 'owner' in artifacts.artifacts[0])

const weapons = await fetchRoute('/weapons')
check('weapons route shape', weapons.ok === true && Array.isArray(weapons.weapons), JSON.stringify(weapons).slice(0, 120))
check(
  'weapon row fields',
  ['name', 'typeZh', 'rarity', 'level', 'refinement', 'owner'].every((key) => key in weapons.weapons[0]),
  JSON.stringify(weapons.weapons[0]),
)

// The client fetches exactly these paths — keep them in sync with API in client.js.
const expectedPaths = ['/state', '/summary', '/character', '/artifacts', '/weapons', '/sync']
check('all routes the client calls are mounted', expectedPaths.every((path) => hostRoutes.has('/dsh-genshin-account' + path)), [...hostRoutes.keys()].join(','))

// --- a context that refuses configForms must not blank the page -------------
// Cordis throws `cannot get property "configForms" without inject` on property
// access; this reproduces the exact render crash that showed an empty panel.
const hostile = {
  slots: ctx.slots,
  get configForms() {
    throw new Error('cannot get property "configForms" without inject')
  },
}
let hostileThrown = null
let hostileText = ''
try {
  mod.apply(hostile)
  const pageEntry = registrations.filter((entry) => entry.options.name === 'main').slice(-1)[0]
  hostileText = textOf(flatten(expand(pageEntry.component({}))))
} catch (error) {
  hostileThrown = error
}
check('renders when configForms access throws', hostileThrown === null, hostileThrown && hostileThrown.message)
check('wizard still renders without configForms', hostileText.includes('扫码登录'), hostileText.slice(0, 120))
check('read-only hint is shown instead of a crash', hostileText.includes('无法写入配置'), hostileText.slice(-200))

// --- tab structure: what the panel is supposed to look like ----------------
// The tabs are assembled inside the page component, so these are structural
// checks against the bundle rather than render assertions.
const clientSource = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
check('圣遗物 tab is gone', !clientSource.includes('id: "artifacts"'), 'an artifacts tab is still declared')
check('artifact cards replace the table', clientSource.includes('dga-artiGrid') && !clientSource.includes('dga-subs'), 'card grid missing or the old table cell style is still there')
check('cards colour the crit rolls', clientSource.includes('dga-artiSubCrit'), 'no crit highlight')
check('showcase characters sort first', clientSource.includes('byShowcase'), 'no showcase priority in the sort')
check('showcase rows carry a badge', clientSource.includes('dga-showcaseTag'), 'no showcase badge')
check('no cookie jargon in the ui', !clientSource.includes('ltuid_v2') && !clientSource.includes('还没有配置米游社 Cookie'), 'dev copy leaked')
check('logged-out message is actionable', clientSource.includes('还没有登录米游社，到「设置」里扫码登录就能开始'), 'friendly message missing')
check('uid is a read-only echo, not an input', !clientSource.includes('id: "dga-uid"'), 'uid input still present')
check('logout never writes an invalid server value', !clientSource.includes('miyousheServer: ""'), 'invalid server write')
check('logout clears the stored uid too', clientSource.includes('setField("miyousheUid", "")'), 'uid not cleared')
check('logout drops the cached account view', clientSource.includes('setSummary(null)') && clientSource.includes('setSelectedName("")'), 'view not cleared')
check('unconfigured state cannot keep a stale snapshot', clientSource.includes('if (state && state.configured === false)'), 'stale snapshot guard missing')
check('uid is echoed inside the login card only', clientSource.includes('扫码成功后，这里会显示自动识别到的 UID 与区服') && !clientSource.includes('var accountCard'), 'duplicate status card')
check('about tab does not require an account', clientSource.indexOf('tab === "about"') < clientSource.indexOf('} else if (!summary) {'), 'about gated behind login')
check('logged-out empty state points to settings', clientSource.includes('去设置') && clientSource.includes('还没有登录米游社，暂时没有账号数据'), 'empty state missing')
check('uid copy is free of the old contradiction', !clientSource.includes('只有自动识别失败时才需要手动填') && !clientSource.includes('可留空'), 'stale copy')
check('can re-detect the uid after login', clientSource.includes('重新识别 UID') && clientSource.includes('onDetectUid: detectUid'), 'detect uid missing')
check('settings has a single login card', /\n\s*loginCard,/.test(clientSource) && !clientSource.includes('var accountCard'), 'login card structure changed')
check('settings can log out of the miyoushe session', clientSource.includes('退出登录') && clientSource.includes('onLogout: logout'), 'logout missing')
check('game path lives in the gacha guide', clientSource.includes('onSaveGamePath') && !clientSource.includes('dga-game-path'), 'game path placement changed')
check('qr login picks the bound uid automatically', clientSource.includes('finishQrLogin(poll.cookie, poll.roles)') && clientSource.includes('已自动识别 UID'), 'qr uid autofill missing')
check('throttled sync tells the user to retry later', clientSource.includes('米游社限流，剩余记录等几分钟再点一次'), 'throttle note missing')

check('wish history explains how to get the link', clientSource.includes('祈愿记录怎么来') && clientSource.includes('authkey'), 'guide missing')
// 0.64 起改为插件自己读游戏缓存，不再依赖第三方脚本
check('wish history reads the game cache itself', clientSource.includes('自动读取游戏缓存') && clientSource.includes('webCaches'), 'cache guidance missing')
check('wish history takes a pasted url as fallback', clientSource.includes('用这段链接同步'), 'manual sync button missing')
check('ai strategy entry is hidden for now', clientSource.includes('var AI_PLAN_ENABLED = false') && clientSource.includes('AI_PLAN_ENABLED ? h("div", { className: "dga-planMode" }'), 'ai entry not hidden')
check('planner can pick a model and run ai plan', clientSource.includes('开始推演') && clientSource.includes('/gacha/models') && clientSource.includes('/gacha/ai-plan'), 'ai plan trigger missing')
check('stale pity override is flagged', clientSource.includes('stalePityState') && clientSource.includes('账号数据已更新'), 'stale hint missing')
check('double-first is tracked per pack', clientSource.includes('doublePacksState') && clientSource.includes('toggleDoublePack'), 'per-pack double missing')
check('stale showcase warning shows failure reason', clientSource.includes('本次读取失败：'), 'reason not shown')
check('settings warns when showcase is stale cache', clientSource.includes('展柜这次没刷新成功'), 'cache warning missing')
check('lost chip says 小保底歪', clientSource.includes('"小保底歪"') && !clientSource.includes('title: "角色 / 武器活动祈愿里出到常驻，通常就是小保底歪了"'), 'lost label')
check('gems shown as converted pulls', clientSource.includes('≈ " + Math.floor(currentGems / 160) + " 抽"'), 'gems hint missing')
check('form controls have accessible names', clientSource.includes('"aria-label": "剩余纠缠之缘"') && clientSource.includes('"aria-label": "第 " + (index + 1) + " 个目标的池子"'), 'aria labels missing')
check('bound roles can be refreshed and switched', clientSource.includes('读取绑定角色') && clientSource.includes('onFetchRoles') && clientSource.includes('正在切换到 UID'), 'role switch missing')
check('gacha summary exports as image', clientSource.includes('function exportGachaImage(') && clientSource.includes('导出图片'), 'gacha image export missing')
check('gacha records can be exported', clientSource.includes('导出 CSV') && clientSource.includes('导出 JSON') && clientSource.includes('/gacha/export?format='), 'export ui missing')
check('plan inputs persist', clientSource.includes('PLAN_STORE_KEY') && clientSource.includes('localStorage.setItem'), 'persist missing')
check('pity is editable with a reset button', clientSource.includes('重置为真实数据') && clientSource.includes('pityEditState'), 'pity edit missing')
check('gacha page can reset the game cache', clientSource.includes('清理游戏缓存（仅链接过期时用）') && clientSource.includes('resetGameCache'), 'reset control missing')
check('stale keys are explained as a reused link', clientSource.includes('一直是旧的 authkey'), 'reuse explanation missing')
check('game requirement is stated', clientSource.includes('没装游戏的电脑上无法自动读取'), 'requirement hint missing')
check('non-standard installs point at the game path setting', clientSource.includes('原神安装目录'), 'game path hint missing')
check('auto read backfills the url into the input', clientSource.includes('setGachaUrl(data.auth.url)'), 'no backfill')
check('filled url is flagged as a credential', clientSource.includes('等同于一次性的登录凭据'), 'no credential note')
check('manual fallback is scoped to a link you already have', clientSource.includes('只有自动读取一直失败、而你已经从别的工具或别的电脑拿到一条现成的') && clientSource.includes('getGachaLog'), 'manual note missing')
check('no devtools chores for players', !clientSource.includes('F12') && !clientSource.includes('Copy link address'), 'devtools steps still present')
check('no third-party script is offered', !clientSource.includes('lelaer'), 'third-party script still present')
check('wish history breaks down rarities', clientSource.includes('星级分布') && clientSource.includes('dga-ratioBar'), 'rarity bar missing')
check('wish history charts months and pity', clientSource.includes('dga-monthChart') && clientSource.includes('垫了多少'), 'charts missing')
// The gacha state holds the analysis object itself; reading `.analysis` off it
// once blanked the whole tab, so pin the binding down.
check('gacha tab receives the analysis object', /analysis: gacha \|\| null/.test(clientSource), 'analysis binding changed')
check('weapon cards reveal details on hover', clientSource.includes('dga-wPop') && clientSource.includes('onMouseEnter'), 'hover popover missing')
check('artifact cards fall back to a slot glyph', clientSource.includes('SlotGlyph') && clientSource.includes('naturalWidth >= 512'), 'icon fallback missing')
check('overview explains the server code', clientSource.includes('SERVER_LABEL') && clientSource.includes('cn_gf01: "天空岛"'), 'server label missing')
// --- async surfaces: skeletons must actually exist --------------------------
// The page opens on 设置, so the `loading && !summary` branch never ran in this
// test before — which is exactly how a missing skeleton component shipped.
check('element bars scale to the largest bucket', clientSource.includes('entry.count / peak'), 'bar formula')
check('element bars do not floor at 6%', !clientSource.includes('Math.max(6,'), 'floor removed')
check('artifact cards show roll counts', clientSource.includes('dga-artiSubRolls'), 'roll chip')
// Rarity needs the game's own palette: 5★ gold, 4★ purple, 3★ blue (not red).
check('rarity palette is the in-game one', /RARITY_TINT = \{ 5: "#e0a33e", 4: "#a256e1", 3: "#4f8fe0"/.test(clientSource), 'palette')
check('avatars take their rarity tint', clientSource.includes('rarity: c.rarity'), 'avatar tint')
check('character page shares the weapon hover card', clientSource.includes('function WeaponHover'), 'hover helper')

process.env.DSH_TEST_TAB = 'overview'
let coldTree = null
let coldError = null
try {
  coldTree = flatten(expand(main.component({})))
} catch (error) {
  coldError = error
}
delete process.env.DSH_TEST_TAB
check('cold overview renders without throwing', coldError === null, coldError && coldError.message)
const skeletonNodes = []
walk(coldTree, (node) => { if (className(node).includes('dga-skel')) skeletonNodes.push(node) })
check('cold overview shows a skeleton, not bare text', skeletonNodes.length > 0, String(skeletonNodes.length))
check(
  'skeleton components are defined where they are used',
  ['function Skeleton', 'function PanelSkeleton', 'function ListSkeleton'].every((needle) => clientSource.includes(needle)),
  'a skeleton component is missing',
)
console.log('registrations:', registrations.map((entry) => entry.options.name + '(' + (entry.options.key || entry.options.id) + ')').join(', '))
console.log('page root:', pageTree && pageTree.type, 'children:', pageTree && (pageTree.children || []).length)
console.log('contract checked against', artifact.setName, artifact.main)

if (fails.length) {
  console.error('\nFAILED:\n' + fails.map((f) => ' - ' + f).join('\n'))
  process.exitCode = 1
} else {
  // --- hooks 不能写在 early return 之后（React error #300） ---
{
  const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const lines = source.split('\n')
  let current = null
  let sawReturn = false
  const offenders = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const fn = line.match(/^\s*function ([A-Za-z0-9_]+)\(props\) \{/)
    if (fn) { current = fn[1]; sawReturn = false; continue }
    if (!current) continue
    if (/^\s{4}\}/.test(line)) { current = null; continue }
    if (/^\s*if \(.*\) return /.test(line)) sawReturn = true
    if (sawReturn && /React\.use(State|Effect|Memo|Ref|Callback)\(/.test(line)) offenders.push(current + ':' + (i + 1))
  }
  check('多选筛选用数组状态', clientSource.includes('groupFilter.indexOf(') && clientSource.includes('weaponFilter.indexOf('), 'multi')
check('已选筛选可删除', clientSource.includes('removeTag') && clientSource.includes('dga-tagX'), 'tags')

check('武器筛选真的应用了', clientSource.includes('c.type !== weaponFilter'), 'predicate')

// 视图内用到的筛选变量必须真的声明过（0.61.7 把 weaponFilter 用到了没声明的地方）
for (const name of ['weaponFilter', 'groupFilter', 'ownFilter']) {
  check('筛选变量已声明: ' + name, new RegExp('var ' + name + '\\b').test(clientSource), name)
}

check('hooks 不能写在 early return 之后', offenders.length === 0, offenders.join(', '))
}

console.log('\nall checks passed')
}
