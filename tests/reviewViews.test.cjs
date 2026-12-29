const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { createHash } = require('node:crypto')

// These projections must stay usable without loading the VS Code host.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewhub-views-'))
test.after(() => fs.rmSync(dir, { recursive: true, force: true }))
require('esbuild').buildSync({
  entryPoints: ['src/reviewTree.ts', 'src/diffPage.ts'],
  platform: 'node',
  bundle: true,
  outdir: dir,
})
const { ReviewTree } = require(path.join(dir, 'reviewTree.js'))
const { DiffPage } = require(path.join(dir, 'diffPage.js'))
const file = 'lib/src/a.ts'
const source = { before: 'old\r\nnext', after: 'new', originalPath: 'lib/old.ts', hunks: [] }
function comment(id, historical = false) {
  const text = historical ? source.before : source.after
  return {
    id,
    body: id,
    severity: 'note',
    status: 'draft',
    replies: [],
    anchors: [
      {
        path: historical ? source.originalPath : file,
        status: historical ? 'historical' : 'exact',
        contentHash: createHash('sha256').update(text).digest('hex'),
        range: { startLine: 0, endLine: 0 },
      },
    ],
  }
}
function review() {
  return {
    id: 'r',
    current: 'snapshot',
    status: 'active',
    readOnly: false,
    scopes: [],
    files: [{ path: file, status: 'modified', progress: 'reviewed' }],
    comments: [comment('old', true), comment('new')],
  }
}

test('Nested file navigation, pending findings and acceptance labels survive incremental updates', () => {
  const r = review()
  r.submodules = [{ path: 'lib' }, { path: 'unavailable', note: 'missing' }]
  r.comments[0].ai = { pending: true, rule: 'scope' }
  const tree = new ReviewTree(r, [], new Map([['new', { label: '需检查' }]]), [])
  const fileGroup = tree.rows.find((x) => x.icon === 'files')
  const row = tree.file(file)
  assert.equal(row.label, 'src/a.ts')
  assert.equal(tree.parent(row).path, 'lib')
  assert.equal(tree.parent(tree.parent(row)), fileGroup)
  assert.equal(fileGroup.children.find((x) => x.path === 'unavailable').action, 'refresh')
  const pending = tree.rows.find((x) => x.icon === 'sparkle').children[0]
  assert.equal(pending.viewKind, 'aiPending')
  assert.match(pending.detail, /范围外 · 待确认/)
  const [child] = tree.comments.children
  assert.equal(tree.comments.detail, '1 条待核对')
  assert.match(child.detail, /需检查/)
  const changed = { ...r.comments[1], body: 'edited' }
  r.comments[1] = changed
  tree.updateComment(changed, new Map())
  assert.equal(tree.comments.detail, undefined)
  assert.equal(child.label, 'edited')
  const added = comment('added')
  r.comments.push(added)
  tree.appendComment(added)
  assert.match(row.detail, /2 条评论$/)
  assert.equal(tree.file(file), row)
  assert.equal(tree.parent(tree.comments.children[1]), tree.comments)
})

test('Renamed files retain old threads but restrict selection and navigation to the target', () => {
  const r = review()
  const page = new DiffPage(r, file, source, false)
  const before = { first: 0, last: 1, side: 'before', column: 0, body: ' why? ' }
  assert.deepEqual(
    page.details(r).comments.map((c) => c.side),
    ['before', 'after'],
  )
  const act = (type, fields = {}) => page.action({ ...before, type, ...fields }, r)
  for (const kind of ['open', 'definition', 'ask', 'comment']) {
    assert.throws(() => act(kind), /目标侧/)
    const after = act(kind, { side: 'after', last: 0 })
    assert.equal(after.path ?? after.source?.path ?? after.comment?.path, file)
  }
  assert.equal(act('reply', { commentId: 'old' }).id, 'old')
  assert.throws(() => act('reply', { commentId: 'new' }), /讨论位置已变化/)
  r.comments[0].anchors[0].contentHash = 'outdated'
  assert.deepEqual(
    page.details(r).comments.map((c) => c.id),
    ['new'],
  )
  assert.throws(() => act('reply', { commentId: 'old' }), /讨论位置已变化/)
})

test('Frozen targets can request worktree fixes while repair and merge previews stay read-only', () => {
  const r = review()
  r.readOnly = true
  const msg = { type: 'comment', first: 0, last: 0, side: 'after', body: 'note' }
  const snapshot = new DiffPage(r, file, source, false)
  assert.equal(snapshot.details(r).writable, true)
  assert.equal(snapshot.details(r).fix, true)
  assert.equal(snapshot.action(msg, r).comment.body, 'note')
  assert.equal(snapshot.action({ ...msg, fix: true }, r).fix, true)
  const comparison = new DiffPage(r, file, source, true)
  assert.deepEqual(comparison.details(r).comments, [])
  assert.equal(comparison.details(r).writable, false)
  assert.throws(() => comparison.action(msg, r), /审查已变化/)
  assert.throws(() => comparison.action({ type: 'mark' }, r), /审查已变化/)
  assert.equal(comparison.action({ type: 'file', direction: -1 }, r).direction, -1)
})

test('Repair preview accepts target comments only while the exact review text still matches', () => {
  const r = review()
  r.files[0].contentHash = createHash('sha256').update(source.after).digest('hex')
  const page = new DiffPage(r, file, source, true, false, true)
  assert.equal(page.details(r).followRepair, false)
  const msg = { type: 'comment', first: 0, last: 0, side: 'after', body: 'more', fix: true }
  r.files[0].contentHash = createHash('sha256').update(source.after).digest('hex')
  assert.equal(page.details(r).writable, true)
  assert.equal(page.action(msg, r).fix, true)
  assert.throws(() => page.action({ type: 'mark' }, r))
  r.files[0].contentHash = 'new'
  assert.equal(page.details(r).writable, false)
  assert.throws(() => page.action(msg, r))
  assert.equal(page.action({ type: 'returnReview' }, r).type, 'returnReview')
  assert.equal(page.details(r).followRepair, true)
  const history = new DiffPage(r, file, source, true, false, true)
  r.current = 'unrelated'
  assert.equal(history.details(r).followRepair, false)
  r.files[0].contentHash = 'next'
  assert.equal(history.details(r).followRepair, true)
  r.files[0].skip = 'binary'
  assert.equal(history.details(r).followRepair, false)
})
test('Unrelated changes do not disable the open review page', () => {
  const r = review()
  r.files[0].from = source.originalPath
  const p = new DiffPage(r, file, source, false)
  r.current = 'new snapshot'
  r.files[0].contentHash = createHash('sha256').update(source.after).digest('hex')
  assert.equal(p.details(r).writable, true)
  assert.equal(
    p.action({ type: 'comment', side: 'after', first: 0, last: 0, body: 'keep' }, r).comment.body,
    'keep',
  )
  r.files[0].contentHash = 'changed'
  assert.equal(p.details(r).writable, false)
})
