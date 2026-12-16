import { Tasks, markdown } from './tasks'
import { run } from './runner'
import { check } from './model'
import { identify, safePath, scopePaths } from './git'
import { reviewPlan, importFindings, moderateFinding } from './precheck'

export type Request = { op: string; id?: string; repo?: string; [key: string]: any }
export function execute(core: Tasks, q: Request, root?: string) {
  const id = q.id!
  if (root) {
    const wt = identify(root, core.host).worktreeId
    if (['list', 'create', 'identity', 'scopePaths'].includes(q.op)) q.repo = root
    else {
      const review = q.op.startsWith('task.')
        ? core.task(id).reviewId
        : q.op.startsWith('comment.')
          ? core.owner(id).r.id
          : id
      check(core.review(review).worktreeId === wt, 'Request outside server worktree')
    }
  }
  if (q.op === 'task.run') return run(core, id, typeof q.progress === 'function' ? q.progress : undefined)
  core.tx(() => core.recover())
  return core.tx(() => {
    switch (q.op) {
      case 'identity':
        return identify(q.repo!, core.host)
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
        safePath(core.review(id).root, q.path)
        return true
      case 'create': {
        const review = core.create(q.repo!, q.title, q.scopes)
        return q.includeSources === true ? core.state(review.id, true) : review
      }
      case 'deleteReview':
        check(q.human === true, 'Requires human review')
        return core.deleteReview(id)
      case 'list':
        return core.list(q.repo)
      case 'poll': {
        const review = core.review(id)
        const states = core.db
          .prepare('SELECT state FROM tasks WHERE review=? ORDER BY rowid')
          .all(id)
          .map((row) => row.state)
        return review.updatedAt === q.updatedAt &&
          !states.includes('running') &&
          JSON.stringify(states) === JSON.stringify(q.states)
          ? null
          : core.state(id, true)
      }
      case 'state':
        return core.state(id, q.includeSources === true)
      case 'ai.plan':
        return reviewPlan(core, id)
      case 'ai.import':
        return importFindings(core, id, q.report)
      case 'comment.accept':
      case 'comment.delete':
        check(q.human === true, 'Requires human review')
        moderateFinding(core, id, q.op.slice(8), q.revision)
        return true
      case 'refresh':
        if (q.includeSources === true) {
          core.change(id, q.op, q)
          return core.state(id, true)
        }
        return core.change(id, q.op, q)
      case 'reviewed':
      case 'complete':
      case 'addScope':
      case 'removeScope':
        return core.change(id, q.op, q)
      case 'compare':
        return core.compare(id, q.path, q.taskId)
      case 'add':
        return core.add(id, q as any)
      case 'comments':
        return core.review(id).comments.filter((c) => !q.status || c.status === q.status)
      case 'comment.resolve':
      case 'comment.reopen':
      case 'comment.edit':
      case 'comment.get':
      case 'comment.reply':
        return core.comment(id, q.op.slice(8), q.body, q.human === true)
      case 'enqueue':
        return core.enqueue(id, q.ids, q.mode, q.key, q.allow, q.expected, q.ai)
      case 'tasks':
        return core.tasks(id)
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
