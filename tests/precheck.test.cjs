const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const fixture = require('./fixture.cjs')
const file = 'src/中文.ts'
const finding = {
  path: file,
  startLine: 1,
  endLine: 2,
  rule: 'R1 · 常量命名',
  severity: 'warning',
  body: '常量命名不符合规范，请改为全大写。',
}
function sample(t, scopes = [{ kind: 'directory', path: 'src' }]) {
  const f = fixture()
  t.after(f.cleanup)
  const r = f.create(scopes)
  const plan = f.rpc('ai.plan', r.id)
  const submit = (findings, token = plan.token) =>
    f.rpc('ai.import', r.id, { report: { token, document: '规范.md', findings } })
  const state = () => f.rpc('state', r.id).review
  return { ...f, r, plan, submit, state }
}
test('AI findings stay inside the selected snapshot and need human adoption before dispatch', (t) => {
  const { r, plan, submit, state, rpc } = sample(t)
  assert.deepEqual(
    plan.files.map((x) => x.path),
    [file],
  )
  assert.deepEqual(submit([finding, finding]), { added: 1, duplicates: 1 })
  const c = state().comments[0]
  assert.equal(c.ai.pending, true)
  assert.equal(c.ai.rule, finding.rule)
  assert.match(c.anchors[0].selectedText, /😀中文"\nexport/)
  assert.equal(c.anchors[0].range.endColumn, 'export const answer = 42'.length)
  assert.throws(() => rpc('enqueue', r.id, { ids: [c.id] }))
  assert.throws(() => rpc('enqueue', r.id))
  assert.throws(() => rpc('comment.accept', c.id, { revision: 1 }))
  rpc('comment.edit', c.id, { human: true, body: '修订建议' })
  assert.equal(submit([finding]).added, 0)
  assert.throws(() => rpc('comment.accept', c.id, { human: true, revision: 1 }))
  rpc('comment.accept', c.id, { human: true, revision: 2 })
  assert.equal(state().comments[0].ai.pending, false)
  const task = rpc('enqueue', r.id)
  assert.equal(task.payload.comments[0].body, '修订建议')
  assert.throws(() => rpc('comment.delete', c.id, { human: true, revision: 3 }))
  assert.equal(state().comments.length, 1)
})
test('Reject invalid or stale reports atomically and keep existing comments untouched', (t) => {
  const { r, submit, state, rpc, comment, write } = sample(t)
  const manual = comment(r)
  for (const bad of [
    { path: 'not-in-snapshot.ts' },
    { path: '.git/config' },
    { path: 'main.ts', endLine: 42 },
    { path: '/absolute.ts' },
    { path: '../escape' },
    { startLine: 0 },
    { endLine: 8 },
    { rule: '' },
    { severity: 'urgent' },
  ]) {
    assert.throws(() => submit([finding, { ...finding, ...bad }]))
  }
  assert.equal(state().comments.length, 1)
  assert.throws(() => rpc('comment.delete', manual.id, { human: true, revision: 1 }))
  submit([finding])
  const ai = state().comments[1]
  assert.equal(rpc('enqueue', r.id).payload.comments.length, 1)
  assert.throws(() => rpc('comment.delete', ai.id, { revision: 1 }))
  rpc('comment.delete', ai.id, { human: true, revision: 1 })
  assert.deepEqual(
    state().comments.map((x) => x.id),
    [manual.id],
  )
  write(file, 'new source')
  assert.throws(() => submit([finding]))
  const token = rpc('ai.plan', r.id).token
  rpc('addScope', r.id, { scopes: [{ kind: 'file', path: 'main.ts' }] })
  assert.throws(() => submit([{ ...finding, endLine: 1 }], token))
})
test('AI annotations on staged and deleted files use the frozen source', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  f.write(file, 'staged')
  f.git('add', file)
  f.write(file, 'unstaged')
  const staged = f.create([{ kind: 'staged' }])
  const plan = f.rpc('ai.plan', staged.id)
  assert.equal(plan.files[0].text, 'staged')
  fs.unlinkSync(path.join(f.repo, file))
  const deleted = f.create()
  const data = f.rpc('ai.plan', deleted.id)
  assert.equal(data.files[0].historical, true)
  f.rpc('ai.import', deleted.id, { report: { token: data.token, document: 'CR.md', findings: [finding] } })
  const c = f.rpc('state', deleted.id).review.comments[0]
  assert.equal(c.anchors[0].status, 'historical')
  assert.match(c.anchors[0].selectedText, /😀中文/)
})
test('Batches preserve line positions and allow project references beyond a fragment', (t) => {
  const { dir } = sample(t)
  const outfile = path.join(dir, 'inspection.cjs')
  require('esbuild').buildSync({
    entryPoints: ['src/inspection.ts'],
    outfile,
    bundle: true,
    platform: 'node',
  })
  const { batches, parseBatch, inspectionPrompt } = require(outfile)
  const pieces = batches(
    [{ path: file, status: 'modified', text: 'a'.repeat(60) + '\r\n😀中文\nlast' }],
    100,
  )
  assert.equal(pieces.length, 2)
  assert.equal(pieces[1][0].startLine, 2)
  const answer = JSON.stringify({ findings: [{ ...finding, startLine: 2 }] })
  assert.equal(parseBatch(answer).length, 1)
  assert.throws(() => parseBatch(JSON.stringify({ findings: [{ ...finding, path: '../other/file.ts' }] })))
  assert.throws(() => parseBatch(JSON.stringify({ findings: [{ ...finding, startLine: 0 }] })))
  assert.throws(() => parseBatch('bad', pieces[1]))
  assert.match(inspectionPrompt({ document: 'docs/rules.md' }, pieces[1]), /docs\/rules.md/)
  assert.match(inspectionPrompt({ revision: 'index' }, pieces[1]), /git show :/)
  assert.throws(() => inspectionPrompt({ skills: '../not-a-skill' }, pieces[1]))
})
test('Keyboard commands stay scoped to ReviewHub and immediate fix is separate from saving', () => {
  const { contributes } = require('../package.json')
  const bindings = contributes.keybindings.filter((k) => k.key.startsWith('ctrl+alt+'))
  const editor = contributes.keybindings.filter((k) => k.key.endsWith('enter'))
  assert.ok(
    editor.every(
      (k) =>
        k.when.includes('commentEditorFocused') &&
        k.when.includes('commentController == reviewhub') &&
        k.when.includes('!isComposing'),
    ),
  )
  assert.equal(editor.find((k) => k.key === 'enter').command, 'editor.action.submitComment')
  assert.equal(editor.find((k) => k.key === 'shift+enter').args.text, '\n')
  assert.equal(editor.find((k) => k.key === 'ctrl+enter').command, 'reviewhub.submitFix')
  assert.equal(new Set(bindings.map((k) => k.key)).size, 5)
  assert.ok(bindings.every((k) => k.when.includes('reviewhub.canComment')))
  const escape = contributes.keybindings.filter((k) => k.key === 'escape')
  const focused = escape.find((k) => k.command === 'workbench.action.hideComment')
  assert.match(focused.when, /commentController == reviewhub/)
  assert.match(focused.when, /commentEditorFocused \|\| commentFocused/)
  const code = escape.find((k) => k.command === 'reviewhub.collapseThreads')
  assert.equal(code.args, 'escape')
  assert.match(code.when, /editorTextFocus && reviewhub.hasThreads && !commentEditorFocused/)
  assert.ok(
    escape.every((k) => k.when.includes('!isComposing') && k.when.includes('!suggestWidgetVisible')),
  )
  const actions = contributes.menus['comments/commentThread/context']
    .filter((x) => x.when.includes('!commentThread'))
    .map((x) => x.command)
  assert.equal(actions[0], 'reviewhub.save')
  assert.deepEqual(actions.slice().reverse(), ['reviewhub.askRange', 'reviewhub.send', 'reviewhub.save'])
  assert.ok(
    contributes.menus['comments/comment/context'].some(
      (x) => x.command === 'reviewhub.askInline' && x.when.includes('reviewhubQuestion'),
    ),
  )
  const followActions = (menu, match) =>
    contributes.menus[menu].filter((x) => x.when.includes(match)).map((x) => x.command)
  assert.deepEqual(followActions('comments/commentThread/context', 'followable'), [
    'reviewhub.reply',
    'reviewhub.replyFix',
  ])
  assert.deepEqual(followActions('comments/comment/context', 'reviewhubReplyFix'), [
    'reviewhub.commitReply',
    'reviewhub.commitReplyFix',
    'reviewhub.cancelEdit',
  ])
  const context = contributes.menus['editor/context'].map((x) => x.command)
  for (const name of ['comment', 'compose', 'ask', 'askRange'])
    assert.ok(!context.includes('reviewhub.' + name))
})

