import { Anchor, Range, Snapshot, check, range, hash } from './model'
const normalize = (s: string) => s.replace(/\r\n/g, '\n')
function offset(lines: string[], line: number, col: number) {
  check(
    lines[line] != null && col <= lines[line].length && !/[\uD800-\uDBFF]/.test(lines[line][col - 1] || ''),
    'Selection outside document or splits UTF-16 pair',
  )
  return lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0) + col
}
export function anchor(snapshot: Snapshot, path: string, text: string, r: Range, version?: number): Anchor {
  const contentHash = hash(text)
  check(
    snapshot.complete && snapshot.files[path]?.hash === contentHash,
    'Source changed. Refresh and select again.',
  )
  range.parse(r)
  const s = normalize(text),
    lines = s.split('\n'),
    start = offset(lines, r.startLine, r.startColumn),
    end = offset(lines, r.endLine, r.endColumn)
  check(start < end && end - start <= 32768, 'Select 1 to 32768 characters')
  return {
    path,
    range: r,
    contentHash,
    snapshot: snapshot.id,
    version,
    selectedText: s.slice(start, end),
    before: s.slice(Math.max(0, start - 100), start),
    after: s.slice(end, end + 100),
    status: 'exact',
  }
}
function point(text: string, idx: number) {
  const lines = text.slice(0, idx).split('\n')
  return [lines.length - 1, lines.at(-1)!.length]
}
export function relocate(
  a: Anchor,
  snap: Snapshot,
  get: (h: string) => string,
  previous: Snapshot,
): Anchor {
  let p = a.path
  const stale: Anchor = { ...a, snapshot: snap.id, status: 'outdated', candidates: [] }
  if (!snap.files[p]) {
    const paths = Object.keys(snap.files).filter((f) => snap.files[f].hash === a.contentHash)
    if (paths.length !== 1) return { ...stale, status: paths.length ? 'ambiguous' : 'outdated' }
    // An identical file that already existed is not evidence of a rename.
    if (previous.files[paths[0]] || !previous.files[a.path]) return stale
    p = paths[0]
  }
  const file = snap.files[p]
  if (file.skip) return stale
  if (file.hash === a.contentHash) return { ...a, snapshot: snap.id, path: p, status: 'mapped' }
  const text = normalize(get(file.hash)),
    needle = a.selectedText
  let at = -1
  const matches: { index: number; context: boolean }[] = []
  while (matches.length < 21 && (at = text.indexOf(needle, at + 1)) >= 0) {
    const left = a.before.slice(-48),
      right = a.after.slice(0, 48)
    const prefix = a.before.split('\n').at(-1)!,
      suffix = a.after.split('\n')[0]
    const sameLine =
      (prefix + suffix).trim().length >= 8 &&
      text.slice(Math.max(0, at - prefix.length), at) === prefix &&
      text.startsWith(suffix, at + needle.length)
    matches.push({
      index: at,
      context:
        sameLine ||
        ((left + right).trim().length >= 8 &&
          text.slice(Math.max(0, at - left.length), at) === left &&
          text.startsWith(right, at + needle.length)),
    })
  }
  const candidates = matches.map((m) => {
    const [startLine, startColumn] = point(text, m.index),
      [endLine, endColumn] = point(text, m.index + needle.length)
    return { startLine, startColumn, endLine, endColumn }
  })
  if (!matches.length) return stale
  const good = matches.filter((m) => m.context)
  if (matches.length > 20 || (matches.length > 1 && good.length !== 1))
    return { ...stale, status: 'ambiguous', candidates }
  if (!good.length) {
    if (needle.trim().length < 4) return { ...stale, candidates }
    // Deleting one of two identical selections must not move a thread to the survivor.
    const old = normalize(get(a.contentHash))
    if (old.indexOf(needle) !== old.lastIndexOf(needle))
      return { ...stale, status: 'ambiguous', candidates }
  }
  const r = candidates[good.length ? matches.indexOf(good[0]) : 0]
  return { ...anchor(snap, p, get(file.hash), r), status: 'mapped' }
}
