import { execFile, spawn } from 'node:child_process'
import { promisify, stripVTControlCharacters } from 'node:util'
import { cliCommand } from './cliCommand'
import { createInterface } from 'node:readline'
import { AI, validModel, validEffort, effortLabel } from './providers'

export type ModelOption = {
  model: string
  label: string
  description?: string
  efforts?: string[]
  isDefault?: boolean
}

function readEfforts(claude: boolean, item: any) {
  if (claude && item.supportsEffort === false) return []
  const raw: unknown = claude ? item.supportedEffortLevels : item.supportedReasoningEfforts
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.map((x) => (typeof x === 'string' ? x : x?.reasoningEffort)).filter(validEffort))]
}

export function effortChoices(option: ModelOption, current?: string) {
  const levels = option.efforts ?? []
  const values: (string | undefined)[] = [undefined, ...levels]
  if (current && levels.includes(current)) {
    values.splice(values.indexOf(current), 1)
    values.unshift(current)
  }
  return values.map((effort) => {
    const label = effort ? effortLabel(effort) : '跟随 CLI 默认设置'
    return {
      effort,
      label,
      description: [effort !== label ? effort : undefined, effort === current ? '当前选择' : undefined]
        .filter(Boolean)
        .join(' · '),
    }
  })
}

// CodeBuddy advertises model IDs in --help. Read only the matching option,
// including wrapped lines, so image models and other flags cannot become IDs.
async function codeBuddyModels(
  executable: string,
  root: string,
  signal: AbortSignal,
): Promise<ModelOption[]> {
  const { command, prefix } = cliCommand('codebuddy', executable)
  let help: string
  try {
    const { stdout } = await promisify(execFile)(command, [...prefix, '--help'], {
      cwd: root,
      signal,
      windowsHide: true,
      encoding: 'utf8',
    })
    help = stripVTControlCharacters(stdout)
  } catch {
    signal.throwIfAborted()
    throw Error('无法读取 CodeBuddy CLI 帮助，请检查 reviewhub.codebuddy 路径和 CLI 版本。')
  }
  const options = help.split(/\r?\n(?=\s*-(?:\w,\s*)?-)/)
  function values(flag: string) {
    const option = options.find((line) => line.trimStart().startsWith('--' + flag + ' '))
    const list = option?.match(
      /(?:currently supported|choices|支持的模型|当前支持)[：:]\s*\(?([^)]*)\)/i,
    )?.[1]
    return [...new Set((list ?? '').split(/[,，]/).map((x) => x.trim().replace(/^["']|["']$/g, '')))]
  }
  const efforts = values('effort').filter(validEffort)
  return values('model')
    .filter((model) => model && validModel(model))
    .map((model) => ({ model, label: model, efforts }))
}

// Query the same CLI used by the runner without sending a user message.
export async function listModels(
  provider: AI['provider'],
  executable: string,
  root: string,
  signal: AbortSignal,
  version = '1',
) {
  signal.throwIfAborted()
  if (provider === 'codebuddy') return codeBuddyModels(executable, root, signal)
  const claude = provider === 'claude'
  const args = claude
    ? [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--tools',
        '',
      ]
    : ['app-server']
  const proc = spawn(executable, args, {
    cwd: root,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: claude ? { ...process.env, CLAUDE_CODE_SAFE_MODE: '1' } : process.env,
  })
  const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  const models = new Map<string, ModelOption>()
  const requestId = 'reviewhub-models'
  const cursors = new Set<string>()
  let id = 1
  const send = (value: unknown) => proc.stdin.write(JSON.stringify(value) + '\n')
  function page(cursor?: string) {
    send({ id: ++id, method: 'model/list', params: { limit: 100, includeHidden: false, cursor } })
  }
  const failed = '无法读取模型列表，请检查仓库所在机器的 CLI 版本与登录状态。'
  try {
    return await new Promise<ModelOption[]>((resolve, reject) => {
      const fail = (message = failed) => reject(new Error(message))
      const stop = () => fail('读取模型列表超时，请重试。')
      signal.addEventListener('abort', stop, { once: true })
      proc.once('close', () => {
        signal.removeEventListener('abort', stop)
        fail()
      })
      proc.once('error', () => fail('无法启动 CLI，请检查仓库所在机器的 reviewhub.' + provider + ' 设置。'))
      proc.stdin.on('error', () => fail())
      lines.on('line', (line) => {
        let event
        try {
          event = JSON.parse(line)
        } catch {
          return
        }
        if (!event) return
        let data
        if (claude) {
          if (event.type !== 'control_response' || event.response?.request_id !== requestId) return
          data = event.response.subtype === 'success' ? event.response.response?.models : undefined
        } else {
          if (event.id !== id) return
          if (!event.result || event.error) return fail()
          if (id === 1) {
            send({ method: 'initialized' })
            page()
            return
          }
          data = event.result.data
        }
        if (!Array.isArray(data)) return fail()
        for (const item of data) {
          if (!item || item.hidden) continue
          const isAlias = claude && item.value === 'default'
          const model = isAlias ? '' : claude ? item.value : (item.model ?? item.id)
          if ((!isAlias && !model) || !validModel(model) || models.has(model)) continue
          const label =
            typeof item.displayName === 'string'
              ? item.displayName
                  .trim()
                  .replace(/[\r\n]/g, ' ')
                  .slice(0, 160)
              : ''
          models.set(model, {
            model,
            label: label || model,
            efforts: readEfforts(claude, item),
            isDefault: isAlias || (!claude && item.isDefault === true),
            description: label && label !== model ? model : undefined,
          })
        }
        const next = !claude && event.result.nextCursor
        if (next) {
          if (typeof next !== 'string' || cursors.has(next) || cursors.size >= 50) return fail()
          cursors.add(next)
          page(next)
          return
        }
        resolve([...models.values()])
      })
      send(
        claude
          ? { type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } }
          : {
              id,
              method: 'initialize',
              params: { clientInfo: { name: 'reviewhub', title: 'ReviewHub', version } },
            },
      )
    })
  } finally {
    lines.close()
    proc.stdin.end()
    if (proc.exitCode === null && proc.pid) {
      proc.kill()
      const timer = setTimeout(() => {
        if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL')
      }, 1000)
      timer.unref()
      proc.once('close', () => clearTimeout(timer))
    }
  }
}

export function choices(models: ModelOption[], current?: string) {
  const result: ModelOption[] = [
    { model: '', label: '使用 CLI 默认模型', efforts: models.find((x) => x.isDefault)?.efforts },
    ...models.filter((x) => x.model),
  ]
  if (current && !models.some((x) => x.model === current)) {
    result.push({ model: current, label: current, description: '原有设置，未在本次列表中找到' })
  }
  return result.map((item) =>
    item.model !== current
      ? item
      : { ...item, description: ['当前选择', item.description].filter(Boolean).join(' · ') },
  )
}
