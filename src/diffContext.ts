import { braceFunctions, type Bounds } from './sourcePreview'
import type { Comparison } from './diffPage'

function* pythonFunctions(lines: string[]): Generator<Bounds> {
  const stack: { first: number; indent: number }[] = []
  let last = 0
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trimStart()
    if (!text || text.startsWith('#')) continue
    const indent = lines[i].length - text.length
    while (stack.length && stack.at(-1)!.indent >= indent && !text.startsWith(')')) {
      yield { first: stack.pop()!.first, last }
    }
    if (/^(async\s+)?def\s+/.test(text)) stack.push({ first: i, indent })
    last = i
  }
  while (stack.length) yield { first: stack.pop()!.first, last }
}

function* luaFunctions(lines: string[]): Generator<Bounds> {
  const stack: (number | undefined)[] = []
  let comment = false
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|--\[\[|\]\]|--.*/g, (part) => {
      if (part === '--[[') comment = true
      if (part === ']]') comment = false
      return ' '
    })
    if (comment) continue
    for (const token of text.match(/\b(function|if|do|end)\b/g) ?? []) {
      if (token === 'end') {
        const first = stack.pop()
        if (first !== undefined) yield { first, last: i }
      } else stack.push(token === 'function' ? i : undefined)
    }
  }
}

// Scan each snapshot once, independent of the number of hunks. Old-side ranges
// matter for pure deletions and signatures that no longer parse on the target.
export function functionLines(path: string, lines: string[], hunks: Comparison['hunks'], old: boolean) {
  if (!hunks.length || !lines.length) return
  const ext = path.split('.').pop()?.toLowerCase()
  const functions = ext === 'py' ? pythonFunctions : ext === 'lua' ? luaFunctions : braceFunctions
  const changes = new Uint32Array(lines.length + 1)
  for (const h of hunks) {
    const index = old ? h.oldIndex : h.index
    const count = old ? h.oldCount : h.count
    if (count) changes.fill(1, index + 1, index + count + 1)
  }
  for (let i = 1; i < changes.length; i++) changes[i] += changes[i - 1]
  const keep = new Uint8Array(lines.length)
  // Guard the webview against pathological functions and whole-repository generated files.
  let remaining = 2500
  for (const { first, last } of functions(lines)) {
    if (changes[last + 1] === changes[first] || last - first + 1 > remaining) continue
    keep.fill(1, first, last + 1)
    remaining -= last - first + 1
  }
  return keep
}
