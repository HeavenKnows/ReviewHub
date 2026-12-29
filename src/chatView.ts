import type { Task } from './model'
import { reportMessage, displayModel } from './providers'
import { legacyHeartbeatFailure, repairStatus, zh } from './labels'

// Executions keep independent evidence and cancellation IDs. Only explicit
// round replies share a frame, including chains restored from older reviews.
type Round = { root: string; number: number; part: number }
export function repairRounds(tasks: Task[]) {
  const rounds = new Map<string, Round>()
  const parts = new Map<string, number>()
  for (const task of tasks) {
    const follow = task.payload.followUp
    const parent = follow?.kind === 'round' && follow.taskId ? rounds.get(follow.taskId) : undefined
    const root = parent?.root ?? task.id
    const part = (parts.get(root) ?? 0) + 1
    const number = parent?.number ?? parts.size + 1
    parts.set(root, part)
    rounds.set(task.id, { root, number, part })
  }
  return rounds
}

// Use the frozen task, never a file path or snippet supplied by the webview.
export function repairQuestionSource(t: Task, round: number): import('./ask').Source {
  const first = t.payload.comments[0]
  if (!first) throw Error('本轮没有可提问的评论。')
  const parts = [
    '修复第 ' + round + ' 轮',
    t.payload.followUp?.text,
    ...t.events.filter((e) => e.type.startsWith('steer ')).map((e) => e.type.slice(6)),
    t.changes?.length
      ? '涉及文件 · ' +
        t.changes
          .map((c) => c.path)
          .join('、')
          .slice(0, 1500)
      : undefined,
  ]
  if (!t.report) parts.push(...repairTurn(t).progress.slice(-2))
  for (const c of t.payload.comments) {
    const answer = t.report?.comments.find((x) => x.commentId === c.id)
    parts.push(
      c.path + ' · L' + (c.range.startLine + 1),
      '评论 · ' + c.body.slice(0, 2000),
      c.selectedText.slice(0, 2000),
      answer ? '修复回复 · ' + answer.report.slice(0, 3000) : undefined,
    )
  }
  const text = parts.filter(Boolean).join('\n')
  return {
    repair: { id: t.id, round },
    path: first.path,
    line: first.range.startLine + 1,
    end: Math.max(first.range.startLine + 1, first.range.endLine + Number(!!first.range.endColumn)),
    text: text.length > 16000 ? text.slice(0, 15990) + '\n…（已截断）' : text,
  }
}

// Old tasks only persist progress as text. Collapse command chatter for them too.
export function repairTurn(
  t: Task,
  available?: Map<string, number>,
  findings?: Set<string>,
  round?: Round,
) {
  const progress: string[] = []
  const steps: { type: 'note' | 'actions' | 'supplement'; items: string[] }[] = []
  // Combine adjacent tool activity only. Public commentary always keeps its place.
  function action(text: string) {
    const last = steps.at(-1)
    if (last?.type === 'actions') last.items.push(text)
    else steps.push({ type: 'actions', items: [text] })
  }
  let starts = 0,
    exits = 0,
    failed = 0,
    tools = 0
  for (const e of t.events) {
    if (e.type.startsWith('steer ')) {
      steps.push({ type: 'supplement', items: [e.type.slice(6)] })
      continue
    }
    if (!e.type.startsWith('chat ')) continue
    const msg = e.type.slice(5).trim()
    if (!msg || reportMessage(msg) || /^(Codex CLI|Claude Code|CodeBuddy CLI) 已启动，正在处理/.test(msg))
      continue
    if (msg === '正在执行本地命令…' || msg.startsWith('执行命令 · ')) {
      starts++
      const detail = msg.startsWith('执行命令 · ') ? msg.slice(7).trim() : ''
      if (detail && !['执行本地命令', '搜索代码', '查看目录'].includes(detail)) action(detail)
    } else if (msg.startsWith('命令结束 · 退出码 ')) {
      exits++
      if (!msg.endsWith(' 0')) failed++
    } else if (/^调用 [\w.-]+$/.test(msg)) {
      tools++
    } else if (msg.startsWith('修改文件 · ')) {
      action(msg)
      progress.push(msg)
    } else {
      const last = steps.at(-1)
      if (last?.type === 'note' && last.items[0] === msg) continue
      progress.push(msg)
      steps.push({ type: 'note', items: [msg] })
    }
  }
  const reports = new Map(t.report?.comments.map((c) => [c.commentId, c]))
  const unchanged = t.warnings.includes('No observed changes')
  const issues = t.payload.comments.map((c, index) => {
    const result = reports.get(c.id)
    const proof = t.evidence?.[c.id]
    const start = c.range.startLine + 1
    const end = Math.max(start, c.range.endLine + (c.range.endColumn ? 1 : 0))
    return {
      id: c.id,
      finding: findings?.has(c.id),
      line: start,
      code: c.selectedText.slice(0, 1400).split(/\r?\n/).slice(0, 5),
      truncated: c.selectedText.length > 1400 || c.selectedText.split('\n', 6).length > 5,
      number: index + 1,
      path: c.path,
      location: 'L' + start + (end > start ? '–' + end : ''),
      body: c.body,
      historical: !!c.originalHash,
      report: result?.report,
      outcome: result?.outcome,
      evidence: proof?.stale
        ? '关联文件已变化'
        : (proof?.warning ??
          (proof?.links.length
            ? proof.links.length + ' 处改动 · ' + proof.tests.length + ' 项关联测试'
            : undefined)),
      label: proof?.stale
        ? '需重新验收'
        : result?.outcome === 'fixed'
          ? unchanged
            ? '未检测到改动'
            : proof?.warning
              ? '需检查'
              : proof
                ? '已提交修复'
                : zh(result.outcome)
          : result && zh(result.outcome),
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
  const legacy = legacyHeartbeatFailure(t)
  const warnings = t.warnings
    .filter((w) => !w.startsWith('Unverified attribution.'))
    .map((w) =>
      legacy && w === 'Check for surviving processes and partial edits.'
        ? '旧版插件更新任务心跳失败，停止了修复。未记录具体原因，请核对工作树中的改动。'
        : zh(w),
    )
  return {
    id: t.id,
    round,
    time: t.events[0]?.at,
    started: t.events.find((e) => e.type === 'running' || e.type.startsWith('session '))?.at,
    end: ['queued', 'running'].includes(t.state) ? undefined : t.events.at(-1)?.at,
    sessionInfo: t.sessionInfo,
    session: t.events.some((e) => e.type === 'session continued')
      ? '延续会话'
      : t.events.some((e) => e.type === 'session new')
        ? '新会话'
        : t.mode !== 'manual'
          ? '独立运行'
          : undefined,
    provider: zh(t.mode),
    model: t.mode === 'manual' ? t.agent || '手动任务' : displayModel(t),
    adjustment: t.payload.followUp?.text,
    stopping: !!t.cancelRequested && t.state === 'running',
    cancellable: t.state === 'queued' || t.state === 'running' || t.state === 'interrupted',
    queuedText: '',
    acceptsInput: false,
    eligible: t.report
      ? t.payload.comments.filter((c) => available?.get(c.id) === c.revision).map((c) => c.id)
      : [],
    state: legacy ? 'failed' : t.state,
    label: t.state === 'succeeded' ? '待验收' : repairStatus(t),
    issues,
    files,
    warnings,
    tests: t.report?.tests ?? [],
    steps,
    progress,
    commands: Math.max(starts, exits),
    failed,
    tools,
  }
}
