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
function message(role, title, text, result) {
  const box = node('div', 'message ' + role)
  const caption = node('div', 'caption')
  caption.append(node('span', 'avatar', role === 'mine' ? '我' : '✦'), node('strong', '', title))
  if (result) caption.append(result)
  box.append(caption, prose(text))
  return box
}
const bar = document.querySelector('#activity')
const state = document.querySelector('#state')
const clock = document.querySelector('#clock')
const contexts = new Map()
function contextFor(section) {
  const id = section.dataset.id
  if (!section.open || !section.isConnected) return
  if (!contexts.has(id)) {
    contexts.set(id, null)
    api.postMessage({ type: 'context', id })
    return
  }
  const data = contexts.get(id)
  if (!data) return
  for (const target of section.querySelectorAll('[data-comment]')) {
    const snippet = data[target.dataset.comment]
    if (snippet && !target.dataset.loaded) {
      target.dataset.loaded = 'yes'
      showPreview(target, snippet)
    }
  }
}
const stage = document.querySelector('#stage')
const ticker = document.querySelector('#ticker')
const currentAction = ticker.firstElementChild
const reduce = window.matchMedia('(prefers-reduced-motion: reduce)')
let animation, settle
function roll() {
  animation?.cancel()
  const distance = currentAction.offsetWidth - ticker.clientWidth
  if (reduce.matches || distance <= 0) return
  animation = currentAction.animate(
    [
      { transform: 'translateX(0)', offset: 0.1 },
      { transform: 'translateX(-' + distance + 'px)', offset: 0.9 },
    ],
    { duration: Math.max(3600, distance * 24), iterations: Infinity, easing: 'linear' },
  )
}
new ResizeObserver(roll).observe(ticker)
ticker.onmouseenter = () => animation?.pause()
ticker.onmouseleave = () => animation?.play()
function showAction(text) {
  text = text.replace(/\s+/g, ' ').trim()
  const old = currentAction.textContent
  if (old === text) return
  animation?.cancel()
  clearTimeout(settle)
  currentAction.textContent = text
  if (!reduce.matches && (!old || !text.startsWith(old)))
    animation = currentAction.animate(
      [
        { transform: 'translateY(70%)', opacity: 0 },
        { transform: 'translateY(0)', opacity: 1 },
      ],
      { duration: 180 },
    )
  settle = setTimeout(roll, 700)
}
let liveById = {}
function updateStatus() {
  const active = previous.find((t) => t.state === 'running') || previous.find((t) => t.state === 'queued')
  const t = active || previous.at(-1)
  bar.hidden = !t
  if (!t) return
  bar.className = t.state
  const waiting = previous.filter((other) => other.state === 'queued' && other !== t).length
  const data = liveById[t.id]
  const status =
    t.state === 'running'
      ? 'AI 执行中'
      : t.state === 'succeeded'
        ? '已完成 · 待验收'
        : t.state === 'needs_attention'
          ? '已结束 · 需检查'
          : t.label
  const title =
    '第 ' + (previous.indexOf(t) + 1) + ' 轮 · ' + status + (waiting ? ' · ' + waiting + ' 排队' : '')
  if (stage.textContent !== title) stage.textContent = title
  const phase = data?.phase
  const action =
    data?.preview ||
    (phase === '正在运行命令'
      ? '正在运行第 ' + Math.max(1, t.commands) + ' 条命令'
      : !phase || phase === '正在分析代码'
        ? t.progress.at(-1) || phase
        : phase)
  showAction(active ? action || (t.state === 'queued' ? '等待执行' : '正在处理…') : '')
  state.title = active ? currentAction.textContent + ' · 点击定位到这一轮' : '定位到这一轮'
  state.onclick = () => focusTurn(t.id)
  const elapsed = Math.max(
    0,
    Math.floor(((t.end ? Date.parse(t.end) : Date.now()) - Date.parse(t.time)) / 1000),
  )
  clock.textContent =
    Number.isFinite(elapsed) && (active || t.end)
      ? (elapsed >= 60 ? Math.floor(elapsed / 60) + ' 分 ' : '') + (elapsed % 60) + ' 秒'
      : ''
}
setInterval(() => {
  if (!document.hidden && (bar.className === 'running' || bar.className === 'queued')) updateStatus()
}, 1000)
function turn(t, index, last) {
  const live = ['running', 'queued'].includes(t.state)
  const total = t.issues.length
  const summary = total + ' 条评论' + (t.files.length ? ' · ' + t.files.length + ' 个文件' : '')
  const section = fold('第 ' + (index + 1) + ' 轮', summary, 'turn')
  section.dataset.id = t.id
  section.open = last || live
  const header = section.firstElementChild
  header.append(node('span', 'badge ' + t.state, t.label))
  const info = node('div', 'info meta')
  info.append(node('span', '', t.provider + ' · ' + t.model))
  if (t.session && (t.state !== 'queued' || t.session !== '独立运行'))
    info.append(node('span', 'session', t.session))
  if (t.time)
    info.append(
      node(
        'time',
        '',
        new Date(t.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
      ),
    )
  const raw = node('button', 'raw', '原始 JSON')
  raw.title = '查看原始任务数据，用于排查问题'
  raw.onclick = () => api.postMessage({ type: 'raw', id: t.id })
  info.append(raw)
  section.append(info)
  if (t.adjustment && total > 1) section.append(message('mine', '我的批量要求', t.adjustment))
  for (const warning of t.warnings)
    if (warning !== '未检测到改动' || !t.issues.some((c) => c.label === '未检测到改动'))
      section.append(prose(warning, 'alert'))
  const issues = node('div', 'issues')
  for (const c of [...t.issues].sort(
    (a, b) => Number(a.outcome === 'fixed') - Number(b.outcome === 'fixed'),
  )) {
    const item = node('article')
    const loc = node('button', 'location')
    loc.title = '在代码编辑器中定位 · ' + c.path + ' ' + c.location
    loc.onclick = () => api.postMessage({ type: 'source', id: t.id, commentId: c.id })
    const path = node('span', 'filename', c.path)
    loc.append(
      node('span', 'glyph', '‹/›'),
      path,
      node('span', 'lines', (c.historical ? '原位置 · ' : '') + c.location),
      node('span', 'arrow', '↗'),
    )
    item.append(loc)
    const display = node('div')
    display.dataset.comment = c.id
    item.append(display)
    const code = node('pre', 'snippet')
    for (const [offset, line] of (c.code || []).entries()) {
      const row = node('div')
      row.append(node('span', 'lineno', String(c.line + offset)), node('span', '', line))
      code.append(row)
    }
    if (c.truncated) code.append(node('span', 'meta', '　…'))
    if (c.code?.some(Boolean)) display.append(code)
    const original = message(
      c.finding ? 'ai finding' : 'mine',
      c.finding ? 'AI 初审意见' : '我的评论',
      c.body,
    )
    item.append(original)
    if (t.adjustment && total === 1) {
      if (!c.finding) original.append(node('strong', 'follow', '我的补充'), prose(t.adjustment))
      else item.append(message('mine', '我的补充', t.adjustment))
    }
    if (c.report) {
      const result = node('span', 'result ' + (c.label === '未检测到改动' ? 'blocked' : c.outcome), c.label)
      item.append(message('ai', t.provider === '手动' ? '处理结果' : 'AI 回复', c.report, result))
    }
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
  if (live || t.progress.length || t.commands || t.tools) {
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
  section.ontoggle = () => contextFor(section)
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
    updateStatus()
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
    contextFor(current)
  })
  while (main.children.length > turns.length) main.lastElementChild.remove()
  previous = turns
  updateStatus()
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
  if (m.type === 'context') {
    contexts.set(m.id, m.contexts)
    if (contexts.size > 12) contexts.delete(contexts.keys().next().value)
    const section = Array.from(main.children).find((e) => e.dataset.id === m.id)
    if (section) contextFor(section)
    return
  }
  if (m.type === 'activity') {
    const index = previous.findIndex((t) => t.id === m.id)
    if (index < 0 || previous[index].end) return
    liveById[m.id] = m.state
    if (m.turn) {
      const old = previous[index]
      const t = { ...old, ...m.turn }
      // Patch counters and the active line in place. Preserve focus and code scroll.
      if (old.state !== t.state || old.session !== t.session) {
        const next = previous.slice()
        next[index] = t
        renderTurns(next)
      } else {
        previous[index] = t
        const log = main.children[index].querySelector('.log')
        if (log) {
          log.querySelector('summary .meta').textContent = [
            t.commands ? '命令 ' + t.commands : '',
            t.failed ? '非零退出 ' + t.failed : '',
            t.tools ? '工具 ' + t.tools : '',
          ]
            .filter(Boolean)
            .join(' · ')
          if (t.progress.length > old.progress.length) {
            if (!old.progress.length) log.querySelector('p')?.remove()
            log.append(prose(t.progress.at(-1)))
          }
        }
      }
    }
    updateStatus()
    return
  }
  if (m.type === 'turns') {
    liveById = m.live || {}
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
      message('mine', '我的问题', m.question),
      message('ai', 'AI 回复', m.answer),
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
