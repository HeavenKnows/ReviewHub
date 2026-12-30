import { z } from 'zod'
import type { AI } from './providers'
import { createHash, randomUUID } from 'node:crypto'
export const uid = () => randomUUID(),
  now = () => new Date().toISOString()
export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
export function check(ok: unknown, msg: string): asserts ok {
  if (!ok) throw Error(msg)
}
export const relativePath = z
  .string()
  .min(1)
  .refine(
    (p) =>
      !/[\\:\x00]/.test(p) &&
      p.split('/').every((s) => s && s !== '.' && s !== '..' && !/^\.git[ .]*$/i.test(s)),
    'Unsafe repository path',
  )
export const scope = z.strictObject({
  kind: z.enum(['working', 'directory', 'file', 'repository', 'staged', 'commit', 'branch']),
  path: relativePath.optional(),
  base: z.string().optional(),
  target: z.string().optional(),
  mergeBase: z.boolean().optional(),
})
export type Scope = z.infer<typeof scope>
const index = z.number().int().nonnegative()
export const range = z.strictObject({
  startLine: index,
  startColumn: index,
  endLine: index,
  endColumn: index,
})
export type Range = z.infer<typeof range>
export const frozen = z.strictObject({
  id: z.string(),
  revision: index,
  path: relativePath,
  range,
  selectedText: z.string(),
  originalHash: z.string().optional(),
  discussion: z.array(z.strictObject({ author: z.enum(['human', 'agent']), body: z.string() })).optional(),
  contentHash: z.string(),
  body: z.string().trim().min(1).max(32768),
  severity: z.enum(['note', 'warning', 'blocking']),
})
export const aiReport = z.strictObject({
  findings: z.array(
    z.strictObject({
      path: z.string(),
      startLine: z.number().int(),
      endLine: z.number().int(),
      rule: z.string(),
      severity: frozen.shape.severity,
      body: z.string(),
    }),
  ),
})
export const followUpSchema = z.strictObject({
  kind: z.enum(['thread', 'round', 'all']),
  taskId: z.string().uuid().optional(),
  text: z.string().trim().min(1).max(32768),
  context: z.string().max(16000).optional(),
})
export type FollowUp = z.infer<typeof followUpSchema>
export const taskSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  attempt: index,
  reviewId: z.string(),
  repositoryRoot: z.string(),
  worktreeId: z.string(),
  beforeSnapshotId: z.string(),
  fixScope: z.strictObject({
    allowedPaths: z.array(relativePath).min(1),
    includeRelated: z.literal(true).optional(),
  }),
  comments: z.array(frozen).min(1),
  followUp: followUpSchema.optional(),
})
const reportItem = z.strictObject({
  commentId: z.string(),
  revision: index,
  outcome: z.enum(['fixed', 'partial', 'blocked', 'not_addressed']),
  report: z.string().min(1).max(8192),
  edits: z
    .array(
      z.strictObject({
        path: relativePath,
        side: z.enum(['before', 'after']),
        line: z.number().int().positive(),
      }),
    )
    .max(100)
    .optional(),
  testIndices: z.array(index).max(100).optional(),
})
export const reportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  attempt: index,
  comments: z.array(reportItem).min(1),
  changedPaths: z.array(relativePath),
  tests: z.array(
    z.strictObject({ command: z.string(), exitCode: z.number().int().nullable(), summary: z.string() }),
  ),
})
// Structured output providers require every field. Keep old manual reports readable.
export const managedSchema = reportSchema.extend({ comments: z.array(reportItem.required()).min(1) })
export const inspectionSchema = reportSchema.omit({ comments: true }).extend({
  summary: z.string().trim().min(1).max(32768),
})
export type Payload = z.infer<typeof taskSchema>
export type Report = z.infer<typeof reportSchema>
export type Entry = { hash: string; mode: string; skip?: string; lines?: number }
export type Snapshot = {
  id: string
  at: string
  head: string | null
  reason: string
  files: Record<string, Entry>
  complete: boolean
  branchPaths?: string[]
}
export type Change = {
  path: string
  from?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'unchanged'
}
export type Anchor = {
  snapshot: string
  path: string
  contentHash: string
  range: Range
  selectedText: string
  before: string
  after: string
  version?: number
  status: 'exact' | 'mapped' | 'ambiguous' | 'outdated' | 'manual' | 'historical'
  candidates?: Range[]
}
export type AddComment = {
  path: string
  body: string
  range: Range
  hash: string
  severity?: Comment['severity']
  version?: number
  commentId?: string
  historical?: boolean
}
export type Comment = {
  ai?: { key: string; document: string; rule: string; pending: boolean }
  id: string
  body: string
  severity: z.infer<typeof frozen>['severity']
  revision: number
  status: 'draft' | 'queued' | 'running' | 'ready_for_review' | 'resolved'
  anchors: Anchor[]
  replies: { author: string; body: string; at: string }[]
  createdAt: string
  updatedAt: string
}
export type MergeOverride = {
  path: string
  base: string
  target: string
  line: number
  lines: number
  beforeHash: string
  afterHash: string
}
export type Review = {
  submodules?: import('./submodules').Submodule[]
  overrides?: MergeOverride[]
  id: string
  title: string
  root: string
  worktreeId: string
  repositoryId: string
  commonDir: string
  createdAt: string
  updatedAt: string
  status: 'active' | 'complete'
  repairedPaths?: string[]
  initialScopes: Scope[]
  scopes: Scope[]
  branch?: {
    base: string
    target: string
    method?: 'created' | 'inferred' | 'manual'
    checkout?: { root: string; worktreeId: string }
    unavailable?: boolean
  }
  exclusions?: import('./exclusions').Exclusions
  excludedCount?: number
  base: string
  initial: string
  current: string
  readOnly: boolean
  files: (Change & {
    contentHash?: string
    progress: string
    skip?: string
    size?: { lines: number } | { added: number; removed: number }
  })[]
  reviewed: Record<string, { hash: string; snapshot: string; at: string }>
  comments: Comment[]
}
// The review belongs to the opening window even if its source is another linked checkout.
export const checkout = (review: Review) => review.branch?.checkout ?? review
export function removableScope(review: Review, scope: Scope) {
  return (
    review.status === 'active' && (!review.readOnly || scope.kind === 'file' || scope.kind === 'directory')
  )
}
export type Evidence = {
  links: {
    path: string
    line: number
    oldLine: number
    added: number
    removed: number
    local: boolean
    preview?: string
  }[]
  files: { path: string; fingerprint: string }[]
  tests: number[]
  warning?: string
  stale?: string[]
  observed?: { path: string; fingerprint: string }[]
}
export type Task = {
  sessionInfo?: { tag?: string; reason?: string }
  id: string
  reviewId: string
  key: string
  inspection?: {
    label: string
    document?: string
    scope: string
    scopeFile: string
    summary?: string
  }
  mode: 'manual' | AI['provider']
  skills?: string
  model?: string
  effort?: string
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'needs_attention'
  payload: Payload
  after?: string
  report?: Report
  evidence?: Record<string, Evidence>
  changes?: Change[]
  warnings: string[]
  agent?: string
  heartbeat?: number
  cancelRequested?: boolean
  events: { at: string; type: string }[]
}
export const last = (c: Comment) => c.anchors[c.anchors.length - 1]
export const active = (t: Task) => ['queued', 'running', 'interrupted'].includes(t.state)
export const fingerprint = (e?: Entry) => (e ? e.mode + ':' + e.hash : 'absent')
export function differences(a: Snapshot, b: Snapshot, paths?: string[]) {
  const changes: Change[] = []
  const added = new Map<string, string[]>(),
    removed = new Map<string, string[]>()
  for (const p of new Set(paths ?? [...Object.keys(a.files), ...Object.keys(b.files)])) {
    const x = a.files[p],
      y = b.files[p]
    if (fingerprint(x) === fingerprint(y)) continue
    if (x && y) {
      changes.push({ path: p, status: 'modified' })
      continue
    }
    const map = x ? removed : added,
      h = (x || y).hash
    map.set(h, [...(map.get(h) || []), p])
  }
  for (const [h, paths] of removed) {
    if (paths.length === 1 && added.get(h)?.length === 1) {
      changes.push({ path: added.get(h)![0], from: paths[0], status: 'renamed' })
      added.delete(h)
    } else for (const path of paths) changes.push({ path, status: 'deleted' })
  }
  for (const paths of added.values()) for (const path of paths) changes.push({ path, status: 'added' })
  return changes
}
