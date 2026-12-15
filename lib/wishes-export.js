/**
 * 祈愿记录导出：CSV（给表格）与 JSON（带 UID、导出时间与原始字段）。
 */

const HEADERS = ['时间', '池子', '名称', '类型', '星级', '记录 ID']

const POOL_LABEL = {
  '301': '角色活动',
  '302': '武器活动',
  '200': '常驻',
  '100': '新手',
  '500': '集录·溯光',
  '400': '角色活动（旧）',
}

/** RFC 4180 风格：含逗号/引号/换行时加引号并转义。 */
const cell = (value) => {
  const text = String(value == null ? '' : value)
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
}

export function wishesToCsv(items) {
  const rows = [HEADERS.map(cell).join(',')]
  for (const item of items || []) {
    rows.push(
      [
        item.time || '',
        POOL_LABEL[String(item.gacha_type)] || String(item.gacha_type || ''),
        item.name || '',
        item.item_type || '',
        item.rank_type || '',
        item.id || '',
      ]
        .map(cell)
        .join(','),
    )
  }
  return rows.join('\r\n') + '\r\n'
}

export function wishesToJson(records) {
  const items = (records && records.items) || []
  return {
    info: {
      uid: String((records && records.uid) || ''),
      lang: 'zh-cn',
      export_time: new Date().toISOString(),
      source: 'dsh-genshin-account',
      count: items.length,
      updated_at: (records && records.updatedAt) || 0,
    },
    list: items.map((item) => ({
      uid: String((records && records.uid) || ''),
      gacha_type: String(item.gacha_type || ''),
      item_id: '',
      count: '1',
      time: String(item.time || ''),
      name: String(item.name || ''),
      lang: String(item.lang || 'zh-cn'),
      item_type: String(item.item_type || ''),
      rank_type: String(item.rank_type || ''),
      id: String(item.id || ''),
    })),
  }
}
