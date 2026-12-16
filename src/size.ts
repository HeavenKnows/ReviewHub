import { diffStats, lineCount } from './git'
import type { Review, Snapshot, Entry } from './model'

// A mixed review shows whole-file sizes on explicitly selected paths.
export function fillSizes(
  r: Review,
  base: Snapshot,
  target: Snapshot,
  blob: (hash: string) => string,
  previous?: Snapshot,
) {
  const folders = r.scopes.filter((s) => s.kind === 'directory').map((s) => s.path + '/')
  const files = new Set(r.scopes.filter((s) => s.kind === 'file').map((s) => s.path))
  const all = r.scopes.some((s) => s.kind === 'repository')
  const count = (e: Entry) => e.lines ?? lineCount(blob(e.hash))
  const pending: { before: string; after: string; file: Review['files'][number] }[] = []
  for (const f of r.files) {
    if (f.skip) {
      f.size = undefined
      continue
    }
    const left = base.files[f.from ?? f.path],
      right = target.files[f.path]
    if (
      all ||
      files.has(f.path) ||
      (f.from && files.has(f.from)) ||
      folders.some((dir) => f.path.startsWith(dir))
    ) {
      f.size = { lines: count(right ?? left) }
    } else if (left?.skip) {
      f.size = undefined
    } else if (!left || !right || left.hash === right.hash) {
      f.size = { added: !left && right ? count(right) : 0, removed: !right && left ? count(left) : 0 }
    } else if (!f.size || !('added' in f.size) || previous?.files[f.path]?.hash !== right.hash) {
      pending.push({ before: left.hash, after: right.hash, file: f })
    }
  }
  if (pending.length) diffStats(pending, blob).forEach((size, i) => (pending[i].file.size = size))
}
