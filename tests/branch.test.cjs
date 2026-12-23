const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const fixture = require('./fixture.cjs')

test('Branch review follows only the chosen worktree, keeps its base and directs repairs there', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { git, rpc, dir, repo, write } = f
  git('branch', '-M', 'main')
  const B = git('rev-parse', 'HEAD')
  const tree = path.join(dir, 'feature wt')
  const target = 'refs/heads/feature/login'
  git('worktree', 'add', '-q', '-b', 'feature/login', tree, 'main')
  const feature = (...args) => git('-C', tree, ...args)
  const edit = (p, txt) => fs.writeFileSync(path.join(tree, p), txt)
  write('src/中文.ts', 'main only')
  git('commit', '-qam', 'advance main')
  edit('main.ts', 'feature committed')
  edit('committed.ts', 'committed only')
  feature('add', '.')
  feature('commit', '-qm', 'feat')
  edit('main.ts', 'staged')
  edit('staged.ts', 'staged only')
  feature('add', '.')
  edit('main.ts', 'latest on disk')
  edit('new.ts', 'new')
  edit('ignored', 'ignored')
  fs.unlinkSync(path.join(tree, 'tsconfig.json'))
  const start = rpc('branchStart', null, { repo, target })
  assert.equal(start.oid, B)
  assert.equal(start.method, 'created')
  const r = rpc('createBranch', null, { repo, target, start: start.oid, title: 'branch' })
  const id = r.id
  const selected = rpc('identity', null, { repo: tree })
  assert.equal(r.branch.checkout.worktreeId, selected.worktreeId)
  assert.deepEqual(r.files.map((f) => f.path).sort(), [
    'committed.ts',
    'main.ts',
    'new.ts',
    'staged.ts',
    'tsconfig.json',
  ])
  assert.equal(r.files.find((x) => x.path === 'tsconfig.json').status, 'deleted')
  const main = { path: 'main.ts' }
  const diff = () => rpc('compare', id, main)
  assert.match(diff().before, /import/)
  assert.equal(diff().after, 'latest on disk')
  rpc('reviewed', id, { ...main, snapshot: r.current })
  feature('commit', '-qm', 'stage changes')
  edit('main.ts', 'latest feature')
  assert.throws(() => rpc('reviewed', id, { ...main, snapshot: r.current }))
  const updated = rpc('refresh', id)
  assert.equal(updated.scopes[0].base, B)
  assert.equal(updated.scopes[0].target, feature('rev-parse', 'HEAD'))
  assert.equal(updated.files.find((f) => f.path === main.path).progress, 'needs_rereview')
  const plan = rpc('ai.plan', id)
  assert.equal(plan.revision, undefined)
  assert.equal(plan.files.find((f) => f.path === main.path).text, 'latest feature')
  const hash = createHash('sha256').update('latest feature').digest('hex')
  const c = rpc('add', id, {
    ...main,
    body: 'fix this',
    hash,
    range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 6 },
  })
  const task = rpc('enqueue', id, {
    ids: [c.id],
    human: true,
    worktreeRepair: true,
    mode: 'codex',
    expected: [{ id: c.id, revision: c.revision, ...main, hash }],
  })
  assert.equal(task.payload.repositoryRoot, selected.root)
  assert.equal(task.payload.worktreeId, selected.worktreeId)
  feature('checkout', '-qb', 'different')
  edit('main.ts', 'wrong branch')
  const stale = rpc('refresh', id, { includeSources: true }).review
  assert.equal(stale.branch.unavailable, true)
  assert.equal(stale.comments[0].id, c.id)
  assert.throws(() => rpc('refresh', id))
  assert.throws(() => rpc('ai.plan', id))
  assert.equal(diff().after, 'latest feature')
  assert.equal(git('branch', '--show-current'), 'main')
})

test('Branch review includes uncommitted work before the first commit, with inferred and manual starts', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { git, rpc, repo, write } = f
  git('branch', '-M', 'main')
  const B = git('rev-parse', 'HEAD')
  git('checkout', '-qb', 'feature')
  const target = 'refs/heads/feature'
  git('reflog', 'expire', '--expire=all', target)
  write('just-created.ts', 'new file')
  const start = rpc('branchStart', null, { repo, target })
  assert.equal(start.oid, B)
  assert.equal(start.method, 'inferred')
  const r = rpc('createBranch', null, { repo, target, start: B, title: 'uncommitted' })
  assert.deepEqual(
    r.files.map((f) => f.path),
    ['just-created.ts'],
  )
  assert.equal(r.scopes[0].base, B)
  assert.equal(r.scopes[0].target, B)
  const base = 'refs/heads/main'
  assert.deepEqual(rpc('branchStart', null, { repo, target, base }), { oid: B, base, method: 'manual' })
  assert.throws(() => rpc('createBranch', null, { repo, target, start: 'wrong', title: 'stale' }))
})
