const test = require('node:test'),
  assert = require('node:assert/strict')
const fs = require('node:fs'),
  path = require('node:path')
const fixture = require('./fixture.cjs')
function loadAsk(f) {
  const outfile = path.join(f.dir, 'ask.cjs')
  require('esbuild').buildSync({ entryPoints: ['src/ask.ts'], platform: 'node', bundle: true, outfile })
  return require(outfile)
}
test('Jump targets are commentable outside scope, dependencies and ignored files are excluded', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  fs.mkdirSync(path.join(f.repo, 'node_modules'))
  f.write('node_modules/library.ts', 'export const thirdParty=1')
  f.write('ignored', 'ignored')
  const r = f.create([{ kind: 'directory', path: 'src' }])
  const state = f.rpc('state', r.id, { includeSources: true })
  assert.ok(state.sources.includes('main.ts'))
  assert.ok(!state.review.files.some((x) => x.path === 'main.ts'))
  assert.ok(!state.sources.includes('node_modules/library.ts'))
  assert.ok(!state.sources.includes('ignored'))
})
test(
  'Ask AI bounds history, passes user text via stdin and uses a read-only sandbox',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = fixture()
    t.after(f.cleanup)
    const { prompt, ask } = loadAsk(f)
    const source = { path: 'src/中文.ts', line: 1, end: 1, text: '😀中文' }
    const history = Array.from({ length: 8 }, (_, i) => ({
      source,
      question: 'previous ' + i,
      answer: 'answer ' + i,
    }))
    const input = prompt(source, '继续解释 $(echo hello)', history)
    const payload = JSON.parse(input.split('\n').at(-1))
    assert.equal(payload.history.length, 6)
    assert.equal(payload.history[0].question, 'previous 2')
    assert.equal(payload.source.text, '😀中文')
    const bin = path.join(f.dir, 'codex')
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
const assert=require('node:assert/strict')
assert.deepEqual(process.argv.slice(2),['exec','--ephemeral','--sandbox','read-only','--json','-'])
assert.ok(require('fs').readFileSync(0,'utf8').includes('继续解释 $(echo hello)'))
console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',text:'not an answer'}}))
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'回答 😀'}}))
`,
      { mode: 0o700 },
    )
    const signal = new AbortController()
    const answer = await ask(bin, f.repo, input, signal.signal, () => {})
    assert.equal(answer, '回答 😀')
    fs.writeFileSync(bin, '#!/usr/bin/env node\nsetInterval(()=>{},1000)')
    const call = ask(bin, f.repo, input, signal.signal, () => {})
    setTimeout(() => signal.abort(), 100)
    await assert.rejects(call, { name: 'AbortError' })
    assert.equal(f.git('status', '--porcelain'), '')
  },
)

test('Gutter questions wait for the panel, respect consent and use the selected range on follow-ups', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const outfile = path.join(f.dir, 'questions.cjs')
  const mock = path.join(f.dir, 'mock.cjs')
  fs.writeFileSync(
    mock,
    `
    const messages=exports.messages=[]
    const calls=exports.calls=[]
    exports.executableFor=()=> 'fixture-only'
    exports.prompt=(source,question,history)=>({source,question,count:history.length})
    exports.ask=async (_exe,_repo,payload)=>{ calls.push(payload); return 'answer' }
    exports.Uri={joinPath:()=>''}
    exports.ViewColumn={Beside:2}
    exports.window={
      createWebviewPanel:()=>({
        webview:{asWebviewUri:()=>'',postMessage:m=>messages.push(m),onDidReceiveMessage(fn){exports.receive=fn}},
        onDidDispose(){}, reveal(){}
      }),
      showInformationMessage:async()=>exports.allow
    }
  `,
  )
  await require('esbuild').build({
    entryPoints: ['src/questions.ts'],
    platform: 'node',
    bundle: true,
    outfile,
    plugins: [
      {
        name: 'question-panel-fixture',
        setup(build) {
          build.onResolve({ filter: /^(vscode|\.\/(ask|projectAI))$/ }, () => ({
            path: './mock.cjs',
            external: true,
          }))
        },
      },
    ],
  })
  const probe = require(mock)
  const { QuestionPanel } = require(outfile)
  const panel = new QuestionPanel({}, () => {})
  const ai = { provider: 'codex', model: '' }
  const initial = { path: 'main.ts', line: 1, end: 2, text: 'first\nsecond' }
  const next = { path: 'src/中文.ts', line: 2, end: 2, text: 'answer' }
  panel.show(f.repo, initial, ai, 1, '为什么？')
  assert.equal(probe.messages.length, 0)
  await probe.receive({ type: 'ready' })
  assert.equal(probe.messages[0].question, '为什么？')
  assert.deepEqual(probe.messages[0].source, initial)
  assert.ok(probe.messages.at(-1).cancelled)
  assert.equal(probe.calls.length, 0)
  probe.allow = '发送'
  panel.show(f.repo, initial, ai, 1, '为什么？', Promise.resolve({ rows: ['display only'] }))
  assert.throws(() => panel.show(f.repo, next, ai, 1, 'too soon'), /等待/)
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(probe.messages.some((m) => m.type === 'preview' && m.preview.rows[0] === 'display only'))
  panel.show(f.repo, next, ai, 1, '下游呢？')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(probe.calls, [
    { source: initial, question: '为什么？', count: 0 },
    { source: next, question: '下游呢？', count: 0 },
  ])
  panel.show(f.repo, next, ai, 1, '')
  assert.equal(probe.calls.length, 2)
  assert.equal(probe.messages.at(-1).type, 'source')
  panel.inline(f.repo, { source: initial }, ai, '继续')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(probe.calls.at(-1).count, 1)
  assert.equal(panel.history(initial).turns.length, 2)
  assert.equal(panel.history(next).turns.length, 1)
  panel.show(f.repo, undefined, ai)
  assert.equal(probe.messages.at(-1).type, 'focus')
  await probe.receive({ type: 'clear' })
  assert.equal(panel.history(initial).turns.length, 0)
  const onlyInline = new QuestionPanel({}, () => {})
  const before = probe.messages.length
  onlyInline.inline(f.repo, { source: initial }, ai, '行内问答')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(probe.messages.length, before, 'Inline question must not open a webview')
  onlyInline.show(f.repo, undefined, ai)
  await probe.receive({ type: 'ready' })
  assert.equal(probe.messages.at(-1).type, 'history')
  assert.equal(probe.messages.at(-1).turns[0].question, '行内问答')
  assert.equal(probe.messages.at(-1).turns[0].answer, 'answer')
})