test('Pending findings on related files only expand the review on acceptance and carry Skill names to repairs', (t) => {
  const { r, plan, submit, state, rpc } = sample(t)
  const other = { ...finding, path: 'main.ts', endLine: 1 }
  assert.deepEqual(
    plan.files.map((f) => f.path),
    [file],
  )
  assert.deepEqual(submit([other, other]), { added: 1, duplicates: 1 })
  assert.deepEqual(
    state().files.map((f) => f.path),
    [file],
  )
  const pending = state().comments[0]
  assert.match(pending.anchors[0].selectedText, /import/)
  assert.throws(() => rpc('enqueue', r.id, { ids: [pending.id] }))
  rpc('comment.delete', pending.id, { human: true, revision: 1 })
  assert.deepEqual(state().scopes, r.scopes)
  submit([other, { ...other, body: 'another' }])
  for (const c of state().comments) rpc('comment.accept', c.id, { human: true, revision: 1 })
  assert.equal(state().scopes.filter((s) => s.path === 'main.ts').length, 1)
  assert.equal(state().files.find((f) => f.path === 'main.ts').progress, 'unreviewed')
  const ai = { provider: 'codex', model: '', skills: 'cpp-standard, api-review' }
  const task = rpc('enqueue', r.id, { mode: ai.provider, ai })
  assert.equal(task.skills, ai.skills)
  assert.match(rpc('task.export', task.id, { format: 'markdown' }), /cpp-standard, api-review/)
})

