/**
 * 模型回复的 JSON 解析：带说明文字、代码块、尾随逗号、tool 风格字段都要能认。
 *   node test/smoke-ai-json.mjs
 */
import { parseAiPlanReply, extractJsonObjects } from '../lib/ai-json.js'

const fails = []
const check = (name, condition, detail) => {
  if (!condition) fails.push(name + (detail ? ' :: ' + detail : ''))
}

const evaluate = parseAiPlanReply('{"action":"evaluate","plan":{"fates":240,"steps":[{"pool":"character","copies":1}]}}')
check('纯 JSON', evaluate && evaluate.action === 'evaluate' && evaluate.plan.fates === 240, JSON.stringify(evaluate))

const fenced = parseAiPlanReply('我先试一下：\n```json\n{"action":"evaluate","plan":{"fates":200,"steps":[]}}\n```\n以上。')
check('代码块 + 前后说明', fenced && fenced.action === 'evaluate' && fenced.plan.fates === 200, JSON.stringify(fenced))

const noAction = parseAiPlanReply('{"plan":{"fates":120,"steps":[]}}')
check('缺 action 但给了 plan', noAction && noAction.action === 'evaluate' && noAction.plan.fates === 120, JSON.stringify(noAction))

const toolStyle = parseAiPlanReply('{"tool":"evaluate_plan","arguments":{"fates":100,"steps":[]}}')
check('tool 风格字段', toolStyle && toolStyle.action === 'evaluate' && toolStyle.plan.fates === 100, JSON.stringify(toolStyle))

const trailing = parseAiPlanReply('{"action":"final","plan":{"fates":240,"steps":[]},"comment":"稳","risk":"无",}')
check('尾随逗号', trailing && trailing.action === 'final' && trailing.comment === '稳', JSON.stringify(trailing))

const finalOnly = parseAiPlanReply('{"action":"final","plan":{"fates":300,"steps":[]},"comment":"可以抽","risk":"武器可能没"}')
check('final 带点评', finalOnly && finalOnly.action === 'final' && finalOnly.comment === '可以抽' && finalOnly.risk === '武器可能没')

check('纯文字返回 null', parseAiPlanReply('抱歉，我不能这么做。') === null)
check('空字符串返回 null', parseAiPlanReply('') === null)
check('多对象取第一个', (() => {
  const objects = extractJsonObjects('{"a":1} 和 {"b":2}')
  return objects.length === 2 && objects[0] === '{"a":1}'
})())

if (fails.length) {
  console.error('FAILED:\n - ' + fails.join('\n - '))
  process.exitCode = 1
} else {
  console.log('ai json: 9 checks passed')
}
