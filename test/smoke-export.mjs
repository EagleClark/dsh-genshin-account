/**
 * 祈愿记录导出格式：CSV 转义与 JSON 字段。
 *   node test/smoke-export.mjs
 */
import { wishesToCsv, wishesToJson } from '../lib/wishes-export.js'

const fails = []
let total = 0
const check = (name, condition, detail) => {
  total += 1
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

const items = [
  { id: '1001', gacha_type: '301', time: '2026-01-01 10:00:00', name: '胡桃', item_type: '角色', rank_type: '5', lang: 'zh-cn' },
  { id: '1002', gacha_type: '302', time: '2026-01-02 10:00:00', name: '护,摩"之"杖', item_type: '武器', rank_type: '5', lang: 'zh-cn' },
  { id: '1003', gacha_type: '200', time: '2026-01-03 10:00:00', name: '以理服人', item_type: '武器', rank_type: '3', lang: 'zh-cn' },
]
const records = { uid: '100000001', updatedAt: 123456, items }

const csv = wishesToCsv(items)
const lines = csv.split('\r\n')
check('CSV 表头', lines[0] === '时间,池子,名称,类型,星级,记录 ID', lines[0])
check('CSV 行数', lines.filter(Boolean).length === 4, String(lines.length))
check('CSV 含逗号/引号字段被转义', csv.includes('"护,摩""之""杖"'), csv.split('\r\n')[2])
check('CSV 池子中文名', csv.includes('角色活动') && csv.includes('武器活动') && csv.includes('常驻'), '池子缺失')
const empty = wishesToCsv([])
check('空列表只有表头', empty === '时间,池子,名称,类型,星级,记录 ID\r\n', JSON.stringify(empty))

const json = wishesToJson(records)
check('JSON 带 UID 与数量', json.info.uid === '100000001' && json.info.count === 3, JSON.stringify(json.info))
check('JSON 列表字段齐全', json.list.length === 3 && json.list[0].name === '胡桃' && json.list[0].count === '1' && json.list[0].gacha_type === '301')
check('JSON 保留原始顺序', json.list[2].name === '以理服人' && json.list[1].rank_type === '5')
check('JSON 导出时间可解析', !Number.isNaN(Date.parse(json.info.export_time)), json.info.export_time)

if (fails.length) {
  console.error('FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log('wishes export: ' + total + ' checks passed')
}
