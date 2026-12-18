const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const fixture = require('./fixture.cjs')
const { graphRows, selectRevision } = require('../media/graphLayout.js')

test('Commit graph shows a merge and both lanes and compares real snapshots without checking out', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { repo, git, write, rpc } = f
  const initial = git('rev-parse', 'HEAD')
  const main = git('branch', '--show-current')
  git('checkout', '-qb', 'topic')
  write('main.ts', 'topic')
  git('commit', '-qam', '中文说明 | test')
  git('tag', 'review-point')
  const topic = git('rev-parse', 'HEAD')
  git('checkout', '-q', main)
  write('src/中文.ts', 'base')
  git('commit', '-qam', 'base')
  const parent = git('rev-parse', 'HEAD')
  git('merge', '-q', '--no-ff', '-m', 'merge', 'topic')
  const head = git('rev-parse', 'HEAD')
  const page = (ref, offset = 0) => rpc('history', null, { repo, ref, offset })
  const { rows, tip, more } = page('HEAD')
  assert.equal(tip, head)
  assert.equal(more, false)
  assert.equal(rows.length, 4)
  assert.deepEqual(rows[0].parents, [parent, topic])
  assert.match(rows[0].refs, /HEAD/)
  assert.equal(rows[0].author, 'Fixture')
  assert.match(rows[0].date, /^\d{4}-\d\d-\d\d$/)
  assert.equal(rows.find((x) => x.oid === topic).subject, '中文说明 | test')
  assert.equal(rows.at(-1).oid, initial)
  const graph = graphRows(rows)
  assert.equal(graph[0].width, 2)
  assert.equal(graph[0].edges.filter((e) => e.half === 'bottom').length, 2)
  assert.equal(graph.at(-1).width, 1)
  const pair = selectRevision({ slot: 'target' }, rows[0])
  assert.equal(pair.base, parent)
  assert.equal(selectRevision(pair, rows.at(-1)).base, initial)
  assert.equal(page('review-point').tip, topic)
  assert.equal(page(topic.slice(0, 10)).tip, topic)
  assert.equal(page('topic').tip, topic)
  assert.deepEqual(page(tip, 2).rows, rows.slice(2))
  assert.throws(() => page('--help'))
  const refs = rpc('history.refs', null, { repo })
  assert.ok(refs.includes('refs/heads/topic') && refs.includes('refs/tags/review-point'))
  const review = f.create([{ kind: 'commit', target: pair.target, base: pair.base }])
  assert.equal(review.readOnly, true)
  assert.deepEqual(
    review.files.map((x) => x.path),
    ['main.ts'],
  )
  assert.equal(git('rev-parse', 'HEAD'), head)
  assert.equal(git('status', '--porcelain'), '')
})

test('Disjoint comparisons produce one frozen net diff without intervening changes or index writes', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { git, write, rpc } = f
  const lines = Array.from({ length: 30 }, (_, i) => 'line ' + i + '\n')
  const save = (name) => {
    write('main.ts', lines.join(''))
    git('add', '.')
    git('commit', '-qm', name)
    return git('rev-parse', 'HEAD')
  }
  const start = save('start')
  const original = lines.join('')
  lines[0] = 'included A\n'
  write('cancel.ts', 'temporary\n')
  const a = save('A')
  lines[14] = 'excluded B\n'
  write('skipped.ts', 'not selected\n')
  const b = save('B')
  lines[29] = 'included C\n'
  git('rm', '-q', 'cancel.ts')
  const c = save('C')
  const expected = lines.join('').replace('excluded B', 'line 14')
  write('main.ts', 'staged')
  git('add', 'main.ts')
  write('main.ts', 'dirty')
  const state = () => [
    git('rev-parse', 'HEAD'),
    git('write-tree'),
    git('status', '--porcelain'),
    git('diff'),
    git('diff', '--cached'),
  ]
  const prior = state()
  const first = { kind: 'commit', base: start, target: a }
  const last = { kind: 'commit', base: b, target: c }
  const review = f.create([last, first, first])
  assert.equal(review.readOnly, true)
  assert.deepEqual(review.scopes, [first, last])
  assert.deepEqual(
    review.files.map((file) => file.path),
    ['main.ts'],
  )
  assert.deepEqual(review.files[0].size, { added: 2, removed: 2 })
  rpc('refresh', review.id)
  const diff = rpc('compare', review.id, { path: 'main.ts' })
  assert.equal(diff.before, original)
  assert.equal(diff.after, expected)
  const plan = rpc('ai.plan', review.id)
  assert.equal(plan.revision, 'combined:' + start)
  assert.equal(plan.files[0].text, expected)
  assert.deepEqual(state(), prior)
  const empty = f.create([first, { kind: 'commit', base: a, target: start }])
  assert.deepEqual(empty.files, [])
})

