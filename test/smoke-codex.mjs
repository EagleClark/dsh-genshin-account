/**
 * 角色图鉴的归属判定：字典完整性 + id/名字双通道匹配。
 *
 * 背景：7.2 的米提亚(10000136)、瓦列里(10000137) 曾不在随包字典里，
 * 而名册枚举只探「字典 id + 末尾窗口」，于是这两位永远不会被查询到，
 * 图鉴把他们标成未收集。这里把两个环节都钉住。
 *
 *   node test/smoke-codex.mjs
 */
import { readFileSync } from 'node:fs'
import { characterCodex } from '../lib/model.js'

const fails = []
const check = (name, condition, detail) => {
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

const dict = JSON.parse(readFileSync(new URL('../data/characters.json', import.meta.url), 'utf8'))
check('米提亚在字典里', dict['10000136'] && dict['10000136'].name === '米提亚', JSON.stringify(dict['10000136']))
check('瓦列里在字典里', dict['10000137'] && dict['10000137'].name === '瓦列里', JSON.stringify(dict['10000137']))
check('两人的元素/武器正确', dict['10000136'].element === 'electro' && dict['10000136'].weapon === 'catalyst' && dict['10000137'].weapon === 'sword', 'attrs')

const scan = readFileSync(new URL('../lib/sources/miyoushe-calc.js', import.meta.url), 'utf8')
check('名册枚举覆盖字典之间的空档', /for \(let id = min; id <= max \+ PROBE_WINDOW/.test(scan), 'range probe missing')

const catalog = {
  at: 1,
  characters: [
    { id: 10000137, name: '瓦列里', icon: '', type: 'sword', rarity: 4, element: 'electro' },
    { id: 10000136, name: '米提亚', icon: '', type: 'catalyst', rarity: 5, element: 'electro' },
  ],
}
const tags = { 瓦列里: { body: '成男', region: '至冬' }, 米提亚: { body: '少年', region: '至冬' } }
const collections = { groups: [] }

// 1) 正常情况：快照 id 与目录 id 一致
const byId = characterCodex({ characters: [{ id: '10000137', name: '瓦列里', level: 80, rarity: 4 }] }, catalog, tags, collections)
check('id 一致时算已收集', byId.characters.find((c) => c.name === '瓦列里').owned === true, 'by id')

// 2) 兜底：快照用的是别名/别的 id，但名字对得上
const byName = characterCodex({ characters: [{ id: 'valeriy', name: '瓦列里', level: 80, rarity: 4 }] }, catalog, tags, collections)
check('id 不一致时按名字算已收集', byName.characters.find((c) => c.name === '瓦列里').owned === true, 'by name')
check('名字兜底不产生重复行', byName.characters.filter((c) => c.name === '瓦列里').length === 1, String(byName.characters.filter((c) => c.name === '瓦列里').length))

// 3) 未拥有仍然是未拥有
const none = characterCodex({ characters: [] }, catalog, tags, collections)
check('真的没有时保持未收集', none.characters.every((c) => c.owned === false), 'none owned')

if (fails.length) {
  console.error('FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log('codex ownership: 8 checks passed')
}
