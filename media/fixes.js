const api = acquireVsCodeApi()
const main = document.querySelector('main')
function node(tag, cls, text) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}
function markdown(text) {
  const block = reviewMarkdown.block(text, (path, line) =>
    api.postMessage({ type: 'open', path, line, id: block.closest('.run')?.dataset.id }),
  )
  return block
}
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
  box.append(caption, role.startsWith('ai') ? markdown(text) : prose(text))
  return box
}
const bar = document.querySelector('#activity')
const state = document.querySelector('#state')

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
  const stop = document.querySelector('#stop')
  stop.hidden = !active?.cancellable
  if (active) {
    stop.disabled = active.stopping
    stop.textContent = active.stopping ? '正在停止…' : active.state === 'queued' ? '取消排队' : '停止'
    stop.onclick = () => api.postMessage({ type: 'stop', id: active.id })
  }
  bar.hidden = !active
  if (!active) {
    showAction('')
    return
  }
  const t = active
  bar.className = t.state
  const waiting = previous.filter((other) => other.state === 'queued' && other !== t).length
  const data = liveById[t.id]
  const status = t.state === 'running' ? 'AI 执行中' : t.label
  const title =
    '第 ' +
    (t.round?.number ?? previous.indexOf(t) + 1) +
    ' 轮 · ' +
    status +
    (waiting ? ' · ' + waiting + ' 排队' : '')
  if (stage.textContent !== title) stage.textContent = title
  const phase = data?.phase
  const action = data?.preview || (!phase || phase === '正在分析代码' ? t.progress.at(-1) || phase : phase)
  showAction(action || (t.state === 'queued' ? '等待执行' : '正在处理…'))
  state.title = currentAction.textContent + ' · 点击定位到这一轮'
  state.onclick = () => focusTurn(t.id)
}
function duration(group) {
  let ms = 0,
    timed = false
  for (const t of group) {
    if (t.state === 'queued' || !t.time) continue
    const delta = (t.end ? Date.parse(t.end) : Date.now()) - Date.parse(t.started || t.time)
    if (Number.isFinite(delta)) {
      ms += Math.max(0, delta)
      timed = true
    }
  }
  if (!timed) return ''
  const elapsed = Math.floor(ms / 1000)
  return (elapsed >= 60 ? Math.floor(elapsed / 60) + ' 分 ' : '') + (elapsed % 60) + ' 秒'
}
function tick() {
  if (document.hidden) return
  for (const section of main.querySelectorAll('.turn[data-state="running"]')) {
    section.querySelector('.duration').textContent = duration(
      previous.filter((t) => groupId(t) === section.dataset.id),
    )
  }
}
setInterval(tick, 1000)
document.addEventListener('visibilitychange', tick)
function renderSteps(box, steps) {
  const children = Array.from(box.children)
  for (const [i, step] of steps.entries()) {
    const previous = children[i]
    const label = step.items.at(-1)
    if (
      previous?.dataset.step === step.type &&
      previous.dataset.count === String(step.items.length) &&
      previous.dataset.last === label
    )
      continue
    let row
    if (step.type === 'supplement') row = message('mine', '我的补充 · 已送达本轮', label)
    else if (step.type === 'note') {
      row = node('div', 'commentary')
      row.append(node('span', 'avatar', '✦'), markdown(label))
      row.setAttribute('aria-label', 'AI 进展')
    } else {
      const actions = step.items
      const counts = new Map()
      for (const action of actions) {
        const kind = action.startsWith('读取 ')
          ? '读取文件'
          : action.startsWith('修改文件')
            ? '修改文件'
            : action.startsWith('调用 ')
              ? '调用工具'
              : action
        counts.set(kind, (counts.get(kind) || 0) + 1)
      }
      const title =
        actions.length > 1
          ? Array.from(counts, ([name, n]) => name + (n > 1 ? ' × ' + n : '')).join(' · ')
          : actions[0] || '命令结果'
      row = fold(title, '', 'operations')
      row.open = previous?.open ?? false
      for (const action of step.items) row.append(prose(action))
    }
    row.dataset.step = step.type
    row.dataset.count = step.items.length
    row.dataset.last = label
    if (previous) previous.replaceWith(row)
    else box.append(row)
  }
  while (box.children.length > steps.length) box.lastElementChild.remove()
}
function run(t, follow) {
  const total = t.issues.length
  const section = node('div', 'run')
  section.dataset.id = t.id
  if (follow) section.append(message('mine', '我的补充', t.adjustment))
  const info = node('div', 'info meta')
  info.append(node('span', '', t.provider + ' · ' + t.model))
  if (t.session && (t.state !== 'queued' || t.session !== '独立运行')) {
    const badge = node('span', 'session', [t.session, t.sessionInfo?.tag].filter(Boolean).join(' · '))
    badge.title = t.sessionInfo?.reason || '相同标识表示沿用同一 Codex 会话'
    info.append(badge)
  }
  if (t.time)
    info.append(
      node(
        'time',
        '',
        new Date(t.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
      ),
    )
  if (t.cancellable) {
    const stop = node(
      'button',
      'raw stop',
      t.stopping
        ? '正在停止…'
        : t.state === 'queued'
          ? '取消排队'
          : t.state === 'running'
            ? '停止'
            : '取消任务',
    )
    stop.disabled = t.stopping
    stop.onclick = () => api.postMessage({ type: 'stop', id: t.id })
    info.append(stop)
  }
  if (writable && (t.eligible.length || t.acceptsInput)) {
    const reply = node('button', 'reply-round', '回复本轮')
    reply.title = t.acceptsInput
      ? '给本轮修复补充要求'
      : '仅对本轮 ' + t.eligible.length + ' 条未解决的评论发送指令'
    reply.onclick = () => choose(t.id)
    info.append(reply)
  }
  const raw = node('button', 'raw', '原始 JSON')
  raw.title = '查看原始任务数据，用于排查问题'
  raw.onclick = () => api.postMessage({ type: 'raw', id: t.id })
  info.append(raw)
  section.append(info)
  if (!follow) {
    const issues = node('div', 'issues')
    for (const c of t.issues) {
      const item = node('article')
      const loc = node('button', 'location')
      loc.title = '查看改动或定位源码 · ' + c.path + ' ' + c.location
      loc.onclick = () => api.postMessage({ type: 'source', id: t.id, commentId: c.id })
      const path = node('span', 'filename')
      for (const [i, part] of c.path.split('/').entries()) {
        if (i) path.append('/', node('wbr'))
        path.append(part)
      }
      loc.append(
        node('span', 'glyph', '‹/›'),
        path,
        node('span', 'lines', (c.historical ? '原位置 · ' : '') + c.location),
        node('span', 'arrow', '↗'),
      )
      if (total > 1) loc.prepend(node('span', 'number', '#' + c.number))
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
      issues.append(item)
    }
    section.append(issues)
    if (t.adjustment && total > 1) section.append(message('mine', '我的批量要求', t.adjustment))
  }
  if (t.queuedText) {
    const queued = message('mine', '我的补充 · 本轮完成后发送', t.queuedText)
    const withdraw = node('button', 'raw', '撤回排队补充')
    withdraw.onclick = () => api.postMessage({ type: 'supplement', scope: t.id, text: '' })
    queued.append(withdraw)
    section.append(queued)
  }
  const timeline = node('div', 'timeline')
  renderSteps(timeline, t.steps ?? [])
  section.append(timeline)
  for (const c of t.issues) {
    if (!c.report) continue
    const result = node(
      'span',
      'result ' + (['未检测到改动', '需重新验收', '需检查'].includes(c.label) ? 'blocked' : c.outcome),
      c.label,
    )
    const reply = message('ai final', t.provider === '手动' ? '处理结果' : 'AI 回复', c.report, result)
    if (total > 1) {
      const source = node(
        'button',
        'raw reference',
        '#' + c.number + ' · ' + c.path.split('/').at(-1) + ' ' + c.location,
      )
      source.title = c.path
      source.onclick = () => api.postMessage({ type: 'source', id: t.id, commentId: c.id })
      reply.querySelector('.caption').insertBefore(source, result)
    }
    if (writable && t.eligible.includes(c.id)) {
      const footer = node('div', 'check-fix')
      const button = node('button', 'raw', '验收这条 →')
      button.onclick = () => api.postMessage({ type: 'acceptance', id: t.id, commentId: c.id })
      footer.append(node('span', 'meta', c.evidence ?? '请核对修复结果'), button)
      reply.append(footer)
    }
    section.append(reply)
  }
  for (const warning of t.warnings)
    if (warning !== '未检测到改动' || !t.issues.some((c) => c.label === '未检测到改动'))
      section.append(prose(warning, 'alert'))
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
      button.title = '查看最新差异 · ' + f.path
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
  if (t.files.length || t.tests.length)
    section.append(node('footer', 'meta', '改动可能包含同时进行的编辑，测试结果由 AI 提供。'))
  return section
}
const groupId = (t) => t.round?.root ?? t.id
function groups(turns) {
  const result = new Map()
  for (const t of turns) {
    const id = groupId(t)
    if (!result.has(id)) result.set(id, [])
    result.get(id).push(t)
  }
  return result
}
function frame(group, index, last) {
  const root = group[0],
    latest = group.at(-1)
  const files = new Set(group.flatMap((t) => t.files.map((f) => f.path))).size
  const summary = [
    root.issues.length + ' 条评论',
    files && files + ' 个文件',
    group.length > 1 && group.length - 1 + ' 次补充',
  ]
    .filter(Boolean)
    .join(' · ')
  const section = fold('第 ' + (root.round?.number ?? index + 1) + ' 轮', summary, 'turn')
  section.dataset.id = root.id
  section.dataset.state = latest.state
  section.open = last || ['running', 'queued'].includes(latest.state)
  const clock = node('span', 'duration', duration(group))
  clock.title = '累计执行时间，不含等待补充的时间'
  section.firstElementChild.append(clock, node('span', 'badge ' + latest.state, latest.label))
  group.forEach((t, i) => section.append(run(t, i > 0)))
  section.ontoggle = () => contextFor(section)
  return section
}
function runElement(id) {
  return Array.from(main.querySelectorAll('.run')).find((el) => el.dataset.id === id)
}
function toBottom() {
  window.scrollTo(0, document.documentElement.scrollHeight)
  requestAnimationFrame(() => window.scrollTo(0, document.documentElement.scrollHeight))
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
  const existing = main.querySelectorAll(':scope > .turn')

  const oldGroups = groups(previous)
  const grouped = groups(turns)
  Array.from(grouped.values()).forEach((group, i) => {
    const old = existing[i]
    const id = group[0].id
    const prior = oldGroups.get(id)
    if (old?.dataset.id === id && JSON.stringify(prior) === JSON.stringify(group)) return
    const current = frame(group, i, group.at(-1) === turns.at(-1))
    if (old) {
      if (old.dataset.id === id) {
        current.open = old.open || group.length > prior.length
        const previousDetails = old.querySelectorAll('details')
        for (const [j, d] of current.querySelectorAll('details').entries()) {
          const before = previousDetails[j]?.classList.contains(d.classList[0]) && previousDetails[j]
          if (before) d.open = before.open
        }
      }
      old.replaceWith(current)
    } else main.append(current)
    contextFor(current)
  })
  for (const extra of Array.from(existing).slice(grouped.size)) extra.remove()
  previous = turns
  updateStatus()
  if (bottom) toBottom()
}

const form = document.querySelector('form'),
  input = document.querySelector('textarea'),
  askSeparate = document.querySelector('#askSeparate'),
  send = document.querySelector('#adjust'),
  batch = document.querySelector('#batch'),
  target = document.querySelector('#target'),
  error = document.querySelector('#error')
let pending = false,
  writable = false,
  scope = '',
  draftIds
function defaultScope(preferred) {
  const available = (t) => (t.acceptsInput && !t.stopping && t.issues.length) || t.eligible.length
  return (
    (previous.find((t) => t.id === preferred && available(t)) ?? previous.findLast(available))?.id ?? ''
  )
}
function ids() {
  const live = inFlight()
  if (live) return live.issues.map((c) => c.id)
  return previous.filter((t) => scope === 'all' || scope === t.id).flatMap((t) => t.eligible)
}
function inFlight() {
  return previous.find((t) => t.id === scope && t.acceptsInput && !t.stopping)
}
function controls() {
  const selected = ids()
  const index = previous.findIndex((t) => t.id === scope)
  const count = selected.length
  const total = previous.reduce((n, t) => n + t.eligible.length, 0)
  const changed = draftIds && JSON.stringify(draftIds) !== JSON.stringify(selected)
  const title = scope === 'all' ? '全部修复' : '第 ' + (previous[index]?.round?.number ?? index + 1) + ' 轮'
  target.textContent = changed
    ? '范围已变化，请重新选择'
    : count
      ? title + ' · ' + count + ' 条'
      : total
        ? '点「回复本轮」选择目标'
        : '暂无可调整的评论'
  batch.hidden = pending || !total || (!changed && scope !== 'all' && total === count)
  batch.textContent = scope === 'all' ? '仅回复最近一轮' : '调整全部 ' + total + ' 条'
  input.disabled = pending
  const questionIndex = index >= 0 ? index : previous.length - 1
  const questionNumber = previous[questionIndex]?.round?.number ?? questionIndex + 1
  askSeparate.disabled = pending || questionIndex < 0 || !input.value.trim()
  askSeparate.title = 'Ctrl+Enter · 就第 ' + questionNumber + ' 轮向问答模型提问，只读，不修改代码'
  if ((!count || !writable) && !changed) target.textContent = '第 ' + questionNumber + ' 轮 · 仅可提问'
  send.hidden = !writable
  input.placeholder =
    count && writable ? '补充修改要求，或 Ctrl+Enter 单独提问…' : '输入问题，Ctrl+Enter 单独提问…'
  send.disabled = pending || !count || !writable || !input.value.trim() || !!changed
  const live = inFlight()
  const direct = live && liveById[live.id]?.steerable
  if (live) {
    input.placeholder = direct ? '补充或调整当前修复…' : '本轮结束后，继续修复这批评论…'
    target.textContent = title + (direct ? ' · 直接补充到本轮' : ' · 完成后自动发送')
    batch.hidden = true
  }
  send.textContent = scope === 'all' ? '统一调整' : live && !direct ? '排队补充' : '补充本轮'
  send.title = '向项目 AI 发送修复指令，允许修改代码。Enter 发送，Shift+Enter 换行'
  for (const section of main.querySelectorAll('.run')) {
    const button = section.querySelector('.reply-round')
    if (button) {
      button.disabled = pending
      button.setAttribute('aria-pressed', String(!changed && scope === section.dataset.id))
    }
  }
}
function choose(id) {
  if (pending) return
  scope = id
  draftIds = input.value.trim() ? ids() : undefined
  error.hidden = true
  controls()
  input.focus({ preventScroll: true })
}
batch.onclick = () => choose(scope === 'all' ? previous.findLast((t) => t.eligible.length)?.id : 'all')
input.oninput = () => {
  if (!input.value.trim()) {
    draftIds = undefined
    if (!ids().length) scope = defaultScope()
  } else if (!draftIds && ids().length) draftIds = ids()
  controls()
}
function scrollToLatest() {
  const last = previous.at(-1)
  if (last && groupId(last) !== main.lastElementChild?.dataset.id) {
    requestAnimationFrame(() => focusTurn(last.id))
  } else toBottom()
}
function focusTurn(id) {
  const active = runElement(id)
  if (!active) return
  active.closest('.turn').open = true
  active.scrollIntoView({ block: 'start' })
}
askSeparate.onclick = () => {
  controls()
  if (askSeparate.disabled) return
  pending = true
  error.hidden = true
  controls()
  const turn = previous.find((t) => t.id === scope) ?? previous.at(-1)
  api.postMessage({ type: 'askSeparate', scope: turn.id, text: input.value.trim() })
}
form.onsubmit = (e) => {
  e.preventDefault()
  controls()
  if (send.disabled) return
  pending = true
  error.hidden = true
  controls()
  if (inFlight())
    api.postMessage({
      type: 'supplement',
      scope,
      text: input.value.trim(),
      steer: !!liveById[scope]?.steerable,
    })
  else api.postMessage({ type: 'adjust', scope, ids: ids(), text: input.value.trim() })
}
input.onkeydown = (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return
  e.preventDefault()
  if (e.ctrlKey || e.metaKey) askSeparate.click()
  else form.requestSubmit()
}
window.addEventListener('message', ({ data: m }) => {
  if (m.type === 'context') {
    contexts.set(m.id, m.contexts)
    if (contexts.size > 12) contexts.delete(contexts.keys().next().value)
    const section = Array.from(main.children).find((e) => e.dataset.id === m.id)
    const pinned = document.documentElement.scrollHeight - window.scrollY - window.innerHeight < 60
    if (section) contextFor(section)
    if (pinned) toBottom()
    return
  }
  if (m.type === 'activity') {
    const index = previous.findIndex((t) => t.id === m.id)
    if (index < 0 || previous[index].end) return
    const wasSteerable = liveById[m.id]?.steerable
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
        const timeline = runElement(m.id)?.querySelector('.timeline')
        if (timeline) {
          const pinned = document.documentElement.scrollHeight - window.scrollY - window.innerHeight < 48
          renderSteps(timeline, t.steps ?? [])
          if (pinned) window.scrollTo(0, document.documentElement.scrollHeight)
        }
      }
    }
    updateStatus()
    if (wasSteerable !== m.state?.steerable) controls()
    return
  }
  if (m.type === 'turns') {
    liveById = m.live || {}
    writable = m.writable
    const added = m.turns.length > previous.length
    renderTurns(m.turns)
    form.hidden = !previous.length
    // A resolved, cancelled or superseded last turn cannot receive a follow-up.
    // Never silently redirect an existing draft to a different set of comments.
    if (!draftIds && !pending && (m.focus || added || !ids().length)) scope = defaultScope(m.focus)
    if (m.focus) requestAnimationFrame(() => focusTurn(m.focus))
    else if (added) scrollToLatest()
    controls()
    return
  }
  if (m.type !== 'submitted' && m.type !== 'asked' && m.type !== 'error') return
  pending = false
  if (m.type === 'submitted' || m.type === 'asked') {
    scope = defaultScope(m.type === 'asked' ? scope : m.scope)
    input.value = ''
    draftIds = undefined
    scrollToLatest()
  } else {
    error.textContent = m.message
    error.hidden = false
  }
  controls()
  input.focus({ preventScroll: true })
})
api.postMessage({ type: 'ready' })