function mergeExample(t, before, first, skipped, last) {
  const f = fixture()
  t.after(f.cleanup)
  const { git, write } = f
  const file = 'src/中文.ts'
  const commit = (text, title) => {
    write(file, text)
    git('commit', '-qam', title)
    return git('rev-parse', 'HEAD')
  }
  const start = commit(before, 'start')
  const a = commit(first, 'A'),
    b = commit(skipped, 'B'),
    c = commit(last, 'C')
  write(file, 'staged')
  git('add', file)
  write(file, 'unstaged')
  const index = git('write-tree')
  const create = () =>
    f.create([
      { kind: 'commit', base: b, target: c },
      { kind: 'commit', base: start, target: a },
    ])
  const unchanged = () => {
    assert.equal(git('rev-parse', 'HEAD'), c)
    assert.equal(git('write-tree'), index)
    assert.equal(fs.readFileSync(path.join(f.repo, file), 'utf8'), 'unstaged')
  }
  return { f, file, b, c, create, unchanged }
}

test('Only the overlapping fragment uses the later selection and its preview survives refresh and cleanup', (t) => {
  const { f, file, b, c, create, unchanged } = mergeExample(
    t,
    'old\nline\nkeep\nnext\nend\n',
    'A\nline\nkeep\nnext\nend\n',
    'A\nB\nskipped\nnext\nend\n',
    'A\nC\nskipped\nnext\nC-end\n',
  )
  const r = create()
  assert.equal(r.overrides.length, 1)
  const [change] = r.overrides
  assert.equal(change.base, b)
  assert.equal(change.target, c)
  assert.equal(change.path, file)
  assert.equal(change.line, 2)
  assert.equal(change.lines, 1)
  assert.equal(f.rpc('compare', r.id, { path: file }).after, 'A\nC\nkeep\nnext\nC-end\n')
  assert.deepEqual(f.rpc('refresh', r.id).overrides, r.overrides)
  const other = f.create([{ kind: 'commit', base: b, target: c }])
  f.rpc('deleteReview', other.id, { human: true })
  assert.deepEqual(f.rpc('merge.preview', r.id, { index: 0 }), {
    before: 'A\nline\nkeep\nnext\nC-end\n',
    after: 'A\nC\nkeep\nnext\nC-end\n',
  })
  assert.throws(() => f.rpc('merge.preview', r.id, { index: 1 }))
  unchanged()
})

test('Adjacent edits merge without an override, preserving CRLF and missing final newline', (t) => {
  const { f, file, create, unchanged } = mergeExample(
    t,
    'start\r\nline\r\nnext',
    'A\r\nline\r\nnext',
    'A\r\nB\r\nnext',
    'A\r\nB\r\nC',
  )
  const r = create()
  assert.equal(r.overrides, undefined)
  assert.equal(f.rpc('compare', r.id, { path: file }).after, 'A\r\nline\r\nC')
  unchanged()
})

test('A later replacement and deletion are marked even when the net diff is empty', (t) => {
  const { f, create, unchanged } = mergeExample(
    t,
    'old\nkeep\n',
    'first\nkeep\nextra\n',
    'skip\nkeep\nother\n',
    'old\nkeep\n',
  )
  const r = create()
  assert.deepEqual(r.files, [])
  assert.deepEqual(
    r.overrides.map((x) => [x.line, x.lines]),
    [
      [1, 1],
      [3, 0],
    ],
  )
  assert.deepEqual(f.rpc('merge.preview', r.id, { index: 1 }), {
    before: 'old\nkeep\nextra\n',
    after: 'old\nkeep\n',
  })
  unchanged()
})

test('Conflicting binary changes never get a silent text resolution', (t) => {
  const { f, create, unchanged } = mergeExample(t, '\0start', '\0first', '\0middle', '\0last')
  assert.throws(create, (e) => /无法合并/.test(e.stderr))
  assert.deepEqual(f.rpc('list', null, { repo: f.repo }), [])
  unchanged()
})

