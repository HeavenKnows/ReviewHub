import { readFileSync } from 'node:fs'
export type AI = { provider: 'codex' | 'claude'; model: string }
export const defaultAI: AI = { provider: 'codex', model: '' }
export function validModel(model: unknown): model is string {
  return typeof model === 'string' && (!model || /^[a-zA-Z0-9][\w./:@+-]{0,149}(?:\[1m\])?$/.test(model))
}
export function modelArgs(model: string) {
  if (!validModel(model)) throw Error('模型名称无效。')
  return model ? ['--model', model] : []
}
export function claudeArgs(model: string, access: 'fix' | 'ask' | 'isolated', schema?: string) {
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
    ...modelArgs(model),
    ...(schema ? ['--json-schema', readFileSync(schema, 'utf8')] : []),
  ]
}
export function displayAI(ai: AI) {
  return (ai.provider === 'claude' ? 'Claude Code' : 'Codex CLI') + ' · ' + (ai.model || '默认模型')
}
