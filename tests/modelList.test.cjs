const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewhub-models-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const outfile = path.join(root, 'test.cjs')
  require('esbuild').buildSync({
    stdin: {
      contents: "export * from './src/modelList'; export * from './src/labels'",
      resolveDir: process.cwd(),
    },
    outfile,
    platform: 'node',
    bundle: true,
  })
  const api = require(outfile)
  function run(provider, code, timeout = 4000) {
    const bin = path.join(root, 'cli')
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
const assert=require('node:assert/strict')
function send(obj){console.log(JSON.stringify(obj))}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line)
 ${code}
})
`,
      { mode: 0o700 },
    )
    return api.listModels(provider, bin, root, AbortSignal.timeout(timeout))
  }
  return { ...api, run, root }
}
const posix = { skip: process.platform === 'win32' }
test(
  'Codex queries the configured provider, follows cursors and skips invalid and hidden choices',
  posix,
  async (t) => {
    const { run } = setup(t)
    const items = await run(
      'codex',
      `
 assert.equal(process.argv[2],'app-server')
 assert.ok(['initialize','initialized','model/list'].includes(q.method))
 if(q.method==='initialize')send({id:q.id,result:{}})
 if(q.method==='model/list'){
   assert.equal(q.params.includeHidden,false)
   send({method:'notice'})
   if(q.params.cursor==='page2')send({id:q.id,result:{data:[{id:'two'},{model:'one'}]}})
   else send({id:q.id,result:{data:[{model:'one',displayName:'First'},{model:'hide',hidden:true},{model:'--bad'}],nextCursor:'page2'}})
 }`,
    )
    assert.deepEqual(
      items.map((x) => x.model),
      ['one', 'two'],
    )
    assert.equal(items[0].label, 'First')
  },
)
test(
  'Claude requests only initialization, keeps aliases and folds default into the CLI default option',
  posix,
  async (t) => {
    const { run, choices } = setup(t)
    const items = await run(
      'claude',
      `
 assert.equal(q.type,'control_request')
 assert.equal(q.request.subtype,'initialize')
 assert.ok(process.argv.includes('--no-session-persistence'))
 assert.equal(process.env.CLAUDE_CODE_SAFE_MODE,'1')
 send({type:'control_response',response:{request_id:q.request_id,subtype:'success',response:{models:[
 {value:'default',displayName:'Default'},{value:'sonnet[1m]',displayName:'Sonnet 1M'},{value:'opus'}]}}})
 `,
    )
    const opts = choices(items, 'opus')
    assert.deepEqual(
      opts.map((x) => x.model),
      ['', 'sonnet[1m]', 'opus'],
    )
    assert.match(opts[2].description, /当前选择/)
  },
)
test('Unavailable CLI retains project choice and default', async (t) => {
  const { choices, listModels, root } = setup(t)
  await assert.rejects(
    listModels('codex', path.join(root, 'missing'), root, AbortSignal.timeout(3500)),
    /CLI/,
  )
  const options = choices([], 'custom')
  assert.deepEqual(
    options.map((x) => x.model),
    ['', 'custom'],
  )
  assert.match(options[1].description, /当前选择/)
})
test('Discovery stops when a CLI hangs or the picker closes', posix, async (t) => {
  const { run, root, listModels } = setup(t)
  await assert.rejects(run('codex', '', 140), /超时/)
  await assert.rejects(listModels('claude', 'missing', root, AbortSignal.abort()), { name: 'AbortError' })
})
test('Review file descriptions put thread count after progress', (t) => {
  const { fileDescription } = setup(t)
  for (const [progress, label] of [
    ['reviewed', '已审'],
    ['unreviewed', '待审'],
    ['needs_rereview', '需复审'],
  ]) {
    const f = { status: 'modified', progress }
    assert.equal(fileDescription(f, 3), '已修改 · ' + label + ' · 3 条评论')
    assert.equal(fileDescription(f, 0), '已修改 · ' + label)
  }
})