test('Project findings reject ignored, binary, linked, external and stale sources atomically', (t) => {
  const { repo, write, r, rpc, state, dir } = sample(t)
  write('ignored', 'not in repository')
  write('binary', Buffer.from([0, 42]))
  fs.writeFileSync(path.join(dir, 'outside'), 'outside')
  if (process.platform !== 'win32') fs.symlinkSync(path.join(dir, 'outside'), path.join(repo, 'link'))
  const { token } = rpc('ai.plan', r.id)
  const submit = (p) =>
    rpc('ai.import', r.id, {
      report: { token, document: 'test', findings: [finding, { ...finding, path: p, endLine: 1 }] },
    })
  for (const p of ['ignored', 'binary', 'link', '../outside', 'C:/outside', '__proto__'])
    assert.throws(() => submit(p))
  write('main.ts', 'changed during review')
  assert.throws(() => submit('main.ts'))
  assert.equal(state().comments.length, 0)
  assert.deepEqual(state().scopes, r.scopes)
})

test('Out-of-scope staged findings use the reviewed index and never read the current working file', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  f.write(file, 'stage change')
  f.git('add', file)
  const r = f.create([{ kind: 'staged' }])
  const plan = f.rpc('ai.plan', r.id)
  assert.equal(plan.revision, 'index')
  f.write('main.ts', 'local worktree')
  f.rpc('ai.import', r.id, {
    report: {
      token: plan.token,
      document: 'test',
      findings: [{ ...finding, path: 'main.ts', endLine: 1 }],
    },
  })
  const c = f.rpc('state', r.id).review.comments[0]
  assert.match(f.rpc('comment.source', c.id), /import/)
  f.rpc('comment.accept', c.id, { human: true, revision: 1 })
  assert.match(f.rpc('compare', r.id, { path: 'main.ts' }).after, /import/)
})

