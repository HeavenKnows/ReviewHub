const test = require('node:test'),
  assert = require('node:assert/strict')
const fs = require('node:fs'),
  path = require('node:path')
const fixture = require('./fixture.cjs')
test('Task selection focuses the requested turn and separates read-only discussion from scoped repair', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const outfile = path.join(f.dir, 'chat.cjs'),
    mock = path.join(f.dir, 'panel.cjs')
  fs.writeFileSync(
    mock,
    `
 const messages=exports.messages=[]
 exports.executableFor=()=> 'fixture'
 exports.ask=async (_exe,_root,prompt)=>{exports.prompt=prompt;return '只读结果'}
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
  const reviews = []
  const requests = [],
    opens = []
  const chat = new FixChat(
    {},
    {
      review: (...args) => reviews.push(args),
      source: (...args) => opens.push(args),
      open: (...args) => opens.push(args),
      adjust: async (request) => requests.push(request),
      ai: () => ({ provider: 'codex', model: 'fixture' }),
    },
  )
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
  const question = { type: 'ask', text: '为什么这样改？', scope: task.id }
  await probe.receive(question)
  assert.equal(probe.messages.at(-1).type, 'error')
  assert.equal(probe.prompt, undefined)
  probe.allow = '发送'
  await probe.receive(question)
  assert.match(probe.prompt, /为什么这样改/)
  assert.match(probe.prompt, /中文评论/)
  assert.equal(probe.messages.at(-1).answer, '只读结果')
  assert.equal(requests.length, 0)
  await probe.receive({ type: 'adjust', scope: task.id, text: '补测试' })
  assert.equal(requests[0].taskId, task.id)
  assert.match(requests[0].context, /只读结果/)
  await probe.receive({ type: 'adjust', scope: 'all', text: '统一调整' })
  assert.deepEqual(requests[1], { kind: 'all', text: '统一调整' })
  await probe.receive({ type: 'adjust', scope: 'invalid', text: 'invalid' })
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
  chat.dispose()
})
