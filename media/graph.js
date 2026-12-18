const api = acquireVsCodeApi()
const el = (id) => document.getElementById(id)
let sessionId
const post = (type, data = {}) => api.postMessage({ type, id: sessionId, ...data })
const main = document.querySelector('main'),
  search = document.querySelector('input')
const known = new Map()
let rows = [],
  staged = [],
  selected = { slot: 'target' },
  matches = [],
  cursor = -1,
  busy = true,
  creating = false,
  error = ''
const short = (id) => id?.slice(0, 8)
function svgNode(name, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  return node
}
function graph(layout, lanes) {
  const width = lanes * 12 + 10,
    x = (n) => 11 + n * 12
  const svg = svgNode('svg', { width, height: 54, 'aria-hidden': true })
  for (const e of layout.edges) {
    const a = x(e.from),
      b = x(e.to)
    const d =
      e.half === 'top'
        ? 'M' + a + ' -1V27'
        : e.half === 'bottom'
          ? 'M' + a + ' 27C' + a + ' 42 ' + b + ' 40 ' + b + ' 55'
          : 'M' + a + ' -1C' + a + ' 35 ' + b + ' 19 ' + b + ' 55'
    svg.append(svgNode('path', { d, class: 'lane c' + (e.color % 6) }))
  }
  svg.append(
    svgNode('circle', { cx: x(layout.index), cy: 27, r: 4, class: 'point c' + (layout.color % 6) }),
  )
  return svg
}
function text(tag, cls, value) {
  const n = document.createElement(tag)
  n.className = cls
  n.textContent = value
  return n
}
function render() {
  const layouts = graphRows(rows)
  const lanes = layouts.reduce((max, l) => Math.max(max, l.width), 1)
  const nodes = document.createDocumentFragment()
  rows.forEach((r, i) => {
    const button = document.createElement('button')
    button.className = 'row'
    const info = text('span', 'info', '')
    const subject = text('span', 'subject', r.subject)
    const meta = text('span', 'meta', '')
    meta.append(
      text('code', 'hash', short(r.oid)),
      text('span', 'author', r.author),
      text('time', 'date', r.date),
    )
    info.append(subject, meta)
    const head = text('span', 'caption', '')
    head.append(text('span', 'badge', ''))
    if (r.refs) head.append(text('span', 'ref', r.refs.replace(/^HEAD -> /, '')))
    subject.prepend(head)
    button.append(graph(layouts[i], lanes), info)
    button.title = [r.subject, r.refs, r.author + ' · ' + r.date, r.oid].filter(Boolean).join('\n')
    button.onclick = () => {
      if (busy) return
      if (selected.slot === 'base' && selected.target === r.oid) {
        el('hint').textContent = '基准和目标需选择不同的提交'
        return
      }
      selected = selectRevision(selected, r)
      error = ''
      update()
    }
    nodes.append(button)
  })
  el('rows').replaceChildren(nodes)
  update()
}
function comparisons() {
  const { base, target } = selected
  if (!base || !target || base === target || staged.some((p) => p.base === base && p.target === target))
    return staged
  return [...staged, { base, target }]
}
function update() {
  el('basket').replaceChildren(
    ...staged.map(({ base, target }, i) => {
      const row = text('div', 'pair', '')
      const label = short(base) + ' → ' + short(target)
      row.title = label + ' · ' + known.get(target).subject
      const remove = text('button', '', '×')
      remove.setAttribute('aria-label', '移除 ' + label)
      remove.disabled = busy
      remove.onclick = () => {
        staged.splice(i, 1)
        error = ''
        update()
      }
      row.append(text('code', '', label), text('span', '', known.get(target).subject), remove)
      return row
    }),
  )
  for (const key of ['base', 'target']) {
    const oid = selected[key],
      entry = known.get(oid),
      slot = el(key)
    slot.classList.toggle('active', selected.slot === key)
    slot.setAttribute('aria-pressed', String(selected.slot === key))
    slot.querySelector('span').textContent = oid
      ? short(oid) + '  ' + (entry?.subject ?? '第一父提交')
      : key === 'base'
        ? '请选择基准'
        : '请选择目标'
    slot.title = entry?.subject ?? ''
  }
  const valid = selected.target && selected.base && selected.target !== selected.base
  const single = valid && known.get(selected.target)?.parents[0] === selected.base
  const count = comparisons().length
  el('cancel').disabled = creating
  el('add').disabled = busy || count === staged.length
  el('confirm').disabled = busy || !count || (!!(selected.target || selected.base) && !valid)
  el('swap').disabled = busy || !valid || !known.has(selected.base)
  el('confirm').textContent =
    count > 1
      ? '合并审查 · ' + count + ' 组'
      : single
        ? '审查这次提交'
        : count
          ? '对比所选提交'
          : '请选择两个版本'
  el('hint').classList.toggle('error', !!error && !busy)
  el('hint').textContent = creating
    ? '正在创建审查…'
    : busy
      ? '正在读取提交…'
      : error ||
        (staged.length && !selected.target
          ? '继续选目标提交，合并后只显示净变化'
          : selected.slot === 'target'
            ? '选目标，自动配对第一父提交'
            : '点另一条提交更换基准')
  rows.forEach((r, i) => {
    const node = el('rows').children[i]
    const target = r.oid === selected.target,
      base = r.oid === selected.base
    node.classList.toggle('target', target)
    node.classList.toggle('base', base)
    node.querySelector('.badge').textContent = target ? '目标' : base ? '基准' : ''
    node.setAttribute('aria-pressed', String(target || base))
  })
}
function locate(delta = 0) {
  const key = search.value.trim().toLowerCase()
  if (!delta) {
    matches = []
    rows.forEach((r, i) => {
      const hit =
        !!key && [r.oid, r.subject, r.refs, r.author, r.date].join(' ').toLowerCase().includes(key)
      if (hit) matches.push(i)
      el('rows').children[i].classList.toggle('match', hit)
    })
    cursor = 0
  } else if (matches.length) cursor = (cursor + delta + matches.length) % matches.length
  el('count').textContent = !key ? '' : matches.length ? cursor + 1 + '/' + matches.length : '0'
  el('prev').disabled = el('next').disabled = matches.length < 2
  el('rows').querySelector('.current')?.classList.remove('current')
  const row = el('rows').children[matches[cursor]]
  if (row) {
    row.classList.add('current')
    row.scrollIntoView({ block: 'nearest' })
  }
}
for (const key of ['base', 'target'])
  el(key).onclick = () => {
    selected.slot = key
    update()
    const i = rows.findIndex((r) => r.oid === selected[key])
    el('rows').children[i]?.scrollIntoView({ block: 'nearest' })
  }
