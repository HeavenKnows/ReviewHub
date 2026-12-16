// Shared by the two webviews. Context is only rendered locally.
function showPreview(container, data) {
  const { start, end, rows, whole } = data
  const long = rows.length > 16
  const pre = document.createElement('pre')
  pre.className = 'snippet'
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'expand-code'
  function draw(expanded) {
    const fragment = document.createDocumentFragment()
    let prev
    for (const [index, row] of rows.entries()) {
      const n = row.line
      if (
        long &&
        !expanded &&
        !(whole && index < 2) &&
        !(index === 0 && rows[1]?.line > n + 1) &&
        !(n >= start - 4 && n <= Math.min(start + 8, end + 4)) &&
        !(n >= end - 1 && n <= end + 2)
      )
        continue
      if (prev && prev + 1 < n) {
        const gap = document.createElement('div')
        gap.className = 'omitted'
        gap.textContent = '···  省略 ' + (n - prev - 1) + ' 行'
        fragment.append(gap)
      }
      const line = document.createElement('div')
      if (n >= start && n <= end) line.className = 'in-range'
      const number = document.createElement('span')
      number.className = 'lineno'
      number.textContent = n
      line.append(number, row.text)
      fragment.append(line)
      prev = n
    }
    pre.replaceChildren(fragment)
    button.textContent = expanded
      ? '收起代码'
      : whole
        ? '展开整个函数 · ' + rows.length + ' 行'
        : '展开更多上下文'
    button.setAttribute('aria-expanded', String(expanded))
    button.onclick = () => draw(!expanded)
    if (expanded) {
      const target = pre.querySelector('.in-range')
      if (target) pre.scrollTop = Math.max(0, target.offsetTop - pre.clientHeight / 3)
    } else pre.scrollTop = 0
  }
  container.replaceChildren(pre)
  if (long) container.append(button)
  draw(false)
}
