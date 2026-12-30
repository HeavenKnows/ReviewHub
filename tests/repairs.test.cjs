const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const fixture = require('./fixture.cjs')
function load(t, source, mock) {
  const f = fixture()
  t.after(f.cleanup)
  const outfile = path.join(f.dir, 'module.cjs')
  if (mock) fs.writeFileSync(path.join(f.dir, 'mock.cjs'), mock)
  require('esbuild').buildSync({
    entryPoints: ['src/' + source + '.ts'],
    platform: 'node',
    bundle: true,
    outfile,
    alias: mock ? { vscode: path.join(f.dir, 'mock.cjs') } : undefined,
  })
  return [f, require(outfile)]
}
test('A comment question includes its history but excludes batch siblings, even at identical path and line', (t) => {
  const [f, { repairQuestionSource }] = load(t, 'chatView')
  const r = f.create()
  const first = f.comment(r, 'selected issue')
  const other = f.comment(r, 'private sibling')
  const task = f.rpc('enqueue', r.id)
  task.report = f.report(task)
  task.events.push(
    { type: 'input ' + other.id + ' other request' },
    { type: 'input ' + first.id + ' my request' },
  )
  task.report.comments.find((x) => x.commentId === other.id).report = 'other fix'
  const follow = structuredClone(task)
  follow.payload.followUp = { kind: 'thread', text: 'follow up' }
  const source = repairQuestionSource([task, follow], first.id)
  assert.match(source.text, /my request/)
  assert.match(source.text, /follow up/)
  assert.doesNotMatch(source.text, /private sibling|other fix|other request/)
})
test('Read-only questions use the selected repair comments and report, never the task internals', (t) => {
  const [f, { repairQuestionSource }] = load(t, 'chatView')
  const r = f.create()
  f.comment(r, 'request')
  const task = f.rpc('enqueue', r.id)
  task.report = f.report(task)
  const source = repairQuestionSource([task], task.payload.comments[0].id)
  assert.deepEqual(source.repair, { id: task.payload.comments[0].id })
  assert.match(source.text, /request/)
  assert.match(source.text, /done/)
  assert.ok(!source.text.includes(f.repo))
  task.payload.comments[0].body = 'x'.repeat(18000)
  assert.ok(repairQuestionSource([task], task.payload.comments[0].id).text.length <= 16000)
})
test('Row dispatch cannot fall back to tree selection and batch controls select only eligible drafts', async (t) => {
  const [f, { pickRepairs, singleDraft }] = load(
    t,
    'repairSelection',
    `
    exports.ThemeIcon=class {}
    const p=globalThis.__picker={selectedItems:[],onDidChangeSelection(){},onDidTriggerButton(fn){this.tap=fn},onDidAccept(fn){this.accept=fn},onDidHide(fn){this.hide=fn},show(){},dispose(){}}
    exports.window={createQuickPick:()=>p}
  `,
  )
  const picker = globalThis.__picker
  delete globalThis.__picker
  const comments = [
    'draft',
    'draft',
    'resolved',
    'running',
    'queued',
    'ready_for_review',
    'draft',
    'draft',
  ].map((status, i) => ({
    status,
    id: String(i),
    body: String(i),
    anchors: [{ path: 'src/' + i, range: { startLine: i }, status: i === 7 ? 'historical' : 'exact' }],
    ai: i === 6 ? { pending: true } : undefined,
  }))
  assert.deepEqual(singleDraft(comments, '1'), [comments[1]])
  for (const bad of [undefined, 'x', '2', '3', '4', '5', '6', '7'])
    assert.throws(() => singleDraft(comments, bad))
  const result = pickRepairs(comments)
  picker.tap(picker.buttons[0])
  assert.equal(picker.selectedItems.length, 2)
  picker.tap(picker.buttons[1])
  assert.equal(picker.selectedItems.length, 0)
  picker.tap(picker.buttons[0])
  picker.accept()
  assert.deepEqual(await result, comments.slice(0, 2))
  const actions = require('../package.json').contributes.menus['view/item/context']
  for (const kind of ['draft', 'aiDraft', 'commentsGroup'])
    assert.ok(
      actions.some(
        (a) =>
          (kind === 'commentsGroup'
            ? a.when.endsWith('== ' + kind)
            : a.when.endsWith('/^' + kind + '(WithRepair)?$/')) &&
          a.command === 'reviewhub.' + (kind === 'commentsGroup' ? 'all' : 'selected'),
      ),
    )
})
test('Managed enqueue reuses the verified target, claim still checks a fresh worktree', (t) => {
  const [f, { Tasks }] = load(t, 'tasks')
  const r = f.create(),
    c = f.comment(r)
  const prev = process.env.REVIEWHUB_HOME
  process.env.REVIEWHUB_HOME = f.home
  const core = new Tasks()
  if (prev === undefined) delete process.env.REVIEWHUB_HOME
  else process.env.REVIEWHUB_HOME = prev
  try {
    core.refresh = () => {
      throw Error('unexpected full scan')
    }
    const a = c.anchors[0]
    const task = core.tx(() =>
      core.enqueue(
        r.id,
        [c.id],
        'codex',
        undefined,
        [],
        [{ id: c.id, revision: c.revision, path: a.path, hash: a.contentHash }],
      ),
    )
    f.write(a.path, 'changed')
    assert.throws(() => core.tx(() => core.claim(task.id, 'codex', true)), /Stale task/)
    assert.equal(core.task(task.id).state, 'queued')
    assert.match(f.rpc('task.source', task.id, { commentId: c.id }), /😀中文/)
    assert.throws(() => f.rpc('task.source', task.id, { commentId: 'unknown' }))
  } finally {
    core.db.close()
  }
})
test(
  'IDE worker keeps an ephemeral Codex thread, streams public text and never retries a failed turn',
  { skip: process.platform === 'win32' },
  async (t) => {
    const [f, { RepairWorker }] = load(t, 'repairWorker')
    const exe = path.join(f.dir, 'fixture-codex')
    const trace = path.join(f.dir, 'calls')
    f.env.REVIEWHUB_CODEX = exe
    fs.writeFileSync(
      exe,
      `#!/usr/bin/env node
const fs=require('node:fs'),assert=require('node:assert/strict')
const log=x=>fs.appendFileSync(${JSON.stringify(trace)},x+'\\n')
log(process.argv[2])
const thread='thread-'+process.pid
let n=0
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params:p}=JSON.parse(line)
 const send=(result)=>console.log(JSON.stringify({id,result}))
 if(method==='initialize')send({})
 if(method==='thread/start'){
   assert.equal(p.ephemeral,true)
   assert.equal(p.sandbox,'workspace-write')
   send({thread:{id:thread}})
 }
 if(method==='turn/steer'){
   assert.equal(p.threadId,thread)
   assert.equal(p.expectedTurnId,'2')
   assert.match(p.input[0].text,/仅针对 commentId/);assert.match(p.input[0].text,/补充测试/)
   send({turnId:'2'})
   return
 }
 if(method!=='turn/start')return
 const turnId=String(++n)
 log('turn '+turnId)
 assert.equal(p.threadId,thread)
 assert.equal(p.approvalPolicy,'never')
 assert.equal(p.sandboxPolicy.type,'workspaceWrite')
 assert.equal(p.sandboxPolicy.networkAccess,false)
 assert.ok(['medium','high'].includes(p.effort))
 assert.ok(p.outputSchema.properties.taskId)
 assert.ok(p.outputSchema.properties.comments.items.required.includes('edits'))
 assert.ok(p.outputSchema.properties.comments.items.required.includes('testIndices'))
 send({turn:{id:turnId}})
 const notify=(method,data)=>console.log(JSON.stringify({method,params:{threadId:thread,turnId,...data}}))
 if(n===3)process.exit(1)
 const raw=p.input[0].text
 if(n>1)assert.ok(!raw.includes('Previous turns of this review'))
 assert.equal(raw.includes('review-style'),n===1)
 assert.equal(raw.includes('沿用当前会话'),n>1)
 const task=JSON.parse(raw.split('## Task JSON')[1].split('\\nThis is an automated run')[0])
 const item=task.comments[0]
 notify('item/reasoning/summaryTextDelta',{delta:'PRIVATE'})
 notify('item/agentMessage/delta',{threadId:'foreign',delta:'FOREIGN'})
 notify('item/agentMessage/delta',{itemId:'msg',delta:'核对'})
 notify('item/agentMessage/delta',{itemId:'msg',delta:'调用方'})
 setTimeout(()=>{
  notify('item/completed',{item:{type:'agentMessage',text:'核对调用方'}})
  const report={schemaVersion:1,taskId:task.taskId,attempt:1,comments:[{commentId:item.id,revision:item.revision,outcome:'fixed',report:'done',edits:[],testIndices:[]}],tests:[],changedPaths:[]}
  notify('item/completed',{item:{type:'agentMessage',text:JSON.stringify(report)}})
  notify('turn/completed',{turn:{id:turnId,status:'completed'}})
 },n===2?450:90)
})
`,
      { mode: 0o700 },
    )
    const worker = new RepairWorker()
    const sessions = []
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ai = { provider: 'codex', model: 'fake', effort: 'medium', skills: 'review-style' }
    async function submit(review, model = ai.model, supplement = false) {
      const c = f.comment(review)
      const task = f.rpc('enqueue', review.id, { mode: 'codex', ids: [c.id], ai: { ...ai, model } })
      const events = []
      let sent
      const result = await worker.run(process.execPath, f.cli, f.env, task, (message, state) => {
        events.push({ message, state })
        if (supplement && state?.steerable) sent = worker.steer(task.id, '补充测试', c.id)
      })
      if (supplement) {
        await sent
        assert.ok(result.events.some((e) => e.type === 'input ' + c.id + ' 补充测试'))
        await assert.rejects(worker.steer(task.id, 'already finished'))
      }
      assert.doesNotMatch(JSON.stringify(events), /PRIVATE|FOREIGN|schemaVersion/)
      if (result.state !== 'failed') {
        assert.equal(result.state, 'needs_attention')
        assert.ok(events.some((e) => e.state?.preview === '核对调用方'))
      }
      assert.match(result.sessionInfo.tag, /^[0-9a-f]{8}$/)
      assert.deepEqual(result.sessionInfo, events.find((e) => e.state?.session).state.sessionInfo)
      sessions.push(result.sessionInfo)
      return [result.state, events.find((e) => e.state?.session)?.state.session]
    }
    try {
      const review = f.create()
      assert.deepEqual(await submit(review), ['needs_attention', 'new'])
      t.mock.timers.tick(16 * 60 * 1000)
      ai.effort = 'high'
      assert.deepEqual(await submit(review, ai.model, true), ['needs_attention', 'continued'])
      assert.deepEqual(await submit(review), ['failed', 'continued'])
      assert.equal(fs.readFileSync(trace, 'utf8'), 'app-server\nturn 1\nturn 2\nturn 3\n')
      assert.deepEqual(await submit(review), ['needs_attention', 'new'])
      assert.equal(sessions[0].tag, sessions[1].tag)
      assert.notEqual(sessions[3].tag, sessions[0].tag)
      assert.match(sessions[3].reason, /中断/)
      assert.deepEqual(await submit(review, 'model2'), ['needs_attention', 'new'])
      assert.match(sessions[4].reason, /模型/)
      assert.deepEqual(await submit(f.create(), 'model2'), ['needs_attention', 'new'])
    } finally {
      worker.dispose()
    }
  },
)
test('Display context includes the enclosing method or nearby lines and stays on the original snapshot', (t) => {
  const [f, { preview }] = load(t, 'sourcePreview')
  const lines = [
    '// before',
    'void Game::tick(Player& p) const',
    '{',
    '  if (p.ready()) {',
    '    play("}"); // }',
    '  }',
    '}',
    '// after',
  ]
  const result = preview(lines, 4, 4)
  assert.equal(result.whole, true)
  assert.deepEqual(
    result.rows.map((x) => x.text),
    lines.slice(1, 7),
  )
  assert.equal(result.start, 5)
  assert.equal(result.end, 5)
  assert.equal(preview(lines, 1, 7).whole, false)
  const flat = Array.from({ length: 70 }, (_, i) => String(i))
  const near = preview(flat, 30, 30)
  assert.equal(near.rows[0].line, 7)
  assert.equal(near.rows.at(-1).line, 55)
  assert.equal(preview(flat, 30, 30, { first: 3, last: 37 }).rows.length, 35)
  const r = f.create(),
    c = f.comment(r)
  const task = f.rpc('enqueue', r.id, { ids: [c.id] })
  f.write('src/中文.ts', 'unrelated new file')
  const view = f.rpc('task.context', task.id)[c.id]
  assert.match(view.rows[1].text, /answer = 42/)
  assert.equal(task.payload.comments[0].selectedText, '😀中文')
  assert.doesNotMatch(JSON.stringify(f.rpc('task.get', task.id)), /answer = 42/)
})
