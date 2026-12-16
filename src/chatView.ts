import type { Task } from './model'
import { displayModel } from './providers'
import { zh } from './labels'

// Old tasks only persist progress as text. Collapse command chatter for them too.
export function repairTurn(t: Task) {
  const progress: string[] = []
  let starts = 0,
    exits = 0,
    failed = 0,
    tools = 0
  for (const e of t.events) {
    if (!e.type.startsWith('chat ')) continue
    const msg = e.type.slice(5).trim()
    if (msg === '正在执行本地命令…') starts++
    else if (msg.startsWith('命令结束 · 退出码 ')) {
      exits++
      if (!msg.endsWith(' 0')) failed++
    } else if (/^调用 [\w.-]+$/.test(msg)) tools++
    else if (msg && !/^(Codex CLI|Claude Code) 已启动，正在处理/.test(msg) && msg !== progress.at(-1))
      progress.push(msg)
  }
  const reports = new Map(t.report?.comments.map((c) => [c.commentId, c]))
  const issues = t.payload.comments.map((c, index) => {
    const result = reports.get(c.id)
    const start = c.range.startLine + 1
    const end = Math.max(start, c.range.endLine + (c.range.endColumn ? 1 : 0))
    return {
      number: index + 1,
      path: c.path,
      location: 'L' + start + (end > start ? '–' + end : ''),
      body: c.body,
      report: result?.report,
      outcome: result?.outcome,
      label: result && zh(result.outcome),
    }
  })
  const files = (t.changes ?? []).map((c) => ({
    path: c.path,
    from: c.from,
    status: zh(c.status),
    extra: [c.path, c.from].some((p) => p && !t.payload.fixScope.allowedPaths.includes(p))
      ? t.payload.fixScope.includeRelated
        ? '联动'
        : '范围外'
      : '',
  }))
  const warnings = t.warnings.filter((w) => !w.startsWith('Unverified attribution.')).map(zh)
  return {
    id: t.id,
    time: t.events[0]?.at,
    provider: zh(t.mode),
    model: displayModel(t),
    state: t.state,
    label: t.state === 'succeeded' ? '待验收' : zh(t.state),
    issues,
    files,
    warnings,
    tests: t.report?.tests ?? [],
    progress,
    commands: Math.max(starts, exits),
    failed,
    tools,
  }
}
