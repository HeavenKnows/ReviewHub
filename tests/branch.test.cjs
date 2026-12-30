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

test('Branch synced with origin/trunk ignores mainline history and permits correcting an old base in place', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { git, repo, rpc, write } = f
  git('branch', '-M', 'trunk')
  const created = git('rev-parse', 'HEAD')
  const target = 'refs/heads/hotfix_npc'
  git('checkout', '-qb', 'hotfix_npc')
  write('feature.cpp', 'feature')
  git('add', 'feature.cpp')
  git('commit', '-qm', 'feature')
  git('checkout', '-q', 'trunk')
  for (let i = 0; i < 30; i++) write('doc' + i + '.md', 'trunk only\n')
  git('add', '.')
  git('commit', '-qm', 'sync point')
  const sync = git('rev-parse', 'HEAD')
  git('checkout', '-q', 'hotfix_npc')
  git('merge', '--no-edit', '-q', 'trunk')
  git('checkout', '-q', 'trunk')
  write('main.ts', 'later change on trunk')
  git('commit', '-qam', 'later')
  git('update-ref', 'refs/remotes/origin/trunk', 'HEAD')
  git('checkout', '-q', 'hotfix_npc')
  write('local.cpp', 'not added')
  const start = rpc('branchStart', null, { repo, target, preview: true })
  assert.equal(start.base, 'refs/remotes/origin/trunk')
  assert.equal(start.oid, sync)
  assert.equal(start.subject, 'sync point')
  assert.equal(start.count, 2)
  const r = rpc('createBranch', null, { repo, target, base: created, start: created, title: 'old start' })
  assert.equal(r.files.length, 32)
  const path = 'feature.cpp'
  const comment = rpc('add', r.id, {
    path,
    body: 'check',
    hash: createHash('sha256').update('feature').digest('hex'),
    range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 1 },
  })
  rpc('reviewed', r.id, { path, snapshot: r.current })
  rpc('addScope', r.id, { scopes: [{ kind: 'file', path: 'tsconfig.json' }] })
  const change = { human: true, previous: r.base, snapshot: r.current, root: start.root, start: start.oid }
  assert.throws(() => rpc('adjustBranch', r.id, { ...change, human: false }))
  const { review } = rpc('adjustBranch', r.id, change)
  assert.equal(review.id, r.id)
  assert.equal(review.comments[0].id, comment.id)
  assert.equal(review.scopes[0].base, sync)
  assert.deepEqual(
    review.files.map((f) => f.path),
    ['feature.cpp', 'local.cpp', 'tsconfig.json'],
  )
  assert.equal(review.files[0].progress, 'reviewed')
  assert.throws(() => rpc('adjustBranch', r.id, change))
  assert.equal(git('diff', '--cached', '--name-only'), '')
  assert.equal(rpc('refresh', r.id).scopes[0].base, sync)
})

test('Branch paths honor Git EOL filters, file mode and clean symlinks, including after refresh', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { git, write, repo, rpc } = f
  git('config', 'core.filemode', 'false')
  git('branch', '-M', 'main')
  write('.gitattributes', '*.md text eol=crlf\n')
  write('guide.md', 'main\r\n')
  if (process.platform !== 'win32') fs.symlinkSync('guide.md', path.join(repo, 'guide-link'))
  git('add', '.')
  git('commit', '-qm', 'line endings and symlinks')
  if (process.platform !== 'win32') fs.chmodSync(path.join(repo, 'main.ts'), 0o755)
  const start = git('rev-parse', 'HEAD')
  git('checkout', '-qb', 'feature')
  const r = rpc('createBranch', null, { repo, target: 'refs/heads/feature', start, title: 'filtered' })
  assert.deepEqual(r.files, [])
  assert.equal(rpc('snapshotSource', r.id, { path: 'guide.md' }), 'main\r\n')
  write('guide.md', 'edit\r\n')
  const changed = rpc('refresh', r.id)
  assert.deepEqual(
    changed.files.map((f) => f.path),
    ['guide.md'],
  )
  assert.equal(rpc('compare', r.id, { path: 'guide.md' }).after, 'edit\r\n')
  write('guide.md', 'main\r\n')
  assert.deepEqual(rpc('refresh', r.id).files, [])
})

