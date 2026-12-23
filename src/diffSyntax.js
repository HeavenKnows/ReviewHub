// The grammar bundle runs entirely in the webview. Emit text nodes, never source HTML.
const hl = require('highlight.js/lib/core')
const grammars = {
  cpp: require('highlight.js/lib/languages/cpp'),
  lua: require('highlight.js/lib/languages/lua'),
  csharp: require('highlight.js/lib/languages/csharp'),
  javascript: require('highlight.js/lib/languages/javascript'),
  typescript: require('highlight.js/lib/languages/typescript'),
  python: require('highlight.js/lib/languages/python'),
  java: require('highlight.js/lib/languages/java'),
  rust: require('highlight.js/lib/languages/rust'),
  go: require('highlight.js/lib/languages/go'),
  yaml: require('highlight.js/lib/languages/yaml'),
  json: require('highlight.js/lib/languages/json'),
  xml: require('highlight.js/lib/languages/xml'),
  bash: require('highlight.js/lib/languages/bash'),
  cmake: require('highlight.js/lib/languages/cmake'),
  sql: require('highlight.js/lib/languages/sql'),
  protobuf: require('highlight.js/lib/languages/protobuf'),
  css: require('highlight.js/lib/languages/css'),
  markdown: require('highlight.js/lib/languages/markdown'),
}
for (const [name, grammar] of Object.entries(grammars)) hl.registerLanguage(name, grammar)
const ext = {
  c: 'cpp',
  h: 'cpp',
  hxx: 'cpp',
  inl: 'cpp',
  ipp: 'cpp',
  hh: 'cpp',
  proto: 'protobuf',
  jsx: 'javascript',
  tsx: 'typescript',
}

function paint(path, lines) {
  const suffix = path.toLowerCase().split('.').pop()
  const language = /(^|\/)cmakelists\.txt$/i.test(path) ? 'cmake' : ext[suffix] || suffix
  const cache = new Map()
  // Keep work bounded even for multi-megabyte diffs. Only tokenize chunks with visible rows.
  function tokens(n) {
    if (!hl.getLanguage(language)) return
    const start = Math.floor(n / 160) * 160
    if (!cache.has(start)) {
      const chunk = lines.slice(start, start + 160)
      const rows = [[]]
      cache.set(start, rows)
      if (chunk.some((line) => line.length > 3000)) return
      const text = chunk.join('\n')
      if (text.length > 48000) return
      function visit(node, scope = '') {
        if (typeof node !== 'string') {
          for (const child of node.children) visit(child, node.scope || scope)
          return
        }
        const parts = node.split('\n')
        for (let i = 0; i < parts.length; i++) {
          if (i) rows.push([])
          if (parts[i]) rows.at(-1).push([scope, parts[i]])
        }
      }
      try {
        visit(hl.highlight(text, { language, ignoreIllegals: true })._emitter.root)
      } catch {
        cache.set(start, [])
      }
    }
    return cache.get(start)[n - start]
  }
  return (code, n) => {
    const row = tokens(n)
    if (!row || row.map((t) => t[1]).join('') !== lines[n]) {
      code.textContent = lines[n] ?? ''
      return
    }
    const add = (kind, value) => {
      if (!kind) return code.append(value)
      const span = document.createElement('span')
      span.className = 'tok-' + kind.split('.')[0]
      span.textContent = value
      code.append(span)
    }
    for (const [scope, value] of row) {
      if (language !== 'cpp' || !['', 'function', 'params', 'meta'].includes(scope)) {
        add(scope, value)
        continue
      }
      let at = 0
      for (const m of value.matchAll(/\b(?:[_A-Z][_A-Z0-9]+|[ui](?:8|16|32|64)|[a-zA-Z_]\w*(?=::))\b/g)) {
        add(scope, value.slice(at, m.index))
        add('type', m[0])
        at = m.index + m[0].length
      }
      add(scope, value.slice(at))
    }
  }
}
module.exports = { paint, functionLines: require('./diffContext').functionLines }
