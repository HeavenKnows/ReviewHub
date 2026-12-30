const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const fixture = require('./fixture.cjs')
const file = 'src/中文.ts'
function sample(t) {
  const f = fixture()
  t.after(f.cleanup)
  return f
}
test('Delete one review and its task package without touching shared snapshots, other reviews or sources', (t) => {
  const f = sample(t)
  const a = f.create()
  const b = f.create()
  const surviving = f.comment(b)
  f.comment(a)
  const task = f.rpc('enqueue', a.id)
  const pack = f.rpc('task.pack', task.id)
  assert.throws(() => f.rpc('deleteReview', a.id, { human: true }))
  f.rpc('task.cancel', task.id)
  assert.throws(() => f.rpc('deleteReview', a.id))
  assert.deepEqual(f.rpc('deleteReview', a.id, { human: true }).leftovers, [])
  assert.ok(!fs.existsSync(pack))
  assert.throws(() => f.rpc('state', a.id))
  assert.throws(() => f.rpc('task.get', task.id))
  assert.equal(f.rpc('comment.get', surviving.id).body, surviving.body)
  assert.match(f.rpc('compare', b.id, { path: file }).after, /😀中文/)
  assert.equal(f.git('status', '--porcelain'), '')
})
test('Create returns navigation state and marking only validates the chosen file', (t) => {
  const f = sample(t)
  const data = f.rpc('create', null, {
    repo: f.repo,
    scopes: [{ kind: 'directory', path: 'src' }],
    includeSources: true,
  })
  const r = data.review
  assert.ok(data.sources.includes('main.ts'))
  f.write('main.ts', 'changed outside')
  const mark = f.rpc('reviewed', r.id, { snapshot: r.current, path: file })
  assert.equal(mark.current, r.current)
  assert.equal(mark.files[0].progress, 'reviewed')
  f.write(file, 'changed inside')
  assert.throws(() => f.rpc('reviewed', r.id, { snapshot: r.current, path: file }))
  assert.equal(f.rpc('refresh', r.id).files[0].progress, 'needs_rereview')
})
test('Managed models validate before enqueue, and invalid executables release drafts', (t) => {
  const f = sample(t)
  f.env.REVIEWHUB_CLAUDE = path.join(f.dir, 'missing')
  const r = f.create()
  const c = f.comment(r)
  for (const ai of [
    { provider: 'claude', model: '--tools' },
    { provider: 'claude', model: 'opus', effort: '--tools' },
    { provider: 'codex', model: 'alias' },
  ])
    assert.throws(() => f.rpc('enqueue', r.id, { mode: 'claude', ai }))
  const task = f.rpc('enqueue', r.id, { mode: 'claude', ai: { provider: 'claude', model: 'sonnet' } })
  assert.equal(task.model, 'sonnet')
  assert.throws(() => f.rpc('task.claim', task.id, { agent: 'manual' }))
  const result = f.rpc('task.run', task.id)
  assert.equal(result.state, 'failed')
  assert.match(result.warnings[0], /reviewhub.claude/)
  assert.equal(f.rpc('comment.get', c.id).status, 'draft')
})
for (const provider of ['codex', 'claude', 'codebuddy'])
  test(
    provider + ' keeps the selected model and context from immediate to batch fixes',
    { skip: process.platform === 'win32' && provider !== 'codebuddy' },
    (t) => {
      const f = sample(t),
        r = f.create([{ kind: 'directory', path: 'src' }])
      const bin = path.join(f.dir, provider === 'codebuddy' ? 'fixture-codebuddy.cjs' : 'cli')
      const ai = { provider, model: 'sample-model-1', effort: 'high' }
      f.env['REVIEWHUB_' + provider.toUpperCase()] = bin
      fs.writeFileSync(
        bin,
        `#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv,assert=require('node:assert/strict')
const stream=${provider !== 'codex'}, buddy=${provider === 'codebuddy'}
if(args.includes('--version'))console.log('codex-cli fixture')
else if(args.includes('--help'))console.log('--output-schema --json-schema')
else{
 const input=fs.readFileSync(0,'utf8')
 assert.equal(args[args.indexOf('--model')+1],'sample-model-1')
 assert.ok(args.includes(stream?'acceptEdits':'workspace-write'))
 if(stream) assert.match(args[args.indexOf('--tools')+1],/Bash/)
 assert.match(input,/compile the affected targets/)
 assert.equal(args[args.indexOf(stream?'--effort':'-c')+1],stream?'high':'model_reasoning_effort="high"')
 const p=JSON.parse(input.split('## Task JSON')[1].split('\\nThis is an automated run')[0])
 if(p.comments.length>1)assert.ok(input.includes('上次修复'))
 assert.equal(p.fixScope.includeRelated,true)
 assert.doesNotMatch(input,/Only edit allowedPaths/)
 const changedPaths=p.comments.length===1?['main.ts']:['main.ts',p.comments[0].path]
 for(const file of changedPaths) fs.appendFileSync(file,'// test\\n')
 const report={schemaVersion:1,taskId:p.taskId,attempt:1,changedPaths,comments:p.comments.map(c=>({commentId:c.id,revision:c.revision,outcome:'fixed',report:'上次修复',edits:changedPaths.map(path=>({path,side:'after',line:fs.readFileSync(path,'utf8').trimEnd().split('\\n').length})),testIndices:[]})),tests:[]}
 const send=e=>console.log(JSON.stringify(e))
 if(stream){
 if (buddy) {
  assert.ok(args.includes('--strict-mcp-config'))
  assert.ok(!args.includes('--json-schema'))
  assert.match(input,/same defect/)
  assert.match(input,/compile the affected targets/)
  const fence=String.fromCharCode(96).repeat(3)
  const text='StructuredOutput 工具在当前会话不可用，以下为报告 JSON：'+[ '',fence+'json',JSON.stringify(report,null,2),fence ].join('\\n')
  send({type:'assistant',message:{content:[{type:'text',text:'公开进展'},{type:'tool_use',name:'Read',input:{file_path:'main.ts'}},{type:'tool_use',name:'Glob'}]}})
  send({type:'assistant',message:{content:[{type:'text',text}]}})
  send({type:'result',subtype:'success',result:p.comments.length>1?'已汇报':text})
  process.exitCode=0

  assert.equal(args[args.indexOf('--tools')+1],'Read,Edit,Write,Glob,Grep,Bash')
  assert.ok(!args.includes('--dangerously-skip-permissions'))
 }else {
 send({type:'assistant',message:{content:[{type:'thinking',text:'secret'},{type:'text',text:'公开进展'}]}})
 send({type:'result',structured_output:report})
 }
 }else{
 send({type:'item.completed',item:{type:'reasoning',text:'secret'}})
 send({type:'item.completed',item:{type:'agent_message',text:'公开进展'}})
 fs.writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(report))
 }
}`,
        { mode: 0o700 },
      )
      const first = f.comment(r, 'first')
      const one = f.rpc('enqueue', r.id, { ids: [first.id], mode: provider, ai })
      for (let i = 0; i < 2; i++) {
        if (i) {
          f.comment(r, 'second')
          f.comment(r, 'third')
        }
        const task = i ? f.rpc('enqueue', r.id, { mode: provider, ai }) : one
        assert.equal(task.payload.comments.length, i + 1)
        assert.equal(task.effort, 'high')
        const done = f.rpc('task.run', task.id)
        assert.equal(done.state, 'succeeded')
        assert.ok(!done.warnings.some((w) => w.startsWith('Out of scope')))
        assert.match(f.rpc('compare', r.id, { taskId: task.id, path: 'main.ts' }).after, /test/)
        assert.ok(!f.rpc('state', r.id).review.files.some((x) => x.path === 'main.ts'))
        assert.match(JSON.stringify(done.events), /公开进展/)
        assert.doesNotMatch(JSON.stringify(done.events), /secret|StructuredOutput|schemaVersion|调用 Glob/)
        if (provider === 'codebuddy') assert.match(JSON.stringify(done.events), /读取 main.ts/)
      }
      assert.ok(f.rpc('state', r.id).review.comments.every((c) => c.status === 'ready_for_review'))
      if (provider === 'codebuddy') {
        // A single comparison can reflect a verified fix without importing local edits.
        const base = f.git('rev-parse', 'HEAD')
        f.git('commit', '-qm', 'main changes', '--', 'main.ts')
        const target = f.git('rev-parse', 'HEAD')
        const single = f.create([{ kind: 'commit', base, target }])
        const source = { path: 'main.ts' }
        const initial = f.rpc('compare', single.id, source)
        const issue = f.rpc('add', single.id, {
          ...source,
          hash: initial.hash,
          body: 'fix',
          range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 6 },
        })
        const fix = f.rpc('enqueue', single.id, {
          ids: [issue.id],
          mode: provider,
          ai,
          human: true,
          worktreeRepair: true,
          expected: [{ id: issue.id, path: 'main.ts', revision: issue.revision, hash: initial.hash }],
        })
        assert.equal(f.rpc('task.run', fix.id).state, 'succeeded')
        const updated = f.rpc('refresh', single.id)
        assert.deepEqual(
          updated.files.map((x) => x.path),
          ['main.ts'],
        )
        assert.equal(f.rpc('compare', single.id, source).after, initial.after + '// test\n')
        assert.equal(f.rpc('compare', single.id, { ...source, original: true }).after, initial.after)
        assert.equal(f.git('rev-parse', 'HEAD'), target)
        // This fixture runs on all three systems and never calls an installed AI.
        f.git('add', file)
        const frozen = f.create([{ kind: 'staged' }])
        const c = f.comment(frozen, 'repair from frozen comparison')
        const original = f.rpc('compare', frozen.id, { path: file })
        const hash = c.anchors[0].contentHash
        const options = {
          ids: [c.id],
          mode: provider,
          ai,
          human: true,
          worktreeRepair: true,
          expected: [{ id: c.id, path: file, revision: c.revision, hash }],
        }
        assert.throws(() => f.rpc('enqueue', frozen.id, { ...options, worktreeRepair: false }))
        f.write(file, 'interface removed\n')
        assert.throws(() => f.rpc('enqueue', frozen.id, options))
        f.write(file, '// inserted line\n' + original.after)
        const task = f.rpc('enqueue', frozen.id, options)
        assert.equal(task.payload.comments[0].range.startLine, 1)
        const done = f.rpc('task.run', task.id)
        assert.equal(done.state, 'succeeded', JSON.stringify(done.warnings))
        assert.deepEqual(f.rpc('compare', frozen.id, { path: file }), original)
        const state = f.rpc('state', frozen.id)
        assert.equal(state.review.current, frozen.current)
        assert.equal(state.review.comments[0].anchors[0].range.startLine, 0)
        assert.equal(state.tasks[0].evidence[c.id].stale, undefined)
        assert.match(f.rpc('compare', frozen.id, { taskId: task.id, path: 'main.ts' }).after, /test/)
        f.rpc('comment.resolve', c.id, {
          reviewId: frozen.id,
          taskId: task.id,
          revision: c.revision,
          snapshot: frozen.current,
          human: true,
        })
        assert.equal(f.rpc('comments', frozen.id)[0].status, 'resolved')
      }
    },
  )
