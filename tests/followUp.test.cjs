const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fixture = require('./fixture.cjs')
const file = 'src/中文.ts'
function setup(t) {
  const f = fixture()
  t.after(f.cleanup)
  const r = f.create()
  const current = () => f.rpc('state', r.id).review
  const run = (comments, text, kind = 'thread', taskId, options = {}) =>
    f.rpc('enqueue', r.id, {
      mode: 'codex',
      human: true,
      ids: comments.map((c) => c.id),
      expected: comments.map((c) => ({
        id: c.id,
        revision: c.revision,
        hash: c.anchors.at(-1).contentHash,
        path: c.anchors.at(-1).path,
      })),
      followUp: { kind, text, taskId },
      ...options,
    })
  const repair = (ids, content) => {
    const task = f.rpc('enqueue', r.id, { ids })
    f.rpc('task.claim', task.id, { agent: 'fixture' })
    f.write(file, content)
    return f.rpc('task.report', task.id, { result: f.report(task) })
  }
  return { f, r, current, run, repair }
}
test('Inline follow-up uses prior discussion and the verified post-repair file even if the original selection was replaced', (t) => {
  const { f, r, current, run, repair } = setup(t)
  const c = f.comment(r)
  const first = repair([c.id], 'export const replacement = 1\n')
  assert.equal(first.state, 'succeeded')
  f.rpc('comment.reply', c.id, { human: true, body: '仅讨论' })
  const prior = current().comments[0]
  assert.equal(prior.status, 'ready_for_review')
  assert.equal(prior.anchors.at(-1).status, 'outdated')
  assert.throws(() => run([prior], '不能发送', 'thread', undefined, { human: false }))
  assert.throws(() => run([prior], '  '))
  assert.throws(() => run([prior], '不能发送', 'thread', undefined, { mode: 'manual' }))
  assert.throws(() => run([c], '版本已过期', 'thread', undefined, { expected: [] }))
  const task = run([prior], '请补一个边界测试')
  const item = task.payload.comments[0]
  assert.equal(item.body, c.body)
  assert.equal(item.originalHash, c.anchors[0].contentHash)
  assert.notEqual(item.contentHash, item.originalHash)
  assert.equal(item.discussion[0].body, 'fixed · done')
  assert.equal(item.discussion[1].body, '仅讨论')
  assert.equal(task.payload.followUp.text, '请补一个边界测试')
  assert.equal(item.revision, prior.revision + 1)
  const queued = current().comments[0]
  assert.equal(queued.status, 'queued')
  assert.equal(queued.replies.length, 3)
  assert.equal(queued.replies.at(-1).body, '请补一个边界测试')
  assert.throws(() => run([queued], '重复派发'))
  const prompt = f.rpc('task.export', task.id, { format: 'markdown' })
  assert.match(prompt, /HISTORICAL/)
  assert.match(prompt, /请补一个边界测试/)
  // Simulate the managed writer and submit its verified result without a live AI.
  const outfile = path.join(f.dir, 'tasks.cjs')
  require('esbuild').buildSync({ entryPoints: ['src/tasks.ts'], platform: 'node', bundle: true, outfile })
  const old = process.env.REVIEWHUB_HOME
  process.env.REVIEWHUB_HOME = f.home
  const core = new (require(outfile).Tasks)()
  if (old === undefined) delete process.env.REVIEWHUB_HOME
  else process.env.REVIEWHUB_HOME = old
  try {
    core.tx(() => core.claim(task.id, 'codex', true))
    f.write(file, 'export const replacement = 2\n')
    const result = f.report(task)
    result.comments[0].edits = [{ path: file, side: 'after', line: 1 }]
    core.tx(() => core.finish(task.id, 'succeeded', result))
  } finally {
    core.db.close()
  }
  const done = current().comments[0]
  assert.equal(done.id, c.id)
  assert.equal(done.body, c.body)
  assert.equal(done.status, 'ready_for_review')
  assert.equal(done.replies.length, 4)
  f.write(file, 'some unrelated rewrite\n')
  assert.throws(() => run([done], '文件后来被改写'))
  assert.equal(current().comments[0].replies.length, 4)
})
test('Round and all-repair requests exclude unrelated drafts and resolved or superseded comments', (t) => {
  const { f, r, current, run, repair } = setup(t)
  const a = f.comment(r, 'a'),
    b = f.comment(r, 'b'),
    c = f.comment(r, 'c')
  const src = 'export const text = "😀中文"\n'
  const first = repair([a.id, b.id], src + '// one\n')
  repair([c.id], src + '// two\n')
  f.rpc('comment.resolve', b.id, { human: true })
  f.comment(r, 'new')
  const [one, two, three, draft] = current().comments
  assert.throws(() => run([two], 'resolved'))
  assert.throws(() => run([three], 'wrong round', 'round', first.id))
  assert.throws(() => run([one, draft], 'unrelated', 'all'))
  assert.throws(() => run([one], 'partial', 'all'))
  const round = run([one], '针对本轮', 'round', first.id)
  assert.equal(round.payload.comments.length, 1)
  f.rpc('task.cancel', round.id)
  const all = run([three], '统一修改', 'all')
  assert.deepEqual(
    all.payload.comments.map((x) => x.id),
    [three.id],
  )
  assert.equal(current().comments[3].replies.length, 0)
  assert.equal(current().comments[1].status, 'resolved')
})
test('All-repair instructions are recorded once on each selected thread across rounds', (t) => {
  const { f, r, current, run, repair } = setup(t)
  const a = f.comment(r, 'a'),
    b = f.comment(r, 'b')
  const src = 'export const text = "😀中文"\n'
  repair([a.id], src + '// one\n')
  repair([b.id], src + '// two\n')
  const both = run(current().comments, '补测试', 'all')
  assert.equal(both.payload.comments.length, 2)
  for (const c of current().comments) assert.equal(c.replies.filter((x) => x.body === '补测试').length, 1)
})
