const test = require('node:test'),
  assert = require('node:assert/strict')
const fs = require('node:fs'),
  path = require('node:path')
const fixture = require('./fixture.cjs')
test('Repair chat focuses a turn and accepts only explicit, current repair targets', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const outfile = path.join(f.dir, 'chat.cjs'),
    mock = path.join(f.dir, 'panel.cjs')
  fs.writeFileSync(
    mock,
    `
 const messages=exports.messages=[]
 exports.Uri={joinPath:()=>''}
 exports.ViewColumn={Beside:2}
 exports.window={
  createWebviewPanel:()=>({
    webview:{set html(value){exports.html=value},asWebviewUri:()=>'',postMessage:m=>messages.push(m),onDidReceiveMessage(fn){exports.receive=fn;return {dispose(){}}}},
    onDidDispose(fn){this.dispose=fn},reveal(){}
  }),
  showInformationMessage:async()=>exports.allow
 }
 `,
  )
  await require('esbuild').build({
    entryPoints: ['src/chat.ts'],
    platform: 'node',
    bundle: true,
    outfile,
    plugins: [
      {
        name: 'fixture',
        setup(build) {
          build.onResolve({ filter: /^(vscode|\.\/(ask|projectAI))$/ }, () => ({
            path: './panel.cjs',
            external: true,
          }))
        },
      },
    ],
  })
  const { FixChat } = require(outfile),
    probe = require(mock)
  const reviews = [],
    control = []
  const requests = [],
    opens = []
  const chat = new FixChat(
    {},
    {
      review: (...args) => reviews.push(args),
      source: (...args) => opens.push(args),
      open: (...args) => opens.push(args),
      input: () => ({ acceptsInput: true, queuedByComment: {} }),
      stop: async (id) => control.push(['stop', id]),
      askSeparate: (...args) => questions.push(args),
      supplement: async (...args) => control.push(args),
      adjust: async (request) => requests.push(request),
      jump: async (...args) => opens.push(args),
    },
  )
  const questions = []
  const r = f.create()
  const c = f.comment(r)
  const task = f.rpc('enqueue', r.id)
  task.report = f.report(task)
  task.state = 'succeeded'
  const review = { ...r, comments: [{ ...c, status: 'ready_for_review' }] }
  chat.show(review, [task], task.id)
  await probe.receive({ type: 'ready' })
  assert.match(
    probe.html,
    /<form hidden>\s*<header id="activity"[^]*?<button type="button" id="state"[^]*?<textarea/,
  )
  assert.equal(probe.messages[0].focus, task.id)
  assert.deepEqual(probe.messages[0].turns[0].eligible, [c.id])
  assert.equal(opens.length, 0)
  const inspect = { type: 'acceptance', id: task.id, commentId: c.id }
  await probe.receive(inspect)
  await probe.receive({ ...inspect, commentId: 'unknown' })
  assert.doesNotMatch(probe.html, /<select|id="ask"|id="clock"/)
  await probe.receive({ type: 'ask', scope: task.id, text: 'old action' })
  await probe.receive({ type: 'askSeparate', scope: 'bogus', text: 'skip' })
  assert.equal(probe.messages.at(-1).type, 'error')
  await probe.receive({ type: 'askSeparate', scope: task.id, commentId: c.id, text: ' 为什么 ' })
  assert.deepEqual(questions, [[c.id, '为什么']])
  assert.equal(probe.messages.at(-1).type, 'asked')
  await probe.receive({ type: 'adjust', scope: task.id, text: 'changed', ids: ['wrong'] })
  assert.equal(probe.messages.at(-1).type, 'error')
  assert.equal(requests.length, 0)
  await probe.receive({ type: 'adjust', scope: task.id, commentId: c.id, text: '补测试', ids: [c.id] })
  assert.deepEqual(requests[0], { kind: 'thread', text: '补测试' })
  await probe.receive({ type: 'adjust', scope: 'all', text: '统一调整', ids: [c.id] })
  assert.deepEqual(requests[1], { kind: 'all', text: '统一调整' })
  await probe.receive({ type: 'adjust', scope: 'invalid', text: 'invalid' })
  await probe.receive({ type: 'stop', id: task.id })
  assert.deepEqual(control, [])
  chat.update(review, [{ ...task, mode: 'codex', state: 'running', report: undefined }])
  await probe.receive({ type: 'supplement', scope: task.id, commentId: c.id, text: '继续', steer: true })
  await probe.receive({ type: 'stop', id: 'wrong' })
  await probe.receive({ type: 'stop', id: task.id })
  assert.deepEqual(control, [
    [task.id, '继续', true, c.id],
    ['stop', task.id],
  ])
  chat.update({ ...review, status: 'complete' }, [task])
  await probe.receive({ type: 'adjust', scope: task.id, text: 'invalid' })
  await probe.receive(inspect)
  assert.deepEqual(reviews, [[task.id, c.id]])
  assert.equal(requests.length, 2)
  await probe.receive({ type: 'raw', id: task.id })
  assert.deepEqual(opens, [[task.id]])
  await probe.receive({ type: 'source', id: task.id, commentId: 'other' })
  await probe.receive({ type: 'source', id: task.id, commentId: c.id })
  assert.deepEqual(opens, [[task.id], [task.id, c.id]])
  task.warnings.push('No observed changes')
  chat.update(review, [task])
  const issue = probe.messages.at(-1).turns[0].issues[0]
  assert.equal(issue.label, '未检测到改动')
  assert.deepEqual(issue.code, ['😀中文'])
  assert.equal(issue.line, 1)
  chat.update({ ...review, comments: [{ ...c, status: 'resolved', revision: c.revision + 1 }] }, [task])
  const resolved = probe.messages.at(-1).turns[0]
  assert.equal(resolved.label, '已解决')
  assert.equal(resolved.issues[0].label, '已解决')
  assert.deepEqual(resolved.eligible, [])
  const sibling = { ...c, id: 'sibling', body: 'other', status: 'ready_for_review' }
  const batch = structuredClone(task)
  batch.payload.comments.push({ ...batch.payload.comments[0], id: sibling.id, body: sibling.body })
  batch.report.comments.push({ ...batch.report.comments[0], commentId: sibling.id })
  chat.update({ ...review, comments: [...review.comments, sibling] }, [batch])
  const adjustment = { type: 'adjust', scope: task.id, commentId: sibling.id, text: 'only this one' }
  await probe.receive({ ...adjustment, ids: [c.id, sibling.id] })
  assert.equal(probe.messages.at(-1).type, 'error')
  await probe.receive({ ...adjustment, ids: [sibling.id] })
  assert.equal(probe.messages.at(-1).type, 'submitted')
  assert.deepEqual(requests.at(-1), { kind: 'thread', text: 'only this one' })
  chat.dispose()
})
