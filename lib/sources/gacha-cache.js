/**
 * 从游戏自己的 webview 缓存里读出祈愿链接。
 *
 * 游戏打开「祈愿 → 历史记录」时，会用一段带 authkey 的地址去拉 getGachaLog。
 * 这个地址会落进游戏的 Chromium 缓存（YuanShen_Data/webCaches/<版本>/Cache/Cache_Data/data_*），
 * 所以不需要第三方站点：本地读缓存 → 直接请求官方接口。
 *
 * 只有在本机打开过祈愿历史、且缓存里还留着那条记录时才有效。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 缓存里可能出现的祈愿接口主机。 */
const GACHA_HOSTS = new Set(['public-operation-hk4e.mihoyo.com', 'public-operation-hk4e-sdk.mihoyo.com'])
const MAX_CACHE_BYTES = 64 * 1024 * 1024
const FILE_PATTERN = /^(data_[0-9a-f]+|index)$/i

/**
 * 这个 URL 是不是祈愿历史接口。
 * @param {string} value
 */
export function isGachaUrl(value) {
  try {
    const url = new URL(value)
    return GACHA_HOSTS.has(url.hostname) && url.pathname.includes('getGachaLog')
  } catch {
    return false
  }
}

/**
 * 从一段二进制/文本缓存里抽出所有祈愿链接（去重，保留原始 query，避免 authkey 编码被破坏）。
 * @param {string} text
 * @returns {string[]}
 */
