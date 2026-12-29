import path from 'node:path'
import { zh, fileDescription, repairStatus } from './labels'
import { exclusionFilter, extensionLabel } from './exclusions'
import { dispatchable } from './followUp'
import { last as latest, removableScope, type Review, type Task, type Comment } from './model'

import { acceptanceLabel } from './acceptance'
type Queue = ReadonlyMap<string, { label: string; task: Task }>

export type Item = {
  kind: string
  label: string
  detail?: string
  viewKind?: string
  folder?: string
  icon: string
  id?: string
  path?: string
  index?: number
  children?: Item[]
  action?: string
  checked?: boolean
}
export function item(kind: string, label: string, icon: string, other: Partial<Item> = {}): Item {
  return { kind, label, icon, ...other }
}
function group(label: string, icon: string, children: Item[]) {
  return item('group', label + ' · ' + children.length, icon, { children })
}

function groupModules(files: Item[], modules: NonNullable<Review['submodules']>) {
  if (!modules.length) return files
  const children = new Map(modules.map((m) => [m.path, [] as Item[]]))
  const rows = files.filter((file) => {
    const mod = modules.find((m) => file.path!.startsWith(m.path + '/'))
    if (!mod) return true
    children.get(mod.path)!.push({ ...file, label: file.path!.slice(mod.path.length + 1) })
    return false
  })
  for (const m of modules) {
    const nested = children.get(m.path)!
    const revision =
      m.from === m.to ? '工作树' : (m.from?.slice(0, 8) ?? '新增') + ' → ' + (m.to?.slice(0, 8) ?? '删除')
    rows.push(
      item('submodule', m.path, m.note ? 'warning' : 'repo', {
        path: m.path,
        children: nested.length ? nested : undefined,
        detail: [m.note ?? nested.length + ' 个文件', m.combined ? '合并对比' : revision].join(' · '),
        action: m.note ? 'refresh' : undefined,
      }),
    )
  }
  return rows.sort((a, b) => a.path!.localeCompare(b.path!))
}

