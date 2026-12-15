/**
 * 退出登录的文件选择：删对、不删错、不误删别的 UID。
 *   node test/smoke-logout.mjs
 */
import { selectAccountFiles } from '../lib/storage-clean.js'

const fails = []
const check = (name, condition, detail) => {
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

const names = [
  'snapshot-miyoushe.json',
  'snapshot-good.json',
  'calc-188337967.json',
  'showcase-188337967.json',
  'levels-188337967.json',
  'character-catalog-188337967.json',
  'weapon-catalog-188337967.json',
  'gacha-188337967.json',
  'calc-123456789.json',
  'device-fp.json',
  'device-id.txt',
  'snapshot-miyoushe.json.bak',
  'snapshot-miyoushe-188337967.json',
]

const mine = selectAccountFiles(names, '188337967').sort()
check('包含账号快照', mine.includes('snapshot-miyoushe.json'), mine.join(','))
check('包含所有按 UID 的缓存', ['calc-', 'showcase-', 'levels-', 'character-catalog-', 'weapon-catalog-', 'gacha-'].every((prefix) => mine.includes(prefix + '188337967.json')), mine.join(','))
check('不删别的 UID', !mine.includes('calc-123456789.json'), mine.join(','))
check('不删设备标识', !mine.includes('device-fp.json') && !mine.includes('device-id.txt'), mine.join(','))
check('不删备份文件', !mine.includes('snapshot-miyoushe.json.bak'), mine.join(','))
check('刚好 9 个（含按 UID 的快照）', mine.length === 9, String(mine.length))
check('按 UID 的快照也在清理范围', mine.includes('snapshot-miyoushe-188337967.json'), mine.join(','))

const noUid = selectAccountFiles(names, '')
check('没有 UID 时只删快照', noUid.length === 3 && noUid.every((name) => name.startsWith('snapshot-')), noUid.join(','))

const weird = selectAccountFiles(['calc-188337967.json'], '../../etc/passwd')
check('异常 UID 不会误删', weird.length === 0, weird.join(','))

if (fails.length) {
  console.error('FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log('logout cleanup: 9 checks passed')
}
