import type { Comment, Review, Task } from './model'

export function canContinue(c: Comment) {
  return (
    !c.ai?.pending &&
    ['draft', 'ready_for_review'].includes(c.status) &&
    c.anchors.at(-1)?.status !== 'historical'
  )
}

export function dispatchable(c: Comment) {
  return c.status === 'draft' && canContinue(c)
}

// A new draft or a superseding edit must never be swept up by a batch adjustment.
export function followTargets(r: Review, tasks: Task[], taskId?: string) {
  const latest = latestRepairs(r, tasks)
  return r.comments.filter((c) => {
    const found = latest.get(c.id)
    return (
      found?.task.report &&
      (!taskId || found.task.id === taskId) &&
      found.revision === c.revision &&
      canContinue(c)
    )
  })
}

export function latestRepairs(r: Review, tasks: Task[]) {
  const latest = new Map<string, { task: Task; revision: number }>()
  for (const task of tasks) {
    if (task.reviewId !== r.id) continue
    for (const item of task.payload.comments) latest.set(item.id, { task, revision: item.revision })
  }
  return latest
}
