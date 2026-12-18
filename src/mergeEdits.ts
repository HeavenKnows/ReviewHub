import { check } from './model'

type Edit = { start: number; end: number; lines: string[]; incoming: boolean }
type Mark = { start: number; size: number; previous: string }
const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

// Use Git's own hunk boundaries. Slice the original blobs so CRLF and missing
// final newlines never have to be decoded from patch text.
function edits(base: string[], text: string, patch: string, incoming: boolean) {
  const target = lines(text)
  const result: Edit[] = []
  const verify: string[] = []
  let at = 0
  for (const h of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const removed = Number(h[2] ?? 1),
      added = Number(h[4] ?? 1)
    const start = Number(h[1]) - (removed ? 1 : 0)
    const offset = Number(h[3]) - (added ? 1 : 0)
    const replacement = target.slice(offset, offset + added)
    check(start >= at && start + removed <= base.length && replacement.length === added, '无效的冲突范围。')
    verify.push(base.slice(at, start).join(''), replacement.join(''))
    // Equal-length changes have a direct line mapping. This keeps an adjacent
    // change from the skipped interval out of a single-line resolution.
    if (removed === added && removed > 1) {
      for (let i = 0; i < removed; i++) {
        if (base[start + i] !== replacement[i])
          result.push({ start: start + i, end: start + i + 1, lines: [replacement[i]], incoming })
      }
    } else result.push({ start, end: start + removed, lines: replacement, incoming })
    at = start + removed
  }
  verify.push(base.slice(at).join(''))
  check(verify.join('') === text, '无法核对冲突补丁。')
  return result
}

// Stage 1 is the base of the next comparison. Stage 2 already excludes the
// skipped commits. Preserve its edits except where stage 3 actually overlaps.
export function mergeEdits(
  original: string,
  earlier: string,
  later: string,
  earlierPatch: string,
  laterPatch: string,
) {
  const base = lines(original)
  const all = [...edits(base, earlier, earlierPatch, false), ...edits(base, later, laterPatch, true)].sort(
    (a, b) => a.start - b.start || a.end - b.end,
  )
  const output: string[] = []
  const marks: Mark[] = []
  let at = 0
  function append(part: string[]) {
    for (const line of part) output.push(line)
  }
  for (let i = 0; i < all.length; ) {
    const first = all[i++]
    let end = first.end
    const group = [first]
    // Touching half-open intervals are independent, except two insertions
    // at exactly the same boundary.
    while (
      i < all.length &&
      (all[i].start < end || (first.start === end && all[i].start === end && all[i].end === end))
    ) {
      const edit = all[i++]
      end = Math.max(end, edit.end)
      group.push(edit)
    }
    append(base.slice(at, first.start))
    if (group.length === 1) append(first.lines)
    else {
      const earlierLines = group.filter((e) => !e.incoming).flatMap((e) => e.lines)
      const laterLines = group.filter((e) => e.incoming).flatMap((e) => e.lines)
      const previous = earlierLines.join('')
      if (previous !== laterLines.join('')) {
        const prior = marks.at(-1)
        if (prior && prior.start + prior.size === output.length && at === first.start) {
          prior.previous += previous
          prior.size += laterLines.length
        } else marks.push({ start: output.length, size: laterLines.length, previous })
      }
      append(laterLines)
    }
    at = end
  }
  append(base.slice(at))
  check(
    output.every((s, i) => i === output.length - 1 || s.endsWith('\n')),
    '文件末尾的换行冲突无法自动处理。',
  )
  return {
    text: output.join(''),
    overrides: marks.map(({ start, size, previous }) => {
      const prefix = output.slice(Math.max(0, start - 5), start).join('')
      const suffix = output.slice(start + size, start + size + 5).join('')
      return {
        line: start + 1,
        lines: size,
        before: prefix + previous + suffix,
        after: prefix + output.slice(start, start + size).join('') + suffix,
      }
    }),
  }
}