test('Branch AI repair refreshes a linked checkout including unstaged changes and new files', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { git, rpc, repo, dir } = f
  git('branch', '-M', 'main')
  const root = path.join(dir, 'linked')
  git('worktree', 'add', '-q', '-b', 'feature', root)
  const target = 'refs/heads/feature'
  const write = (p, text) => fs.writeFileSync(path.join(root, p), text)
  write('main.ts', 'before')
  const r = rpc('createBranch', null, { repo, target, start: git('rev-parse', 'HEAD'), title: 'fix' })
  const hash = createHash('sha256').update('before').digest('hex')
  const c = rpc('add', r.id, {
    path: 'main.ts',
    body: 'fix',
    hash,
    range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 6 },
  })
  const task = rpc('enqueue', r.id, {
    ids: [c.id],
    mode: 'codex',
    human: true,
    worktreeRepair: true,
    expected: [{ id: c.id, revision: c.revision, path: 'main.ts', hash }],
  })
  const outfile = path.join(dir, 'tasks.cjs')
  require('esbuild').buildSync({ entryPoints: ['src/tasks.ts'], platform: 'node', bundle: true, outfile })
  const previous = process.env.REVIEWHUB_HOME
  process.env.REVIEWHUB_HOME = f.home
  const core = new (require(outfile).Tasks)()
  if (previous === undefined) delete process.env.REVIEWHUB_HOME
  else process.env.REVIEWHUB_HOME = previous
  try {
    core.tx(() => core.claim(task.id, 'codex', true))
    write('main.ts', 'fixed')
    write('extra.ts', 'new')
    const report = f.report(task)
    report.changedPaths = ['main.ts', 'extra.ts']
    report.comments[0].edits = report.changedPaths.map((path) => ({ path, side: 'after', line: 1 }))
    core.tx(() => core.finish(task.id, 'succeeded', report))
  } finally {
    core.db.close()
  }
  const result = rpc('state', r.id).review
  assert.deepEqual(
    result.files.map((f) => f.path),
    ['extra.ts', 'main.ts'],
  )
  assert.equal(rpc('compare', r.id, { path: 'main.ts' }).after, 'fixed')
  assert.equal(rpc('compare', r.id, { path: 'extra.ts' }).after, 'new')
  assert.equal(git('-C', root, 'diff', '--cached', '--name-only'), '')
  assert.equal(git('status', '--porcelain'), '')
})

test('Reset follows the branch checkout without losing the selected base or extra files', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { git, rpc, repo, dir } = f
  git('branch', '-M', 'main')
  const tree = path.join(dir, 'linked project')
  const target = 'refs/heads/reset-test'
  git('worktree', 'add', '-q', '-b', 'reset-test', tree, 'main')
  const start = rpc('branchStart', null, { repo, target })
  fs.writeFileSync(path.join(tree, 'main.ts'), 'before')
  const r = rpc('createBranch', null, { repo, target, start: start.oid, title: 'branch' })
  rpc('addScope', r.id, { scopes: [{ kind: 'file', path: 'tsconfig.json' }] })
  const old = rpc('state', r.id).review
  fs.writeFileSync(path.join(tree, 'main.ts'), 'after')
  const { review } = rpc('resetReview', r.id, { human: true, updatedAt: old.updatedAt })
  assert.deepEqual(review.scopes, old.scopes)
  assert.equal(review.branch.checkout.root, tree)
  assert.equal(review.scopes[0].base, start.oid)
  assert.equal(rpc('compare', review.id, { path: 'main.ts' }).after, 'after')
  assert.match(fs.readFileSync(path.join(repo, 'main.ts'), 'utf8'), /answer/)
})