test('Commit selection accepts known revisions only and returns to the review after picking or cancelling', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const outfile = path.join(f.dir, 'picker.cjs'),
    mock = path.join(f.dir, 'api.cjs')
  fs.writeFileSync(
    mock,
    `
  exports.calls=[]
  exports.commands={executeCommand:async(...args)=>exports.calls.push(args)}
  exports.window={registerWebviewViewProvider:()=>({dispose(){}})}
  exports.Uri={joinPath:(_,dir)=>dir}
  `,
  )
  require('esbuild').buildSync({
    entryPoints: ['src/commitPicker.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    plugins: undefined,
    alias: { vscode: mock },
  })
  const { CommitPicker } = require(outfile)
  const history = new CommitPicker({})
  const messages = []
  let receive
  history.resolveWebviewView({
    onDidDispose() {},
    webview: {
      asWebviewUri: (v) => v,
      postMessage: (m) => messages.push(m),
      onDidReceiveMessage(fn) {
        receive = fn
        return { dispose() {} }
      },
    },
  })
  const rows = [{ oid: 'abcdef', subject: 'subject', parents: ['abc'] }]
  const calls = []
  const choose = () =>
    history.choose(
      async () => ({ rows, tip: 'abcdef', more: false }),
      async () => [],
      async (pairs) => {
        calls.push(pairs)
        if (calls.length === 1) throw Error('冲突文件 main.ts')
        return true
      },
    )
  await receive({ type: 'ready' })
  const first = choose()
  await new Promise((resolve) => setImmediate(resolve))
  const { id } = messages.at(-1)
  await receive({
    type: 'confirm',
    id,
    pairs: [
      { target: 'abcdef', base: 'abc' },
      { target: 'abcdef', base: 'outside' },
    ],
  })
  await receive({ type: 'confirm', id, pairs: [{ target: 'abcdef', base: 'abc' }] })
  assert.equal(calls.length, 1)
  assert.equal(messages.at(-1).error, '冲突文件 main.ts')
  assert.equal(messages.at(-1).id, id)
  await receive({ type: 'confirm', id, pairs: [{ target: 'abcdef', base: 'abc' }] })
  await first
  assert.equal(calls[1][0].base, 'abc')
  const second = choose()
  await new Promise((resolve) => setImmediate(resolve))
  const next = messages.at(-1).id
  assert.notEqual(next, id)
  await receive({ type: 'confirm', id, pairs: [{ target: 'abcdef', base: 'abc' }] })
  await receive({ type: 'cancel', id: next })
  assert.equal(await second, undefined)
  history.dispose()
})

if (process.env.GITHUB_ACTIONS && process.platform === 'linux' && fs.existsSync('/usr/bin/google-chrome')) {
  test('Sidebar graph in Chromium selects, swaps and searches without losing ancestry', (t) => {
    const f = fixture()
    t.after(f.cleanup)
    const read = (name) => fs.readFileSync(name, 'utf8')
    const body = read('src/commitPicker.ts').split('<body>')[1].split('<script')[0]
    const html = path.join(f.dir, 'graph.html')
    fs.writeFileSync(
      html,
      `<!doctype html><html><meta charset="utf-8"><style>${read('media/graph.css')}</style><body>${body}
    <script>const sent=[];function acquireVsCodeApi(){return {postMessage:m=>sent.push(m)}}</script>
    <script>${read('media/graphLayout.js')}</script><script>${read('media/graph.js')}</script>
    <script>
    const commits=[['merge',['left','right']],['right',['first']],['left',['first']],['first',[]]].map(([oid,parents])=>({oid,parents,author:'author',date:'2026-01-01',refs:'',subject:oid+' <img src=x>'}))
    const show=id=>window.dispatchEvent(new MessageEvent('message',{data:{type:'history',id,rows:commits,label:'HEAD'}}))
    const check=ok=>{if(!ok)throw Error('failed')}
    show('a')
    const elements=document.querySelectorAll('.row')
    check(elements.length===4 && !document.querySelector('img') && document.querySelectorAll('circle').length===4)
    check(elements[2].classList.contains('base'))
    elements[1].click()
    elements[2].click()
    document.getElementById('swap').click()
    document.getElementById('confirm').click()
    check(sent.at(-1).pairs[0].target==='left' && sent.at(-1).pairs[0].base==='right')
    const input=document.querySelector('input')
    input.value='first'
    input.oninput()
    check(elements[3].classList.contains('current'))
    show('b')
    document.getElementById('confirm').click()
    check(sent.at(-1).id==='b' && sent.at(-1).pairs[0].target==='merge')
    document.getElementById('add').click()
    show('b')
    document.querySelectorAll('.row')[1].click()
    document.getElementById('confirm').click()
    check(sent.at(-1).pairs.length===2 && sent.at(-1).pairs[1].target==='right')
    document.getElementById('add').click()
    document.querySelector('.pair button').click()
    document.getElementById('confirm').click()
    check(sent.at(-1).pairs.length===1 && sent.at(-1).pairs[0].target==='right')
    show('c')
    check(!document.querySelector('.pair'))
    document.documentElement.dataset.test='pass'
    </script></body></html>`,
    )
    const output = require('node:child_process').execFileSync(
      '/usr/bin/google-chrome',
      [
        '--headless',
        '--no-sandbox',
        '--disable-background-networking',
        '--disable-gpu',
        '--no-first-run',
        '--user-data-dir=' + path.join(f.dir, 'profile'),
        '--dump-dom',
        require('node:url').pathToFileURL(html).href,
      ],
      { encoding: 'utf8', timeout: 25000, stdio: 'pipe' },
    )
    assert.match(output.slice(0, 120), /data-test="pass"/)
  })
}
