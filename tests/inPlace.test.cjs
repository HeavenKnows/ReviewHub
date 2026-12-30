const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const fixture = require('./fixture.cjs')
const file = 'src/中文.ts'
function setup(t) {
  const f = fixture()
  t.after(f.cleanup)
  const out = path.join(f.dir, 'core.cjs')
  require('esbuild').buildSync({
    entryPoints: ['src/tasks.ts'],
    outfile: out,
    bundle: true,
    platform: 'node',
  })
  const prev = process.env.REVIEWHUB_HOME
  process.env.REVIEWHUB_HOME = f.home
  const core = new (require(out).Tasks)()
  if (prev === undefined) delete process.env.REVIEWHUB_HOME
  else process.env.REVIEWHUB_HOME = prev
  t.after(() => core.db.close())
  function fix(review, index) {
    const { hash, after } = f.rpc('compare', review.id, { path: file })
    const body = after.split('\n')[index]
    const issue = f.rpc('add', review.id, {
      path: file,
      body: '修复',
      hash,
      range: { startLine: index, endLine: index, startColumn: 0, endColumn: body.length },
    })
    const task = f.rpc('enqueue', review.id, {
      mode: 'codex',
      ids: [issue.id],
      human: true,
      worktreeRepair: review.readOnly,
      expected: [{ id: issue.id, path: file, revision: 1, hash }],
    })
    const claimed = core.tx(() => core.claim(task.id, 'codex', true))
    const finish = (text, line) => {
      f.write(file, text)
      const report = f.report(task)
      report.comments[0].edits = [{ path: file, side: 'after', line }]
      return core.tx(() => core.finish(task.id, 'succeeded', report))
    }
    return { claimed, finish }
  }
  return { ...f, fix }
}
test('Module file includes existing local edits, can switch to plain source, and accepts new fixes', (t) => {
  const f = setup(t)
  const before = 'local edit before review\nold content\n'
  f.write(file, before)
  const review = f.create([{ kind: 'directory', path: 'src' }])
  const view = (plain = false) => f.rpc('compare', review.id, { path: file, moduleView: true, plain })
  assert.equal(view().moduleView, 'working')
  assert.equal(view().after, before)
  const committed = view().before
  assert.match(committed, /answer/)
  f.fix(review, 1).finish('local edit before review\nupdated content\n', 2)
  assert.equal(view().before, committed)
  assert.equal(view().hunks[0].index, 0)
  assert.equal(view(true).before, '')
  assert.equal(view(true).after, view().after)
  assert.equal(f.fix(review, 1).claimed.payload.comments[0].selectedText, 'updated content')
})
test('Related file navigation shows cumulative live edits and leaves the task evidence intact', (t) => {
  const f = setup(t)
  f.write(file, 'first line\nsecond line\n')
  const review = f.create([{ kind: 'directory', path: 'src' }])
  const fix = f.fix(review, 1)
  f.write('main.ts', 'first\n')
  const done = fix.finish('updated\n', 1)
  f.write('main.ts', 'second\n')
  const query = { path: 'main.ts', repairId: done.id, related: true }
  const live = f.rpc('compare', review.id, query)
  assert.match(live.before, /answer/)
  assert.equal(live.after, 'second\n')
  assert.equal(f.rpc('compare', review.id, { path: 'main.ts', taskId: done.id }).after, 'first\n')
  assert.throws(() => f.rpc('compare', review.id, { ...query, path: 'tsconfig.json' }))
})
test('Merged review replays two consecutive fixes while excluding skipped lines from the same file', (t) => {
  const f = setup(t)
  const lines = Array.from({ length: 22 }, (_, i) => 'initial value ' + i + '\n')
  function save() {
    f.write(file, lines.join(''))
    f.git('commit', '-qam', 'test')
    return f.git('rev-parse', 'HEAD')
  }
  const start = save()
  lines[1] = 'included first\n'
  const a = save()
  lines.splice(8, 0, 'SKIP THIS CHANGE\n')
  const b = save()
  lines[19] = 'included second\n'
  const c = save()
  const review = f.create([
    { kind: 'commit', base: start, target: a },
    { kind: 'commit', base: b, target: c },
  ])
  const view = (original = false) => f.rpc('compare', review.id, { path: file, original })
  const fix = f.fix(review, 18)
  assert.equal(fix.claimed.payload.comments[0].range.startLine, 19)
  lines[19] = 'first repair\n'
  const done = fix.finish(lines.join(''), 20)
  assert.equal(done.state, 'succeeded', JSON.stringify(done.warnings))
  assert.match(view().after, /first repair/)
  assert.doesNotMatch(view().after, /SKIP/)
  assert.match(view(true).after, /included second/)
  const next = f.fix(review, 18)
  assert.equal(next.claimed.payload.comments[0].selectedText, 'first repair')
  lines[19] = 'second repair\n'
  next.finish(lines.join(''), 20)
  assert.match(view().after, /second repair/)
  assert.doesNotMatch(view().after, /SKIP/)
  assert.match(fs.readFileSync(path.join(f.repo, file), 'utf8'), /SKIP/)

  const conflict = f.fix(review, 18)
  lines[8] = 'edit inside skipped block\n'
  const blocked = conflict.finish(lines.join(''), 9)
  assert.equal(blocked.state, 'needs_attention')
  assert.match(blocked.warnings.join(' '), /未更新合并差异/)
  assert.match(view().after, /second repair/)
  assert.doesNotMatch(view().after, /skipped block/)
  assert.match(f.rpc('compare', review.id, { path: file, taskId: blocked.id }).after, /skipped block/)
})
test('Git authors group adjacent committed lines, distinguish worktree text and respect historical versions', (t) => {
  const f = setup(t)
  const base = f.git('rev-parse', 'HEAD')
  const text = 'one\ntwo\nthree\n'
  f.write(file, text)
  f.git('commit', '-qam', 'initial author')
  const target = f.git('rev-parse', 'HEAD')
  const r = f.create([{ kind: 'commit', base, target }])
  const author = (opts) => f.rpc('lineAuthors', r.id, { path: file, text, first: 1, last: 3, ...opts })
  f.write(file, 'one\nnew\nthree\n')
  f.git('commit', '-qam', 'other', '--author=Other <other@example.org>')
  const history = author({ committed: true })
  assert.equal(history.groups.length, 1)
  assert.equal(history.groups[0].oid, target)
  assert.equal(history.groups[0].summary, 'initial author')
  const disjoint = author({
    committed: true,
    ranges: [
      { first: 3, last: 3 },
      { first: 1, last: 1 },
      { first: 3, last: 3 },
    ],
  })
  assert.deepEqual(
    disjoint.groups.map((g) => [g.first, g.last, g.author]),
    [
      [1, 1, 'Fixture'],
      [3, 3, 'Fixture'],
    ],
  )
  const overlay = author({
    text: 'one\nnew\ndirty\n',
    ranges: [
      { first: 1, last: 1 },
      { first: 3, last: 3 },
    ],
  })
  assert.deepEqual(
    overlay.groups.map((g) => g.first),
    [1, 3],
  )
  assert.throws(() => author({ ranges: [{ first: 3, last: 4 }] }))
  const live = author({ text: 'one\nnew\ndirty\n' })
  assert.deepEqual(
    live.groups.map((x) => x.author),
    ['Fixture', 'Other', '未提交或与 HEAD 不同'],
  )
  assert.equal(author({ path: 'untracked.ts' }).groups[0].oid, '')
  assert.throws(() => author({ path: '../other' }))
  assert.throws(() => author({ first: 0 }))
})

test('Line authors omit blank lines without shifting commit descriptions or untracked ranges', (t) => {
  const f = setup(t)
  const text = '\r\nfirst\r\n  \t\r\nsecond\r\n\r\n'
  f.write(file, text)
  f.git('commit', '-qam', '修正定时器重入问题', '-m', '提交的正文')
  const r = f.create([{ kind: 'directory', path: 'src' }])
  const query = (opts = {}) =>
    f.rpc('lineAuthors', r.id, { path: file, text, first: 1, last: 5, ...opts }).groups
  assert.deepEqual(
    query().map((g) => [g.first, g.last, g.summary]),
    [
      [2, 2, '修正定时器重入问题'],
      [4, 4, '修正定时器重入问题'],
    ],
  )
  assert.deepEqual(query({ first: 3, last: 3 }), [])
  assert.deepEqual(
    query({ path: 'untracked.ts' }).map((g) => [g.first, g.last]),
    [
      [2, 2],
      [4, 4],
    ],
  )
})
