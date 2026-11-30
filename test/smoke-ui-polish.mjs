/**
 * Source-contract and isolated-handler regression tests; NOT browser/UI validation.
 * No DOM, renderer, network, profile writes, or live DSH instance is used.
 * Run: node test/smoke-ui-polish.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
let checks = 0
const failures = []
async function test(name, run) {
  try { await run(); checks++; console.log('PASS', name) }
  catch (error) { failures.push(name); console.error('FAIL', name, '\n ', error.message) }
}
// Named declarations end at their opening indentation. This selects a scoped
// function, rather than asserting unrelated strings anywhere in the bundle.
function declaration(name) {
  const lines = source.split('\n')
  const start = lines.findIndex(line => new RegExp('^\\s*function ' + name + '\\(').test(line))
  assert.notEqual(start, -1, `missing function ${name}`)
  const indent = lines[start].match(/^\s*/)[0]
  const end = lines.findIndex((line, i) => i > start && line === indent + '}')
  assert.ok(end > start, `missing closing declaration ${name}`)
  return lines.slice(start, end + 1).join('\n')
}
const element = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) })
const React = {
  createElement: element,
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: current => ({ current }),
  useEffect() {}, useLayoutEffect() {},
  useMemo: fn => fn(), useCallback: fn => fn,
  Fragment: 'Fragment',
}
let entry
const registrations = []
const context = vm.createContext({
  window: { __ModuleLoader__: { load: value => { entry = value } } },
  console, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
  fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: false }) }),
})
vm.runInContext(source, context, { filename: 'client.js', timeout: 5000 })
const client = entry.factory(name => {
  assert.equal(name, 'react')
  return React
})
client.apply({
  slots: { inject: (_, fn) => fn(), register: (options, component) => { registrations.push({ options, component }); return () => {} } },
  configForms: { get: () => null },
})
function nodes(tree) {
  if (!tree || typeof tree !== 'object') return []
  return [tree, ...(tree.children || []).flatMap(nodes)]
}
function byClass(tree, name) {
  return nodes(tree).filter(node => String(node.props.className || '').split(/\s+/).includes(name))
}
const characters = [
  { id: 1, name: '胡桃', element: 'pyro', rarity: 5, level: 90, constellation: 1 },
  { id: 2, name: '芭芭拉', element: 'hydro', rarity: 4, level: 80, constellation: 6 },
]
function characterTree(overrides = {}) {
  return client.__components.CharactersTab({
    summary: { characters }, query: '', selected: null, selectedName: '胡桃',
    detailOpen: false, loading: false, onQuery() {}, onSelect() {}, onBack() {},
    ...overrides,
  })
}
await test('character rows remain native buttons and preserve selection while loading', () => {
  let selected
  const rows = byClass(characterTree({ loading: true, onSelect: name => { selected = name } }), 'dga-row')
  assert.equal(rows.length, 2)
  for (const row of rows) { assert.equal(row.type, 'button'); assert.equal(row.props.type, 'button') }
  assert.equal(rows[0].props['aria-pressed'], true)
  assert.equal(rows[1].props['aria-pressed'], false)
  rows[1].props.onClick()
  assert.equal(selected, '芭芭拉')
})
await test('element and rarity filters expose button state and icon names', () => {
  const picks = byClass(characterTree(), 'dga-elPick')
  assert.ok(picks.length >= 10)
  for (const pick of picks) {
    assert.equal(pick.type, 'button')
    assert.equal(typeof pick.props['aria-pressed'], 'boolean')
    assert.ok(pick.props['aria-label'] || pick.children.some(child => typeof child === 'string'))
  }
})
await test('mobile detail class is explicit; back and inline retry dispatch callbacks', () => {
  let backed = 0, retried = 0
  assert.equal(byClass(characterTree(), 'dga-detailOpen').length, 0)
  const tree = characterTree({ detailOpen: true, error: '离线', onBack: () => backed++, onRetry: () => retried++ })
  assert.equal(byClass(tree, 'dga-detailOpen').length, 1)
  byClass(tree, 'dga-detailBack')[0].props.onClick()
  const alert = nodes(tree).find(node => node.props.role === 'alert')
  assert.ok(alert)
  nodes(alert).find(node => node.type === 'button').props.onClick()
  assert.equal(backed, 1); assert.equal(retried, 1)
})
let page = registrations.find(row => row.options.name === 'main').component({})
while (typeof page.type === 'function') page = page.type(page.props)
const tabs = nodes(page).filter(node => node.props.role === 'tab')
await test('tabs have linked panel, selected state and one tab stop', () => {
  const panel = nodes(page).find(node => node.props.role === 'tabpanel')
  assert.ok(panel); assert.equal(tabs.length, 6)
  assert.equal(tabs.filter(tab => tab.props.tabIndex === 0).length, 1)
  for (const tab of tabs) assert.equal(tab.props['aria-controls'], panel.props.id)
  const active = tabs.find(tab => tab.props['aria-selected'])
  assert.equal(panel.props['aria-labelledby'], active.props.id)
})
await test('tab keyboard handlers support arrows, wrapping, Home/End and ignore other keys', () => {
  function press(index, key, expected) {
    const calls = []; let prevented = false
    const targets = tabs.map((_, i) => ({ focus: () => calls.push(['focus', i]), click: () => calls.push(['click', i]), scrollIntoView: () => {} }))
    tabs[index].props.onKeyDown({ key, preventDefault: () => { prevented = true }, currentTarget: { parentNode: { querySelectorAll: () => targets } } })
    assert.equal(prevented, expected !== null)
    assert.deepEqual(calls, expected === null ? [] : [['focus', expected], ['click', expected]])
  }
  press(0, 'ArrowLeft', 5); press(5, 'ArrowRight', 0)
  press(2, 'Home', 0); press(2, 'End', 5); press(2, 'ArrowRight', 3); press(2, 'x', null)
})
function requestHarness() {
  const state = { selected: '', detail: false, error: '', loading: false, character: null }
  const requests = []
  const env = {
    charRequestRef: { current: 0 },
    setSelectedName: value => { state.selected = value }, setDetailOpen: value => { state.detail = value },
    setCharError: value => { state.error = value }, setCharLoading: value => { state.loading = value },
    setCharacter: value => { state.character = value },
    getJson: path => new Promise((resolve, reject) => requests.push({ path, resolve, reject })),
  }
  const scope = vm.createContext(env)
  vm.runInContext(declaration('loadCharacter'), scope)
  return { state, requests, env, load: scope.loadCharacter }
}
// Promise callbacks only: this does not advance timers or emulate a UI.
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve() }
await test('latest character wins when old success arrives after new success', async () => {
  const h = requestHarness(); h.load('A'); h.load('B')
  h.requests[1].resolve({ ok: true, character: { name: 'B' } }); await settle()
  h.requests[0].resolve({ ok: true, character: { name: 'A' } }); await settle()
  assert.equal(h.state.character.name, 'B'); assert.equal(h.state.selected, 'B'); assert.equal(h.state.loading, false)
})
await test('stale failure cannot clear pending loading or replace current error', async () => {
  const h = requestHarness(); h.load('A'); h.load('B')
  h.requests[0].reject(new Error('旧请求错误')); await settle()
  assert.equal(h.state.error, ''); assert.equal(h.state.loading, true)
  h.requests[1].resolve({ ok: false, error: '最新请求错误' }); await settle()
  assert.equal(h.state.error, '最新请求错误'); assert.equal(h.state.loading, false)
})
await test('background character preload does not open mobile detail', async () => {
  const h = requestHarness(); h.load('A', false)
  assert.equal(h.state.detail, false)
  h.requests[0].resolve({ ok: true, character: { name: 'A' } }); await settle()
  assert.equal(h.state.detail, false)
  h.load('B'); assert.equal(h.state.detail, true)
  h.requests[1].resolve({ ok: true, character: { name: 'B' } }); await settle()
})
await test('return handler resets detail and invalidates pending response', async () => {
  const pageSource = declaration('GenshinPage')
  const handler = pageSource.match(/onBack:\s*(function\s*\([^)]*\)\s*\{[^{}]*\})/)
  assert.ok(handler, 'expected inline onBack handler')
  const h = requestHarness(); h.load('A')
  vm.runInNewContext('(' + handler[1] + ')()', h.env)
  assert.equal(h.state.detail, false); assert.equal(h.state.loading, false)
  h.requests[0].resolve({ ok: true, character: { name: 'A' } }); await settle()
  assert.equal(h.state.character, null)
})
await test('reduced motion detects media preference and safely handles absent browser APIs', () => {
  const body = declaration('prefersReducedMotion') + '\nprefersReducedMotion()'
  assert.equal(vm.runInNewContext(body), false)
  assert.equal(vm.runInNewContext(body, { window: {} }), false)
  for (const matches of [true, false]) {
    assert.equal(vm.runInNewContext(body, { window: { matchMedia: query => {
      assert.equal(query, '(prefers-reduced-motion: reduce)'); return { matches }
    } } }), matches)
  }
})
await test('popover width and horizontal bounds fit a narrow container', () => {
  const scope = vm.createContext({ window: { innerWidth: 375, innerHeight: 800 }, POP_W: 320, POP_MARGIN: 8, POP_GAP: 6, POP_MAX_H: 340 })
  vm.runInContext(declaration('popoverBounds') + '\n' + declaration('popoverStyle'), scope)
  const container = { left: 24, right: 300, top: 20, bottom: 780 }
  const card = { left: 240, right: 290, top: 200, bottom: 260 }
  const style = scope.popoverStyle(card, container, 220)
  assert.ok(style.width > 0 && style.width <= 260, `invalid width ${style.width}`)
  assert.ok(card.left + style.left >= container.left + 8)
  assert.ok(card.left + style.left + style.width <= container.right - 8)
  assert.equal(style.up, false)
  const high = scope.popoverStyle({ ...card, top: 650, bottom: 720 }, container, 220)
  assert.equal(high.up, true)
})
await test('weapon disclosure supports keyboard toggle and Escape restores trigger focus', () => {
  const changes = []; let focused = false; let prevented = 0
  const trigger = { focus: () => { focused = true }, contains: value => value === trigger }
  const scope = vm.createContext({ hoverBoxOf: () => ({ card: {} }), window: {}, document: {} })
  vm.runInContext(declaration('weaponDisclosure'), scope)
  const closed = scope.weaponDisclosure(null, value => changes.push(value), '护摩之杖')
  assert.equal(closed['aria-expanded'], false)
  closed.onKeyDown({ key: 'Enter', target: trigger, currentTarget: trigger, preventDefault: () => prevented++ })
  assert.ok(changes.at(-1))
  const opened = scope.weaponDisclosure({ card: {} }, value => changes.push(value), '护摩之杖')
  opened.onKeyDown({ key: 'Escape', target: {}, currentTarget: trigger, preventDefault: () => prevented++, stopPropagation() {} })
  assert.equal(changes.at(-1), null); assert.equal(focused, true); assert.equal(prevented, 2)
})
await test('weapon disclosure keeps internal focus and ignores clicks inside content', () => {
  const changes = []; const inside = {}
  const scope = vm.createContext({ hoverBoxOf: () => ({}), window: {}, document: {} })
  vm.runInContext(declaration('weaponDisclosure'), scope)
  const props = scope.weaponDisclosure({}, value => changes.push(value), '护摩之杖')
  props.onBlur({ currentTarget: { contains: node => node === inside }, relatedTarget: inside })
  props.onClick({ target: { closest: () => inside } })
  assert.equal(changes.length, 0)
  props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null })
  assert.deepEqual(changes, [null])
})
await test('chart preference changes rebuild charts and expose equivalent data', () => {
  const chart = declaration('ChartCard')
  assert.match(chart, /\[themeMode, props\.depsKey, reducedMotion\]/)
  assert.match(chart, /preference\.removeEventListener\("change", changed\)/)
  // 图表不再把同一份数据再折叠一遍（与图重复）；仅在加载失败时才用文字兜底
  assert.ok(!chart.includes('dga-chartData'), 'chart must not duplicate its data below the canvas')
  assert.match(chart, /props\.fallback\(\)/)
})
console.log(`\n${checks} passed, ${failures.length} failed. Isolated source/handler checks only; no live UI validation.`)
if (failures.length) process.exitCode = 1
