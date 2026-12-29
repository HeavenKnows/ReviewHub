const api = acquireVsCodeApi()
const el = (s) => document.querySelector(s)
const input = el('textarea'),
  send = el('#send'),
  turns = el('#turns'),
  main = el('main'),
  context = el('#context')
const emptyTitle = el('#start h2').textContent,
  emptyHelp = el('#help').textContent,
  emptyHint = input.placeholder
let source,
  pending,
  submitted = '',
  inline = false,
  busy = false
function node(tag, cls, text) {
  const e = document.createElement(tag)
  e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}
const range = (s) => 'L' + s.line + (s.end === s.line ? '' : '–' + s.end)
const openSource = (path, line) => api.postMessage({ type: 'open', path, line })
function controls() {
  input.disabled = busy || !source
  send.textContent = busy ? '停止' : '发送'
  send.disabled = !busy && (!source || !input.value.trim())
  el('#clear').disabled = busy || (!source && !turns.childElementCount)
  el('#detach').disabled = busy || !source
}
function toBottom() {
  main.scrollTop = main.scrollHeight
  requestAnimationFrame(() => {
    main.scrollTop = main.scrollHeight
  })
}
function status(message) {
  if (!pending) {
    el('#start').hidden = true
    pending = node('article', 'assistant')
    pending.append(node('strong', 'author', '✦  AI'), node('div', 'progress'))
    pending.lastChild.setAttribute('role', 'status')
    turns.append(pending)
    main.scrollTop = main.scrollHeight
  }
  pending.lastChild.textContent = message
}
function prepare(text, fromEditor) {
  inline = fromEditor
  submitted = text
  busy = true
  controls()
  status('正在准备问题…')
  toBottom()
}
function question(text, selection) {
  const article = node('article', 'mine')
  const link = node(
    'button',
    'origin',
    selection.repair
      ? '修复第 ' + selection.repair.round + ' 轮'
      : selection.path.split('/').at(-1) + ' · ' + range(selection),
  )
  link.title = '返回源码 · ' + selection.path
  link.onclick = () => openSource(selection.path, selection.line)
  article.append(link, node('div', 'question', text))
  turns.insertBefore(article, pending ?? null)
}
function finish(content) {
  if (!pending) status('')
  const follow = main.scrollHeight - main.scrollTop - main.clientHeight < 60
  pending.lastChild.replaceWith(content)
  if (follow) main.scrollTop = Math.max(0, pending.offsetTop - 18)
  pending = undefined
  busy = false
  controls()
  input.focus({ preventScroll: true })
}
input.oninput = controls
el('form').onsubmit = (e) => {
  e.preventDefault()
  if (busy) {
    api.postMessage({ type: 'stop' })
    return
  }
  if (!source || !input.value.trim()) return
  prepare(input.value.trim(), false)
  api.postMessage({ type: 'ask', text: submitted })
}
input.onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault()
    el('form').requestSubmit()
  }
}
el('#clear').onclick = () => api.postMessage({ type: 'clear' })
el('#detach').onclick = (event) => {
  event.preventDefault()
  api.postMessage({ type: 'detach' })
}
el('#suggestions').onclick = (e) => {
  if (!busy && e.target.tagName === 'BUTTON') {
    input.value = e.target.textContent
    controls()
    input.focus()
  }
}
window.addEventListener('message', ({ data: m }) => {
  switch (m.type) {
    case 'focus':
      if (source && !busy) input.focus()
      break
    case 'empty':
      controls()
      break
    case 'source':
      source = m.source
      el('#location').title = source.path
      context.hidden = false
      context.open = !source.repair
      el('#location').textContent = source.repair
        ? '修复第 ' + source.repair.round + ' 轮 · ' + source.path
        : source.path
      el('#lines').textContent = range(source)
      el('#preview').textContent = source.text
      el('#suggestions').hidden = !!source.repair
      el('#start h2').textContent = source.repair
        ? '想了解本轮修复的哪一部分？'
        : '想了解这段代码的哪一部分？'
      el('#help').textContent = '在下方输入问题，或从一个常见问题开始。'
      input.placeholder = '提问或继续追问…'
      controls()
      if (m.question) prepare(m.question, true)
      else input.focus()
      break
    case 'preview':
      if (source) showPreview(el('#preview'), m.preview)
      if (busy) toBottom()
      break
    case 'detach':
    case 'clear':
      if (m.type === 'clear') {
        turns.replaceChildren()
        input.value = ''
        submitted = ''
      }
      source = undefined
      context.hidden = true
      context.open = false
      el('#location').title = ''
      el('#location').textContent = ''
      el('#lines').textContent = ''
      el('#preview').replaceChildren()
      el('#suggestions').hidden = true
      el('#start').hidden = !!turns.childElementCount
      el('#start h2').textContent = emptyTitle
      el('#help').textContent = emptyHelp
      input.placeholder = emptyHint
      controls()
      break
    case 'history':
      for (const turn of m.turns) {
        question(turn.question, turn.source)
        const reply = node('article', 'assistant')
        reply.append(node('strong', 'author', '✦  AI'), reviewMarkdown.block(turn.answer, openSource))
        turns.append(reply)
      }
      el('#start').hidden = !!m.turns.length
      controls()
      toBottom()
      break
    case 'pending':
      if (m.inline) {
        inline = true
        submitted = m.text
        busy = true
        controls()
      }
      if (!inline) input.value = ''
      question(m.text, m.source)
      status('正在分析选区…')
      toBottom()
      break
    case 'progress':
      status(m.message)
      break
    case 'answer':
      finish(reviewMarkdown.block(m.answer, openSource))
      break
    case 'error':
      if (m.inline) {
        inline = true
        submitted = m.question
      }
      if (!inline || !input.value) input.value = submitted
      else if (m.cancelled && source) question(submitted, source)
      finish(node('div', 'notice', m.message))
      break
  }
})
controls()
api.postMessage({ type: 'ready' })
