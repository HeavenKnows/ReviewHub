const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fixture = require('./fixture.cjs')
const file = 'src/中文.ts'
function setup(t, count = 1) {
  const f = fixture()
  t.after(f.cleanup)
  const r = f.create(),
    comments = Array.from({ length: count }, (_, i) => f.comment(r, '意见 ' + i))
  const task = f.rpc('enqueue', r.id, { allow: ['main.ts'] })
  f.rpc('task.claim', task.id, { agent: 'fixture' })
  const result = f.report(task)
  const finish = () => f.rpc('task.report', task.id, { result })
  const state = () => f.rpc('state', r.id)
  const outfile = path.join(f.dir, 'acceptance.cjs')
  require('esbuild').buildSync({
    entryPoints: ['src/acceptance.ts'],
    platform: 'node',
    bundle: true,
    outfile,
  })
  return { f, r, task, comments, result, finish, state, ...require(outfile) }
}

test('An actual edit in another module is evidence only for its linked issue, and stale acceptance checks disk', (t) => {
  const {
    f,
    r,
    task,
    comments: [a, b],
    result,
    finish,
    state,
    acceptanceQueue,
    verificationPrompt,
  } = setup(t, 2)
  f.write('main.ts', 'import { answer } from "./src/中文"\nconsole.log(answer*2)\n')
  result.changedPaths = ['main.ts']
  result.tests = [{ command: 'npm test', exitCode: 0, summary: 'ok' }]
  result.comments[0].report = 'previous report text'
  for (const [i, item] of result.comments.entries()) {
    item.edits = [{ path: 'main.ts', line: 2 - i, side: 'after' }]
    item.testIndices = [0, 0]
  }
  result.comments.reverse()
  const done = finish()
  assert.equal(done.state, 'needs_attention')
  assert.equal(done.evidence[b.id].links.length, 0)
  assert.deepEqual(done.evidence[a.id].tests, [0])
  const link = done.evidence[a.id].links[0]
  assert.equal(link.local, false)
  assert.match(link.preview, /-console.log\(answer\)\n\+console.log\(answer\*2\)/)
  assert.doesNotMatch(verificationPrompt(a, done), /previous report text/)
  const current = state()
  assert.deepEqual(
    current.review.comments.map((c) => c.status),
    ['ready_for_review', 'draft'],
  )
  const labels = (s) => [...acceptanceQueue(s.review, s.tasks).values()].map((x) => x.label)
  assert.deepEqual(labels(current), ['待验收', '需检查'])
  const accept = {
    reviewId: r.id,
    taskId: task.id,
    snapshot: current.review.current,
    human: true,
    revision: a.revision,
  }
  f.write('main.ts', 'console.log(42)\n')
  assert.throws(() => f.rpc('comment.resolve', a.id, accept), /文件已变化/)
  const updated = f.rpc('refresh', r.id, { includeSources: true })
  assert.deepEqual(labels(updated), ['需重新验收', '需检查'])
  assert.throws(() => f.rpc('comment.resolve', a.id, { ...accept, confirmed: true }), /版本已变化/)
  const diff = f.rpc('compare', r.id, { path: 'main.ts', taskId: task.id, sinceRepair: true })
  assert.match(diff.before, /answer\*2/)
  assert.match(diff.after, /42/)
  assert.throws(() => f.rpc('compare', r.id, { path: 'tsconfig.json', taskId: task.id, sinceRepair: true }))
  accept.snapshot = updated.review.current
  assert.throws(() => f.rpc('comment.resolve', a.id, accept), /检查最新代码/)
  assert.equal(f.rpc('comment.resolve', a.id, { ...accept, confirmed: true }).status, 'resolved')
  assert.deepEqual(labels(state()), ['需检查'])
  f.rpc('comment.edit', b.id, { human: true, body: '新意见' })
  assert.deepEqual(labels(state()), [])
})
test('Deletion uses the before side, keeps the selected line, and never resolves automatically', (t) => {
  const {
    f,
    r,
    task,
    comments: [a],
    result,
    finish,
    state,
  } = setup(t)
  f.write(file, 'export const answer = 42\r\n')
  result.comments[0].edits = [{ path: file, side: 'before', line: 1 }]
  const done = finish(),
    link = done.evidence[a.id].links[0]
  assert.equal(link.local, true)
  assert.equal(link.added, 0)
  assert.equal(link.removed, 1)
  assert.match(link.preview, /^-export.*中文.*\n export const answer/)
  const current = state()
  assert.equal(current.review.comments[0].status, 'ready_for_review')
  assert.equal(current.review.comments[0].anchors.at(-1).status, 'outdated')
  assert.equal(
    f.rpc('comment.resolve', a.id, {
      reviewId: r.id,
      taskId: task.id,
      snapshot: current.review.current,
      human: true,
      revision: a.revision,
    }).status,
    'resolved',
  )
})
test('An explanation without edits needs manual confirmation even if the agent claims fixed', (t) => {
  const {
    f,
    r,
    task,
    comments: [a],
    result,
    finish,
    state,
  } = setup(t)
  result.changedPaths = []
  result.comments[0].edits = []
  assert.equal(finish().evidence[a.id].warning, '未检测到改动')
  const input = {
    reviewId: r.id,
    taskId: task.id,
    snapshot: state().review.current,
    human: true,
    revision: a.revision,
  }
  assert.throws(() => f.rpc('comment.resolve', a.id, input))
  assert.equal(f.rpc('comment.resolve', a.id, { ...input, confirmed: true }).status, 'resolved')
})
test('Only valid references into changed lines count, and failing linked tests flag the issue', (t) => {
  const {
    f,
    result,
    comments: [a, b],
    finish,
  } = setup(t, 2)
  f.write(file, 'export const text = "😀中文"\r\nexport const answer = 43\r\n')
  result.tests = [{ command: 'test', exitCode: 1, summary: 'failed' }]
  for (const item of result.comments) item.edits = [{ path: file, side: 'after', line: 2 }]
  result.comments[0].testIndices = [0]
  result.comments[1].edits.push({ path: file, side: 'after', line: 99 })
  const { evidence } = finish()
  assert.match(evidence[a.id].warning, /未通过/)
  assert.match(evidence[b.id].warning, /位置/)
  assert.equal(evidence[b.id].links.length, 1)
})
