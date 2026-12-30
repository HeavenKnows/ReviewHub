import type { Task } from './model'
import { reportMessage, displayModel } from './providers'
import { legacyHeartbeatFailure, repairStatus, zh } from './labels'

// Only the selected comment's history goes into a separate read-only question.
export function repairQuestionSource(tasks: Task[], commentId: string): import('./ask').Source {
  const history = tasks.flatMap((t) => {
    const c = t.payload.comments.find((c) => c.id === commentId)
    if (!c) return []
    const result = t.report?.comments.find((x) => x.commentId === commentId)
    const parts = [
      t.payload.followUp?.text,
      ...t.events.filter((e) => e.type.startsWith('steer ')).map((e) => e.type.slice(6)),
      ...t.events
        .filter((e) => e.type.startsWith('input ' + commentId + ' '))
        .map((e) => e.type.slice(7 + commentId.length)),
      result && '修复回复 · ' + result.report,
    ]
    return [{ c, text: parts.filter(Boolean).join('\n') }]
  })
  const c = history.at(-1)?.c
  if (!c) throw Error('找不到这条评论的修复记录。')
  const prefix = [
    c.path + ' · L' + (c.range.startLine + 1),
    '评论 · ' + c.body.slice(0, 2500),
    c.selectedText.slice(0, 3000),
  ].join('\n')
  const log = history
    .map((h) => h.text)
    .filter(Boolean)
    .join('\n')
  const tail = log.length > 10000 ? '…（较早的讨论已截断）\n' + log.slice(-10000) : log
  return {
    repair: { id: commentId },
    path: c.path,
    line: c.range.startLine + 1,
    end: Math.max(c.range.startLine + 1, c.range.endLine + Number(!!c.range.endColumn)),
    text: (prefix + '\n' + tail).slice(0, 16000),
  }
}

// Old tasks only persist progress as text. Collapse command chatter for them too.
export function repairTurn(t: Task, available?: Map<string, number>, findings?: Set<string>) {
  const progress: string[] = []
  const steps: { type: 'note' | 'actions' | 'supplement'; items: string[]; commentId?: string }[] = []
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
    if (e.type.startsWith('input ')) {
      const split = e.type.indexOf(' ', 6)
      if (split > 6)
        steps.push({
          type: 'supplement',
          commentId: e.type.slice(6, split),
          items: [e.type.slice(split + 1)],
        })
      continue
    }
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
      linkedPaths: proof?.files.map((f) => f.path) ?? result?.edits?.map((e) => e.path) ?? [],
      testIndices: proof?.tests ?? result?.testIndices ?? [],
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
        ? '旧版插件更新心跳失败，停止了修复。未记录具体原因，请核对工作树中的改动。'
        : zh(w),
    )
  return {
    id: t.id,
    inspection: t.inspection && {
      label: t.inspection.label,
      count: t.payload.fixScope.allowedPaths.length,
      summary: t.inspection.summary,
      captured: !!t.after,
    },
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
    model: t.mode === 'manual' ? t.agent || '手动修复' : displayModel(t),
    adjustment: t.payload.followUp?.text,
    stopping: !!t.cancelRequested && t.state === 'running',
    cancellable: t.state === 'queued' || t.state === 'running' || t.state === 'interrupted',
    queuedByComment: {} as Record<string, string>,
    acceptsInput: false,
    eligible: t.report
      ? t.payload.comments.filter((c) => available?.get(c.id) === c.revision).map((c) => c.id)
      : [],
    state: legacy ? 'failed' : t.state,
    label: t.state === 'succeeded' ? (t.inspection ? '初审完成' : '待验收') : repairStatus(t),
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