export function extractGachaUrls(text) {
  if (!text) return []
  const found = []
  const seen = new Set()
  const re = /https:\/\/public-operation-hk4e(?:-sdk)?\.mihoyo\.com\/gacha_info\/api\/getGachaLog\?[^\s"'<>\\\x00-\x1f]+/g
  for (const match of text.matchAll(re)) {
    let raw = match[0]
    // 缓存是二进制，URL 末尾可能粘上别的字节；截到最后一个合法参数为止
    const cut = raw.search(/[^\w\-.:/?#[\]@!$&'()*+,;=%]/)
    if (cut > 0) raw = raw.slice(0, cut)
    if (!isGachaUrl(raw) || seen.has(raw)) continue
    seen.add(raw)
    found.push(raw)
  }
  return found
}

/** 从链接里取游戏写入的时间戳（秒），用于判断新旧。 */
export function urlTimestamp(value) {
  try {
    const stamp = Number(new URL(value).searchParams.get('timestamp'))
    return Number.isFinite(stamp) ? stamp : 0
  } catch {
    return 0
  }
}

/**
 * 可能放着 webCaches 的目录。
 * 先把常见安装位置试一遍，再按盘符找 launcher 的游戏目录。
 */
export function candidateGameDirs() {
  const dirs = []
  const push = (dir) => {
    if (dir && !dirs.includes(dir)) dirs.push(dir)
  }
  const local = process.env.LOCALAPPDATA || ''
  // 老版本客户端
  if (local) push(join(local, 'YuanShen'))
  const drives = ['C', 'D', 'E', 'F', 'G']
  for (const drive of drives) {
    const root = drive + ':\\'
    if (!existsSync(root)) continue
    // 官方启动器
    push(join(root, 'miHoYo Launcher', 'games', 'Genshin Impact Game', 'YuanShen_Data', 'webCaches'))
    push(join(root, 'Program Files', 'miHoYo Launcher', 'games', 'Genshin Impact Game', 'YuanShen_Data', 'webCaches'))
    push(join(root, 'Genshin Impact Game', 'YuanShen_Data', 'webCaches'))
    push(join(root, 'Genshin Impact', 'Genshin Impact Game', 'YuanShen_Data', 'webCaches'))
    push(join(root, 'Games', 'Genshin Impact Game', 'YuanShen_Data', 'webCaches'))
  }
  return dirs.filter((dir) => existsSync(dir))
}

/**
 * 把用户填的安装目录换算成 webCaches 目录。
 * 允许填游戏根目录、YuanShen_Data，或者直接填 webCaches。
 */
export function rootsFromGameDir(value) {
  const dir = String(value || '').trim()
  if (!dir) return []
  const path = dir.replace(/[\\/]+$/, '')
  const candidates = /webCaches$/i.test(path)
    ? [path]
    : /YuanShen_Data$/i.test(path)
      ? [join(path, 'webCaches')]
      : [join(path, 'YuanShen_Data', 'webCaches'), join(path, 'Genshin Impact Game', 'YuanShen_Data', 'webCaches')]
  return candidates.filter((candidate) => existsSync(candidate))
}

/** 列出所有 cache 目录（每个客户端版本一个）。 */
export function cacheDataDirs(roots = candidateGameDirs()) {
  const out = []
  for (const root of roots) {
    let versions = []
    try {
      versions = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    } catch {
      continue
    }
    for (const entry of versions) {
      const dir = join(root, entry.name, 'Cache', 'Cache_Data')
      if (existsSync(dir)) out.push(dir)
    }
  }
  return out
}

/**
 * 读一个缓存文件里的所有祈愿链接。
 *
 * 游戏运行时会把 data_* 独占打开（连共享读都拿不到），这时必须把"读不到"
 * 和"没有链接"区分开——否则会静默退回几个月前的旧缓存，报一个看不懂的 -101。
 */
function readCacheFile(file) {
  try {
    const size = statSync(file).size
    if (!size || size > MAX_CACHE_BYTES) return { urls: [], locked: false }
    return { urls: extractGachaUrls(readFileSync(file, 'latin1')), locked: false }
  } catch (error) {
    const code = error && error.code
    const locked = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
    return { urls: [], locked }
  }
}

/** 版本目录名按数字排序（2.57.0.0 > 2.55.0.0）。 */
function versionRank(dir) {
  const match = /(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(dir)
  if (!match) return 0
  return Number(match[1]) * 1e9 + Number(match[2]) * 1e6 + Number(match[3]) * 1e3 + Number(match[4])
}

/**
 * 在本地缓存里找最新的一条祈愿链接。
 * @param {{ dirs?: string[], now?: number }} [options]
 * @returns {{ url: string, file: string, cacheDir: string, mtime: number, savedAt: number, ageMs: number } | null}
 */
export function readCachedAuth({ dirs, now = Date.now(), maxFiles = 16 } = {}) {
  const cacheDirs = dirs || cacheDataDirs()
  // 跨所有版本目录按修改时间倒序：最新的会话一定在最前面
  const files = []
  for (const dir of cacheDirs) {
    let names = []
    try {
      names = readdirSync(dir).filter((name) => FILE_PATTERN.test(name))
    } catch {
      continue
    }
    for (const name of names) {
      const file = join(dir, name)
      try {
        const info = statSync(file)
        files.push({ file, cacheDir: dir, mtime: info.mtimeMs, size: info.size })
      } catch {
        /* 正在被游戏占用时可能读不到 */
      }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime)

  const newestDir = [...cacheDirs].sort((a, b) => versionRank(b) - versionRank(a))[0] || ''
  let best = null
  let read = 0
  let lockedFiles = 0
  let newestDirLocked = 0
  let newestDirReadable = 0
  for (const entry of files) {
    if (read >= maxFiles) break
    // 比当前最好结果更旧的文件，不可能再更"新"
    if (best && entry.mtime < best.savedAt) break
    if (!entry.size) continue
    read += 1
    const { urls, locked } = readCacheFile(entry.file)
    const isNewest = entry.cacheDir === newestDir
    if (locked) {
      lockedFiles += 1
      if (isNewest) newestDirLocked += 1
      continue
    }
    if (isNewest) newestDirReadable += 1
    for (const url of urls) {
      const stamp = urlTimestamp(url)
      const savedAt = stamp ? stamp * 1000 : entry.mtime
      if (!best || savedAt > best.savedAt) {
        best = { url, file: entry.file, cacheDir: entry.cacheDir, mtime: entry.mtime, savedAt, ageMs: Math.max(0, now - savedAt) }
      }
    }
  }
  const locked = lockedFiles > 0 && newestDirReadable === 0
  if (best) return { ...best, locked, lockedFiles, newestDirBlocked: newestDirLocked > 0 && newestDirReadable === 0, newestDir }
  return locked ? { url: '', locked: true, lockedFiles, newestDirBlocked: true, newestDir, savedAt: 0, ageMs: Infinity } : null
}

/** 把链接里的敏感字段遮掉，用于日志/界面显示。 */
export function maskGachaUrl(value) {
  return String(value || '').replace(/authkey=[^&]*/gi, 'authkey=<已隐藏>')
}

/**
 * 清掉游戏 webview 的祈愿缓存。
 *
 * 少数情况下游戏会复用一条早就过期的祈愿链接（缓存文件的写入时间是新的，
 * 但链接里的 timestamp 是几周前的），此时只能让游戏重新拉一次页面：
 * 退出游戏 → 清缓存 → 重新打开「祈愿 → 历史记录」。
 *
 * @param {string[]} [dirs] cacheData 目录
 * @returns {Promise<{ removed: number, locked: boolean, dirs: string[] }>}
 */
export async function clearCacheData(dirs) {
  const { readdir, unlink } = await import('node:fs/promises')
  const cacheDirs = dirs || cacheDataDirs()
  let removed = 0
  let locked = false
  const touched = []
  for (const dir of cacheDirs) {
    let names = []
    try {
      names = (await readdir(dir)).filter((name) => /^(data_[0-9a-f]+|index|f_[0-9a-f]+)$/i.test(name))
    } catch {
      continue
    }
    for (const name of names) {
      try {
        await unlink(join(dir, name))
        removed += 1
      } catch (error) {
        const code = error && error.code
        if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') locked = true
      }
    }
    touched.push(dir)
  }
  return { removed, locked, dirs: touched }
}
