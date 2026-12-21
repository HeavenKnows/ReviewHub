const test = require('node:test'),
  assert = require('node:assert/strict')
const fixture = require('./fixture.cjs')
const path = require('node:path'),
  fs = require('node:fs')
const file = 'src/中文.ts'
function sample(t) {
  const f = fixture()
  t.after(f.cleanup)
  return f
}
const size = (review, p) => review.files.find((f) => f.path === p)?.size
test('Whole files count physical lines, diff sizes use snapshot additions and removals across scopes', (t) => {
  const f = sample(t)
  const read = (p) => fs.readFileSync(path.join(f.repo, p), 'utf8')
  f.write('empty', '')
  f.write('no-eol', 'one\ntwo')
  f.write('crlf', 'a\r\nb\r\n')
  f.write('old', 'text\n')
  f.git('add', '.')
  f.git('commit', '-qm', 'sizes')
  fs.unlinkSync(path.join(f.repo, 'old'))
  f.write(file, 'new header\r\n' + read(file))
  f.write('main.ts', 'one\ntwo\nthree')
  f.write('addition', '1\n2\n')
  const module = f.create([{ kind: 'repository' }])
  assert.deepEqual(size(module, file), { lines: 3 })
  assert.deepEqual(size(module, 'empty'), { lines: 0 })
  assert.deepEqual(size(module, 'no-eol'), { lines: 2 })
  assert.deepEqual(size(module, 'crlf'), { lines: 2 })
  assert.deepEqual(size(module, 'old'), { lines: 1 })
  const diff = f.create([{ kind: 'working' }])
  assert.deepEqual(size(diff, file), { added: 1, removed: 0 })
  assert.deepEqual(size(diff, 'main.ts'), { added: 3, removed: 2 })
  assert.deepEqual(size(diff, 'addition'), { added: 2, removed: 0 })
  assert.deepEqual(size(diff, 'old'), { added: 0, removed: 1 })
  const mixed = f.rpc('addScope', diff.id, { scopes: [{ kind: 'directory', path: 'src' }] })
  assert.deepEqual(size(mixed, file), { lines: 3 })
  assert.deepEqual(size(mixed, 'main.ts'), { added: 3, removed: 2 })
  f.git('add', '.')
  const staged = f.create([{ kind: 'staged' }])
  f.write('main.ts', 'one\n')
  assert.deepEqual(size(f.rpc('refresh', diff.id), 'main.ts'), { added: 1, removed: 2 })
  assert.deepEqual(size(f.rpc('refresh', staged.id), 'main.ts'), { added: 3, removed: 2 })
  f.git('commit', '-qm', 'size changes')
  const historical = f.create([{ kind: 'commit', base: 'HEAD^', target: 'HEAD' }])
  assert.deepEqual(size(historical, 'main.ts'), { added: 3, removed: 2 })
})
test('Saving a comment checks the current target, skips unrelated files and detects a new ignore rule', (t) => {
  const f = sample(t)
  const r = f.create()
  const a = f.comment(r).anchors[0]
  f.write('main.ts', 'unrelated edit')
  const add = () =>
    f.rpc('add', r.id, {
      path: file,
      range: a.range,
      hash: a.contentHash,
      body: 'line1\nline2',
      includeSources: true,
    })
  const saved = add()
  assert.equal(saved.review.current, r.current)
  const c = saved.review.comments.at(-1)
  assert.equal(c.id, saved.commentId)
  assert.ok(saved.sources.includes(file))
  const updated = f.rpc('comment.edit', c.id, {
    revision: 1,
    reviewId: r.id,
    body: 'edited\nreview',
    human: true,
    includeSources: true,
  })
  assert.equal(updated.review.comments.at(-1).body, 'edited\nreview')
  assert.throws(() => f.rpc('comment.edit', c.id, { revision: 1, human: true, body: 'stale' }))
  f.write(file, 'changed')
  assert.throws(add)
  f.write('src/local.ts', 'export const text = "😀中文"\r\n')
  const local = JSON.parse(
    f.call(
      'comments',
      'add',
      '--review',
      r.id,
      '--path',
      'src/local.ts',
      '--range',
      '0,21,0,25',
      '--body',
      'local',
    ),
  )
  f.write('.gitignore', 'src/local.ts\n')
  assert.throws(() =>
    f.rpc('add', r.id, {
      path: 'src/local.ts',
      range: a.range,
      hash: local.anchors[0].contentHash,
      body: 'ignored',
    }),
  )
})
test('Undo reviewed clears the saved fingerprint, including after refresh', (t) => {
  const f = sample(t),
    r = f.create()
  f.comment(r)
  const params = { snapshot: r.current, path: file }
  f.rpc('reviewed', r.id, params)
  assert.throws(() => f.rpc('unreviewed', r.id, { ...params, snapshot: 'stale' }))
  assert.equal(f.rpc('unreviewed', r.id, params).files[0].progress, 'unreviewed')
  const again = f.rpc('refresh', r.id)
  assert.equal(again.files[0].progress, 'unreviewed')
  assert.ok(!again.reviewed[file])
  assert.equal(again.comments.length, 1)
  f.rpc('reviewed', r.id, params)
  f.write(file, 'changed')
  const next = f.rpc('refresh', r.id)
  assert.equal(next.files[0].progress, 'needs_rereview')
  assert.equal(
    f.rpc('unreviewed', r.id, { ...params, snapshot: next.current }).files[0].progress,
    'unreviewed',
  )
})
test('Repair shifts another comment, preserves replaced source and requires re-review and human acceptance', (t) => {
  const f = sample(t),
    r = f.create(),
    other = f.comment(r)
  const c = f.rpc('add', r.id, {
    path: file,
    hash: other.anchors[0].contentHash,
    body: 'change answer',
    range: { startLine: 1, startColumn: 0, endLine: 1, endColumn: 24 },
  })
  f.rpc('reviewed', r.id, { path: file, snapshot: r.current })
  const task = f.rpc('enqueue', r.id, { ids: [c.id] })
  f.rpc('task.claim', task.id, { agent: 'fixture' })
  f.write(file, '// extra\r\nexport const text = "😀中文"\r\nexport const answer = 43\r\n')
  f.rpc('task.report', task.id, { result: f.report(task) })
  const changed = f.rpc('state', r.id).review
  assert.equal(changed.files[0].progress, 'needs_rereview')
  assert.equal(changed.comments[0].anchors.at(-1).range.startLine, 1)
  assert.equal(changed.comments[1].anchors.at(-1).status, 'outdated')
  assert.equal(changed.comments[1].status, 'ready_for_review')
  assert.match(f.rpc('comment.source', c.id), /answer = 42/)
})
test('Removing one identical occurrence never silently attaches its comment to the remaining line', (t) => {
  const f = sample(t)
  f.write(file, 'alpha();\nalpha();\n')
  const r = f.create()
  const c = JSON.parse(
    f.call(
      'comments',
      'add',
      '--review',
      r.id,
      '--path',
      file,
      '--range',
      '0,0,0,8',
      '--body',
      'first occurrence',
    ),
  )
  f.write(file, 'alpha();\n')
  const changed = f.rpc('refresh', r.id)
  assert.equal(changed.comments[0].anchors.at(-1).status, 'ambiguous')
  assert.equal(f.rpc('comment.source', c.id), 'alpha();\nalpha();\n')
})
test('In-range saves, edits and replies send one thread, with a full state on concurrent changes or scope expansion', (t) => {
  const f = sample(t),
    r = f.create([{ kind: 'directory', path: 'src' }])
  const add = (since, p = file) =>
    f.rpc('add', r.id, {
      path: p,
      body: 'draft',
      includeSources: true,
      since,
      range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 6 },
      hash: require('node:crypto')
        .createHash('sha256')
        .update(fs.readFileSync(path.join(f.repo, p)))
        .digest('hex'),
    })
  const delta = add(r.updatedAt)
  assert.deepEqual(Object.keys(delta).sort(), ['comment', 'previousUpdatedAt', 'reviewId', 'updatedAt'])
  assert.equal(delta.reviewId, r.id)
  assert.equal(delta.previousUpdatedAt, r.updatedAt)
  const options = { reviewId: r.id, includeSources: true, human: true }
  const edit = f.rpc('comment.edit', delta.comment.id, {
    ...options,
    since: delta.updatedAt,
    body: 'new',
    revision: 1,
  })
  assert.equal(edit.comment.body, 'new')
  const reply = f.rpc('comment.reply', edit.comment.id, {
    ...options,
    since: edit.updatedAt,
    body: 'reply',
  })
  assert.equal(reply.comment.replies[0].body, 'reply')
  assert.equal(reply.sources, undefined)
  const second = add(delta.updatedAt)
  assert.equal(second.review.comments.length, 2)
  assert.ok(second.sources.includes(file))
  const jump = add(second.review.updatedAt, 'main.ts')
  assert.ok(jump.review.files.some((x) => x.path === 'main.ts'))
  assert.equal(jump.review.comments.length, 3)
})
test('A diff target restored before saving its comment is explicitly included after refresh', (t) => {
  const f = sample(t)
  const text = fs.readFileSync(path.join(f.repo, file), 'utf8')
  f.write(file, '// pending\n' + text)
  const r = f.create([{ kind: 'working' }])
  f.write(file, text)
  const result = f.rpc('add', r.id, {
    since: r.updatedAt,
    includeSources: true,
    path: file,
    body: 'keep',
    range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 6 },
    hash: require('node:crypto').createHash('sha256').update(text).digest('hex'),
  })
  assert.ok(result.review.files.some((x) => x.path === file))
  assert.deepEqual(result.review.scopes.at(-1), { kind: 'file', path: file })
})

test('Bulk marking validates the entire set first and supports undo in a single request', (t) => {
  const f = sample(t)
  const r = f.create([{ kind: 'repository' }])
  const paths = ['main.ts', file, 'main.ts']
  const args = { paths, snapshot: r.current }
  assert.throws(() => f.rpc('reviewed', r.id, { ...args, paths: [file, 'missing.ts'] }))
  assert.deepEqual(f.rpc('state', r.id).review.reviewed, {})
  const marked = f.rpc('reviewed', r.id, args)
  assert.deepEqual(Object.keys(marked.reviewed).sort(), ['main.ts', file])
  assert.deepEqual(f.rpc('unreviewed', r.id, args).reviewed, {})
  f.write(file, 'concurrent')
  assert.throws(() => f.rpc('reviewed', r.id, args))
  assert.deepEqual(f.rpc('state', r.id).review.reviewed, {})
})