test('Report prompt uses status and replies without attaching source text or workspace location', (t) => {
  const f = sample(t),
    r = f.create()
  const outfile = path.join(f.dir, 'report.cjs')
  require('esbuild').buildSync({ entryPoints: ['src/report.ts'], platform: 'node', bundle: true, outfile })
  const { reportPrompt } = require(outfile)
  assert.throws(() => reportPrompt(r))
  const c = f.comment(r)
  f.rpc('comment.reply', c.id, { body: '答复', human: true })
  const input = reportPrompt(f.rpc('state', r.id).review)
  assert.ok(!input.includes(f.repo) && !input.includes('😀中文'))
  assert.match(input, /答复/)
  assert.match(input, /草稿/)
  assert.ok(input.includes(c.body))
})

test('Repair scope is explicit and the chat pairs results by ID and collapses command noise', (t) => {
  const f = sample(t),
    r = f.create()
  f.comment(r, '第一条')
  f.comment(r, '第二条')
  for (const options of [{ mode: 'manual' }, { mode: 'codex', allow: ['main.ts'] }]) {
    const strict = f.rpc('enqueue', r.id, options)
    assert.ok(!strict.payload.fixScope.includeRelated)
    assert.match(f.rpc('task.export', strict.id, { format: 'markdown' }), /Only edit allowedPaths/)
    f.rpc('task.cancel', strict.id)
  }
  const task = f.rpc('enqueue', r.id, { mode: 'codex' })
  assert.equal(task.payload.fixScope.includeRelated, true)
  assert.match(f.rpc('task.export', task.id, { format: 'markdown' }), /callers in other modules/)
  const outfile = path.join(f.dir, 'chatView.cjs')
  require('esbuild').buildSync({
    entryPoints: ['src/chatView.ts'],
    platform: 'node',
    bundle: true,
    outfile,
  })
  const { repairTurn } = require(outfile)
  task.state = 'needs_attention'
  task.report = f.report(task)
  task.report.comments.reverse()
  task.report.comments[0].outcome = 'blocked'
  task.changes = [
    { path: file, status: 'modified' },
    { path: 'main.ts', status: 'modified' },
  ]
  task.events.push(
    ...[
      '正在执行本地命令…',
      '命令结束 · 退出码 0',
      '执行命令 · 执行本地命令',
      '命令结束 · 退出码 1',
      '检查调用方',
      '调用 Read',
      'StructuredOutput 工具不可用，以下为报告 JSON',
    ].map((type) => ({ type: 'chat ' + type })),
  )
  const view = repairTurn(task)
  assert.deepEqual(
    view.issues.map((x) => [x.body, x.label]),
    [
      ['第一条', '已修复'],
      ['第二条', '受阻'],
    ],
  )
  assert.equal(view.files[1].extra, '联动')
  assert.deepEqual(view.progress, ['检查调用方'])
  assert.deepEqual(view.steps, [{ type: 'note', items: ['检查调用方'] }])
  task.events.push(
    { type: 'chat 检查调用方' },
    { type: 'chat 执行命令 · 读取 mode.hpp' },
    { type: 'chat 修改文件 · mode.hpp' },
  )
  assert.deepEqual(repairTurn(task).steps.slice(-2), [
    { type: 'note', items: ['检查调用方'] },
    { type: 'actions', items: ['读取 mode.hpp', '修改文件 · mode.hpp'] },
  ])
  assert.deepEqual([view.commands, view.failed, view.tools], [2, 1, 1])
})