function scopeGroup(r: Review) {
  const rules = r.exclusions
  const detail = rules
    ? '已排除 ' +
      (r.excludedCount ?? 0) +
      ' 个文件 · ' +
      [
        ...rules.extensions.map(extensionLabel),
        ...rules.directories.map((p) => p + '/'),
        ...(rules.files ?? []),
      ].join('、')
    : '按类型、目录或文件'
  const filters =
    r.status === 'active' || rules
      ? [
          item('exclusions', '排除文件', 'filter', {
            action: r.status === 'active' ? 'exclusions' : undefined,
            id: r.id,
            detail,
          }),
        ]
      : []
  return item(r.status === 'active' ? 'scopeGroup' : 'group', '审查范围 · ' + r.scopes.length, 'target', {
    children: [
      ...r.scopes.map((s, index) =>
        item(
          'scope',
          s.kind === 'branch' && r.branch?.checkout
            ? s.base!.slice(0, 8) +
                ' → ' +
                r.branch.target.replace(/^refs\/heads\//, '') +
                (r.branch.unavailable ? ' · 上次快照' : ' · 当前工作树')
            : s.base && s.target
              ? s.base.slice(0, 8) + ' → ' + s.target.slice(0, 8)
              : s.path || zh(s.kind),
          s.base ? 'git-compare' : s.kind === 'file' ? 'file' : 'folder',
          {
            viewKind: removableScope(r, s) ? 'scope' : 'group',
            ...(s.kind === 'branch' && r.branch?.checkout && r.status === 'active'
              ? { id: r.id, action: 'adjustBranch' }
              : {}),
            index,
            detail:
              s.kind === 'branch' && r.branch?.checkout
                ? (r.branch.method === 'created'
                    ? '分支创建点'
                    : (r.branch.method === 'manual' ? '手动指定' : '共同祖先 ·') +
                      ' ' +
                      r.branch.base.replace(/^refs\/(heads|remotes)\//, '')) +
                  ' · ' +
                  r.branch.checkout.root
                : s.kind === 'branch' && r.branch
                  ? '固定快照 · ' +
                    r.branch.target.replace(/^refs\/(heads|remotes)\//, '') +
                    ' 相对 ' +
                    r.branch.base.replace(/^refs\/(heads|remotes)\//, '')
                  : s.path
                    ? zh(s.kind)
                    : undefined,
          },
        ),
      ),
      ...filters,
    ],
  })
}
function overrideGroup(r: Review) {
  const excluded = exclusionFilter(r.exclusions)
  const overrides = (r.overrides ?? [])
    .map((mark, index) => ({ mark, index }))
    .filter(({ mark }) => !excluded(mark.path))
  if (!overrides.length) return []
  return [
    group(
      '合并覆盖 · 采用后一组',
      'warning',
      overrides.map(({ mark, index }) => {
        const location =
          'L' +
          mark.line +
          (mark.lines > 1 ? '–' + (mark.line + mark.lines - 1) : mark.lines === 0 ? ' 附近删除' : '')
        return item('override', path.posix.basename(mark.path) + ' · ' + location, 'diff', {
          id: r.id,
          index,
          path: mark.path,
          action: 'source',
          detail: mark.target.slice(0, 8) + ' 合入时 · ' + mark.path,
        })
      }),
    ),
  ]
}

function fileGroup(r: Review) {
  const counts = new Map<string, number>()
  const overrides = r.overrides ?? []
  const excluded = exclusionFilter(r.exclusions)
  const modules = (r.submodules ?? []).filter(
    (m) =>
      !excluded(m.path, true) &&
      (m.note ||
        (!r.exclusions && (m.combined || m.from !== m.to)) ||
        r.files.some((f) => f.path.startsWith(m.path + '/'))),
  )
  const overrideCounts = new Map<string, number>()
  for (const mark of overrides) overrideCounts.set(mark.path, (overrideCounts.get(mark.path) || 0) + 1)
  for (const c of r.comments) {
    const p = latest(c).path
    counts.set(p, (counts.get(p) || 0) + 1)
  }

  return group(
    '审查文件 · ' + r.files.filter((f) => f.progress === 'reviewed').length + ' 个已审',
    'files',
    groupModules(
      r.files.map((f) =>
        item(
          'file',
          f.path,
          f.skip
            ? 'warning'
            : f.progress === 'reviewed'
              ? 'pass-filled'
              : f.progress === 'needs_rereview'
                ? 'history'
                : 'file-code',
          {
            path: f.path,
            id: r.id,
            detail:
              fileDescription(f, counts.get(f.path)) +
              (overrideCounts.has(f.path) ? ' · ' + overrideCounts.get(f.path) + ' 处覆盖' : ''),
            viewKind:
              r.status !== 'active' || f.skip
                ? 'frozenFile'
                : f.progress === 'reviewed'
                  ? 'reviewedFile'
                  : f.progress === 'needs_rereview'
                    ? 'rereviewFile'
                    : 'file',
            action: 'source',
          },
        ),
      ),
      modules,
    ),
  )
}

function taskGroup(tasks: Task[], label: (task: Task) => string) {
  return group(
    '任务',
    'tasklist',
    [...tasks]
      .reverse()
      .map((t, index) =>
        item(
          'task',
          '第 ' +
            (tasks.length - index) +
            ' 轮 · ' +
            (t.payload.followUp ? '继续修复' : zh(t.mode)) +
            ' · ' +
            t.payload.comments.length +
            ' 条评论',
          t.state === 'succeeded'
            ? 'pass'
            : t.state === 'running'
              ? 'sync'
              : t.state === 'queued'
                ? 'clock'
                : 'warning',
          {
            id: t.id,
            detail: t.cancelRequested && t.state === 'running' ? '正在停止' : label(t),
            action: 'status',
            viewKind:
              ['queued', 'running', 'interrupted'].includes(t.state) && !t.cancelRequested
                ? 'activeTask'
                : 'task',
          },
        ),
      ),
  )
}

// VS Code uses row identity for selection, reveal and targeted change notifications.
// Index the final rows, since grouping by submodule replaces file rows with shorter labels.
export class ReviewTree {
  private readonly parents = new WeakMap<Item, Item>()
  private readonly files = new Map<string, Item>()
  readonly rows: Item[]
  readonly comments: Item
  constructor(
    private readonly review: Review,
    tasks: Task[],
    private queue: Queue,
    settings: Item[],
  ) {
    const r = review
    const files = fileGroup(r)
    this.index(files)
    const pendingAI = r.comments.filter((c) => c.ai?.pending)
    this.comments = group(
      '评论',
      'comment-discussion',
      r.comments.filter((c) => !c.ai?.pending).map((c) => this.commentItem(c)),
    )
    if (queue.size) this.comments.detail = queue.size + ' 条待核对'
    if (r.status === 'active') this.comments.viewKind = 'commentsGroup'
    const model = (kind: string) => settings.find((row) => row.kind === kind)?.detail
    const comments = new Map(r.comments.map((c) => [c.id, c]))
    const taskLabel = (task: Task) =>
      task.report ? acceptanceLabel(task, comments, queue) : repairStatus(task)
    const status = tasks.some((t) => t.state === 'running')
      ? '执行中'
      : tasks.some((t) => t.state === 'queued')
        ? '排队中'
        : tasks.length
          ? '最近一轮 · ' + taskLabel(tasks.at(-1)!)
          : undefined
    this.rows = [
      ...settings.filter((row) => row.kind !== 'ai' && row.kind !== 'questionAI'),
      ...(r.status === 'active'
        ? [
            item('ask', '问答详情', 'comment-discussion', {
              action: 'questionHistory',
              detail: model('questionAI'),
            }),
          ]
        : []),
      item('chat', '修复详情', 'comment-discussion', {
        action: 'chat',
        detail: [status, model('ai')].filter(Boolean).join(' · ') || undefined,
      }),
      ...(pendingAI.length
        ? [
            group(
              'AI 初审 · 待确认',
              'sparkle',
              pendingAI.map((c) => this.commentItem(c)),
            ),
          ]
        : []),
      scopeGroup(r),
      ...overrideGroup(r),
      files,
      this.comments,
      taskGroup(tasks, taskLabel),
    ]
    for (const row of this.rows) if (row !== files) this.index(row)
  }
  private index(parent: Item) {
    for (const node of parent.children ?? []) {
      this.parents.set(node, parent)
      if (node.kind === 'file') this.files.set(node.path!, node)
      if (node.children) this.index(node)
    }
  }
  parent(row: Item) {
    return this.parents.get(row)
  }
  file(path: string) {
    return this.files.get(path)
  }

  private commentItem(c: Comment) {
    const r = this.review
    const status = this.queue.get(c.id)?.label ?? zh(c.status)
    const a = latest(c)
    return item(
      c.ai?.pending ? 'aiPending' : c.ai && c.status === 'draft' ? 'aiDraft' : 'comment',
      c.body,
      c.status === 'resolved' ? 'check' : c.ai ? 'sparkle' : 'comment',
      {
        id: c.id,
        path: a.path,
        action: 'comments',
        viewKind: c.ai?.pending
          ? 'aiPending'
          : r.status === 'active' && dispatchable(c)
            ? c.ai
              ? 'aiDraft'
              : 'draft'
            : c.ai && c.status === 'draft'
              ? 'aiReadOnly'
              : 'comment',
        detail: c.ai
          ? [
              zh(c.severity),
              c.ai.pending ? (this.files.has(a.path) ? '待确认' : '范围外 · 待确认') : status,
              a.path + ' · L' + (a.range.startLine + 1),
              c.ai.rule,
            ].join(' · ')
          : [status, zh(a.status)].join(' · '),
      },
    )
  }

  appendComment(c: Comment) {
    const child = this.commentItem(c)
    this.parents.set(child, this.comments)
    const count = this.comments.children!.push(child)
    this.comments.label = '评论 · ' + count
    const p = latest(c).path
    const row = this.file(p)
    if (!row) return [this.comments]
    const f = this.review.files.find((x) => x.path === p)!
    row.detail = fileDescription(f, this.review.comments.filter((x) => latest(x).path === p).length)
    return [this.comments, row]
  }

  updateComment(c: Comment, queue: Queue) {
    const changed: Item[] = []
    if (this.queue !== queue) {
      this.queue = queue
      this.comments.detail = queue.size ? queue.size + ' 条待核对' : undefined
      changed.push(this.comments)
    }
    const child = this.comments.children!.find((x) => x.id === c.id)
    if (child) {
      Object.assign(child, this.commentItem(c))
      changed.push(child)
    }
    return changed
  }
}