test('Inspection invokes the CLI at project root and delegates skill discovery by name', async (t) => {
  const { dir, repo, plan, submit, state } = sample(t)
  const outfile = path.join(dir, 'inspect.cjs')
  require('esbuild').buildSync({
    entryPoints: ['src/inspection.ts'],
    outfile,
    bundle: true,
    platform: 'node',
  })
  const { inspect, batches } = require(outfile)
  const bin = path.join(dir, 'fixture.cjs')
  fs.writeFileSync(
    bin,
    `
const fs=require('node:fs'),assert=require('node:assert/strict')
const input=fs.readFileSync(0,'utf8')
assert.equal(fs.realpathSync('.'),fs.realpathSync(${JSON.stringify(repo)}))
assert.match(input,/cpp-standard, project-review/)
assert.ok(!input.includes('console.log(answer)'))
assert.ok(fs.readFileSync('main.ts','utf8').includes('console.log(answer)'))
assert.ok(!process.argv.includes('--tools') && !process.argv.includes('--dangerously-skip-permissions'))
console.log(JSON.stringify({type:'result',structured_output:{findings:[${JSON.stringify({ ...finding, path: 'main.ts', endLine: 1 })}]}}))
`,
  )
  const findings = await inspect(
    bin,
    'schemas/precheck.v1.json',
    repo,
    { skills: 'cpp-standard，project-review' },
    batches(plan.files),
    AbortSignal.timeout(10000),
    () => {},
    { provider: 'codebuddy', model: '' },
  )
  assert.equal(submit(findings).added, 1)
  assert.equal(state().comments[0].anchors[0].path, 'main.ts')
})

test('Direct inspection requires confirmation and persists only the summary and evidence', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  f.write(file, 'frozen text\n')
  f.git('add', file)
  f.write(file, 'separate worktree edit\n')
  const r = f.create([{ kind: 'staged' }])
  const opts = {
    snapshot: r.current,
    base: r.base,
    document: 'main.ts',
    ai: { provider: 'codex', model: 'test' },
  }
  const inspect = (overrides) => f.rpc('ai.inspect', r.id, { ...opts, ...overrides })
  assert.throws(() => inspect({}))
  assert.throws(() => inspect({ human: true, document: '../outside.md' }))
  assert.throws(() => inspect({ human: true, snapshot: 'stale' }))
  const task = inspect({ human: true })
  assert.deepEqual(task.payload.comments, [])
  assert.throws(() => inspect({ human: true }))
  const outfile = path.join(f.dir, 'initial.cjs')
  require('esbuild').buildSync({ entryPoints: ['src/tasks.ts'], outfile, bundle: true, platform: 'node' })
  const old = process.env.REVIEWHUB_HOME
  process.env.REVIEWHUB_HOME = f.home
  const { Tasks, markdown } = require(outfile)
  const core = new Tasks()
  if (old === undefined) delete process.env.REVIEWHUB_HOME
  else process.env.REVIEWHUB_HOME = old
  t.after(() => core.db.close())
  const started = core.tx(() => core.claim(task.id, 'codex', true))
  core.prepareInspection(started)
  assert.match(markdown(started), /规范文件 "main.ts"/)
  const selection = JSON.parse(fs.readFileSync(started.inspection.scopeFile, 'utf8'))
  assert.equal(selection.frozen, true)
  assert.equal(fs.readFileSync(selection.files[0].after, 'utf8'), 'frozen text\n')
  assert.match(fs.readFileSync(selection.files[0].before, 'utf8'), /answer/)
  const done = core.tx(() =>
    core.finish(task.id, 'succeeded', {
      schemaVersion: 1,
      taskId: task.id,
      attempt: 1,
      summary: '未修改',
      changedPaths: [],
      tests: [],
    }),
  )
  assert.equal(done.state, 'succeeded')
  assert.deepEqual(done.changes, [])
  const saved = f.rpc('state', r.id)
  assert.deepEqual(saved.review.comments, [])
  assert.equal(saved.tasks[0].inspection.summary, '未修改')
  const again = inspect({ human: true })
  assert.equal(f.rpc('task.cancel', again.id).state, 'cancelled')
  assert.deepEqual(f.rpc('state', r.id).review.comments, [])
})
