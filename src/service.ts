import { Tasks, markdown } from './tasks'
import { BranchUnavailable } from './reviews'
import type { CodexSession } from './codexSession'
import { preview } from './sourcePreview'
import { run } from './runner'
import { check, checkout, followUpSchema } from './model'
import {
  lineAuthors,
  submoduleRoot,
  branchRefs,
  branchStart,
  branchPreview,
  hunks,
  historyPage,
  historyRefs,
  identify,
  safePath,
  scopePaths,
  worktrees,
} from './git'
import { reviewPlan, importFindings, moderateFinding } from './precheck'

export type Request = { op: string; id?: string; repo?: string; [key: string]: any }
export function execute(core: Tasks, q: Request, root?: string, session?: CodexSession) {
  const id = q.id!
  const worktree = root ? identify(root, core.host) : undefined
  if (q.op === 'worktrees' || q.op === 'project') {
    const project = worktree ?? identify(q.repo!, core.host)
    // Only fetch navigation metadata. Switching trees must not read file snapshots or refresh Git status.
    const query = core.db.prepare(`
      SELECT id, json_extract(data, '$.title') AS title, json_extract(data, '$.status') AS status
      FROM reviews WHERE worktree=? ORDER BY json_extract(data, '$.updatedAt') DESC, rowid DESC`)
    if (q.op === 'project') return { ...project, reviews: query.all(project.worktreeId) }
    return {
      repositoryId: project.repositoryId,
      trees: worktrees(project).map((tree) => ({ ...tree, reviews: query.all(tree.worktreeId) })),
    }
  }
  // History navigation never locks the review database or reads file snapshots.
  if (q.op === 'history' || q.op === 'history.refs' || q.op === 'branches' || q.op === 'branchStart') {
    const dir = worktree?.root ?? identify(q.repo!, core.host).root
    if (q.op === 'branchStart')
      return q.preview
        ? branchPreview(dir, q.target, core.host, q.base)
        : (branchStart(dir, q.target, q.base) ?? null)
    if (q.op === 'branches') return branchRefs(dir)
    return q.op === 'history.refs' ? historyRefs(dir) : historyPage(dir, q.ref, q.offset)
  }
  // add validates the same identity inside its write transaction.
  if (root && worktree && q.op !== 'add') {
    const wt = worktree.worktreeId
    if (['list', 'create', 'createBranch', 'identity', 'scopePaths'].includes(q.op)) q.repo = root
    else {
      const review = q.op.startsWith('task.')
        ? core.task(id).reviewId
        : q.op.startsWith('comment.')
          ? core.owner(id, q.reviewId).r.id
          : id
      const row = core.db.prepare('SELECT worktree FROM reviews WHERE id=?').get(review)
      check(row, 'Unknown reviews ID')
      check(row.worktree === wt, 'Request outside server worktree')
    }
  }
  if (q.op === 'lineAuthors') {
    const review = core.review(id)
    let dir = core.sourceRoot(review)
    const sub = review.submodules?.find((m) => q.path.startsWith(m.path + '/'))
    let file = q.path
    if (sub) {
      const child = submoduleRoot(dir, sub.path)
      check(child, '请先初始化子模块。')
      dir = child
      file = file.slice(sub.path.length + 1)
    }
    const target = review.initialScopes[0]
    const revision =
      q.committed &&
      review.initialScopes.length === 1 &&
      !review.branch?.checkout &&
      (target.kind === 'commit' || target.kind === 'branch')
        ? sub
          ? sub.to
          : target.target
        : undefined
    return {
      revision,
      groups: lineAuthors(dir, file, q.text, q.ranges ?? [{ first: q.first, last: q.last }], revision),
    }
  }
  if (q.op === 'task.run')
    return run(core, id, typeof q.progress === 'function' ? q.progress : undefined, session)
  core.tx(() => core.recover())
  if (q.op === 'resetReview' || q.op === 'deleteReview') {
    check(q.human === true, 'Requires human review')
    if (q.op === 'deleteReview') return core.cleanupPackages(core.tx(() => core.deleteReview(id)))
    const { state, removed } = core.tx(() => core.resetReview(id, q.updatedAt))
    return { ...state, ...core.cleanupPackages(removed) }
  }
  return core.tx(() => {
    switch (q.op) {
      case 'identity':
        return worktree ?? identify(q.repo!, core.host)
      case 'scopePaths':
        return scopePaths(identify(q.repo!, core.host).root)
      case 'snapshotSource': {
        const r = core.review(id)
        check(r.readOnly, 'Use live source for worktree reviews')
        const entry = core.snap(r.current).files[q.path]
        check(entry && !entry.skip, 'Source unavailable in this snapshot')
        return core.blob(entry.hash)
      }
      case 'validate':
        safePath(core.sourceRoot(core.review(id)), q.path)
        return true
      case 'adjustBranch':
        core.change(id, q.op, q)
        return core.state(id, true)
      case 'createBranch': {
        const start = branchStart(q.repo!, q.target, q.base)
        check(start && start.oid === q.start, '分支起点已变化，请重新选择。')
        const review = core.create(
          q.repo!,
          q.title,
          [{ kind: 'branch', base: start.oid, target: q.target, mergeBase: true }],
          start,
        )
        return q.includeSources === true ? core.state(review.id, true) : review
      }
      case 'create': {
        const review = core.create(q.repo!, q.title, q.scopes)
        return q.includeSources === true ? core.state(review.id, true) : review
      }
      case 'list':
        return core.list(q.repo)
      case 'poll': {
        const review = core.review(id)
        const rows = core.db.prepare('SELECT id,state FROM tasks WHERE review=? ORDER BY rowid').all(id)
        const states = rows.map((row) => row.state)
        // The launching window already receives progress over stdio. Other windows still poll.
        const externalWriter = rows.some(
          (row) => row.state === 'running' && !(Array.isArray(q.streaming) && q.streaming.includes(row.id)),
        )
        return review.updatedAt === q.updatedAt &&
          !externalWriter &&
          JSON.stringify(states) === JSON.stringify(q.states)
          ? null
          : core.state(id, true)
      }
      case 'state':
        return core.state(id, q.includeSources === true)
      case 'ai.inspect':
        check(q.human === true, '请先确认 AI 初审。')
        return core.enqueueInspection(id, q.ai, q.document, q.snapshot, q.base)
      case 'ai.plan':
        return reviewPlan(core, id)
      case 'ai.import':
        return importFindings(core, id, q.report)
      case 'comment.source': {
        const { c } = core.owner(id)
        return core.blob(c.anchors.at(-1)!.contentHash)
      }
      case 'comment.accept':
      case 'comment.delete':
        check(q.human === true, 'Requires human review')
        moderateFinding(core, id, q.op.slice(8), q.revision)
        return true
      case 'refresh':
        if (q.includeSources === true) {
          // Watchers in another window may be monitoring the same worktree.
          // Defer only automated refreshes. Manual refresh and the repair's own snapshots still run.
          if (q.automatic === true) {
            const worktreeId = checkout(core.review(id)).worktreeId
            if (
              core
                .writers()
                .some(
                  (task) =>
                    task.state === 'running' &&
                    task.mode !== 'manual' &&
                    task.payload.worktreeId === worktreeId,
                )
            )
              return null
          }
          try {
            core.change(id, q.op, q)
          } catch (error) {
            if (!(error instanceof BranchUnavailable)) throw error
          }
          return core.state(id, true)
        }
        return core.change(id, q.op, q)
      case 'unreviewed':
      case 'setExclusions':
      case 'reviewed':
      case 'complete':
      case 'addScope':
      case 'removeScope':
        return core.change(id, q.op, q)
      case 'exclusionOptions':
        return core.exclusionOptions(id)
      case 'merge.preview': {
        const item = core.review(id).overrides?.[q.index]
        check(Number.isInteger(q.index) && item, '没有找到对应的覆盖记录。')
        const before = core.blob(item.beforeHash),
          after = core.blob(item.afterHash)
        return {
          before,
          after,
          ...(q.withHunks ? { originalPath: item.path, hunks: hunks(before, after) } : {}),
        }
      }
      case 'compare':
        if (q.related === true) return core.relatedDiff(id, q.path, q.repairId)
        if (q.moduleView === true) return core.moduleView(id, q.path, q.plain === true)
        return core.compare(id, q.path, q.taskId, q.sinceRepair === true, q.original === true)
      case 'add': {
        const { comment, review, previousUpdatedAt, incremental } = core.add(id, q as any, worktree)
        if (q.includeSources === true && incremental && q.since === previousUpdatedAt)
          return { comment, reviewId: review.id, previousUpdatedAt, updatedAt: review.updatedAt }
        return q.includeSources === true ? { ...core.state(id, true), commentId: comment.id } : comment
      }
      case 'comments':
        return core.review(id).comments.filter((c) => !q.status || c.status === q.status)
      case 'comment.resolve':
      case 'comment.reopen':
      case 'comment.edit':
      case 'comment.get':
      case 'comment.reply': {
        if (q.op === 'comment.resolve' && q.taskId && q.human === true)
          core.verifyAcceptance(id, q.reviewId, q.taskId, q.snapshot, q.confirmed === true, q.observed)
        const { comment, review, previousUpdatedAt } = core.comment(
          id,
          q.op.slice(8),
          q.body,
          q.human === true,
          q.revision,
          q.reviewId,
        )
        if (q.includeSources === true && q.human === true && q.reviewId) {
          if (
            q.since === previousUpdatedAt &&
            !comment.ai?.pending &&
            ['comment.reply', 'comment.edit'].includes(q.op)
          )
            return { comment, reviewId: review.id, previousUpdatedAt, updatedAt: review.updatedAt }
          return core.state(q.reviewId, true)
        }
        return comment
      }
      case 'enqueue':
        if (q.followUp !== undefined) check(q.human === true, 'Requires human review')
        return core.enqueue(
          id,
          q.ids,
          q.mode,
          q.key,
          q.allow,
          q.expected,
          q.ai,
          q.followUp === undefined ? undefined : followUpSchema.parse(q.followUp),
          q.human === true && q.worktreeRepair === true,
        )
      case 'tasks':
        return core.tasks(id)
      case 'task.context': {
        const task = core.task(id)
        const byFile = new Map<string, typeof task.payload.comments>()
        for (const c of task.payload.comments) {
          const key = c.originalHash ?? c.contentHash
          if (!byFile.has(key)) byFile.set(key, [])
          byFile.get(key)!.push(c)
        }
        const contexts: Record<string, ReturnType<typeof preview>> = {}
        for (const [key, comments] of byFile) {
          const lines = core.blob(key).split(/\r?\n/)
          for (const c of comments) {
            const range = c.range
            const end = Math.max(range.startLine, range.endLine - Number(!range.endColumn))
            contexts[c.id] = preview(lines, range.startLine, end, q.symbols?.[c.id])
          }
        }
        return contexts
      }
      case 'task.source': {
        const item = core.task(id).payload.comments.find((c) => c.id === q.commentId)
        check(item, 'Unknown comment')
        return core.blob(item.originalHash ?? item.contentHash)
      }
      case 'task.get':
        return core.task(id)
      case 'task.export': {
        const t = core.task(id)
        return q.format === 'markdown' ? markdown(t) : t.payload
      }
      case 'task.pack':
        return core.pack(core.task(id))
      case 'task.cancel':
        return core.cancel(id, q.confirm)
      case 'task.claim':
        return core.claim(id, q.agent).payload
      case 'task.heartbeat':
        return core.tick(id)
      case 'task.report':
        check(core.task(id).mode === 'manual', 'Managed runner only')
        return core.finish(id, 'succeeded', q.result)
      default:
        throw Error('Unknown operation')
    }
  })
}
