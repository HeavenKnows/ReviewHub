import { hunks } from './git'
import { fingerprint, type Evidence, type Report, type Snapshot, type Task } from './model'

type Hunk = ReturnType<typeof hunks>[number]

function snippet(h: Hunk, old: string[], next: string[]) {
  const lines = (prefix: string, source: string[], i: number, n: number) => {
    const rows = source
      .slice(i, i + Math.min(n, 5))
      .map((s) => prefix + s.slice(0, 160) + (s.length > 160 ? '…' : ''))
    if (n > 5) rows.push(' … 另 ' + (n - 5) + ' 行')
    return rows
  }
  const end = h.index + h.count
  return [
    ...(h.index ? lines(' ', next, h.index - 1, 1) : []),
    ...lines('-', old, h.oldIndex, h.oldCount),
    ...lines('+', next, h.index, h.count),
    ...lines(' ', next, end, 1),
  ].join('\n')
}

// Compute each referenced file once per repair, from immutable snapshots only.
export function buildEvidence(
  task: Task,
  report: Report,
  before: Snapshot,
  after: Snapshot,
  blob: (hash: string) => string,
) {
  const cache = new Map<string, { old: string[]; next: string[]; changes: Hunk[] }>()
  const changes = new Map(task.changes?.map((c) => [c.path, c]))
  function read(path: string) {
    if (!cache.has(path)) {
      const a = before.files[path],
        b = after.files[path]
      if (!changes.has(path) || a?.skip || b?.skip || changes.get(path)?.from) return
      try {
        const old = a ? blob(a.hash) : '',
          next = b ? blob(b.hash) : ''
        cache.set(path, { old: old.split(/\r?\n/), next: next.split(/\r?\n/), changes: hunks(old, next) })
      } catch {
        return
      }
    }
    return cache.get(path)
  }
  const evidence: Record<string, Evidence> = {}
  for (const item of task.payload.comments) {
    const result = report.comments.find((x) => x.commentId === item.id)!
    const tests = [...new Set(result.testIndices)].filter((i) => i < report.tests.length)
    const links: Evidence['links'] = []
    const files = new Set([item.path])
    const { startLine, endLine, endColumn } = item.range
    const last = Math.max(startLine, endLine - Number(!endColumn))
    const refs = result.edits ?? []
    let matched = 0
    for (const path of new Set([item.path, ...refs.map((e) => e.path)])) {
      const file = read(path)
      if (!file) continue
      const targets = refs.filter((e) => e.path === path)
      for (const h of file.changes) {
        const local =
          path === item.path &&
          !item.originalHash &&
          h.oldIndex <= last &&
          h.oldIndex + Math.max(1, h.oldCount) > startLine
        const hits = targets.filter((e) => {
          const [start, count] = e.side === 'before' ? [h.oldIndex, h.oldCount] : [h.index, h.count]
          return e.line > start && e.line <= start + count
        })
        matched += hits.length
        if (!local && !hits.length) continue
        files.add(path)
        links.push({
          path,
          line: h.index + 1,
          oldLine: h.oldIndex + 1,
          added: h.count,
          removed: h.oldCount,
          local,
          ...(links.length < 2 ? { preview: snippet(h, file.old, file.next) } : {}),
        })
      }
    }
    let warning: string | undefined
    if (!changes.size) warning = '未检测到改动'
    else if (
      (task.mode !== 'manual' || result.edits !== undefined) &&
      (!matched || matched !== refs.length)
    )
      warning = '修复报告的位置与实际改动未完全对应'
    else if (!links.length) warning = '未找到对应的改动'
    else if (result.testIndices?.some((i) => i >= report.tests.length)) warning = '测试编号无效'
    else if (tests.some((i) => report.tests[i].exitCode !== null && report.tests[i].exitCode !== 0))
      warning = '关联测试未通过'
    evidence[item.id] = {
      links,
      tests,
      warning,
      files: [...files].map((path) => ({ path, fingerprint: fingerprint(after.files[path]) })),
    }
  }
  return evidence
}
