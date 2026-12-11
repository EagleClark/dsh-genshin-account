/**
 * 模型回复 → JSON 对象。
 *
 * 模型经常在 JSON 前后加解释、包 ````json``` 代码块，或者写尾随逗号。
 * 这里尽力把可用的对象挖出来，并统一成 { action, plan, comment, risk }。
 */

/** 从任意文本里挖出所有平衡的 {...} 片段。 */
export function extractJsonObjects(text) {
  const out = []
  const source = String(text || '')
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] !== '{') continue
    let depth = 0
    let inString = null
    let escaped = false
    for (let j = i; j < source.length; j += 1) {
      const ch = source[j]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === inString) inString = null
        continue
      }
      if (ch === '"' || ch === "'") {
        inString = ch
        continue
      }
      if (ch === '{') depth += 1
      if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          out.push(source.slice(i, j + 1))
          i = j
          break
        }
      }
    }
  }
  return out
}

function tryParse(candidate) {
  try {
    const value = JSON.parse(candidate)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** 把各种写法归一成 { action, plan, comment, risk }，认不出来就返回 null。 */
export function normalizeAiPlanReply(value) {
  if (!value || typeof value !== 'object') return null
  const rawAction = String(value.action || value.tool || value.type || value.next || '').toLowerCase()
  const plan = value.plan || value.arguments || value.params || null
  let action = null
  if (rawAction.includes('evaluat') || rawAction.includes('try') || rawAction.includes('test')) action = 'evaluate'
  if (rawAction.includes('final') || rawAction.includes('answer') || rawAction.includes('recommend')) action = 'final'
  if (!action && plan) action = 'evaluate'
  if (!action) return null
  return {
    action,
    plan,
    comment: value.comment || value.why || '',
    risk: value.risk || '',
  }
}

/** 完整解析：代码块 → 原文 → 平衡片段 → 修尾随逗号，逐层尝试。 */
export function parseAiPlanReply(text) {
  const raw = String(text || '')
  const cleaned = raw.replace(/```json/gi, '```').trim()
  const candidates = []
  const fence = cleaned.match(/```([\s\S]*?)```/)
  if (fence) candidates.push(fence[1].trim())
  candidates.push(cleaned)
  candidates.push(...extractJsonObjects(cleaned))
  for (const candidate of candidates) {
    const parsed = tryParse(candidate)
    if (parsed) return normalizeAiPlanReply(parsed)
  }
  for (const candidate of candidates) {
    const parsed = tryParse(candidate.replace(/,\s*([}\]])/g, '$1'))
    if (parsed) return normalizeAiPlanReply(parsed)
  }
  return null
}
