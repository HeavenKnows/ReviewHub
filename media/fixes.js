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
  const id = section.dataset.context
  if (!id || !section.open || !section.isConnected) return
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
    if (active.issues.length > 1 && !active.stopping) stop.textContent = '停止整批'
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
    (t.issues.length > 1 ? t.issues.length + ' 条评论' : locationLabel(t.issues[0])) +
    ' · ' +
    status +
    (waiting ? ' · ' + waiting + ' 排队' : '')
  if (stage.textContent !== title) stage.textContent = title
  const phase = data?.phase
  const action = data?.preview || (!phase || phase === '正在分析代码' ? t.progress.at(-1) || phase : phase)
  showAction(action || (t.state === 'queued' ? '等待执行' : '正在处理…'))
  state.title = currentAction.textContent + (t.inspection ? ' · 查看初审' : ' · 查看关联评论')
  state.onclick = () => focusComment(t.issues.find((c) => c.id === scope)?.id ?? t.issues[0]?.id)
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
    section.querySelector('.duration').textContent = duration(threads.get(section.dataset.id) ?? [])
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
    if (step.type === 'supplement') row = message('mine', '我的补充 · 已送达', label)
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
function run(t, follow, latest) {
  const issue = t.issues[0]
  const total = t.issues.length
  const section = node('div', 'run')
  section.dataset.id = t.id
  if (follow && t.adjustment)
    section.append(message('mine', t.shared ? '统一调整' : '我的补充', t.adjustment))
  if (follow && !t.adjustment) section.append(message('mine', '重新提交评论', issue.body))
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
            : '取消修复',
    )
    if (t.shared && !t.stopping) stop.textContent = '停止整批'
    stop.disabled = t.stopping
    stop.onclick = () => api.postMessage({ type: 'stop', id: t.id })
    info.append(stop)
  }
  if (latest && !t.inspection) {
    const canFix = writable && (t.eligible.length || t.acceptsInput)
    const reply = node('button', 'reply-comment', canFix ? '回复这条' : '就此提问')
    reply.title = canFix ? '仅补充这条评论的修复要求' : '向问答模型单独提问'
    reply.onclick = () => choose(issue.id)
    info.append(reply)
  }
  section.append(info)
  if (!follow && !t.inspection) {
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
    const queued = message('mine', '我的补充 · 修复完成后发送', t.queuedText)
    const withdraw = node('button', 'raw', '撤回排队补充')
    withdraw.onclick = () =>
      api.postMessage({ type: 'supplement', scope: t.id, commentId: issue.id, text: '' })
    queued.append(withdraw)
    section.append(queued)
  }
  const timeline = node('div', 'timeline')
  if (t.shared) {
    const shared = fold('批量修复过程', t.shared + ' 条评论共用', 'shared')
    shared.append(timeline)
    if (t.unassigned.files.length || t.unassigned.tests.length) {
      shared.append(node('p', 'meta', '以下改动与检查尚未关联到具体评论。'))
      evidence(shared, t.unassigned)
    }
    shared.ontoggle = () => {
      if (shared.open) renderSteps(timeline, threads.get(issue.id)?.find((x) => x.id === t.id)?.steps ?? [])
    }
    section.append(shared)
  } else {
    renderSteps(timeline, t.steps ?? [])
    section.append(timeline)
  }
  if (t.inspection && t.end) {
    if (t.inspection.summary) section.append(message('ai final', '初审结果', t.inspection.summary))
    const impact = t.inspection.captured
      ? t.files.length
        ? '检测到 ' + t.files.length + ' 个文件变化，点击文件查看差异。'
        : '未检测到代码改动。'
      : '未记录完成快照，请核对工作树。'
    section.append(node('p', 'meta', impact))
  }
  for (const c of t.issues) {
    if (!c.report) continue
    const result = node(
      'span',
      'result ' + (['未检测到改动', '需重新验收', '需检查'].includes(c.label) ? 'blocked' : c.outcome),
      c.label,
    )
    const reply = message('ai final', t.provider === '手动' ? '处理结果' : 'AI 回复', c.report, result)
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
  evidence(section, t)
  return section
}
function evidence(section, t) {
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
// The execution id routes events and evidence; the stable comment id owns the conversation.
let threads = new Map()
const locationLabel = (c) => (c ? c.path.split('/').at(-1) + ' · ' + c.location : '')
function visibleSteps(t, id) {
  return (t.steps ?? []).filter((s) => !s.commentId || s.commentId === id)
}
function groups(turns) {
  const result = new Map()
  for (const t of turns) {
    const shared = t.issues.length > 1 ? t.issues.length : 0
    const unassigned = shared
      ? {
          id: t.id,
          files: t.files.filter(
            (f) => !t.issues.some((c) => c.path === f.path || c.linkedPaths?.includes(f.path)),
          ),
          tests: t.tests.filter((_, i) => !t.issues.some((c) => c.testIndices?.includes(i))),
        }
      : undefined
    for (const c of t.issues) {
      if (!result.has(c.id)) result.set(c.id, [])
      const files = shared
        ? t.files.filter((f) => f.path === c.path || c.linkedPaths?.includes(f.path))
        : t.files
      const tests = shared ? t.tests.filter((_, i) => c.testIndices?.includes(i)) : t.tests
      result.get(c.id).push({
        ...t,
        shared,
        unassigned,
        files,
        tests,
        issues: [c],
        steps: visibleSteps(t, c.id),
        queuedText: t.queuedByComment?.[c.id],
        eligible: t.eligible.includes(c.id) ? [c.id] : [],
      })
    }
  }
  return result
}
function frame(group, last) {
  const root = group[0],
    latest = group.at(-1),
    c = latest.issues[0]
  const section = fold(locationLabel(c), c.body.replace(/\s+/g, ' ').slice(0, 120), 'turn')
  section.dataset.id = c.id
  if (!root.inspection) section.dataset.context = root.id
  section.dataset.state = latest.state
  section.open = last
  const header = section.firstElementChild
  header.title = c.path + ' · ' + c.location + ' · ' + c.body
  const clock = node('span', 'duration', duration(group))
  clock.title = '累计修复用时，批量修复按整批用时统计'
  const status = latest.stopping ? '正在停止' : c.label || latest.label
  header.append(clock, node('span', 'badge ' + latest.state, status))
  group.forEach((t, i) => section.append(run(t, i > 0, t === latest)))
  section.ontoggle = () => contextFor(section)
  header.onclick = () => {
    if (!root.inspection && !section.open && !draftIds && !pending) {
      scope = c.id
      controls()
    }
  }
  return section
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
    threads.clear()
    updateStatus()
    return
  }
  if (!previous.length) main.replaceChildren()
  const existing = main.querySelectorAll(':scope > .turn')

  const oldGroups = threads
  const grouped = groups(turns)
  threads = grouped
  Array.from(grouped.values()).forEach((group, i) => {
    const old = existing[i]
    const id = group[0].issues[0].id
    const prior = oldGroups.get(id)
    if (old?.dataset.id === id && JSON.stringify(prior) === JSON.stringify(group)) return
    const current = frame(group, group.at(-1).id === turns.at(-1).id && turns.at(-1).issues[0].id === id)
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
function eligibleIds() {
  return previous.flatMap((t) => t.eligible)
}
function currentEntry(id = scope) {
  return threads.get(id)?.at(-1)
}
function defaultScope(preferred) {
  if (preferred && threads.has(preferred)) return preferred
  for (let i = previous.length - 1; i >= 0; --i) {
    const t = previous[i]
    const c = t.issues.find(
      (c) =>
        currentEntry(c.id)?.id === t.id && ((t.acceptsInput && !t.stopping) || t.eligible.includes(c.id)),
    )
    if (c) return c.id
  }
  return previous.findLast((t) => !t.inspection)?.issues[0]?.id ?? ''
}
function inFlight() {
  const t = currentEntry()
  return t?.acceptsInput && !t.stopping ? t : undefined
}
function ids() {
  if (scope === 'all') return eligibleIds()
  return inFlight() || currentEntry()?.eligible.length ? [scope] : []
}
function controls() {
  const selected = ids(),
    total = eligibleIds().length
  const changed = draftIds && JSON.stringify(draftIds) !== JSON.stringify(selected)
  const entry = currentEntry(),
    c = entry?.issues[0],
    live = inFlight()
  const direct = live && liveById[live.id]?.steerable
  const label = scope === 'all' ? '全部 ' + total + ' 条评论' : locationLabel(c)
  target.textContent = changed
    ? '评论已变化，请重新选择'
    : label +
      (live ? (direct ? ' · 实时补充' : ' · 排队补充') : !selected.length || !writable ? ' · 仅可提问' : '')
  target.title = c ? c.path + ' · ' + c.body : label
  batch.hidden = !writable || pending || !!live || (!changed && scope !== 'all' && total < 2)
  batch.textContent = scope === 'all' ? '仅回复一条' : '调整全部 ' + total + ' 条'
  input.disabled = pending
  askSeparate.disabled = pending || !c || !input.value.trim()
  askSeparate.title = c ? 'Ctrl+Enter · 只读提问 · ' + label : '请先选择一条评论'
  send.hidden = !writable
  send.disabled = pending || !selected.length || !writable || !input.value.trim() || !!changed
  input.placeholder =
    scope === 'all'
      ? '给全部待核对评论补充修改要求…'
      : selected.length && writable
        ? '补充这条评论的要求，或 Ctrl+Enter 单独提问…'
        : '输入问题，Ctrl+Enter 单独提问…'
  send.textContent = scope === 'all' ? '统一调整' : live && !direct ? '排队补充' : '补充修复'
  send.title = 'Enter 发送修复要求，Shift+Enter 换行'
  for (const section of main.querySelectorAll('.turn')) {
    const button = section.querySelector('.reply-comment')
    const chosen = !changed && scope === section.dataset.id
    section.classList.toggle('chosen', chosen)
    if (button) {
      button.disabled = pending
      button.setAttribute('aria-pressed', String(chosen))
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
batch.onclick = () => choose(scope === 'all' ? defaultScope() : 'all')
input.oninput = () => {
  if (!input.value.trim()) draftIds = undefined
  else if (!draftIds) draftIds = ids()
  controls()
}
function scrollToLatest() {
  const last = previous.at(-1)
  if (!last) return
  const c = last.issues.find((c) => c.id === scope) ?? last.issues[0]
  if (!c) return
  requestAnimationFrame(() => focusComment(c.id, true))
}
function focusComment(id, tail = false) {
  const active = Array.from(main.children).find((el) => el.dataset.id === id)
  if (!active) return
  active.open = true
  if (tail) active.lastElementChild.scrollIntoView({ block: 'end' })
  else active.scrollIntoView({ block: 'start' })
}
askSeparate.onclick = () => {
  controls()
  if (askSeparate.disabled) return
  pending = true
  error.hidden = true
  controls()
  api.postMessage({
    type: 'askSeparate',
    scope: currentEntry().id,
    commentId: scope,
    text: input.value.trim(),
  })
}
form.onsubmit = (e) => {
  e.preventDefault()
  controls()
  if (send.disabled) return
  pending = true
  error.hidden = true
  controls()
  const t = currentEntry()
  const msg = { scope: t?.id ?? 'all', commentId: t ? scope : undefined, text: input.value.trim() }
  if (inFlight()) api.postMessage({ ...msg, type: 'supplement', steer: !!liveById[t.id]?.steerable })
  else api.postMessage({ ...msg, type: 'adjust', ids: ids() })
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
    const sections = Array.from(main.children).filter((e) => e.dataset.context === m.id)
    const pinned = document.documentElement.scrollHeight - window.scrollY - window.innerHeight < 60
    sections.forEach(contextFor)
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
        const pinned = document.documentElement.scrollHeight - window.scrollY - window.innerHeight < 48
        for (const el of main.querySelectorAll('.run')) {
          if (el.dataset.id !== m.id) continue
          const id = el.closest('.turn').dataset.id
          const steps = visibleSteps(t, id)
          const row = threads.get(id)?.find((x) => x.id === m.id)
          if (row) row.steps = steps
          if (!el.querySelector('.shared:not([open])')) renderSteps(el.querySelector('.timeline'), steps)
        }
        if (pinned) toBottom()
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
    // Initial review has one summary for the whole scope, no persisted code comments.
    renderTurns(
      m.turns.map((t) =>
        t.inspection
          ? {
              ...t,
              acceptsInput: false,
              issues: [
                {
                  id: t.id,
                  path: 'AI 初审',
                  location: t.inspection.count + ' 个文件',
                  body: t.inspection.label,
                },
              ],
            }
          : t,
      ),
    )
    const hasDiscussion = previous.some((t) => !t.inspection)
    form.hidden = !hasDiscussion && bar.hidden
    form.querySelector('.composer').hidden = !hasDiscussion
    // A resolved, cancelled or superseded last turn cannot receive a follow-up.
    // Never silently redirect an existing draft to a different set of comments.
    const focus = m.focusComment ?? previous.find((t) => t.id === m.focus)?.issues[0]?.id
    if (!draftIds && !pending && (focus || added || (!threads.has(scope) && scope !== 'all')))
      scope = defaultScope(focus)
    if (focus) requestAnimationFrame(() => focusComment(focus))
    else if (added) scrollToLatest()
    controls()
    return
  }
  if (m.type !== 'submitted' && m.type !== 'asked' && m.type !== 'error') return
  pending = false
  if (m.type === 'submitted' || m.type === 'asked') {
    scope = defaultScope(m.scope ?? scope)
    input.value = ''
    draftIds = undefined
    if (m.type !== 'asked') requestAnimationFrame(() => focusComment(scope, true))
  } else {
    error.textContent = m.message
    error.hidden = false
  }
  controls()
  input.focus({ preventScroll: true })
})
api.postMessage({ type: 'ready' })