test('Reset preserves current scopes, filters and disk edits while removing only this review history', (t) => {
  const f = sample(t)
  const a = f.create([{ kind: 'directory', path: 'src' }])
  const b = f.create()
  const kept = f.comment(b)
  f.rpc('addScope', a.id, { scopes: [{ kind: 'file', path: 'main.ts' }] })
  f.rpc('setExclusions', a.id, {
    human: true,
    exclusions: { extensions: ['.md'], directories: [], files: ['main.ts'] },
  })
  f.comment(a)
  const reset = (opts) =>
    f.rpc('resetReview', a.id, { human: true, updatedAt: f.rpc('state', a.id).review.updatedAt, ...opts })
  const task = f.rpc('enqueue', a.id)
  const pack = f.rpc('task.pack', task.id)
  assert.throws(() => reset())
  f.rpc('task.cancel', task.id)
  f.rpc('reviewed', a.id, { path: file, snapshot: f.rpc('state', a.id).review.current })
  const before = f.rpc('state', a.id).review
  f.write(file, 'edits to preserve\n')
  assert.throws(() => reset({ human: false }))
  assert.throws(() => reset({ updatedAt: 'stale' }))
  assert.ok(fs.existsSync(pack))
  const result = reset()
  const fresh = result.review
  assert.notEqual(fresh.id, a.id)
  assert.deepEqual(fresh.scopes, before.scopes)
  assert.deepEqual(fresh.exclusions, before.exclusions)
  assert.equal(fresh.title, a.title)
  assert.deepEqual([fresh.comments, fresh.reviewed, result.tasks, result.leftovers], [[], {}, [], []])
  assert.equal(fresh.files.length, 1)
  assert.equal(fresh.files[0].progress, 'unreviewed')
  assert.equal(f.rpc('compare', fresh.id, { path: file }).after, 'edits to preserve\n')
  assert.equal(fs.existsSync(pack), false)
  assert.equal(f.rpc('comment.get', kept.id).body, kept.body)
  assert.throws(() => f.rpc('state', a.id))
  assert.throws(() => f.rpc('task.get', task.id))
})

test('Reset of a completed commit review keeps frozen endpoints and appended scope', (t) => {
  const f = sample(t)
  const base = f.git('rev-parse', 'HEAD')
  f.write(file, 'target\n')
  f.git('commit', '-qam', 'change')
  const target = f.git('rev-parse', 'HEAD')
  const r = f.create([{ kind: 'commit', base, target }])
  f.rpc('addScope', r.id, { scopes: [{ kind: 'file', path: 'main.ts' }] })
  f.rpc('complete', r.id, { human: true, confirm: true })
  const old = f.rpc('state', r.id).review
  f.write(file, 'live\n')
  const { review } = f.rpc('resetReview', r.id, { human: true, updatedAt: old.updatedAt })
  assert.equal(review.status, 'active')
  assert.deepEqual(review.scopes, old.scopes)
  assert.equal(f.rpc('compare', review.id, { path: file }).after, 'target\n')
  assert.equal(fs.readFileSync(path.join(f.repo, file), 'utf8'), 'live\n')
})
