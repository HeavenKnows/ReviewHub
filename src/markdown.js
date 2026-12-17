// Both webviews use the same parser. Model output may contain untrusted HTML,
// links and images. Only the host can open a validated repository reference.
const MarkdownIt = require('markdown-it')
const md = new MarkdownIt({ html: false, linkify: false, typographer: false })
const escape = md.utils.escapeHtml
function reference(value) {
  const match = /^([^:\\?#\x00-\x1f]+?)(?::|#L)([1-9]\d{0,7})(?:-L?\d+)?$/.exec(value)
  if (!match || match[1].startsWith('/') || match[1].split('/').includes('..')) return
  return { path: match[1].replace(/^\.\//, ''), line: Number(match[2]) }
}
function start(ref) {
  return (
    '<button class="source-ref" type="button" data-path="' +
    escape(ref.path) +
    '" data-line="' +
    ref.line +
    '">'
  )
}
md.renderer.rules.image = (tokens, i) => escape(tokens[i].content)
md.renderer.rules.link_open = (tokens, i, options, env) => {
  const url = tokens[i].attrGet('href') ?? ''
  let ref
  try {
    ref = reference(decodeURIComponent(url))
  } catch {}
  env.link = ref ? 'button' : 'span'
  return ref ? start(ref) : '<span>'
}
md.renderer.rules.link_close = (_tokens, _i, _options, env) => {
  const tag = env.link
  delete env.link
  return '</' + tag + '>'
}
md.renderer.rules.code_inline = (tokens, i, _options, env) => {
  const text = tokens[i].content
  const ref = !env.link && reference(text)
  return ref ? start(ref) + escape(text) + '</button>' : '<code>' + escape(text) + '</code>'
}
function render(text) {
  return md.render(text, {})
}
function block(text, open) {
  const box = document.createElement('div')
  box.className = 'markdown'
  box.innerHTML = render(text)
  for (const table of box.querySelectorAll('table')) {
    const wrap = document.createElement('div')
    wrap.className = 'table-scroll'
    table.replaceWith(wrap)
    wrap.append(table)
  }
  box.addEventListener('click', (e) => {
    const link = e.target.closest('button.source-ref')
    if (link) open(link.dataset.path, Number(link.dataset.line))
  })
  return box
}
module.exports = { block, render }
