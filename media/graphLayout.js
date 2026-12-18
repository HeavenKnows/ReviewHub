// One active lane per expected parent. Git supplies children before parents.
function graphRows(rows) {
  let lanes = [],
    color = 0
  return rows.map((row) => {
    let index = lanes.findIndex((l) => l.oid === row.oid)
    const fresh = index < 0
    if (fresh) {
      index = lanes.length
      lanes.push({ oid: row.oid, color: color++ })
    }
    const node = lanes[index]
    const after = lanes.filter((l) => l !== node)
    const edges = []
    let insert = index
    for (const [i, oid] of row.parents.entries()) {
      if (!after.some((l) => l.oid === oid))
        after.splice(insert++, 0, { oid, color: i ? color++ : node.color })
    }
    lanes.forEach((l, i) => {
      if (l === node) {
        if (!fresh) edges.push({ from: i, to: i, color: l.color, half: 'top' })
      } else edges.push({ from: i, to: after.indexOf(l), color: l.color })
    })
    for (const oid of row.parents) {
      const to = after.findIndex((l) => l.oid === oid)
      edges.push({ from: index, to, color: after[to].color, half: 'bottom' })
    }
    const width = Math.max(lanes.length, after.length)
    lanes = after
    return { index, color: node.color, width, edges }
  })
}

function selectRevision(selected, commit) {
  if (selected.slot === 'base' && selected.target && selected.target !== commit.oid)
    return { ...selected, base: commit.oid }
  return { target: commit.oid, base: commit.parents[0], slot: 'base' }
}
if (typeof module !== 'undefined') module.exports = { graphRows, selectRevision }