el('swap').onclick = () => {
  selected = { base: selected.target, target: selected.base, slot: 'base' }
  update()
}
el('add').onclick = () => {
  staged = comparisons()
  selected = { slot: 'target' }
  error = ''
  update()
  el('basket').scrollTop = el('basket').scrollHeight
}
el('confirm').onclick = () => post('confirm', { pairs: comparisons() })
for (const key of ['cancel', 'more', 'ref', 'locate']) el(key).onclick = () => post(key)
el('prev').onclick = () => locate(-1)
el('next').onclick = () => locate(1)
search.oninput = () => locate()
search.onkeydown = (e) => {
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault()
    locate(e.shiftKey ? -1 : 1)
  }
}
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !e.isComposing && !search.value) post('cancel')
})
window.addEventListener('message', ({ data: m }) => {
  if (m.type === 'busy') {
    busy = true
    creating = !!m.creating
    update()
    return
  }
  if (m.type !== 'history') return
  if (sessionId !== m.id) {
    sessionId = m.id
    known.clear()
    staged = []
    selected = { slot: 'target' }
  }
  busy = m.busy
  creating = false
  error = m.error || ''
  rows = m.rows
  for (const row of rows) known.set(row.oid, row)
  if (!staged.length && !selected.target && rows.length)
    selected = { ...selectRevision(selected, rows[0]), slot: 'target' }
  if (!m.append) {
    main.scrollTop = 0
    search.value = ''
  }
  el('ref').textContent = m.label
  el('ref').title = '切换分支或标签 · ' + m.label
  el('more').hidden = !m.more
  render()
  locate()
})
post('ready')
