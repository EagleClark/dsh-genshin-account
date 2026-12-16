/**
 * 字典覆盖校验：词条表（标签/配队/评分权重）里出现的角色，必须已收录进
 * data/characters.json，防止新版本角色被漏掉（例如曾漏掉米提亚、瓦列里）。
 *   node test/smoke-dictionary.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const load = (name) => JSON.parse(readFileSync(join(root, 'data', name), 'utf8'))
const fails = []
let total = 0
const check = (name, condition, detail) => {
  total += 1
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

const characters = load('characters.json')
const tags = load('character-tags.json')
const collections = load('character-collections.json')
const weights = load('character-weights.json')
const names = new Set(Object.values(characters).map((c) => c.name))

// 旅行者各元素形态、以及标签表里的占位项不要求进字典
const exempt = (name) => name === '奇偶' || name.startsWith('旅行者')

check('字典至少 120 个角色', names.size >= 120, String(names.size))
const missingTags = Object.keys(tags).filter((name) => !exempt(name) && !names.has(name))
check('标签表角色全部在字典里', missingTags.length === 0, missingTags.join(', '))
const collectionNames = (collections.groups || []).flatMap((group) => group.names || [])
const missingCollections = collectionNames.filter((name) => !names.has(name))
check('配队分组角色全部在字典里', missingCollections.length === 0, missingCollections.join(', '))
const missingWeights = Object.keys(weights).filter((name) => !exempt(name) && !names.has(name))
check('评分权重角色全部在字典里', missingWeights.length === 0, missingWeights.join(', '))
check('每个角色都有名字/元素/武器/星级', Object.values(characters).every((c) => c.name && c.element && c.weapon && c.rarity), '字段缺失')
check('字典没有重复名字', names.size === Object.keys(characters).length, `${names.size} vs ${Object.keys(characters).length}`)

const dictSource = readFileSync(join(root, 'lib', 'dict.js'), 'utf8')
check('weapon-details.json 按需加载', !/const weaponDetails = load/.test(dictSource) && dictSource.includes('let weaponDetails = null') && dictSource.includes('if (!weaponDetails) weaponDetails = load'), 'weapon details still eager')

// 7.3 适配与数据完整性
const weapons = load('weapons.json')
const weaponDetails = load('weapon-details.json')
const skillOrders = load('skill-orders.json')
const aliases = load('aliases.json')
check('7.3 角色已收录', characters['10000147'] && characters['10000147'].name === '达妮卡' && characters['10000147'].element === 'electro' && characters['10000147'].weapon === 'claymore' && characters['10000149'] && characters['10000149'].name === '安娜丝塔夏' && characters['10000149'].element === 'cryo' && characters['10000149'].weapon === 'bow', JSON.stringify([characters['10000147'], characters['10000149']]))
check('7.3 武器已收录', ['12438', '12517', '14525', '15517'].every((id) => weapons[id] && weapons[id].name), JSON.stringify(['12438', '12517', '14525', '15517'].map((id) => weapons[id] && weapons[id].name)))
check('每把武器都有详情', Object.keys(weapons).every((id) => weaponDetails[id]), Object.keys(weapons).filter((id) => !weaponDetails[id]).join(', '))
check('每个角色都有标签与权重', names.size > 0 && [...names].every((name) => tags[name] && weights[name]), [...names].filter((name) => !tags[name] || !weights[name]).join(', '))
check('7.3 角色有技能顺序', Boolean(skillOrders['10000147']) && Boolean(skillOrders['10000149']), JSON.stringify([skillOrders['10000147'], skillOrders['10000149']]))
check('7.3 角色与武器有英文别名', Boolean(aliases.characters.anastasya) && Boolean(aliases.characters.danica) && Boolean(aliases.weapons.silverdawn) && Boolean(aliases.weapons.torrentsofspring) && Boolean(aliases.weapons.blazinglionfang) && Boolean(aliases.weapons.starsealededict))

if (fails.length) {
  console.error('FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log('dictionary: ' + total + ' checks passed')
}
