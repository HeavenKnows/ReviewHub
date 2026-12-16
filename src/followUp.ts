import type { Comment, Review, Task } from './model'

export function canContinue(c: Comment) {
  return (
    !c.ai?.pending &&
    ['draft', 'ready_for_review'].includes(c.status) &&
    c.anchors.at(-1)?.status !== 'historical'
  )
}

// A new draft or a superseding edit must never be swept up by a batch adjustment.
export function followTargets(r: Review, tasks: Task[], taskId?: string) {
  const revisions = new Map<string, number>()
  for (const t of tasks) {
    if (t.reviewId !== r.id || !t.report || (taskId && t.id !== taskId)) continue
    for (const item of t.payload.comments) revisions.set(item.id, item.revision)
  }
  return r.comments.filter((c) => canContinue(c) && revisions.get(c.id) === c.revision)
}
