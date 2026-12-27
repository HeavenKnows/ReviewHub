const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const fixture = require('./fixture.cjs')
const rules = (extensions = [], directories = []) => ({ extensions, directories })
const paths = (r) => r.files.map((f) => f.path).sort()
const src = 'src/中文.ts'
function sample(t) {
  const f = fixture()
  t.after(f.cleanup)
  function change(r, exclusions) {
    return f.rpc('setExclusions', r.id, { human: true, previous: r.exclusions, exclusions })
  }
  return { ...f, change }
}

test('Review exclusions persist through refresh, respect directory boundaries and preserve progress and comments', (t) => {
  const { repo, write, create, rpc, change, comment } = sample(t)
  fs.mkdirSync(path.join(repo, 'src', '生成 目录'))
  fs.mkdirSync(path.join(repo, 'src2'))
  write('src/生成 目录/app.JSON', '{}')
  write('src2/keep.ts', 'keep')
  write('README', 'hello')
  const r = create([{ kind: 'repository' }])
  rpc('reviewed', r.id, { snapshot: r.current, path: src })
  const before = comment(r)
  const options = rpc('exclusionOptions', r.id)
  assert.equal(options.extensions.find((x) => x.value === '.json').count, 2)
  assert.equal(options.directories.find((x) => x.value === 'src').count, 2)
  const filtered = change(r, rules(['.json', ''], ['src']))
  assert.deepEqual(paths(filtered), ['main.ts', 'src2/keep.ts'])
  assert.equal(filtered.excludedCount, r.files.length - 2)
  assert.equal(filtered.current, r.current)
  const state = rpc('state', r.id, { includeSources: true })
  assert.ok(state.sources.includes(src))
  assert.equal(state.review.comments[0].id, before.id)
  comment(r, '保留屏蔽')
  assert.deepEqual(rpc('state', r.id).review.scopes, r.scopes)
  const choices = rpc('exclusionOptions', r.id)
  assert.ok(choices.directories.find((x) => x.value === 'src').picked)
  assert.ok(choices.directories.some((x) => x.value === 'src/生成 目录'))
  write('src/new.ts', 'new')
  write('new.JsOn', 'new')
  const refreshed = rpc('refresh', r.id)
  assert.deepEqual(paths(refreshed), paths(filtered))
  assert.throws(() => change(r, rules()))
  assert.throws(() => change(refreshed, rules([], ['../src'])))
  assert.throws(() => rpc('setExclusions', r.id, { previous: refreshed.exclusions, exclusions: rules() }))
  const restored = change(refreshed, rules())
  assert.equal(restored.files.find((f) => f.path === src).progress, 'reviewed')
  assert.equal(restored.comments.length, 2)
  assert.ok(paths(restored).includes('new.JsOn'))
  assert.ok(paths(restored).includes('src/new.ts'))
  assert.equal(restored.exclusions, undefined)
  assert.equal(restored.current, refreshed.current)
})

test('Frozen commit exclusions cover deletions, survive refresh and never recapture the working tree', (t) => {
  const { git, write, create, rpc, change } = sample(t)
  const base = git('rev-parse', 'HEAD')
  git('rm', src)
  write('main.ts', 'committed')
  git('commit', '-qam', 'changes')
  const r = create([{ kind: 'commit', base, target: git('rev-parse', 'HEAD') }])
  write('main.ts', 'different')
  const selected = change(r, rules([], ['src']))
  assert.deepEqual(paths(selected), ['main.ts'])
  assert.equal(rpc('ai.plan', r.id).files[0].text, 'committed')
  const none = change(selected, rules(['.ts']))
  assert.deepEqual(paths(rpc('refresh', r.id)), [])
  assert.equal(none.excludedCount, 2)
  assert.deepEqual(change(none, rules()).files, r.files)
  assert.equal(rpc('compare', r.id, { path: 'main.ts' }).after, 'committed')
})

test('AI inspection honors exclusions beyond the starting scope and invalidates stale plans', (t) => {
  const { create, rpc, change } = sample(t)
  const r = create([
    { kind: 'directory', path: 'src' },
    { kind: 'file', path: 'tsconfig.json' },
  ])
  const old = rpc('ai.plan', r.id)
  const filtered = change(r, rules(['.ts']))
  const plan = rpc('ai.plan', r.id)
  assert.deepEqual(paths(plan), ['tsconfig.json'])
  assert.deepEqual(plan.exclusions, filtered.exclusions)
  const findings = [src, 'main.ts', 'tsconfig.json'].map((path) => ({
    path,
    startLine: 1,
    endLine: 1,
    rule: 'R1',
    body: 'test',
    severity: 'warning',
  }))
  const submit = (token) => rpc('ai.import', r.id, { report: { token, document: 'rules', findings } })
  assert.throws(() => submit(old.token))
  assert.deepEqual(submit(plan.token), { added: 1, duplicates: 0, ignored: 2 })
  assert.equal(rpc('comments', r.id)[0].anchors[0].path, 'tsconfig.json')
  assert.equal(create(r.scopes).exclusions, undefined)
})

test('Single file exclusions distinguish identical basenames and can be restored', (t) => {
  const { create, rpc, write, change } = sample(t)
  write('src/main.ts', 'unchanged')
  const r = create([{ kind: 'repository' }])
  const x = change(r, { ...rules(), files: ['src/main.ts'] })
  assert.ok(paths(x).includes('main.ts'))
  assert.ok(!paths(x).includes('src/main.ts'))
  assert.equal(rpc('exclusionOptions', r.id).files.find((f) => f.value === 'src/main.ts').count, 1)
  assert.ok(paths(change(x, rules())).includes('src/main.ts'))
})
