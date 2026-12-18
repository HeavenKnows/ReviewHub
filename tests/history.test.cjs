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
  const choose = () =>
    history.choose(
      async () => ({ rows, tip: 'abcdef', more: false }),
      async () => [],
    )
  await receive({ type: 'ready' })
  const first = choose()
  await new Promise((resolve) => setImmediate(resolve))
  const { id } = messages.at(-1)
  await receive({ type: 'confirm', id, target: 'abcdef', base: 'outside' })
  await receive({ type: 'confirm', id, target: 'abcdef', base: 'abc' })
  assert.equal((await first).base, 'abc')
  const second = choose()
  await new Promise((resolve) => setImmediate(resolve))
  const next = messages.at(-1).id
  assert.notEqual(next, id)
  await receive({ type: 'confirm', id, target: 'abcdef', base: 'abc' })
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
    check(sent.at(-1).target==='left' && sent.at(-1).base==='right')
    const input=document.querySelector('input')
    input.value='first'
    input.oninput()
    check(elements[3].classList.contains('current'))
    show('b')
    document.getElementById('confirm').click()
    check(sent.at(-1).id==='b' && sent.at(-1).target==='merge')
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
