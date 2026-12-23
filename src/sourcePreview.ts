// Display-only code. Never add these lines to a task payload, prompt or question history.
export type Bounds = { first: number; last: number }
export type Preview = ReturnType<typeof preview>

// Historical snapshots often have no language service. Recognise common function bodies,
// ignoring comments and quoted braces. Unknown syntax falls back to the surrounding lines.
export function* braceFunctions(lines: string[], start = Infinity, end = 0): Generator<Bounds> {
  const stack: number[] = [],
    candidates: Bounds[] = []
  let block = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.length > 12000) continue
    line.replace(/\/\*|\*\/|\/\/.*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[{}]/g, (part) => {
      if (part === '/*') block = true
      if (part === '*/') block = false
      if (!block && part === '{') stack.push(i)
      if (!block && part === '}') {
        const open = stack.pop()
        if (open !== undefined && open <= start && i >= end) candidates.push({ first: open, last: i })
      }
      return ''
    })
    for (const bounds of candidates) {
      const { first: open, last } = bounds
      let first = open
      while (
        first > 0 &&
        first > open - 10 &&
        !/[;{}]/.test(lines[first - 1]) &&
        lines[first - 1].trim() &&
        !/^\s*(?:#|\/\/|\*|public:|private:|protected:)/.test(lines[first - 1])
      )
        first--
      const signature = lines
        .slice(first, open + 1)
        .join(' ')
        .split('{')[0]
      if (/\b(?:if|for|while|switch|catch|else|try|return|do)\b/.test(signature)) continue
      if (
        /\)\s*(?:const\b|noexcept\b|override\b|final\b|->|=>|:|throws\b|$)/.test(signature) ||
        /\b(?:fn|func|function)\s+/.test(signature)
      )
        yield { first, last }
    }
    candidates.length = 0
    if (i > start && !stack.length) break
  }
}

export function preview(lines: string[], start: number, end: number, symbol?: Bounds) {
  const fn: Bounds | undefined =
    symbol && symbol.first >= 0 && symbol.first <= start && symbol.last >= end && symbol.last < lines.length
      ? symbol
      : braceFunctions(lines, start, end).next().value
  const full = fn && fn.last - fn.first < 400
  const first = full ? fn.first : Math.max(0, start - 24)
  const last = full ? fn.last : Math.min(lines.length - 1, end + 24)
  const rows: { line: number; text: string }[] = []
  function add(i: number) {
    const raw = lines[i]
    if (raw === undefined) return
    rows.push({ line: i + 1, text: raw.length > 600 ? raw.slice(0, 600) + '…' : raw })
  }
  if (fn && fn.first < first) add(fn.first)
  for (let i = first; i <= last; i++) {
    if (last - first > 400 && i > start + 12 && i < end - 12) i = end - 12
    add(i)
  }
  return { start: start + 1, end: end + 1, rows, whole: !!full }
}
