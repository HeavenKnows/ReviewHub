import { readFileSync } from 'node:fs'
export type AI = { provider: 'codex' | 'claude'; model: string; effort?: string }
export const defaultAI: AI = { provider: 'codex', model: '' }
export function validModel(model: unknown): model is string {
  return typeof model === 'string' && (!model || /^[a-zA-Z0-9][\w./:@+-]{0,149}(?:\[1m\])?$/.test(model))
}
// The CLI advertises the available levels. Keep new identifiers usable without accepting flags or TOML.
export function validEffort(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)
}
const effortNames = new Map(
  Object.entries({
    none: '关闭',
    minimal: '最低',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最大',
    ultra: '超高',
    persistent: '持续',
  }),
)
export function effortLabel(level: string) {
  return effortNames.get(level) ?? level
}
export function modelArgs({ provider, model, effort }: AI) {
  if (!validModel(model)) throw Error('模型名称无效。')
  const args = model ? ['--model', model] : []
  if (effort !== undefined) {
    if (!validEffort(effort)) throw Error('思考强度无效。')
    if (provider === 'claude') args.push('--effort', effort)
    else args.push('-c', 'model_reasoning_effort=' + JSON.stringify(effort))
  }
  return args
}
export function claudeArgs(ai: AI, access: 'fix' | 'ask' | 'isolated', schema?: string) {
  const tools = access === 'fix' ? 'Read,Edit,Write,Glob,Grep' : access === 'ask' ? 'Read,Glob,Grep' : ''
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--tools',
    tools,
    '--disallowedTools',
    'mcp__*',
    '--permission-mode',
    access === 'fix' ? 'acceptEdits' : 'dontAsk',
    ...modelArgs(ai),
    ...(schema ? ['--json-schema', readFileSync(schema, 'utf8')] : []),
  ]
}
export function displayModel({ model, effort }: { model?: string; effort?: string }) {
  return (model || '默认模型') + ' · ' + (effort ? '思考强度 ' + effortLabel(effort) : '默认强度')
}
export function displayAI(ai: AI) {
  return (ai.provider === 'claude' ? 'Claude Code' : 'Codex CLI') + ' · ' + displayModel(ai)
}
