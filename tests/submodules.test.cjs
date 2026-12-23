const test = require('node:test')
const assert = require('node:assert/strict')
const fixture = require('./fixture.cjs')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const name = 'libs/timer kit'
const file = name + '/timer.cpp'
const related = name + '/other.hpp'
const paths = (r) => r.files.map((x) => x.path).sort()

function project(t) {
  const f = fixture()
  t.after(f.cleanup)
  fs.mkdirSync(path.join(f.repo, name), { recursive: true })
  const sub = (...args) => f.git('-C', name, ...args)
  sub('init', '-q')
  sub('config', 'core.autocrlf', 'false')
  f.write(file, 'original\n')
  f.write(related, 'unchanged\n')
  f.write('.gitmodules', '[submodule "timer"]\n  path = ' + name + '\n  url = ./timer.git\n')
  function child(title) {
    sub('add', '.')
    sub('commit', '-qm', title)
    return sub('rev-parse', 'HEAD')
  }
  function parent(title) {
    f.git('add', '.gitmodules', name)
    f.git('commit', '-qm', title)
    return f.git('rev-parse', 'HEAD')
  }
  const initial = child('original')
  const start = parent('submodule')
  f.git('submodule', 'absorbgitdirs', name)
  return { ...f, sub, child, parent, initial, start }
}

test('Working reviews follow dirty and newly changed child files, manual selection includes unchanged files', (t) => {
  const { write, rpc, create, repo } = project(t)
  const r = create([{ kind: 'working' }])
  assert.deepEqual(paths(r), [])
  write(file, 'local\n')
  write(name + '/new.cpp', 'new\n')
  const changed = rpc('refresh', r.id)
  assert.deepEqual(paths(changed), [name + '/new.cpp', file])
  assert.equal(rpc('compare', r.id, { path: file }).before, 'original\n')
  const marked = rpc('reviewed', r.id, { snapshot: changed.current, path: file })
  assert.equal(marked.files.find((f) => f.path === file).progress, 'reviewed')
  const comment = rpc('add', r.id, {
    path: file,
    body: 'check',
    severity: 'note',
    hash: createHash('sha256').update('local\n').digest('hex'),
    range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 5 },
  })
  assert.equal(comment.anchors[0].path, file)
  write(file, 'original\n')
  assert.deepEqual(paths(rpc('refresh', r.id)), [name + '/new.cpp'])
  const choices = rpc('scopePaths', null, { repo })
  assert.ok(choices.includes(related) && !choices.includes(name))
  const selected = create([{ kind: 'directory', path: name }])
  assert.deepEqual(paths(selected), [name + '/new.cpp', related, file])
  assert.deepEqual(selected.files.find((f) => f.path === related).size, { lines: 1 })
})

test('Index and commit reviews freeze exact child revisions without using the checkout', (t) => {
  const { git, write, sub, child, parent, initial, start, create, rpc, repo, home } = project(t)
  write(file, 'staged\n')
  const next = child('revision')
  git('add', name)
  write(file, 'current\n')
  child('unselected')
  const staged = create([{ kind: 'staged' }])
  assert.deepEqual(paths(staged), [file])
  assert.equal(rpc('compare', staged.id, { path: file }).after, 'staged\n')
  assert.equal(staged.submodules[0].from, initial)
  assert.equal(staged.submodules[0].to, next)
  const end = parent('record current')
  const checkout = sub('rev-parse', 'HEAD')
  write(file, 'uncommitted\n')
  const scopes = [{ kind: 'commit', base: start, target: end }]
  const frozen = create(scopes)
  assert.deepEqual(paths(frozen), [file])
  assert.deepEqual(frozen.files[0].size, { added: 1, removed: 1 })
  assert.equal(rpc('ai.plan', frozen.id).files[0].text, 'current\n')
  assert.equal(sub('rev-parse', 'HEAD'), checkout)
  assert.equal(fs.readFileSync(path.join(repo, file), 'utf8'), 'uncommitted\n')
  fs.renameSync(path.join(repo, name), path.join(repo, 'moved'))
  assert.equal(rpc('compare', frozen.id, { path: file }).after, 'current\n')
  const missing = create(scopes)
  assert.deepEqual(paths(missing), [])
  assert.match(missing.submodules[0].note, /未初始化/)
  // Older versions stored the gitlink itself as a skipped review row.
  const legacy = create(scopes)
  delete legacy.submodules
  legacy.files.push({ path: name, status: 'modified', skip: 'link/submodule', progress: 'unreviewed' })
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(path.join(home, 'state.db'))
  db.prepare('UPDATE reviews SET data=? WHERE id=?').run(JSON.stringify(legacy), legacy.id)
  db.close()
  fs.renameSync(path.join(repo, 'moved'), path.join(repo, name))
  assert.deepEqual(paths(rpc('refresh', legacy.id)), [file])
  assert.equal(rpc('compare', legacy.id, { path: file }).before, 'original\n')
  const recovered = rpc('refresh', missing.id)
  assert.deepEqual(paths(recovered), [file])
  assert.equal(rpc('compare', missing.id, { path: file }).after, 'current\n')
  assert.equal(recovered.submodules[0].note, undefined)
  assert.equal(rpc('refresh', missing.id).current, recovered.current)
})

test('Combined parent comparisons also exclude skipped commits inside submodules', (t) => {
  const { write, child, parent, start, create, rpc } = project(t)
  write(file, 'selected A\n')
  child('A')
  const a = parent('A')
  write(related, 'skipped B\n')
  child('B')
  const b = parent('B')
  write(file, 'selected C\n')
  child('C')
  const c = parent('C')
  const r = create([
    { kind: 'commit', base: b, target: c },
    { kind: 'commit', base: start, target: a },
  ])
  assert.equal(r.submodules[0].note, undefined)
  assert.equal(r.submodules[0].combined, true)
  assert.deepEqual(paths(r), [file])
  const diff = rpc('compare', r.id, { path: file })
  assert.equal(diff.before, 'original\n')
  assert.equal(diff.after, 'selected C\n')
})

test('Branch diff keeps unstaged and untracked submodule changes when the gitlink is unchanged', (t) => {
  const { git, write, rpc, repo, start } = project(t)
  git('branch', '-M', 'main')
  git('checkout', '-qb', 'feature')
  write(file, 'changed\n')
  write(name + '/new.cpp', 'extra\n')
  const r = rpc('createBranch', null, { repo, target: 'refs/heads/feature', start, title: 'child' })
  assert.deepEqual(paths(r), [name + '/new.cpp', file])
  write(file, 'original\n')
  assert.deepEqual(paths(rpc('refresh', r.id)), [name + '/new.cpp'])
})
