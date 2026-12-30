import { interactiveOps } from './interactiveOps'
import { CodexSession } from './codexSession'
import { Tasks } from './tasks'
import { execute, Request } from './service'
import { createInterface } from 'node:readline/promises'
import { readFileSync } from 'node:fs'
import { check, hash } from './model'
import { safePath } from './git'
import { isProvider } from './providers'
const argv = process.argv.slice(2)
const [group, action, id] = argv
function flag(name: string) {
  const i = argv.indexOf('--' + name)
  return i < 0 ? undefined : argv[i + 1]
}
const repo = flag('repo'),
  review = flag('review'),
  body = flag('body'),
  format = flag('format')
const send = (value: unknown) => console.log(JSON.stringify(value))
const err = (e: any) =>
  e.code === 'ENOENT' ? 'Executable or file missing: ' + (e.path || '') : String(e.message).slice(0, 1200)
const tools: Record<string, [string, string[]]> = {
  list_reviews: ['list', []],
  list_comments: ['comments', ['id']],
  get_comment: ['comment.get', ['id']],
  get_task: ['task.get', ['id']],
  get_review_status: ['state', ['id']],
  claim_task: ['task.claim', ['id', 'agent']],
  reply_comment: ['comment.reply', ['id', 'body']],
  submit_fix: ['task.report', ['id', 'result']],
}
async function serve(core: Tasks, mcp: boolean) {
  check(repo, 'Explicit --repo required')
  core.list(repo)
  const rl = createInterface({ input: process.stdin, terminal: false })
  for await (const line of rl) {
    let msg: any
    try {
      msg = JSON.parse(line)
      if (!mcp) {
        check(msg.schemaVersion === 1, 'Unsupported version')
        check(
          ![
            'deleteReview',
            'exclusionOptions',
            'lineAuthors',
            'setExclusions',
            'project',
            'worktrees',
            'history',
            'history.refs',
            'branches',
            'branchStart',
            'createBranch',
            'adjustBranch',
            'comment.source',
            'task.source',
            'task.context',
            'unreviewed',
            'resetReview',
            'ai.inspect',
            'ai.plan',
            'ai.import',
            'comment.accept',
            'comment.delete',
          ].includes(msg.op),
          'IDE only',
        )
        check(
          !msg.human && !['comment.resolve', 'comment.reopen', 'comment.edit', 'complete'].includes(msg.op),
          'Human actions require the IDE or interactive CLI',
        )
        check(
          (!isProvider(msg.mode) || msg.mode === 'codex') &&
            ((msg.op !== 'task.run' && msg.mode !== 'codex') ||
              (argv.includes('--allow-codex') &&
                (msg.op !== 'task.run' || core.task(msg.id).mode === 'codex'))),
          'Codex disabled for this server',
        )
        send({ schemaVersion: 1, requestId: msg.requestId, result: await execute(core, msg, repo) })
        continue
      }
      if (msg.id === undefined) continue
      let result
      if (msg.method === 'initialize')
        result = {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'reviewhub', version: '0.2.7' },
        }
      else if (msg.method === 'ping') result = {}
      else if (msg.method === 'tools/list')
        result = {
          tools: Object.entries(tools).map(([name, [op, required]]) => ({
            name,
            description: op + ' · id is the corresponding review, task or comment ID',
            inputSchema: {
              type: 'object',
              required,
              properties: Object.fromEntries(
                required.map((k) => [k, { type: k === 'result' ? 'object' : 'string' }]),
              ),
            },
          })),
        }
      else if (msg.method === 'tools/call') {
        const spec = tools[msg.params.name]
        check(Array.isArray(spec), 'Unknown tool')
        const [op, keys] = spec
        const q: Request = { op }
        for (const k of keys) q[k] = msg.params.arguments[k]
        result = { content: [{ type: 'text', text: JSON.stringify(await execute(core, q, repo)) }] }
      } else {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unknown method' } })
        continue
      }
      send({ jsonrpc: '2.0', id: msg.id, result })
    } catch (e) {
      send(
        mcp
          ? { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32602, message: err(e) } }
          : { schemaVersion: 1, requestId: msg?.requestId, error: err(e) },
      )
    }
  }
}
async function main() {
  if (!group || group === '--help') {
    console.log(
      'reviewhub reviews create|list|get|refresh|complete · comments list|add|get|reply|edit|resolve|reopen · tasks create|get|list|export|claim|heartbeat|report|cancel|run|diff · serve|mcp --repo PATH\nSee README for arguments.',
    )
    return
  }
  const core = new Tasks()
  if (group === 'serve' || group === 'mcp') return serve(core, group === 'mcp')
  if (group === 'review-worker') {
    check(repo, 'Explicit --repo required')
    for await (const line of createInterface({ input: process.stdin, terminal: false })) {
      const { id, request } = JSON.parse(line)
      try {
        check(interactiveOps.has(request.op), 'Invalid interactive operation')
        send({ id, result: await execute(core, request, repo) })
      } catch (e) {
        send({ id, error: err(e) })
      }
    }
    return
  }
  if (group === 'repair-worker') {
    check(repo, 'Explicit --repo required')
    const session = new CodexSession()
    try {
      // Keep repairs serial, but consume control messages while a turn is running.
      let tail = Promise.resolve()
      for await (const line of createInterface({ input: process.stdin, terminal: false })) {
        const { id, request } = JSON.parse(line)
        if (request?.op === 'steer') {
          const { taskId, text, commentId } = request
          if (typeof text !== 'string' || !(await session.steer(taskId, text, commentId))) {
            send({ id, error: '未确认 AI 收到补充，输入已保留。请核对修复结果。' })
            continue
          }
          try {
            core.tx(() =>
              core.event(core.task(taskId), (commentId ? 'input ' + commentId + ' ' : 'steer ') + text),
            )
          } catch {
            // The agent already accepted this input. Do not invite a duplicate send.
          }
          send({ id, result: true })
          continue
        }
        tail = tail.then(async () => {
          try {
            const task = core.task(id)
            if (task.state === 'cancelled') {
              send({ id, result: task })
              return
            }
            check(task.mode === 'codex', 'Expected a queued Codex task')
            const progress = (message: string, activity?: object) => send({ id, message, activity })
            const result = await execute(core, { op: 'task.run', id, progress }, repo, session)
            send({ id, result })
          } catch (e) {
            send({ id, error: err(e) })
          }
        })
      }
      await tail
    } finally {
      session.dispose()
    }
    return
  }
  if (group === 'rpc') {
    const request = JSON.parse(readFileSync(0, 'utf8'))
    if (request.op === 'task.run')
      request.progress = (message: string, activity?: object) =>
        process.stderr.write(JSON.stringify({ message, activity }) + '\n')
    send(await execute(core, request, repo))
    return
  }
  let q: Request = { op: '', id, body, format }
  if (group === 'reviews') {
    q.op = action === 'get' ? 'state' : action
    q.repo = repo
    check(['list', 'state', 'refresh', 'create', 'complete'].includes(q.op), 'Invalid review action')
    if (action === 'create') {
      q.repo = repo || '.'
      q.title = flag('title')
      q.scopes = JSON.parse(flag('scopes') || '[{"kind":"working"}]')
    }
    q.confirm = argv.includes('--confirm')
  } else if (group === 'comments') {
    if (action === 'list') q = { op: 'comments', id: review, status: flag('status') }
    else if (action === 'add') {
      const r = core.review(review!),
        path = flag('path')!
      const [startLine, startColumn, endLine, endColumn] = flag('range')!.split(',').map(Number)
      q = {
        op: 'add',
        id: review,
        path,
        body,
        severity: flag('severity'),
        range: { startLine, startColumn, endLine, endColumn },
        hash: flag('hash') || hash(readFileSync(safePath(core.sourceRoot(r), path))),
      }
    } else {
      q.op = 'comment.' + action
      if (['resolve', 'reopen', 'edit'].includes(action)) {
        check(process.stdin.isTTY, 'Human confirmation requires a terminal or IDE')
        const rl = createInterface({ input: process.stdin, output: process.stderr })
        try {
          q.human = (await rl.question(action + ' ' + id + '? Type yes: ')) === 'yes'
        } finally {
          rl.close()
        }
      }
    }
  } else if (group === 'tasks') {
    q.op = 'task.' + action
    q.agent = flag('agent')
    q.confirm = argv.includes('--stopped')
    if (action === 'create')
      q = {
        op: 'enqueue',
        id: review,
        ids: flag('comments')?.split(','),
        allow: flag('allow')?.split(','),
        mode: flag('mode'),
        ai:
          flag('model') || flag('effort')
            ? { provider: flag('mode'), model: flag('model') ?? '', effort: flag('effort') }
            : undefined,
        key: flag('key'),
      }
    if (action === 'report') q.result = JSON.parse(readFileSync(flag('input')!, 'utf8'))
    if (action === 'list') q = { op: 'tasks', id: review }
    if (action === 'diff') q = { op: 'compare', id: core.task(id).reviewId, taskId: id, path: flag('path') }
  }
  const result: any = await execute(core, q)
  if (q.op === 'enqueue' && isProvider(q.mode) && result.state === 'queued') {
    send({ taskId: result.id, state: 'queued' })
    send(await execute(core, { op: 'task.run', id: result.id }))
    return
  }
  if (typeof result === 'string') console.log(result)
  else send(result)
}
main().catch((e) => {
  console.error(err(e))
  process.exitCode = 1
})
