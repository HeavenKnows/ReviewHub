import type { Reviews } from './reviews'
import { aiReport, check, frozen, hash, last, now, relativePath, uid, type Comment } from './model'
import { anchor } from './anchors'
import { exclusionFilter, type Exclusions } from './exclusions'
import type { z } from 'zod'

export type Finding = z.infer<typeof aiReport>['findings'][number]
export type ReviewFile = { path: string; status: string; text: string; historical: boolean }
export type Plan = {
  token: string
  files: ReviewFile[]
  skipped: number
  revision?: string
  exclusions?: Exclusions
}

// Only export text already admitted by the review snapshot. Deleted files use the base.
export function reviewPlan(core: Reviews, id: string): Plan {
  const r = core.review(id)
  check(r.status === 'active', '审查已完成。')
  const target = core.refresh(r)
  const base = core.snap(r.base)
  const files: ReviewFile[] = []
  let size = 0
  for (const f of r.files) {
    const historical = f.status === 'deleted'
    const entry = (historical ? base : target).files[f.path]
    if (f.skip || !entry || entry.skip) continue
    const text = core.blob(entry.hash)
    if (!text.trim()) continue
    size += Buffer.byteLength(text)
    check(size <= 16 * 1024 * 1024, '初审范围超过 16 MiB，请缩小范围后再试。')
    files.push({ path: f.path, status: f.status, text, historical })
  }
  return {
    revision:
      r.readOnly && !r.branch?.checkout
        ? r.repairedPaths?.length
          ? 'repaired'
          : r.scopes.some((s) => s.kind === 'staged')
            ? 'index'
            : target.reason === 'combined'
              ? 'combined:' + base.head
              : (target.head ?? undefined)
        : undefined,
    token: hash(JSON.stringify([r.id, r.scopes, r.base, target.id, r.exclusions])),
    exclusions: r.exclusions,
    files,
    skipped: r.files.length - files.length,
  }
}

export function importFindings(
  core: Reviews,
  id: string,
  request: { token: string; document: string; findings: Finding[] },
) {
  const plan = reviewPlan(core, id)
  check(request.token === plan.token, '审查范围或快照已变化，请重新初审。')
  check(
    typeof request.document === 'string' && request.document.length > 0 && request.document.length <= 512,
    '缺少规范名称。',
  )
  const { findings } = aiReport.parse({ findings: request.findings })
  check(findings.length <= 500, '初审结果超过 500 条，请缩小范围。')
  const r = core.review(id)
  const target = core.snap(r.current),
    base = core.snap(r.base)
  const paths = new Map(plan.files.map((f) => [f.path, f]))
  const known = new Set(r.comments.map((c) => c.ai?.key))
  const excluded = exclusionFilter(r.exclusions)
  let ignored = 0
  let added = 0
  for (const finding of findings) {
    const { path, startLine, endLine, severity } = finding
    relativePath.parse(path)
    if (excluded(path)) {
      ignored++
      continue
    }
    let file = paths.get(path)
    if (!file) {
      // The token covers the complete worktree (or frozen target). Never
      // resolve a model-supplied path against the host filesystem.
      const entry = Object.hasOwn(target.files, path) ? target.files[path] : undefined
      check(entry && !entry.skip, 'AI 返回了项目快照中不可评论的文件 · ' + path)
      const text = core.blob(entry.hash)
      check(text.trim(), 'AI 返回了空文件 · ' + path)
      file = { path, text, historical: false, status: 'unchanged' }
      paths.set(path, file)
    }
    const lines = file.text.replace(/\r\n/g, '\n').split('\n')
    check(startLine >= 1 && endLine >= startLine && endLine <= lines.length, 'AI 返回的行号无效。')
    const a = anchor(file.historical ? base : target, path, file.text, {
      startLine: startLine - 1,
      startColumn: 0,
      endLine: endLine - 1,
      endColumn: lines[endLine - 1].length,
    })
    if (file.historical) a.status = 'historical'
    const rule = finding.rule.trim()
    check(rule.length > 0 && rule.length <= 300 && finding.body.trim(), 'AI 问题缺少规范依据或说明。')
    const body = frozen.shape.body.parse(finding.body)
    const key = hash(JSON.stringify([path, a.contentHash, startLine, endLine, rule, body]))
    if (known.has(key)) continue
    known.add(key)
    const c: Comment = {
      id: uid(),
      createdAt: now(),
      updatedAt: now(),
      anchors: [a],
      body,
      severity,
      revision: 1,
      status: 'draft',
      replies: [],
      ai: { key, document: request.document, rule, pending: true },
    }
    r.comments.push(c)
    added++
  }
  if (added) core.save(r)
  return { added, duplicates: findings.length - added - ignored, ...(ignored ? { ignored } : {}) }
}

export function moderateFinding(core: Reviews, id: string, action: string, revision: number) {
  const { r, c } = core.owner(id)
  check(
    r.status === 'active' && c.ai && c.status === 'draft' && c.revision === revision,
    'AI 评论已变化或不再是草稿，请刷新。',
  )
  if (action === 'delete') {
    check(
      !core.tasks(r.id).some((t) => t.payload.comments.some((x) => x.id === id)),
      '此评论已关联修复任务，请保留记录并标记为已解决。',
    )
    r.comments = r.comments.filter((x) => x.id !== id)
  } else {
    check(action === 'accept' && c.ai.pending, '该问题已处理。')
    c.ai.pending = false
    c.revision++
    c.updatedAt = now()
    const a = last(c)
    if (
      !r.files.some((f) => f.path === a.path) &&
      a.status !== 'historical' &&
      !exclusionFilter(r.exclusions)(a.path)
    ) {
      const target = core.snap(r.current)
      check(target.files[a.path]?.hash === a.contentHash, '关联文件已变化，请刷新审查。')
      r.scopes.push({ kind: 'file', path: a.path })
      core.update(r, target)
      return
    }
  }
  core.save(r)
}
