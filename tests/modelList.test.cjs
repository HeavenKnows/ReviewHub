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
      contents:
        "export * from './src/modelList'; export * from './src/labels';export * from './src/providers'",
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
    const { run, choices } = setup(t)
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
   else send({id:q.id,result:{data:[{model:'one',displayName:'First',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'max'},{reasoningEffort:'persistent'},{reasoningEffort:'low'},null,{reasoningEffort:'--bad'}]},{model:'hide',hidden:true},{model:'--bad'}],nextCursor:'page2'}})
 }`,
    )
    assert.deepEqual(
      items.map((x) => x.model),
      ['one', 'two'],
    )
    assert.equal(items[0].label, 'First')
    assert.deepEqual(items[0].efforts, ['low', 'max', 'persistent'])
    assert.deepEqual(items[1].efforts, [])
    assert.deepEqual(choices(items)[0].efforts, items[0].efforts)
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
 {value:'default',displayName:'Default',supportedEffortLevels:['medium']},{value:'sonnet[1m]',displayName:'Sonnet 1M',supportsEffort:false,supportedEffortLevels:['high']},{value:'opus',supportsEffort:true,supportedEffortLevels:['low','xhigh','max']}]}}})
 `,
    )
    const opts = choices(items, 'opus')
    assert.deepEqual(
      opts.map((x) => x.model),
      ['', 'sonnet[1m]', 'opus'],
    )
    assert.match(opts[2].description, /当前选择/)
    assert.deepEqual(
      opts.map((x) => x.efforts),
      [['medium'], [], ['low', 'xhigh', 'max']],
    )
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
    const f = { status: 'modified', progress, size: { lines: 42 } }
    assert.equal(fileDescription(f, 3), '42 行 · ' + label + ' · 3 条评论')
    assert.equal(
      fileDescription({ ...f, size: { added: 5, removed: 2 } }, 3),
      '+5 −2 行 · ' + label + ' · 3 条评论',
    )
    assert.equal(fileDescription(f, 0), '42 行 · ' + label)
  }
})

test('Effort picker only offers advertised levels, the current level and CLI default', (t) => {
  const { effortChoices, modelArgs, streamArgs } = setup(t)
  const model = { model: 'cli', label: 'CLI', efforts: ['low', 'medium', 'xhigh'] }
  const options = effortChoices(model, 'xhigh')
  assert.equal(options[0].effort, 'xhigh')
  assert.match(options[0].description, /当前选择/)
  assert.equal(options[0].label, '极高')
  assert.deepEqual(
    effortChoices(model, 'max').map((x) => x.effort),
    [undefined, 'low', 'medium', 'xhigh'],
  )
  for (const provider of ['codex', 'claude', 'codebuddy']) {
    const ai = { provider, model: '' }
    assert.deepEqual(modelArgs(ai), [])
    assert.deepEqual(modelArgs({ ...ai, model: 'existing' }), ['--model', 'existing'])
    for (const effort of [null, '--bad', 'a"', 'a b', {}, ''])
      assert.throws(() => modelArgs({ ...ai, effort }))
  }
  for (const access of ['fix', 'ask', 'isolated']) {
    const args = streamArgs({ provider: 'claude', model: 'opus', effort: 'max' }, access)
    assert.equal(args[args.indexOf('--effort') + 1], 'max')
  }
  assert.deepEqual(modelArgs({ provider: 'codex', model: 'cli', effort: 'high' }), [
    '--model',
    'cli',
    '-c',
    'model_reasoning_effort="high"',
  ])
})

test('CodeBuddy reads only CLI model choices and skips unadvertised effort levels', async (t) => {
  const { root, listModels, choices, displayAI, structuredResult } = setup(t)
  let bin = path.join(root, 'codebuddy.cjs')
  if (process.platform === 'win32') {
    const dir = path.join(root, 'node_modules', '@tencent-ai', 'codebuddy-code')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ bin: { codebuddy: 'entry.cjs' } }))
    fs.writeFileSync(path.join(root, 'codebuddy.cmd'), '@exit /b 1')
    bin = path.join(dir, 'entry.cjs')
  }
  const executable = process.platform === 'win32' ? path.join(root, 'codebuddy.cmd') : bin
  const write = (help) =>
    fs.writeFileSync(
      bin,
      "require('node:assert/strict').deepEqual(process.argv.slice(2),['--help']); console.log(" +
        JSON.stringify(help) +
        ')',
    )
  const query = () => listModels('codebuddy', executable, root, AbortSignal.timeout(6000))
  write(
    'Options:\n  --model <model>  Model ID. Currently supported: (hy3, glm-5.2,\n     hy3, --bad, org/foo)\n  --image-to-image-model <model> (choices: picture)',
  )
  const entries = await query()
  assert.deepEqual(
    choices(entries).map((x) => x.model),
    ['', 'hy3', 'glm-5.2', 'org/foo'],
  )
  assert.deepEqual(entries[0].efforts, [])
  write('  --model <model> (choices: "custom-a", "custom-b")\n  --effort <level> (choices: "low", "high")')
  const updated = await query()
  assert.deepEqual(
    updated.map((x) => x.model),
    ['custom-a', 'custom-b'],
  )
  assert.deepEqual(updated[0].efforts, ['low', 'high'])
  write('  --model <model> Select model')
  assert.deepEqual(await query(), [])
  assert.match(displayAI({ provider: 'codebuddy', model: 'hy3' }), /CodeBuddy CLI · hy3/)
  assert.equal(structuredResult({ type: 'result', is_error: true, structured_output: {} }), undefined)
  assert.equal(structuredResult({ type: 'result', result: 'invalid' }), undefined)
})
