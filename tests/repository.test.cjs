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
