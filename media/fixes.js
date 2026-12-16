const api = acquireVsCodeApi()
const main = document.querySelector('main')
function node(tag, cls, text) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}
// Model prose is text, even when it contains HTML. Only style inline code.
function prose(text, cls = '') {
  const e = node('p', cls)
  for (const [i, part] of text.split(/`([^`\n]+)`/g).entries())
    e.append(i % 2 ? node('code', '', part) : part)
  return e
}
function fold(title, meta, cls) {
  const d = node('details', cls)
  const h = node('summary')
  h.append(node('strong', '', title), node('span', 'meta', meta))
  d.append(h)
  return d
}
function turn(t, index, last) {
  const live = ['running', 'queued'].includes(t.state)
  const fixed = t.issues.filter((c) => c.outcome === 'fixed').length
  const total = t.issues.length
  const summary = t.issues.some((c) => c.outcome)
    ? [fixed + ' 条已修复', total > fixed ? total - fixed + ' 条待处理' : ''].filter(Boolean).join(' · ')
    : total + ' 条评论'
  const section = fold('第 ' + (index + 1) + ' 轮', summary, 'turn')
  section.dataset.id = t.id
  section.open = last || live
  const header = section.firstElementChild
  header.append(node('span', 'badge ' + t.state, t.label))
  const info = node('div', 'info')
  info.append(node('strong', '', t.provider), node('span', 'meta', t.model))
  if (t.time)
    info.append(
      node(
        'time',
        'meta',
        new Date(t.time).toLocaleString('zh-CN', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        }),
      ),
    )
  const raw = node('button', 'raw', '原始 JSON')
  raw.title = '查看原始任务数据，用于排查问题'
  raw.onclick = () => api.postMessage({ type: 'raw', id: t.id })
  info.append(raw)
  section.append(info)
  if (t.adjustment) {
    const instruction = node('div', 'adjustment')
    instruction.append(node('strong', '', '补充要求'), prose(t.adjustment))
    section.append(instruction)
  }
  for (const warning of t.warnings) section.append(prose(warning, 'alert'))
  if (live)
    section.append(
      prose(
        t.progress.at(-1) || (t.state === 'queued' ? '等待工作树空闲…' : '正在分析评论与相关代码…'),
        'live',
      ),
    )
  const issues = node('div', 'issues')
  // Keep the original number while bringing blockers to the top.
  for (const c of [...t.issues].sort(
    (a, b) => Number(a.outcome === 'fixed') - Number(b.outcome === 'fixed'),
  )) {
    const item = node('article')
    const loc = node('div', 'location')
    const file = node('span', 'filename', c.path.split('/').at(-1))
    file.title = c.path
    loc.append(
      node('span', 'number', '#' + c.number),
      file,
      node('span', 'meta', (c.historical ? '原位置 · ' : '') + c.location),
    )
    if (c.label) loc.append(node('span', 'result ' + c.outcome, c.label))
    item.append(loc, prose(c.body, 'request'))
    if (c.report) item.append(prose(c.report, 'reply ' + c.outcome))
    issues.append(item)
  }
  section.append(issues)
  if (t.files.length) {
    const extra = t.files.filter((f) => f.extra).length
    const files = fold(
      '文件变更 · ' + t.files.length,
      extra ? '额外 ' + extra + ' 个文件' : '点击文件查看差异',
      'files',
    )
    files.open = true
    for (const f of [...t.files].sort((a, b) => Number(!!b.extra) - Number(!!a.extra))) {
      const button = node('button', 'file')
      button.type = 'button'
      button.title = '查看本轮差异 · ' + f.path
      button.append(
        node('span', 'meta', f.status),
        node('span', 'path', f.from ? f.from + ' → ' + f.path : f.path),
      )
      if (f.extra) button.append(node('span', 'tag', f.extra))
      button.append(node('span', 'arrow', '↗'))
      button.onclick = () => api.postMessage({ type: 'diff', id: t.id, path: f.path })
      files.append(button)
    }
    section.append(files)
  }
  if (t.tests.length) {
    const ok = t.tests.filter((x) => x.exitCode === 0).length
    const skip = t.tests.filter((x) => x.exitCode === null).length
    const fail = t.tests.length - ok - skip
    const tests = fold(
      '测试与检查',
      [ok ? '通过 ' + ok : '', fail ? '失败 ' + fail : '', skip ? '未运行 ' + skip : '']
        .filter(Boolean)
        .join(' · '),
      'tests',
    )
    if (fail) tests.classList.add('failed')
    for (const x of t.tests) {
      const row = node('div', 'test')
      const label = x.exitCode === 0 ? '通过' : x.exitCode === null ? '未运行' : '失败 · ' + x.exitCode
      row.append(
        node('b', x.exitCode === 0 ? 'fixed' : 'blocked', label),
        node('code', '', x.command),
        prose(x.summary),
      )
      tests.append(row)
    }
    section.append(tests)
  }
  if (t.progress.length || t.commands || t.tools) {
    const log = fold(
      '执行过程',
      [
        t.commands ? '命令 ' + t.commands : '',
        t.failed ? '非零退出 ' + t.failed : '',
        t.tools ? '工具 ' + t.tools : '',
      ]
        .filter(Boolean)
        .join(' · '),
      'log',
    )
    for (const message of t.progress) log.append(prose(message))
    if (!t.progress.length) log.append(prose('本轮暂无其他进展说明。'))
    section.append(log)
  }
  if (t.files.length || t.tests.length)
    section.append(node('footer', 'meta', '改动可能包含同时进行的编辑，测试结果由 AI 提供。'))
  return section
}
let previous = []
function renderTurns(turns) {
  if (!Array.isArray(turns)) return
  const bottom = document.documentElement.scrollHeight - window.scrollY - window.innerHeight < 48
  if (!turns.length) {
    main.replaceChildren(
      node('h2', '', '还没有修复记录'),
      prose('在行号旁点「+」，输入评论后选择「保存并修复」。也可以一次派发多条草稿。'),
    )
    previous = []
    return
  }
  if (!previous.length) main.replaceChildren()
  const appended = turns.length > previous.length
  turns.forEach((t, i) => {
    const old = main.children[i]
    if (old && JSON.stringify(previous[i]) === JSON.stringify(t)) {
      if (appended && i === previous.length - 1 && !['running', 'queued'].includes(t.state))
        old.open = false
      return
    }
    const current = turn(t, i, i === turns.length - 1)
    if (old) {
      if (old.dataset.id === t.id) {
        current.open = old.open
        for (const d of current.querySelectorAll('details')) {
          const before = old.querySelector('details.' + d.classList[0])
          if (before) d.open = before.open
        }
      }
      old.replaceWith(current)
    } else main.append(current)
  })
  while (main.children.length > turns.length) main.lastElementChild.remove()
  previous = turns
  if (appended) main.lastElementChild.scrollIntoView({ block: 'start' })
  else if (bottom && turns.at(-1).state === 'running' && main.lastElementChild.querySelector('.log[open]'))
    window.scrollTo(0, document.documentElement.scrollHeight)
}

const form = document.querySelector('form'),
  selector = document.querySelector('#scope'),
  input = document.querySelector('textarea'),
  ask = document.querySelector('#ask'),
  adjust = document.querySelector('#adjust'),
  hint = document.querySelector('#hint'),
  discussion = document.querySelector('#discussion')
const shortcut = navigator.platform.includes('Mac') ? 'Cmd' : 'Ctrl'
let pending = '',
  writable = false
function controls(message) {
  const targets = previous.filter((t) => selector.value === 'all' || selector.value === t.id)
  const count = new Set(targets.flatMap((t) => t.eligible)).size
  document.querySelector('#count').textContent = writable ? count + ' 条可调整' : '只读'
  const busy = !!pending
  selector.disabled = busy
  input.disabled = busy
  ask.textContent = pending === 'ask' ? '停止' : '只读提问'
  ask.disabled = pending === 'adjust'
  adjust.disabled = busy || !count || !writable
  adjust.title = adjust.disabled
    ? '只对已返回结果且未解决的评论继续修复'
    : '让项目 AI 直接修改代码 · ' + shortcut + '+Enter'
  hint.textContent =
    message ||
    (busy ? '处理中…' : adjust.disabled ? 'Enter 提问' : 'Enter 提问 · ' + shortcut + '+Enter 修复')
}
function focusTurn(id) {
  const active = Array.from(main.children).find((e) => e.dataset.id === id)
  if (!active) return
  active.open = true
  active.scrollIntoView({ block: 'start' })
}
selector.onchange = () => {
  controls()
  if (selector.value !== 'all') focusTurn(selector.value)
}
function send(type) {
  if (pending === 'ask' && type === 'ask') {
    api.postMessage({ type: 'stop' })
    return
  }
  if (pending || (type === 'adjust' && adjust.disabled)) return
  const text = input.value.trim()
  if (!text) {
    input.focus()
    return
  }
  pending = type
  controls(type === 'ask' ? '正在查阅修复记录…' : '正在派发…')
  api.postMessage({ type, scope: selector.value, text })
}
form.onsubmit = (e) => {
  e.preventDefault()
  send('ask')
}
adjust.onclick = () => send('adjust')
input.onkeydown = (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return
  e.preventDefault()
  send(e.ctrlKey || e.metaKey ? 'adjust' : 'ask')
}
window.addEventListener('message', ({ data: m }) => {
  if (m.type === 'turns') {
    const old = selector.value
    writable = m.writable
    const added = m.turns.length > previous.length
    renderTurns(m.turns)
    form.hidden = !previous.length
    const all = new Option('全部修复', 'all')
    selector.replaceChildren(
      all,
      ...previous
        .map((t, i) => new Option('第 ' + (i + 1) + ' 轮 · ' + t.issues.length + ' 条评论', t.id))
        .reverse(),
    )
    selector.value =
      m.focus || ((!added || pending || input.value) && old ? old : previous.at(-1)?.id || 'all')
    if (m.focus) focusTurn(m.focus)
    controls()
    return
  }
  if (m.type === 'progress') {
    controls(m.message)
    return
  }
  if (!['error', 'submitted', 'answer'].includes(m.type)) return
  if (m.type === 'answer') {
    const box = node('article')
    const n = previous.findIndex((t) => t.id === m.scope)
    box.append(
      node('strong', 'meta', '只读问答 · ' + (n < 0 ? '全部修复' : '第 ' + (n + 1) + ' 轮')),
      prose(m.question, 'request'),
      prose(m.answer, 'reply answer'),
    )
    discussion.append(box)
    box.scrollIntoView({ block: 'start' })
  }
  if (m.type === 'submitted') {
    selector.value = previous.at(-1)?.id || 'all'
    focusTurn(selector.value)
  }
  if (m.type !== 'error') input.value = ''
  pending = ''
  controls(m.type === 'error' ? m.message : '')
  input.focus({ preventScroll: true })
})
api.postMessage({ type: 'ready' })
