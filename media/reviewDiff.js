const api = acquireVsCodeApi()
const el = (id) => document.getElementById(id)
const node = (tag, cls, text) => {
  const n = document.createElement(tag)
  n.className = cls
  if (text !== undefined) n.textContent = text
  return n
}
function button(label, handler, title = label) {
  const b = node('button', '', label)
  b.title = title
  b.onclick = handler
  return b
}
const main = document.querySelector('main'),
  rows = el('rows')
let painters,
  keep,
  page,
  texts,
  hunk = 0,
  unified = false,
  drag,
  refreshing,
  selected,
  box,
  sequence = 0,
  cursor,
  anchorLine,
  caretCell,
  sourceObserver
const positions = new Map()
const drafts = new Map()
const pendingWrites = new Map()
const post = (type, extra = {}) => {
  if (page) api.postMessage({ id: page.id, type, ...extra })
}
let loadingTimer
function loadError(message) {
  page = drag = undefined
  document.querySelector('header').hidden = true
  main.hidden = true
  el('loading').hidden = false
  el('loading').firstElementChild.textContent = message
  el('retry').hidden = false
}
function requestDiff() {
  el('loading').firstElementChild.textContent = '正在加载差异…'
  el('retry').hidden = true
  clearTimeout(loadingTimer)
  loadingTimer = setTimeout(() => loadError('未收到差异数据，请重试。'), 10000)
  // Only the host's first response supplies the page ID.
  api.postMessage({ type: 'ready' })
}
function notice(text) {
  el('notice').hidden = !text
  el('notice').textContent = text || ''
}
function inspection(data) {
  const panel = el('inspection')
  panel.hidden = !data
  panel.replaceChildren()
  if (!data) return
  const actions = node('div', 'actions')
  actions.append(
    node('strong', '', data.label + ' · ' + data.position + ' / ' + data.total),
    node('span', 'origin', data.location),
  )
  function add(label, command) {
    const b = button(label, () => {
      for (const item of actions.querySelectorAll('button')) item.disabled = true
      post('inspect', { command })
    })
    b.className = command === 'resolveNext' ? 'primary' : ''
    actions.append(b)
  }
  if (data.total > 1) {
    add('上一条', 'previousFix')
    add('跳过', 'nextFix')
  }
  add('继续修复', 'follow')
  add(data.total > 1 ? '通过并下一条' : '通过验收', 'resolveNext')
  const detail = node('div', 'detail')
  for (const [label, text] of [
    ['原评论', data.comment],
    ['补充', data.instruction],
    ['AI 回复', data.report],
    ['注意', data.warning],
  ]) {
    if (!text) continue
    detail.append(node('strong', '', label), node('span', '', text))
  }
  panel.append(actions, detail)
}
function state(previous) {
  if (!previous || JSON.stringify(page.inspection) !== JSON.stringify(previous.inspection))
    inspection(page.inspection)
  el('returnReview').hidden = !page.canReturn
  const mark = el('mark')
  mark.hidden =
    page.outsideBranch || (page.source && !page.stale) || page.task || (!page.stale && !page.writable)
  mark.textContent = page.stale ? '刷新差异' : page.reviewed ? '✓ 已审' : '标记已审'
  mark.title = page.stale
    ? '内容已变化，重新打开'
    : page.reviewed
      ? '改回未审'
      : '标记为已审并打开下一待审文件'
  mark.onclick = () => {
    mark.disabled = true
    post(page.stale ? 'refresh' : 'mark')
  }
  mark.classList.toggle('checked', page.reviewed)
  if (page.outsideBranch) {
    notice('此文件已不在当前审查差异中。请从文件列表查看剩余改动。')
    if (!box) rows.hidden = true
    el('open').disabled = el('prev').disabled = el('next').disabled = true
    el('number').textContent = '无待审差异'
  } else if (page.stale) notice('审查快照已变化，请刷新差异后继续。')
  else if (page.canReturn && !page.writable && !page.sinceRepair)
    notice(
      page.followRepair && !page.inspection ? '正在更新审查差异…' : '此快照与最新审查内容不同，仅供查看。',
    )
  else if (previous?.stale || previous?.outsideBranch || (previous?.canReturn && !previous.writable))
    notice('')
  if (previous?.outsideBranch && !page.outsideBranch) {
    rows.hidden = false
    el('open').disabled = !page.after
    el('prev').disabled = el('next').disabled = !page.hunks.length
    highlight(hunk, false)
  }
  // New cells are decorated on creation. Only refresh markers affected by a state delta.
  if (!previous) return
  if (previous.writable !== page.writable) {
    for (const side of ['before', 'after']) for (const cell of visible[side].values()) decorate(cell)
    return
  }
  const old = new Map(previous.comments.map((c) => [c.id, c]))
  const changed = new Set()
  function invalidate(c) {
    if (!c) return
    for (let n = c.first; n <= c.last; n++) {
      const cell = visible[c.side].get(n)
      if (cell) changed.add(cell)
    }
  }
  for (const c of page.comments) {
    const prev = old.get(c.id)
    old.delete(c.id)
    if (
      prev &&
      prev.side === c.side &&
      prev.first === c.first &&
      prev.last === c.last &&
      prev.resolved === c.resolved
    )
      continue
    invalidate(prev)
    invalidate(c)
  }
  for (const c of old.values()) invalidate(c)
  for (const cell of changed) decorate(cell)
}
const visible = { before: new Map(), after: new Map() }
function matching(side, n) {
  return page.comments.filter((c) => c.side === side && c.first <= n && c.last >= n)
}
function decorate(cell) {
  const comments = matching(cell.dataset.side, +cell.dataset.line)
  cell.classList.toggle('commented', !!comments.length)
  const b = cell.firstChild
  b.hidden = !comments.length && (!page.writable || cell.dataset.side === 'before')
  b.classList.toggle('bubble', !!comments.length)
  b.textContent = comments.length ? '' : '+'
  cell.classList.toggle('resolved', !!comments.length && comments.every((c) => c.resolved))
  b.title = comments.length
    ? '查看 ' + comments.length + ' 条评论'
    : '点击评论或拖动选择多行 · Shift+↑/↓ 选行 · Ctrl+Alt+C 评论'
  b.setAttribute('aria-label', b.title)
}
function refreshIfNeeded() {
  if (
    !page ||
    (!(page.stale && page.refreshable) && !(page.followRepair && !page.inspection)) ||
    refreshing === page.id ||
    drag ||
    box?.querySelector('textarea')?.value
  )
    return
  refreshing = page.id
  post('refresh', { automatic: true, line: cursor.first + 1 })
}
function closeBox() {
  drag = undefined
  if (page?.stale || page?.followRepair) queueMicrotask(refreshIfNeeded)
  box?.remove()
  box = undefined
  selected = undefined
  anchorLine = undefined
  rows.querySelectorAll('.selected').forEach((e) => e.classList.remove('selected'))
}
function caret(scroll = false) {
  caretCell?.classList.remove('caret')
  caretCell = undefined
  const line = cursor.first
  const find = () => visible.after.get(line)
  let cell = find()
  // Keyboard movement must never skip folded context or deleted source rows.
  while (!cell) {
    const fold = Array.from(rows.querySelectorAll('.fold,.sourceChunk')).find(
      (f) => line >= +f.dataset.start && line < +f.dataset.end,
    )
    if (!fold) return
    fold.click()
    cell = find()
  }
  caretCell = cell
  cell.classList.add('caret')
  cell.setAttribute('aria-label', '目标第 ' + (line + 1) + ' 行')
  if (scroll) cell.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  return cell
}
function move(line, extend = false, scroll = true) {
  if (!texts.after.length) return
  const from = anchorLine ?? cursor.first
  closeBox()
  line = Math.max(0, Math.min(line, texts.after.length - 1))
  cursor = { side: 'after', first: line, last: line, column: 0 }
  const c = caret(scroll)
  const group = c?.closest('[data-hunk]')
  if (group) highlight(+group.dataset.hunk, false)
  if (extend) {
    anchorLine = from
    selected = { side: 'after', first: Math.min(from, line), last: Math.max(from, line) }
    paint()
  }
}
function paint() {
  const { side, first, last } = selected
  for (const c of rows.querySelectorAll('.selected')) {
    const n = +c.dataset.line
    if (c.dataset.side !== side || n < first || n > last) c.classList.remove('selected')
  }
  for (let n = first; n <= last; n++) visible[side].get(n)?.classList.add('selected')
}
function select(cell) {
  const n = +cell.dataset.line
  if (!drag || drag.side !== cell.dataset.side || drag.to === n) return
  drag.to = n
  selected = { side: drag.side, first: Math.min(drag.from, n), last: Math.max(drag.from, n) }
  paint()
}
function discuss(cell) {
  const { side, first, last } = selected
  const comments = matching(side, first)
  const card = (box = node('section', 'discussion'))
  const title = node('div', 'bar')
  title.append(
    node(
      'strong',
      '',
      (side === 'before' ? '原始' : '目标') +
        ' · L' +
        (first + 1) +
        (first === last ? '' : '–' + (last + 1)),
    ),
    button('×', closeBox, '折叠 (Esc)'),
  )
  card.append(title)
  let reply
  const field = node('textarea', '')
  for (const c of comments) {
    const entry = node('div', 'entry')
    entry.append(node('strong', '', c.author + ' · ' + c.status), node('div', 'body', c.body))
    for (const r of c.replies) entry.append(node('strong', '', r.author), node('div', 'body', r.body))
    if (c.hasRepair && side === 'after')
      entry.append(button('修复详情', () => post('chat', { commentId: c.id, revision: c.revision })))
    if (page.writable && side === 'after') {
      const switchTo = (kind) => {
        reply = c
        mode(kind)
      }
      if (!c.pending) {
        entry.append(button('编辑', () => switchTo('edit')))
        const thread = (type) => post(type, { commentId: c.id, revision: c.revision })
        if (c.replies.some((x) => x.author === 'AI'))
          entry.append(button('修复差异', () => thread('linkedDiff')))
        entry.append(
          button(c.resolved ? '重新打开' : '标记已解决', () => thread(c.resolved ? 'reopen' : 'resolve')),
        )
      }
      entry.append(
        button('回复', () => {
          reply = c
          mode('reply')
          field.focus()
        }),
      )
    }
    card.append(entry)
  }
  const anchor = cell.closest('.row')
  anchor.after(card)
  if (!page.writable || side === 'before') return
  const tabs = node('div', 'tabs'),
    actions = node('div', 'actions')
  let kind, key
  const save = button('', () => submit(false))
  const fix = button(
    page.frozen ? '立即修复工作树' : '立即修复',
    () => submit(true),
    '保存并交给 AI 修复 (Ctrl+Enter)',
  )
  const comment = button('评论', () => mode('comment')),
    ask = button('问 AI', () => mode('ask'))
  function mode(value) {
    kind = value
    key = JSON.stringify([
      page.file,
      side,
      first,
      last,
      kind,
      ['reply', 'edit'].includes(kind) ? [reply.id, reply.revision] : null,
    ])
    field.value = drafts.get(key) ?? (kind === 'edit' ? reply.body : '')
    field.placeholder =
      kind === 'ask' ? '输入问题，在问答详情查看回复' : kind === 'reply' ? '回复这条评论' : '写下审查意见…'
    save.textContent =
      kind === 'edit' ? '保存修改' : kind === 'ask' ? '发送问题' : kind === 'reply' ? '回复' : '保存评论'
    comment.classList.toggle('on', kind !== 'ask')
    ask.classList.toggle('on', kind === 'ask')
    fix.hidden = kind === 'ask' || !page.fix || (kind !== 'comment' && !reply.continuable)
    fix.textContent = (kind === 'reply' ? '回复并修复' : '立即修复') + (page.frozen ? '工作树' : '')
    field.focus({ preventScroll: true })
  }
  function submit(immediate) {
    if (!field.value.trim() || !card.isConnected) return
    if (!page.writable) return notice('代码已变化，草稿已保留。按 Esc 后核对新位置再提交。')
    const requestId = ++sequence
    const text = field.value
    const range = { side, first, last }
    drafts.delete(key)
    pendingWrites.set(requestId, {
      key,
      text,
      file: page.file,
      restore() {
        if (box || drag || !cell.isConnected || !page.writable) return
        selected = range
        paint()
        box = card
        cell.closest('.row').after(card)
        field.focus({ preventScroll: true })
      },
    })
    closeBox()
    main.focus({ preventScroll: true })
    post(kind, {
      requestId,
      side,
      first,
      last,
      body: field.value,
      fix: immediate,
      commentId: reply?.id,
      revision: reply?.revision,
    })
  }
  field.rows = 3
  field.oninput = () => drafts.set(key, field.value)
  field.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      submit(!fix.hidden && (e.ctrlKey || e.metaKey))
    }
  }
  tabs.append(comment, ask)
  save.className = 'primary'
  actions.append(
    node('small', '', 'Enter 保存 · Shift+Enter 换行 · Ctrl+Enter 修复'),
    button('取消', closeBox),
    fix,
    save,
  )
  card.append(tabs, field, actions)
  if (comments.length === 1 && first === last && comments[0].continuable) {
    reply = comments[0]
    mode('reply')
  } else mode('comment')
  card.scrollIntoView({ block: 'nearest' })
}
function cell(side, n, changed) {
  const c = node('div', 'cell ' + side)
  if (n === null) {
    c.classList.add('empty')
    return c
  }
  visible[side].set(n, c)
  c.dataset.side = side
  c.dataset.line = n
  if (changed) c.classList.add('changed')
  const old = side === 'before'
  const add = button('+', () => {})
  add.className = 'plus'
  add.onclick = (e) => {
    if ((!e.detail || old || !page.writable) && !add.hidden) {
      closeBox()
      selected = { side, first: n, last: n }
      paint()
      discuss(c)
    }
  }
  add.onpointerdown = (e) => {
    if (old || !page.writable || e.button !== 0) return
    e.preventDefault()
    closeBox()
    move(n, false, false)
    drag = { side, from: n }
    select(c)
  }
  c.onpointerenter = () => select(c)
  const num =
    old || page.source
      ? node('span', 'line', String(n + 1))
      : button(
          String(n + 1),
          (e) => {
            if (!pickLine(e, n)) post('open', { side, first: n, last: n, column: 0 })
          },
          '打开工作树对应行 · Ctrl / Cmd 多选行作者 · Shift 连选',
        )
  num.className = 'line'
  const code = node('code', '')
  if (painters[side]) painters[side](code, n)
  else code.textContent = texts[side][n] ?? ''
  code.onclick = (e) => {
    if (!old && e.shiftKey && pickLine(e, n)) return
    clearPicks()
    closeBox()
    if (old) return
    move(n, false, false)
    main.focus({ preventScroll: true })
    if (!e.ctrlKey && !e.metaKey) return
    const pos = document.caretRangeFromPoint(e.clientX, e.clientY)
    if (!pos || !code.contains(pos.startContainer)) return
    const range = document.createRange()
    range.selectNodeContents(code)
    range.setEnd(pos.startContainer, pos.startOffset)
    post('definition', { ...cursor, column: range.toString().length })
  }
  c.append(add, num, node('span', 'sign', changed ? (side === 'before' ? '−' : '+') : ''), code)
  decorate(c)
  if (!old) {
    if (pickedLines.has(n)) c.classList.add('authorPick')
    paintAuthor(c, n)
  }
  return c
}
window.addEventListener('pointerup', () => {
  if (!drag) return
  drag = undefined
  if (!selected || !page.writable) {
    closeBox()
    refreshIfNeeded()
    return
  }
  const end = rows.querySelector('.cell.' + selected.side + '[data-line="' + selected.last + '"]')
  if (end) discuss(end)
})
function cancelDrag() {
  if (!drag) return
  closeBox()
  refreshIfNeeded()
}
window.addEventListener('pointercancel', cancelDrag)
window.addEventListener('blur', cancelDrag)
window.addEventListener('focus', refreshIfNeeded)
function row(a, b, changed) {
  const r = node('div', 'row')
  if ((!unified && !page.source && page.before && page.after) || b === null)
    r.append(cell('before', a, changed))
  if ((!unified && !page.source && page.before && page.after) || b !== null)
    r.append(cell('after', b, changed))
  return r
}
function segment(parent, a, b, count, oldCount, changed) {
  const len = unified && changed ? count + oldCount : Math.max(count, oldCount)
  const add = (dest, i) => {
    if (unified && changed)
      dest.append(i < oldCount ? row(a + i, null, true) : row(null, b + i - oldCount, true))
    else dest.append(row(i < oldCount ? a + i : null, i < count ? b + i : null, changed))
  }
  function contains(lo, hi) {
    function inside(side, line) {
      const old = side === 'before'
      const offset = line - (old ? a : b)
      if (offset < 0 || offset >= (old ? oldCount : count)) return false
      const i = offset + (unified && changed && !old ? oldCount : 0)
      return i >= lo && i < hi
    }
    return (
      (page.line && inside(page.historical ? 'before' : 'after', page.line - 1)) ||
      page.comments.some((c) => inside(c.side, c.first))
    )
  }
  function draw(dest, lo, hi, expand = false) {
    if (hi - lo <= (changed || expand || page.source ? 400 : 18)) {
      for (let i = lo; i < hi; i++) add(dest, i)
      return
    }
    const size = changed || expand || page.source ? 150 : 6
    for (let i = lo; i < lo + size; i++) add(dest, i)
    const start = lo + size,
      end = hi - size
    if (contains(start, end)) {
      const mid = Math.floor((start + end) / 2)
      draw(dest, start, mid)
      draw(dest, mid, end)
    } else {
      const fold = button('展开 ' + (end - start) + ' 行' + (changed ? '改动' : '上下文'), () => {
        const frag = document.createDocumentFragment()
        draw(frag, start, end, true)
        fold.replaceWith(frag)
      })
      fold.className = 'fold'
      const offset = unified && changed ? oldCount : 0
      fold.dataset.start = b + Math.max(0, start - offset)
      fold.dataset.end = b + Math.min(count, end - offset)
      dest.append(fold)
    }
    for (let i = hi - size; i < hi; i++) add(dest, i)
  }
  if (page.moduleView === 'plain' || page.moduleView === 'hidden') {
    // Keep full source scrollable. Materialize distant blocks as they approach the viewport.
    const block = 150
    for (let i = 0; i < len; i += block) {
      const end = Math.min(len, i + block)
      if (len <= 2000 || i === 0 || end - i < block || contains(i, end)) {
        draw(parent, i, end, true)
        continue
      }
      const placeholder = node('div', 'sourceChunk')
      placeholder.dataset.start = i
      placeholder.dataset.end = end
      placeholder.onclick = () => {
        if (!placeholder.isConnected) return
        sourceObserver.unobserve(placeholder)
        const part = document.createDocumentFragment()
        draw(part, i, end, true)
        placeholder.replaceWith(part)
      }
      sourceObserver ??= new IntersectionObserver(
        (entries) => {
          for (const entry of entries) if (entry.isIntersecting) entry.target.click()
        },
        { root: main, rootMargin: '800px' },
      )
      sourceObserver.observe(placeholder)
      parent.append(placeholder)
    }
    return
  }
  if (page.source || len <= (changed ? 400 : 18)) return draw(parent, 0, len)
  // Keep the two sides aligned, including pure deletions and unified replacements.
  let start = 0
  for (let i = 0; i < len; i++) {
    const j = unified && changed ? i - oldCount : i
    if ((i < oldCount && keep.before?.[a + i]) || (j >= 0 && j < count && keep.after?.[b + j])) {
      if (i > start) draw(parent, start, i)
      add(parent, i)
      start = i + 1
    }
  }
  if (start < len) draw(parent, start, len)
}
function highlight(i, scroll = true) {
  if (!page.hunks.length) return
  const groups = rows.querySelectorAll('[data-hunk]')
  groups[hunk]?.classList.remove('current')
  hunk = (i + groups.length) % groups.length
  const target = groups[hunk]
  target.classList.add('current')
  el('number').textContent = hunk + 1 + ' / ' + groups.length
  if (scroll) {
    const anchor = target.querySelector('.after[data-line]')
    if (!anchor)
      cursor = {
        side: 'after',
        first: Math.min(page.hunks[hunk].index, Math.max(0, texts.after.length - 1)),
        last: Math.min(page.hunks[hunk].index, Math.max(0, texts.after.length - 1)),
        column: 0,
      }
    else
      cursor = {
        side: anchor.dataset.side,
        first: +anchor.dataset.line,
        last: +anchor.dataset.line,
        column: 0,
      }
    closeBox()
    caret()
    main.scrollTop += target.getBoundingClientRect().top - main.getBoundingClientRect().top - 90
  }
}
function render() {
  sourceObserver?.disconnect()
  closeBox()
  visible.before.clear()
  visible.after.clear()
  const fragment = document.createDocumentFragment()
  const plain = page.moduleView === 'plain' || page.moduleView === 'hidden'
  const oneSided = !page.source && (!page.before || !page.after)
  for (const id of ['prev', 'next', 'number']) el(id).hidden = !!page.source || plain
  const single = unified || page.source || oneSided
  main.classList.toggle('unified', !!single)
  main.classList.toggle('one-sided', !!oneSided)
  el('layout').hidden = !!(page.source || oneSided)
  document.querySelector('.fileNav').hidden = !!page.related
  el('layout').textContent = unified ? '双栏' : '单栏'
  const removed = page.hunks.reduce((sum, h) => sum + h.oldCount, 0)
  const added = page.hunks.reduce((sum, h) => sum + h.count, 0)
  const snapshot = page.task && !page.source && !page.related
  const kind = el('viewKind')
  kind.classList.toggle('snapshot', !!snapshot)
  kind.textContent = page.related
    ? '联动文件 · 工作树'
    : page.source
      ? '源码预览'
      : page.sinceRepair
        ? '修复后至当前'
        : page.repair
          ? '修复验收'
          : page.repairView === 'original'
            ? '创建时快照'
            : snapshot
              ? '合并覆盖预览'
              : '最新审查'
  const leftLabel = page.related
    ? '修复前'
    : page.sinceRepair
      ? '修复后'
      : page.repair
        ? '修复前'
        : page.moduleView
          ? '修复前'
          : '审查基准'
  const rightLabel =
    page.related || page.sinceRepair
      ? '当前工作树'
      : page.repair
        ? '修复后'
        : page.moduleView
          ? '当前源码'
          : '审查目标'
  const left = node(
    'span',
    'origin',
    leftLabel + '  −' + removed + (page.originalPath !== page.file ? '   ' + page.originalPath : ''),
  )
  const version =
    page.repairView === 'original' ? '创建时 · 只读' : page.repairView === 'repaired' ? '含修复' : ''
  const right = node(
    'span',
    'target',
    rightLabel +
      '  +' +
      added +
      (version ? ' · ' + version : '') +
      (page.moduleView === 'later' ? ' · 含后续改动' : ''),
  )
  el('columns').replaceChildren(
    ...(page.source
      ? [node('span', '', '源码预览 · 只读' + (page.writable ? ' · 可评论' : ''))]
      : plain
        ? [node('span', '', '模块审查 · 当前源码 · ' + texts.after.length + ' 行')]
        : single
          ? [node('span', '', left.textContent + '    ' + right.textContent)]
          : [left, right]),
  )
  let a = 0,
    b = 0
  page.hunks.forEach((h, i) => {
    segment(fragment, a, b, h.index - b, h.oldIndex - a, false)
    const section = node('div', 'hunk')
    section.dataset.hunk = i
    segment(section, h.oldIndex, h.index, h.count, h.oldCount, true)
    fragment.append(section)
    a = h.oldIndex + h.oldCount
    b = h.index + h.count
  })
  segment(fragment, a, b, texts.after.length - b, texts.before.length - a, false)
  rows.replaceChildren(fragment)
  el('prev').disabled = el('next').disabled = !page.hunks.length
  el('number').textContent = '无文本变化'
  highlight(hunk)
  if (page.line) {
    const c = rows.querySelector(
      '.cell.' + (page.historical ? 'before' : 'after') + '[data-line="' + (page.line - 1) + '"]',
    )
    if (c) {
      const group = c.closest('[data-hunk]')
      if (group) highlight(+group.dataset.hunk, false)
      if (c.dataset.side === 'after')
        cursor = { side: c.dataset.side, first: page.line - 1, last: page.line - 1, column: 0 }
      c.scrollIntoView({ block: 'center' })
      c.classList.add('selected')
      if (!page.background && matching(c.dataset.side, +c.dataset.line).length) {
        selected = { side: c.dataset.side, first: page.line - 1, last: page.line - 1 }
        discuss(c)
      }
    }
  }
}
el('back').onclick = () => post('back')
el('forward').onclick = () => post('forward')
function historyAction(forward, e) {
  if (!page || !(forward ? page.canForward : page.canBack)) return
  e.preventDefault()
  e.stopPropagation()
  if (!drag) post(forward ? 'forward' : 'back')
}
// Mouse drivers may emit XButton1/2, BrowserBack/Forward, or Alt+Left/Right.
let historyButton
window.addEventListener(
  'mousedown',
  (e) => {
    if (e.button !== 3 && e.button !== 4) return
    historyButton = (e.button === 3 ? page?.canBack : page?.canForward) ? e.button : undefined
    if (historyButton) historyAction(e.button === 4, e)
  },
  true,
)
window.addEventListener(
  'mouseup',
  (e) => {
    if (e.button !== historyButton) return
    historyButton = undefined
    e.preventDefault()
    e.stopPropagation()
  },
  true,
)
el('prev').onclick = () => highlight(hunk - 1)
el('next').onclick = () => highlight(hunk + 1)
el('layout').onclick = () => {
  const pos = cursor
  unified = !unified
  render()
  if (!box) move(pos.first)
}
el('prevFile').onclick = () => post('file', { direction: -1 })
el('nextFile').onclick = () => post('file', { direction: 1 })
el('original').onclick = () =>
  page.moduleView ? post('toggleModule', { line: cursor.first + 1 }) : post('toggleOriginal')
