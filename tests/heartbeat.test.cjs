const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const fixture = require('./fixture.cjs')

function setup(t) {
  const f = fixture()
  t.after(f.cleanup)
  f.write('src/other.ts', 'const other=1')
  const review = f.create()
  f.comment(review, '这块的格式不符合项目规范')
  const task = f.rpc('enqueue', review.id, {
    mode: 'codex',
    ai: { provider: 'codex', model: '', skipBuild: true },
  })
  const outfile = path.join(f.dir, 'runner.cjs')
  require('esbuild').buildSync({
    stdin: {
      contents:
        "export { Tasks } from './src/tasks';export { execute } from './src/service';export { repairTurn } from './src/chatView'",
      resolveDir: process.cwd(),
    },
    outfile,
    platform: 'node',
    bundle: true,
  })
  const { Tasks, execute, repairTurn } = require(outfile)
  const old = process.env.REVIEWHUB_HOME
  process.env.REVIEWHUB_HOME = f.home
  const core = new Tasks()
  if (old === undefined) delete process.env.REVIEWHUB_HOME
  else process.env.REVIEWHUB_HOME = old
  core.db.exec('PRAGMA busy_timeout=10')
  const other = new DatabaseSync(path.join(f.home, 'state.db'))
  t.after(() => {
    other.close()
    core.db.close()
  })
  t.mock.timers.enable({ apis: ['setInterval'] })
  const phases = []
  let stopped = false
  const session = {
    prepare: async () => 'continued',
    dispose: () => {
      stopped = true
    },
  }
  const run = async (fn) => {
    session.turn = async (_, prompt) => {
      await fn(prompt)
      if (stopped) throw Error('Codex disconnected')
      f.write('src/中文.ts', 'export const x = 1\n')
      const result = f.report(task)
      result.comments[0].edits = [{ path: 'src/中文.ts', side: 'after', line: 1 }]
      return result
    }
    return execute(
      core,
      { op: 'task.run', id: task.id, progress: (_, a) => phases.push(a?.phase) },
      f.repo,
      session,
    )
  }
  return {
    f,
    review,
    task,
    other,
    core,
    run,
    phases,
    repairTurn,
    stopped: () => stopped,
    tick: () => t.mock.timers.tick(1500),
  }
}

test('A busy database on the same project must not cancel an active Codex repair', async (t) => {
  const { run, other, tick, stopped, phases } = setup(t)
  const result = await run(() => {
    other.exec('BEGIN IMMEDIATE')
    try {
      tick()
    } finally {
      other.exec('ROLLBACK')
    }
    tick()
  })
  assert.equal(result.state, 'succeeded', JSON.stringify(result.warnings))
  assert.equal(stopped(), false)
  assert.ok(phases.some((s) => s?.includes('数据库')))
})

test('Explicit cancellation still stops the writer and keeps the draft', async (t) => {
  const { run, core, task, tick, stopped } = setup(t)
  const result = await run(() => {
    core.tx(() => core.cancel(task.id))
    tick()
  })
  assert.equal(stopped(), true)
  assert.equal(result.state, 'cancelled')
  assert.equal(result.cancelRequested, true)
  assert.match(result.warnings[0], /取消请求/)
  assert.equal(core.review(task.reviewId).comments[0].status, 'draft')
})

test('A non-lock heartbeat error is reported as a failure, never a cancellation', async (t) => {
  const { run, core, tick, stopped } = setup(t)
  core.tick = () => {
    throw Error('database unavailable')
  }
  const result = await run(() => tick())
  assert.equal(stopped(), true)
  assert.equal(result.state, 'failed')
  assert.match(result.warnings[0], /心跳更新失败/)
  assert.equal(result.cancelRequested, undefined)
})

test('A prolonged writer lock stops before lease expiry with a specific reason', async (t) => {
  const { run, core, tick, stopped } = setup(t)
  const now = Date.now()
  core.tick = () => {
    throw Object.assign(Error('database busy'), { errcode: 5 })
  }
  const result = await run(() => {
    t.mock.method(Date, 'now', () => now + 65000)
    tick()
  })
  assert.equal(stopped(), true)
  assert.equal(result.state, 'failed')
  assert.match(result.warnings[0], /数据库持续繁忙/)
})

test('A busy final write retries only persistence and never reruns AI', async (t) => {
  const { run, other, phases } = setup(t)
  let calls = 0
  const result = await run(() => {
    calls++
    other.exec('BEGIN IMMEDIATE')
    setTimeout(() => other.exec('ROLLBACK'), 100)
  })
  assert.equal(calls, 1)
  assert.equal(result.state, 'succeeded')
  assert.ok(phases.some((p) => p?.includes('等待保存')))
})

test('Legacy cancellation with no request is labelled as a heartbeat failure only in the display', (t) => {
  const { task, repairTurn } = setup(t)
  task.state = 'cancelled'
  task.warnings = ['Check for surviving processes and partial edits.']
  assert.equal(repairTurn(task).label, '状态更新失败')
  assert.match(repairTurn(task).warnings[0], /心跳失败/)
  assert.equal(task.state, 'cancelled')
  task.events.push({ type: 'cancel requested', at: new Date().toISOString() })
  assert.equal(repairTurn(task).label, '已取消')
})

test('Automatic scans defer across reviews of one worktree, and resume after the repair', async (t) => {
  const { run, f } = setup(t)
  const second = f.create()
  const refresh = (automatic) => f.rpc('refresh', second.id, { automatic, includeSources: true })
  let deferred, manual
  const result = await run((prompt) => {
    assert.match(prompt, /This only limits verification/)
    assert.match(prompt, /actually edit the worktree/)
    deferred = refresh(true)
    manual = refresh(false)
  })
  assert.equal(result.state, 'succeeded')
  assert.equal(deferred, null)
  assert.equal(manual.review.id, second.id)
  assert.equal(refresh(true).review.id, second.id)
})

test('Repair snapshots allow concurrent comments and review marks without losing either', async (t) => {
  const { run, other, core, review, f } = setup(t)
  const live = core.live.bind(core)
  const phases = []
  core.live = (r, reason, ...args) => {
    const snapshot = live(r, reason, ...args)
    phases.push(reason)
    other.exec('BEGIN IMMEDIATE')
    other.exec('ROLLBACK')
    if (reason === 'before') f.comment(review, 'another comment')
    if (reason === 'after') f.rpc('reviewed', review.id, { path: 'src/other.ts', snapshot: review.current })
    return snapshot
  }
  const result = await run(() => {})
  assert.equal(result.state, 'succeeded')
  assert.deepEqual(phases, ['before', 'after'])
  const current = f.rpc('state', review.id).review
  assert.equal(current.comments.length, 2)
  assert.equal(current.files.find((x) => x.path === 'src/other.ts').progress, 'reviewed')
  f.rpc('unreviewed', review.id, { path: 'src/other.ts', snapshot: review.current, base: review.base })
  assert.throws(() =>
    f.rpc('reviewed', review.id, { path: 'src/中文.ts', snapshot: review.current, base: review.base }),
  )
})
