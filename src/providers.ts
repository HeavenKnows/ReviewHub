import { readFileSync } from 'node:fs'
export const providerNames = { codex: 'Codex CLI', claude: 'Claude Code', codebuddy: 'CodeBuddy CLI' }
export type AI = {
  skipBuild?: boolean
  provider: keyof typeof providerNames
  model: string
  effort?: string
  skills?: string
}
export function isProvider(value: unknown): value is AI['provider'] {
  return typeof value === 'string' && Object.hasOwn(providerNames, value)
}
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
    if (provider === 'codex') args.push('-c', 'model_reasoning_effort=' + JSON.stringify(effort))
    else args.push('--effort', effort)
  }
  return args
}
export function streamArgs(ai: AI, access: 'fix' | 'ask' | 'isolated' | 'inspect', schema?: string) {
  const tools =
    access === 'fix'
      ? 'Read,Edit,Write,Glob,Grep,Bash' + (ai.skills ? ',Skill' : '')
      : access === 'ask'
        ? 'Read,Glob,Grep'
        : ''
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    ...(ai.provider === 'codebuddy' ? ['--strict-mcp-config'] : []),
    ...(access === 'inspect' ? [] : ['--tools', tools]),
    '--disallowedTools',
    'mcp__*',
    '--permission-mode',
    access === 'inspect' ? 'default' : access === 'fix' ? 'acceptEdits' : 'dontAsk',
    ...modelArgs(ai),
    ...(schema ? ['--json-schema', readFileSync(schema, 'utf8')] : []),
  ]
}
// Accept a single JSON document, optionally wrapped in a Markdown fence or
// preceded by an explanation. Callers still validate the complete report.
export function resultDocument(text: string) {
  const value = text.trim()
  const blocks = [
    ...value.matchAll(/(?:^|\n)[ \t]*```(?:json)?\s*\n([\s\S]*?)\n[ \t]*```[ \t]*(?=\r?\n|$)/gi),
  ]
  if (blocks.length > 1) return
  const json = blocks[0]?.[1] ?? value.slice(value.indexOf('{'))
  if (!json.trimStart().startsWith('{')) return
  try {
    return JSON.parse(json)
  } catch {
    return undefined
  }
}
export function reportMessage(text: string) {
  return /StructuredOutput|["']schemaVersion["']\s*:\s*1[\s\S]*["']taskId["']|["']taskId["']\s*:[\s\S]*["']comments["']/i.test(
    text,
  )
}
export function structuredResult(event: any) {
  if (event?.type !== 'result' || event.is_error || (event.subtype && event.subtype !== 'success')) return
  const result = event.structured_output ?? event.result
  return typeof result === 'string' ? resultDocument(result) : result
}
export function displayModel({ model, effort }: { model?: string; effort?: string }) {
  return (model || '默认模型') + ' · ' + (effort ? '思考强度 ' + effortLabel(effort) : '默认强度')
}
export function displayAI(ai: AI) {
  return providerNames[ai.provider] + ' · ' + displayModel(ai)
}
