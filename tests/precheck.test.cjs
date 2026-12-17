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
    { path: 'main.ts' },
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
test('Scoped batches preserve line positions and reject cross-batch annotations', (t) => {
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
  assert.equal(parseBatch(answer, pieces[1]).length, 1)
  assert.throws(() => parseBatch(answer, pieces[0]))
  assert.throws(() => parseBatch('bad', pieces[1]))
  assert.match(inspectionPrompt('规范条款', pieces[1]), /规范条款/)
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
