const test = require('node:test'),
  assert = require('node:assert/strict')
const fixture = require('./fixture.cjs')
const path = require('node:path')
test('Repository browser separates nested folders, duplicate names, Unicode and reviews', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const outfile = path.join(f.dir, 'repository.cjs')
  require('esbuild').buildSync({
    entryPoints: ['src/repository.ts'],
    platform: 'node',
    outfile,
    bundle: true,
  })
  const { RepositoryIndex } = require(outfile)
  const paths = [
    'z.ts',
    'src/utils/index.ts',
    'docs/a b/中文.md',
    'src/index.ts',
    'src/file10.ts',
    'src/file2.ts',
  ]
  const index = new RepositoryIndex('first', paths)
  assert.deepEqual(
    index.children().map((x) => x.label),
    ['docs', 'src', 'z.ts'],
  )
  const [docs, src] = index.children()
  assert.deepEqual(
    index.children(src).map((x) => x.label),
    ['utils', 'file2.ts', 'file10.ts', 'index.ts'],
  )
  assert.equal(index.children(index.children(docs)[0])[0].path, 'docs/a b/中文.md')
  assert.equal(index.files.filter((x) => x.label === 'index.ts').length, 2)
  assert.deepEqual(new RepositoryIndex('second', paths).children(src), [])
})
test('Browsing uses the historical target without adding the file or reading live content', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  f.write('src/中文.ts', 'staged change')
  f.git('add', 'src/中文.ts')
  f.write('main.ts', 'live edits')
  const r = f.create([{ kind: 'staged' }])
  const before = f.rpc('state', r.id, { includeSources: true })
  assert.ok(before.sources.includes('main.ts'))
  assert.equal(before.review.files.length, 1)
  assert.match(f.rpc('snapshotSource', r.id, { path: 'main.ts' }), /console.log/)
  assert.throws(() => f.rpc('snapshotSource', r.id, { path: '../outside' }))
  assert.deepEqual(f.rpc('state', r.id, { includeSources: true }), before)
})

test('Mixed module scopes span folders and files, survive refresh and retain overlapping paths once', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const fs = require('node:fs')
  for (const d of ['api/v1', 'tests', 'node_modules/lib'])
    fs.mkdirSync(path.join(f.repo, d), { recursive: true })
  f.write('api/v1/login.ts', 'login')
  f.write('tests/login.test.ts', 'test login')
  f.write('tests/other.test.ts', 'other')
  f.write('node_modules/lib/main.ts', 'ignored dependency')
  f.write('ignored', 'excluded')
  const paths = f.rpc('scopePaths', null, { repo: path.join(f.repo, 'src') })
  assert.ok(paths.includes('src/中文.ts') && paths.includes('api/v1/login.ts'))
  assert.ok(!paths.includes('ignored') && !paths.includes('node_modules/lib/main.ts'))
  const outfile = path.join(f.dir, 'picker.cjs')
  require('esbuild').buildSync({
    entryPoints: ['src/repository.ts'],
    platform: 'node',
    outfile,
    bundle: true,
  })
  const { moduleChoices, showWorkingChanges } = require(outfile)
  const choices = moduleChoices(paths)
  const scopes = choices.filter((s) => ['src', 'api/v1', 'tests/login.test.ts'].includes(s.path))
  assert.deepEqual(scopes, [
    { kind: 'directory', path: 'api/v1' },
    { kind: 'directory', path: 'src' },
    { kind: 'file', path: 'tests/login.test.ts' },
  ])
  assert.ok(!moduleChoices(paths, scopes).some((s) => scopes.some((x) => x.path === s.path)))
  assert.ok(moduleChoices(paths, [], true).every((s) => s.kind === 'file'))
  const r = f.create(scopes)
  const files = (id) =>
    f
      .rpc('state', id)
      .review.files.map((x) => x.path)
      .sort()
  assert.deepEqual(files(r.id), ['api/v1/login.ts', 'src/中文.ts', 'tests/login.test.ts'])
  f.write('api/v1/new.ts', 'added later')
  f.rpc('addScope', r.id, { scopes: [{ kind: 'directory', path: 'api' }, ...scopes] })
  assert.deepEqual(files(r.id), ['api/v1/login.ts', 'api/v1/new.ts', 'src/中文.ts', 'tests/login.test.ts'])
  assert.equal(f.rpc('state', r.id).review.scopes.length, 4)
  f.rpc('removeScope', r.id, { index: 0 })
  assert.equal(files(r.id).length, 4)
  const mixed = [{ kind: 'working' }, ...scopes]
  assert.equal(showWorkingChanges(scopes, 'src/中文.ts'), false)
  assert.equal(showWorkingChanges(mixed, 'src/中文.ts'), false)
  assert.equal(showWorkingChanges(mixed, 'tests/login.test.ts'), false)
  assert.equal(showWorkingChanges(mixed, 'src2/other.ts'), true)
  assert.equal(showWorkingChanges([{ kind: 'working' }], 'src/中文.ts'), true)
  assert.equal(showWorkingChanges([{ kind: 'repository' }], 'main.ts'), false)
})

test('Chinese command labels preserve existing IDs and the scope add action', () => {
  const { contributes } = require('../package.json')
  assert.ok(contributes.commands.every((c) => /[\u4e00-\u9fff]/.test(c.title)))
  assert.equal(contributes.commands.find((c) => c.command === 'reviewhub.module').title, '审查模块')
  assert.ok(
    contributes.menus['view/item/context'].some(
      (item) => item.command === 'reviewhub.add' && item.when.includes('scopeGroup'),
    ),
  )
})

test('Comment highlighting merges overlaps and excludes an unselected trailing line', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const outfile = path.join(f.dir, 'highlights.cjs')
  require('esbuild').buildSync({
    entryPoints: ['src/repository.ts'],
    platform: 'node',
    bundle: true,
    outfile,
  })
  const { commentSpans } = require(outfile)
  assert.deepEqual(
    commentSpans([
      { startLine: 6, endLine: 6, endColumn: 3 },
      { startLine: 2, endLine: 5, endColumn: 0 },
      { startLine: 1, endLine: 3, endColumn: 8 },
    ]),
    [
      { start: 1, end: 4 },
      { start: 6, end: 6 },
    ],
  )
  assert.deepEqual(commentSpans([]), [])
})
