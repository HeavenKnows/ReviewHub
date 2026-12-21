import path from 'node:path'
import type { Scope } from './model'

// A folder remains a scope so newly created files join the review on refresh.
export function moduleChoices(paths: string[], existing: Scope[] = [], filesOnly = false) {
  const folders = new Set<string>()
  const files = new Set(paths)
  if (!filesOnly) {
    for (const file of files) {
      for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) {
        folders.add(file.slice(0, i))
      }
    }
  }
  const choices: { kind: 'directory' | 'file'; path: string }[] = []
  for (const kind of ['directory', 'file'] as const) {
    const candidates = kind === 'directory' ? folders : files
    for (const s of existing) if (s.kind === kind && s.path) candidates.delete(s.path)
    for (const p of [...candidates].sort()) choices.push({ kind, path: p })
  }
  return choices
}

export type RepositoryEntry = {
  reviewId: string
  path: string
  label: string
  directory: boolean
}

// Index only the paths already admitted by the snapshot. Never rescan the workspace from the UI.
export class RepositoryIndex {
  private entries = new Map<string, RepositoryEntry>()
  private directories = new Map<string, RepositoryEntry[]>()
  readonly files: RepositoryEntry[] = []
  constructor(
    readonly reviewId: string,
    paths: Iterable<string>,
  ) {
    this.directories.set('', [])
    const insert = (p: string, directory: boolean) => {
      const parent = path.posix.dirname(p)
      const entry = { reviewId, path: p, label: path.posix.basename(p), directory }
      this.entries.set(p, entry)
      this.directories.get(parent === '.' ? '' : parent)!.push(entry)
      if (directory) this.directories.set(p, [])
      else this.files.push(entry)
    }
    for (const file of paths) {
      for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) {
        const dir = file.slice(0, i)
        if (!this.directories.has(dir)) insert(dir, true)
      }
      insert(file, false)
    }
    const order = new Intl.Collator(undefined, { numeric: true })
    for (const entries of this.directories.values()) {
      entries.sort((a, b) => Number(b.directory) - Number(a.directory) || order.compare(a.label, b.label))
    }
  }

  find(p: string) {
    return this.entries.get(p)
  }
  parent(entry: RepositoryEntry) {
    if (entry.reviewId === this.reviewId) return this.find(path.posix.dirname(entry.path))
  }
  children(parent?: RepositoryEntry) {
    if (parent && parent.reviewId !== this.reviewId) return []
    return this.directories.get(parent?.path ?? '') ?? []
  }
}

// Explicit module paths are for reading, even in a combined working-tree review.
export function showWorkingChanges(scopes: Scope[], file: string) {
  return (
    scopes.some((s) => s.kind === 'working') &&
    !scopes.some(
      (s) =>
        s.kind === 'repository' ||
        (s.kind === 'directory' && file.startsWith(s.path + '/')) ||
        (s.kind === 'file' && s.path === file),
    )
  )
}

// Inclusive, disjoint line spans. A selection ending at column zero does not mark the following line.
export function commentSpans(anchors: { startLine: number; endLine: number; endColumn: number }[]) {
  const spans: { start: number; end: number }[] = []
  for (const a of [...anchors].sort((a, b) => a.startLine - b.startLine)) {
    const end = Math.max(a.startLine, a.endLine - (a.endColumn === 0 ? 1 : 0))
    const last = spans.at(-1)
    if (last && a.startLine <= last.end + 1) last.end = Math.max(last.end, end)
    else spans.push({ start: a.startLine, end })
  }
  return spans
}

type SelectionItem = { kind: string; path?: string; viewKind?: string }
export function selectedFiles(
  clicked: SelectionItem | undefined,
  primary: string,
  supplied: readonly SelectionItem[] | undefined,
  selection: readonly SelectionItem[],
) {
  if (clicked?.kind !== 'file') return [primary]
  const contains = (items: readonly SelectionItem[]) =>
    items.some((x) => x.kind === 'file' && x.path === primary)
  const choices = supplied && supplied.length > 1 && contains(supplied) ? supplied : selection
  if (!contains(choices)) return [primary]
  return [
    ...new Set(
      choices.flatMap((x) => (x.kind === 'file' && x.path && x.viewKind !== 'frozenFile' ? [x.path] : [])),
    ),
  ]
}
export function nextFile(
  files: readonly { path: string; skip?: string }[],
  current: string,
  direction: number,
) {
  const available = files.filter((f) => !f.skip)
  const i = available.findIndex((f) => f.path === current)
  if (i < 0 || available.length < 2) return
  return available[(i + direction + available.length) % available.length].path
}
