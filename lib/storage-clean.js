/**
 * 「退出登录」要删哪些本地文件。
 *
 * 快照是账号级的（snapshot-miyoushe.json），其余缓存按 UID 命名。
 * 单独抽出来是为了能直接测：删错文件比不删更伤人。
 */

/** 与 UID 无关、属于这份账号数据的文件。 */
const GLOBAL_FILES = [/^snapshot-.*\.json$/]

/** 按 UID 命名的缓存前缀（不含 .json 后缀）。 */
const PER_UID_PREFIXES = ['calc-', 'showcase-', 'levels-', 'character-catalog-', 'weapon-catalog-', 'gacha-']

/**
 * @param {string[]} names 目录里的文件名
 * @param {string} uid 当前账号 UID（空则只删全局快照）
 * @returns {string[]} 需要删除的文件名
 */
export function selectAccountFiles(names, uid) {
  const safeUid = String(uid || '').replace(/[^0-9a-zA-Z_-]/g, '')
  const perUid = safeUid ? new Set(PER_UID_PREFIXES.map((prefix) => prefix + safeUid + '.json')) : new Set()
  return (Array.isArray(names) ? names : []).filter(
    (name) => GLOBAL_FILES.some((pattern) => pattern.test(name)) || perUid.has(name),
  )
}
