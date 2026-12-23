const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path'),
  { spawn, execFileSync } = require('node:child_process')
const fixture = require('./fixture.cjs')
function sample(t, unborn) {
  const f = fixture(unborn)
  t.after(f.cleanup)
  return f
}
const file = 'src/中文.ts'
test('A03–05 A15 scoped snapshots preserve index, HEAD and disk', (t) => {
  const { repo, write, git, create, rpc } = sample(t)
  git('mv', 'main.ts', 'new name.ts')
  write('x', 'staged')
  git('add', 'x')
  write('x', 'unstaged')
  fs.unlinkSync(path.join(repo, 'tsconfig.json'))
  write('other', 'untracked')
  write('ignored', 'skip')
  const index = () => fs.readFileSync(path.join(repo, '.git/index')),
    before = index(),
    head = git('rev-parse', 'HEAD')
  const r = create(),
    status = Object.fromEntries(r.files.map((f) => [f.path, f.status]))
  assert.deepEqual(status, {
    [file]: 'unchanged',
    'new name.ts': 'renamed',
    x: 'added',
    other: 'added',
    'tsconfig.json': 'deleted',
  })
  assert.equal(rpc('compare', r.id, { path: 'x' }).after, 'unstaged')
  assert.equal(rpc('compare', create([{ kind: 'staged' }]).id, { path: 'x' }).after, 'staged')
  assert.deepEqual(index(), before)
  assert.equal(git('rev-parse', 'HEAD'), head)
})
test('A07 A08 A11 UTF16, CRLF, progress, rename and stale source', (t) => {
  const { repo, write, create, comment, rpc, git } = sample(t)
  const r = create(),
    c = comment(r),
    a = c.anchors[0]
  assert.equal(a.selectedText, '😀中文')
  rpc('reviewed', r.id, { path: file, snapshot: r.current })
  const src = fs.readFileSync(path.join(repo, file), 'utf8')
  write(file, '// header\r\n' + src)
  assert.throws(() =>
    rpc('add', r.id, { path: file, hash: a.contentHash, range: a.range, body: 'obsolete' }),
  )
  let next = rpc('refresh', r.id)
  assert.equal(next.files[0].progress, 'needs_rereview')
  assert.equal(next.comments[0].anchors.at(-1).range.startLine, 1)
  git('mv', file, 'src/new.ts')
  assert.equal(rpc('refresh', r.id).comments[0].anchors.at(-1).path, 'src/new.ts')
  write('src/new.ts', '😀中文 😀中文')
  assert.equal(rpc('refresh', r.id).comments[0].anchors.at(-1).status, 'ambiguous')
  fs.unlinkSync(path.join(repo, 'src/new.ts'))
  next = rpc('refresh', r.id)
  assert.equal(next.comments[0].anchors.at(-1).status, 'outdated')
  assert.deepEqual(next.comments[0].anchors[0], a)
})
test('A09–14 A17–18 persistence, queue, concurrent claims, partial outcomes', async (t) => {
  const { rpc, create, comment, report, env, cli, write, call } = sample(t)
  const r = create(),
    a = comment(r),
    first = rpc('enqueue', r.id, { ids: [a.id] })
  assert.equal(rpc('enqueue', r.id, { ids: [a.id] }).id, first.id)
  comment(r, 'B')
  comment(r, 'C')
  const batch = rpc('enqueue', r.id)
  assert.equal(batch.payload.comments.length, 2)
  assert.match(call('tasks', 'export', first.id, '--format', 'markdown'), /中文评论/)
  const claim = () =>
    new Promise((done) =>
      spawn(process.execPath, [cli, 'tasks', 'claim', first.id, '--agent', 'test'], {
        env,
        stdio: 'ignore',
      }).once('exit', done),
    )
  assert.deepEqual((await Promise.all([claim(), claim()])).sort(), [0, 1])
  assert.throws(() => rpc('task.claim', batch.id, { agent: 'second' }))
  write(file, 'fixed')
  assert.throws(() => rpc('task.report', first.id, { result: { ...report(first), resolved: true } }))
  const result = rpc('task.report', first.id, { result: report(first) })
  assert.equal(result.state, 'succeeded')
  assert.equal(rpc('compare', r.id, { taskId: first.id, path: file }).after, 'fixed')
  assert.equal(rpc('comment.get', a.id).status, 'ready_for_review')
  assert.throws(() => rpc('comment.resolve', a.id))
  rpc('comment.resolve', a.id, { human: true })
  assert.equal(rpc('comment.reopen', a.id, { human: true }).revision, 3)
  assert.throws(() => rpc('task.claim', batch.id, { agent: 'second' }))
  assert.equal(rpc('task.cancel', batch.id).state, 'cancelled')
})
test('A16 unsafe paths, revision guard, scope audit', (t) => {
  const { repo, create, rpc, comment, write, report } = sample(t)
  assert.throws(() => create([{ kind: 'file', path: '../oops' }]))
  if (process.platform !== 'win32') {
    fs.symlinkSync('..', path.join(repo, 'escape'))
    assert.throws(() => create([{ kind: 'file', path: 'escape/data' }]))
  }
  const r = create(),
    c = comment(r),
    task = rpc('enqueue', r.id)
  rpc('task.claim', task.id, { agent: 'local' })
  rpc('comment.edit', c.id, { human: true, body: 'new intent' })
  write(file, 'fixed')
  write('other', 'oops')
  const result = rpc('task.report', task.id, { result: report(task) })
  assert.equal(result.state, 'needs_attention')
  assert.match(result.warnings.join(','), /Out of scope/)
  assert.equal(rpc('comment.get', c.id).status, 'draft')
})
test('A19 A25 unborn, separate host and worktree, stdio and MCP', (t) => {
  const { env, cli, create, dir, repo, git, call } = sample(t, true)
  const r = create()
  assert.ok(r.files.every((f) => f.status === 'added'))
  git('add', '.')
  git('commit', '-qm', 'initial')
  const other = path.join(dir, 'other')
  git('worktree', 'add', '--detach', other)
  assert.deepEqual(JSON.parse(call('reviews', 'list', '--repo', other)), [])
  function request(command, msg, root = repo, home = env.REVIEWHUB_HOME) {
    return JSON.parse(
      execFileSync(process.execPath, [cli, command, '--repo', root], {
        env: { ...env, REVIEWHUB_HOME: home },
        input: JSON.stringify(msg) + '\n',
        encoding: 'utf8',
      }),
    )
  }
  assert.ok(request('serve', { schemaVersion: 1, op: 'state', id: r.id }, other).error)
  assert.equal(request('serve', { schemaVersion: 1, op: 'list' }).result[0].id, r.id)
  assert.deepEqual(
    request('serve', { schemaVersion: 1, op: 'list' }, repo, path.join(dir, 'host2')).result,
    [],
  )
  assert.equal(request('mcp', { jsonrpc: '2.0', method: 'tools/list', id: 1 }).result.tools.length, 8)
})
test(
  'Codex adapter launches an offline executable, snapshots and verifies structured result',
  { skip: process.platform === 'win32' },
  (t) => {
    const { env, create, comment, rpc, dir } = sample(t)
    const stub = path.join(dir, 'codex')
    fs.writeFileSync(
      stub,
      `#!/usr/bin/env node
const fs=require('fs'),args=process.argv
if(args.includes('--version'))console.log('codex-cli fixture')
else if(args.includes('--help'))console.log('--output-schema')
else{
if(!args.includes('workspace-write'))process.exit(2)
const p=JSON.parse(fs.readFileSync(0,'utf8').split('## Task JSON')[1].split('\\nThis is an automated run')[0])
fs.writeFileSync(p.comments[0].path,'implemented')
fs.writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify({schemaVersion:1,taskId:p.taskId,attempt:1,changedPaths:[p.comments[0].path],comments:p.comments.map(c=>({commentId:c.id,revision:c.revision,outcome:'fixed',report:'changed',edits:[{path:c.path,side:'after',line:1}],testIndices:[]})),tests:[]}))
}`,
      { mode: 0o700 },
    )
    env.REVIEWHUB_CODEX = stub
    const r = create()
    comment(r)
    const task = rpc('enqueue', r.id, { mode: 'codex' })
    assert.equal(rpc('task.run', task.id).state, 'succeeded')
  },
)
test('A10 A14 partial batch, missing changes, interrupted lease and recovery', (t) => {
  const { create, comment, report, rpc, write, home } = sample(t)
  const r = create(),
    a = comment(r),
    b = comment(r, 'second')
  const task = rpc('enqueue', r.id, { key: 'one' })
  assert.equal(rpc('enqueue', r.id, { key: 'one' }).id, task.id)
  rpc('task.claim', task.id, { agent: 'fixture' })
  const data = report(task)
  data.comments[1].outcome = 'partial'
  write(file, 'new line\r\nexport const text = "😀中文"\r\nexport const answer = 42\r\n')
  assert.equal(rpc('task.report', task.id, { result: data }).state, 'needs_attention')
  assert.equal(rpc('comment.get', a.id).status, 'ready_for_review')
  assert.equal(rpc('comment.get', b.id).status, 'draft')
  const next = rpc('enqueue', r.id)
  rpc('task.claim', next.id, { agent: 'fixture' })
  const noChanges = { ...report(next), changedPaths: [] }
  assert.equal(rpc('task.report', next.id, { result: noChanges }).state, 'needs_attention')
  const lost = rpc('enqueue', r.id)
  rpc('task.claim', lost.id, { agent: 'fixture' })
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(path.join(home, 'state.db'))
  db.prepare("update tasks set data=json_set(data,'$.heartbeat',0) where id=?").run(lost.id)
  db.close()
  assert.equal(rpc('task.get', lost.id).state, 'interrupted')
  assert.throws(() => rpc('task.cancel', lost.id))
  assert.equal(rpc('task.cancel', lost.id, { confirm: true }).state, 'cancelled')
  assert.equal(rpc('comment.get', b.id).status, 'draft')
})
test('A05 A07 A11 multiline UTF-16, scope removal, dirty hash and stale approvals', (t) => {
  const { create, rpc, comment, write } = sample(t)
  const r = create(),
    a = comment(r).anchors[0]
  const c = rpc('add', r.id, {
    path: file,
    range: { startLine: 0, startColumn: 21, endLine: 1, endColumn: 6 },
    hash: a.contentHash,
    body: 'multiline',
    version: 2,
  })
  assert.equal(c.anchors[0].selectedText, '😀中文"\nexport')
  assert.throws(() =>
    rpc('add', r.id, {
      path: file,
      range: { ...a.range, startColumn: 22 },
      hash: a.contentHash,
      body: 'split',
    }),
  )
  assert.equal(rpc('removeScope', r.id, { index: 0 }).files.length, 0)
  assert.equal(rpc('comment.get', c.id).anchors[0].version, 2)
  rpc('addScope', r.id, { scopes: [{ kind: 'file', path: file }] })
  assert.equal(rpc('refresh', r.id).files.length, 1)
  write(file, 'changed')
  assert.throws(() => rpc('reviewed', r.id, { snapshot: r.current, path: file }))
  assert.throws(() => rpc('enqueue', r.id, { expected: [] }))
  assert.throws(() => rpc('complete', r.id))
})
test('A12 A24 server protocol rejects privileged calls and works across process restarts', (t) => {
  const { repo, env, cli, create, comment } = sample(t)
  const r = create(),
    c = comment(r)
  const calls = [
    { op: 'list' },
    { op: 'comment.resolve', id: c.id, human: true },
    { op: 'enqueue', id: r.id, mode: 'codex' },
    { op: 'comments', id: r.id },
    { op: 'enqueue', id: r.id, mode: 'codebuddy' },
  ]
  const results = execFileSync(process.execPath, [cli, 'serve', '--repo', repo], {
    env,
    input: calls.map((x, i) => JSON.stringify({ ...x, requestId: i, schemaVersion: 1 })).join('\n') + '\n',
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map(JSON.parse)
  assert.equal(results[0].result[0].id, r.id)
  assert.match(results[1].error, /Human/)
  assert.match(results[2].error, /disabled/)
  assert.equal(results[3].result[0].status, 'draft')
  assert.match(results[4].error, /disabled/)
})
test('A03 historical target, deleted source and base-side discussion', (t) => {
  const { create, repo, git, rpc } = sample(t)
  const hash = (text) => require('node:crypto').createHash('sha256').update(text).digest('hex')
  const old = git('rev-parse', 'HEAD')
  fs.unlinkSync(path.join(repo, 'main.ts'))
  const r = create()
  const { before } = rpc('compare', r.id, { path: 'main.ts' })
  const c = rpc('add', r.id, {
    body: '保留删除理由',
    path: 'main.ts',
    historical: true,
    hash: hash(before),
    range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 6 },
  })
  assert.equal(c.anchors[0].status, 'historical')
  assert.throws(() => rpc('enqueue', r.id))
  git('add', '-u')
  git('commit', '-qm', 'remove')
  const history = create([{ kind: 'branch', base: old, target: 'HEAD', mergeBase: true }])
  assert.equal(history.scopes[0].target, git('rev-parse', 'HEAD'))
  assert.equal(rpc('compare', history.id, { path: 'main.ts' }).before, before)
})

test('Git identity survives creation, reopening, nested paths and Windows drive spelling', (t) => {
  const f = sample(t)
  const review = f.create()
  const roots = [f.repo, review.root, path.join(f.repo, 'src')]
  if (process.platform === 'win32' && /^[a-z]:/i.test(f.repo)) {
    for (const drive of [f.repo[0].toUpperCase(), f.repo[0].toLowerCase()])
      roots.push(drive + f.repo.slice(1))
  }
  for (const repo of roots) {
    const id = f.rpc('identity', null, { repo })
    assert.equal(id.commonDir, review.commonDir)
    assert.equal(id.worktreeId, review.worktreeId)
    assert.equal(f.rpc('list', null, { repo })[0].id, review.id)
  }
  f.comment(review)
  assert.equal(f.rpc('refresh', review.id).comments.length, 1)
})

test('Git worktrees handle locked and detached checkouts, skip prunable paths and keep review metadata separate', (t) => {
  const f = sample(t)
  const linked = path.join(f.dir, '中文 linked')
  const gone = path.join(f.dir, 'gone')
  f.git('worktree', 'add', '-q', '--detach', linked)
  f.git('worktree', 'lock', '--reason', 'offline copy', linked)
  f.git('worktree', 'add', '-q', '--detach', gone)
  fs.rmSync(gone, { recursive: true })
  const main = f.create()
  const before = f.git('status', '--porcelain')
  const { repositoryId, trees } = f.rpc('worktrees', null, { repo: path.join(linked, 'src') })
  assert.equal(repositoryId, main.repositoryId)
  assert.equal(trees.length, 2)
  const current = trees.find((w) => w.current)
  // Windows TEMP can contain an 8.3 alias while Git returns the long path.
  assert.equal(fs.realpathSync.native(current.root), fs.realpathSync.native(linked))
  assert.equal(current.worktreeId, f.rpc('identity', null, { repo: linked }).worktreeId)
  assert.equal(current.locked, true)
  assert.equal(current.branch, undefined)
  assert.equal(current.head, f.git('rev-parse', 'HEAD').slice(0, 8))
  assert.deepEqual(current.reviews, [])
  assert.deepEqual(trees.find((w) => !w.current).reviews, [
    { id: main.id, title: main.title, status: 'active' },
  ])
  assert.equal(f.git('status', '--porcelain'), before)
})
