const api = acquireVsCodeApi()
const el = (s) => document.querySelector(s)
const input = el('textarea'),
  turns = el('#turns'),
  statusLine = el('#status'),
  send = el('#send')
let busy = false,
  inline = false,
  submitted = ''
function node(tag, text) {
  const x = document.createElement(tag)
  x.textContent = text
  return x
}
const label = (s) => s.path + ' · L' + s.line + (s.end === s.line ? '' : '–' + s.end)
function setBusy(value, message) {
  busy = value
  input.disabled = value
  send.textContent = value ? '停止' : '发送'
  el('#clear').disabled = value
  statusLine.textContent = message
  if (!value) input.focus()
}
function scroll() {
  el('main').scrollTop = el('main').scrollHeight
}
function addTurn(who, text) {
  const box = node('article', '')
  box.append(node('strong', who), node('div', text))
  turns.append(box)
  el('#start').hidden = true
  scroll()
  return box.lastElementChild
}
function renderAnswer(answer) {
  const out = addTurn('AI', '')
  // No HTML or arbitrary URLs from model output. Only the host can resolve a source path.
  for (const [i, part] of answer.split('```').entries()) {
    if (i % 2) {
      out.append(node('pre', part.replace(/^[\w+-]*\n/, '')))
      continue
    }
    let offset = 0
    for (const match of part.matchAll(/`([^`\n]+):(\d+)`|`([^`\n]+)`|\*\*([^\n*]+)\*\*/g)) {
      out.append(part.slice(offset, match.index))
      if (match[1]) {
        const link = node('button', match[1] + ':' + match[2])
        link.className = 'reference'
        link.onclick = () => api.postMessage({ type: 'open', path: match[1], line: Number(match[2]) })
        out.append(link)
      } else out.append(node(match[3] ? 'code' : 'b', match[3] || match[4]))
      offset = match.index + match[0].length
    }
    out.append(part.slice(offset))
  }
  scroll()
}
el('form').onsubmit = (e) => {
  e.preventDefault()
  if (busy) {
    api.postMessage({ type: 'stop' })
    return
  }
  inline = false
  submitted = input.value.trim()
  if (!submitted) return
  setBusy(true, '正在准备问题…')
  api.postMessage({ type: 'ask', text: submitted })
}
input.onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault()
    el('form').requestSubmit()
  }
}
el('#clear').onclick = () => api.postMessage({ type: 'clear' })
el('#suggestions').onclick = (e) => {
  if (!busy && e.target.tagName === 'BUTTON') {
    input.value = e.target.textContent
    input.focus()
  }
}
window.addEventListener('message', ({ data: m }) => {
  switch (m.type) {
    case 'source':
      el('#location').textContent = label(m.source)
      el('#preview').textContent = m.source.text
      if (m.question) {
        inline = true
        submitted = m.question
        setBusy(true, '正在准备问题…')
      } else input.focus()
      break
    case 'preview':
      showPreview(el('#preview'), m.preview)
      break
    case 'clear':
      turns.replaceChildren()
      el('#start').hidden = false
      setBusy(false, '上下文已清空')
      break
    case 'pending':
      if (!inline) input.value = ''
      addTurn('你 · ' + label(m.source), m.text)
      statusLine.textContent = '正在分析选区…'
      break
    case 'progress':
      statusLine.textContent = m.message
      break
    case 'answer':
      renderAnswer(m.answer)
      setBusy(false, '最近 6 轮对话将用于追问')
      break
    case 'error':
      if (!inline || !input.value) input.value = submitted
      else if (m.cancelled) addTurn('未发送的问题', submitted)
      setBusy(false, m.message)
      break
  }
})
api.postMessage({ type: 'ready' })