el('open').onclick = () => post('open', { ...cursor, editor: true })
// VS Code reads data-vscode-context as the event bubbles to the webview window.
// Capture the selection now, before the native menu takes focus.
const pickedLines = new Set()
let authorGroups = [],
  authorQuery,
  authorGeneration = 0
function clearPicks() {
  for (const line of pickedLines) visible.after.get(line)?.classList.remove('authorPick')
  pickedLines.clear()
}
function pickLine(e, n) {
  if (page.external) return false
  if (e.shiftKey) {
    clearPicks()
    move(n, true, false)
  } else if (e.ctrlKey || e.metaKey) {
    closeBox()
    if (pickedLines.has(n)) pickedLines.delete(n)
    else pickedLines.add(n)
    visible.after.get(n)?.classList.toggle('authorPick', pickedLines.has(n))
  } else return false
  window.getSelection()?.removeAllRanges()
  main.focus({ preventScroll: true })
  return true
}
function authorRanges(n) {
  if (pickedLines.has(n)) return [...pickedLines].map((line) => ({ first: line + 1, last: line + 1 }))
  const sel = window.getSelection()
  const cell = (node) =>
    (node?.nodeType === 1 ? node : node?.parentElement)?.closest('.cell.after[data-line]')
  if (sel && !sel.isCollapsed && sel.rangeCount) {
    const range = sel.getRangeAt(0)
    const start = cell(range.startContainer),
      end = cell(range.endContainer)
    if (start && end) {
      const first = +start.dataset.line,
        last = +end.dataset.line
      if (n >= first && n <= last) return [{ first: first + 1, last: last + 1 }]
    }
  }
  if (selected?.side === 'after' && n >= selected.first && n <= selected.last)
    return [{ first: selected.first + 1, last: selected.last + 1 }]
  return [{ first: n + 1, last: n + 1 }]
}
rows.oncontextmenu = (e) => {
  const c = e.target.closest('.after[data-line]')
  if (!c || page.external) return
  c.dataset.vscodeContext = JSON.stringify({
    webviewSection: 'reviewhubTarget',
    reviewhubPage: page.id,
    reviewhubQuery: ++authorGeneration,
    reviewhubRanges: JSON.stringify(authorRanges(+c.dataset.line)),
    reviewhubHasAuthors: !!(authorGroups.length || authorQuery),
  })
}
function paintAuthor(c, n) {
  if (!authorGroups.length) return
  let start = 0,
    end = authorGroups.length
  while (start < end) {
    const mid = (start + end) >>> 1
    if (authorGroups[mid].last < n + 1) start = mid + 1
    else end = mid
  }
  const group = authorGroups[start]
  if (!group || group.first > n + 1) return
  const tag = node('span', 'lineAuthor')
  tag.dataset.label = group.label
  tag.title = group.detail
  tag.setAttribute('aria-label', group.detail)
  tag.onclick = (e) => e.stopPropagation()
  c.querySelector('code').append(tag)
}
function clearAuthors() {
  authorGroups = []
  authorQuery = undefined
  clearPicks()
  rows.querySelectorAll('.lineAuthor').forEach((tag) => tag.remove())
}
window.addEventListener('keydown', (e) => {
  if (!page || e.isComposing) return
  if (e.key === 'BrowserBack' || (e.altKey && e.key === 'ArrowLeft')) return historyAction(false, e)
  if (e.key === 'BrowserForward' || (e.altKey && e.key === 'ArrowRight')) return historyAction(true, e)
  if (page.outsideBranch && !box) return
  if (e.key === 'Escape') {
    if (!box) clearAuthors()
    closeBox()
    main.focus()
    return
  }
  if (e.target.tagName === 'TEXTAREA' || drag) return
  if (!e.altKey && !e.ctrlKey && !e.metaKey && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
    e.preventDefault()
    move(cursor.first + (e.key === 'ArrowDown' ? 1 : -1), e.shiftKey)
    return
  }
  if (
    (e.ctrlKey || e.metaKey) &&
    e.altKey &&
    (e.code === 'KeyC' || e.key.toLowerCase() === 'c') &&
    page.writable &&
    texts.after.length
  ) {
    e.preventDefault()
    if (box) return box.querySelector('textarea')?.focus()
    selected ??= { side: 'after', first: cursor.first, last: cursor.last }
    paint()
    const end = rows.querySelector('.after[data-line="' + selected.last + '"]')
    if (end) discuss(end)
    return
  }
  if (page.source) return
  if (e.key === 'F7') {
    e.preventDefault()
    highlight(hunk + (e.shiftKey ? -1 : 1))
  }
  if (e.altKey && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
    e.preventDefault()
    post('file', { direction: e.key === 'ArrowUp' ? -1 : 1 })
  }
})
function display(m) {
  el('loading').hidden = true
  document.querySelector('header').hidden = false
  main.hidden = false
  rows.hidden = false
  if (page) {
    positions.delete(page.id)
    positions.set(page.id, { scroll: main.scrollTop, left: main.scrollLeft, hunk, cursor, unified })
    if (positions.size > 12) positions.delete(positions.keys().next().value)
  }
  const saved = m.restore && positions.get(m.id)
  if (saved) {
    unified = saved.unified
    // A previous jump may have opened a thread. Return to the user's latest cursor instead.
    m.line = undefined
  }
  el('mark').disabled = false
  page = m
  refreshing = undefined
  for (const id of ['prevFile', 'nextFile', 'prev', 'next', 'number', 'layout'])
    el(id).hidden = !!page.source
  el('back').hidden = !(page.canBack ?? page.source)
  el('forward').hidden = !page.canForward
  el('original').hidden = !page.repairView
  el('original').textContent = page.repairView === 'original' ? '查看最新审查' : '查看创建时快照'
  if (page.moduleView && page.moduleView !== 'plain' && page.after) {
    el('original').hidden = false
    el('original').textContent = page.moduleView === 'hidden' ? '修复差异' : '当前源码'
  }
  clearAuthors()
  el('open').disabled = !page.after
  // Unchanged lines only have a target cell in unified mode.
  if (page.historical && page.line) unified = false
  hunk = 0
  drag = undefined
  notice('')
  texts = {}
  painters = {}
  keep = {}
  for (const side of ['before', 'after']) {
    const text = m[side]
    texts[side] = text ? text.split(/\r?\n/) : []
    if (text.endsWith('\n')) texts[side].pop()
    const path = side === 'before' ? page.originalPath : page.file
    painters[side] = window.reviewSyntax?.paint(path, texts[side])
    keep[side] = window.reviewSyntax?.functionLines?.(path, texts[side], page.hunks, side === 'before')
  }
  cursor = { side: 'after', first: 0, last: 0, column: 0 }
  el('file').textContent = m.file
  el('file').title = m.file
  render()
  state()
  if (saved) {
    highlight(saved.hunk, false)
    cursor = saved.cursor
  }
  caret()
  if (saved) {
    main.scrollTop = saved.scroll
    main.scrollLeft = saved.left
  }
  if (!box) main.focus({ preventScroll: true })
  refreshIfNeeded()
}
window.addEventListener('message', ({ data: m }) => {
  if (m.type === 'diff') {
    clearTimeout(loadingTimer)
    try {
      display(m)
    } catch (error) {
      console.error('ReviewHub Diff', error)
      loadError('无法显示差异，请重试。')
    }
    return
  }
  if (m.requestId && (m.type === 'done' || m.type === 'error')) {
    const pending = pendingWrites.get(m.requestId)
    pendingWrites.delete(m.requestId)
    if (pending && m.type === 'error') {
      if (!drafts.has(pending.key)) drafts.set(pending.key, pending.text)
      notice(pending.file + ' · ' + m.message + ' · 输入已保留')
      if (m.id === page?.id) pending.restore()
    }
    return
  }
  if (m.type === 'state' && m.resume && m.id !== page?.id) return requestDiff()
  if (!page || m.id !== page.id) return
  if (m.type === 'authors') {
    if (m.clear) clearAuthors()
    else if (m.loading) authorQuery = m.query
    else if (m.query === authorQuery && authorQuery) {
      authorQuery = undefined
      if (!m.failed) {
        clearAuthors()
        authorGroups = m.groups
        for (const [n, c] of visible.after) paintAuthor(c, n)
      }
    }
    return
  }
  if (m.type === 'state') {
    const changed =
      selected &&
      box &&
      !box.querySelector('textarea')?.value &&
      JSON.stringify(matching(selected.side, selected.first)) !==
        JSON.stringify(
          m.comments.filter(
            (c) => c.side === selected.side && c.first <= selected.first && c.last >= selected.first,
          ),
        )
    const previous = page
    page = { ...page, ...m }
    if (changed) {
      const anchor = rows.querySelector('.cell.' + selected.side + '[data-line="' + selected.last + '"]')
      if (anchor) {
        box.remove()
        discuss(anchor)
      }
    }
    state(previous)
    refreshIfNeeded()
  }
  if (m.type === 'error' || (m.type === 'done' && m.action === 'refresh')) refreshing = undefined
  if (m.type === 'error' || (m.type === 'done' && ['mark', 'refresh'].includes(m.action)))
    el('mark').disabled = false
  if (m.type === 'error' || (m.type === 'done' && m.action === 'inspect')) {
    for (const item of el('inspection').querySelectorAll('button')) item.disabled = false
  }
  if (m.type === 'error') notice(m.message)
})
el('returnReview').onclick = () => post('returnReview')
el('retry').onclick = requestDiff
requestDiff()
