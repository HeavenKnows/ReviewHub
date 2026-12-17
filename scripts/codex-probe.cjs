// Opt-in integration test. The provider is a local scripted Responses endpoint.
const http = require('node:http'),
  fs = require('node:fs'),
  path = require('node:path')
const { spawn, execFileSync } = require('node:child_process')
const assert = require('node:assert/strict')
const f = require('../tests/fixture.cjs')()
const session = process.argv.includes('--session')
const isAsk = process.argv.includes('--ask')
const isCheck = process.argv.includes('--precheck')
const finding = {
  startLine: 2,
  endLine: 2,
  path: 'src/中文.ts',
  severity: 'warning',
  rule: 'R1',
  body: '用有意义的名称表示常量。',
}
const r = f.create(),
  comment = f.comment(r, 'Change the exported answer to 43 and keep the text constant intact.')
let task = f.rpc('enqueue', r.id, {
  mode: 'codex',
  ai: { provider: 'codex', model: 'gpt-5.4', effort: 'high' },
})
let report = f.report(task)
Object.assign(report.comments[0], {
  edits: [{ path: 'src/中文.ts', side: 'after', line: 2 }],
  testIndices: [],
})
let calls = 0
const server = http.createServer((req, res) => {
  let data = ''
  req.on('data', (d) => (data += d))
  req.on('end', () => {
    if (!req.url.endsWith('/responses')) {
      res.writeHead(404).end()
      return
    }
    const body = JSON.parse(data)
    assert.equal(body.reasoning?.effort, 'high')
    if (isCheck) {
      assert.ok(body.text?.format?.schema?.properties?.findings)
      assert.ok(data.includes('不得使用神秘常量'))
      assert.ok(data.includes('😀中文'))
      assert.ok(!data.includes('import { answer }'))
    } else if (isAsk) {
      assert.ok(data.includes('😀中文'))
      if (calls) assert.ok(data.includes('首轮解释'))
    } else {
      assert.ok(body.text?.format?.schema?.properties?.taskId)
      assert.ok(data.includes(task.id))
      if (session && calls === 2) assert.ok(data.includes('Change the exported answer to 43'))
    }
    const id = 'resp_' + ++calls
    const patch =
      '*** Begin Patch\n*** Update File: src/中文.ts\n@@\n-export const answer = 42\n+export const answer = 43\n*** End Patch'
    const update = body.tools.some((t) => t.name === 'apply_patch' && t.type === 'function')
      ? { name: 'apply_patch', arguments: JSON.stringify({ input: patch }) }
      : {
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: "printf 'export const text = \"😀中文\"\\r\\nexport const answer = 43\\r\\n' > 'src/中文.ts'",
          }),
        }
    const item =
      !isCheck && !isAsk && calls === 1
        ? { id: 'fc_one', type: 'function_call', call_id: 'call_1', ...update, status: 'completed' }
        : {
            type: 'message',
            role: 'assistant',
            id: 'msg_1',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: isCheck
                  ? JSON.stringify({ findings: [finding] })
                  : isAsk
                    ? calls === 1
                      ? '首轮解释'
                      : '追问回答'
                    : JSON.stringify(report),
                annotations: [],
              },
            ],
          }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    let sequence_number = 0
    const send = (type, payload) =>
      res.write(
        'event: ' +
          type +
          '\ndata: ' +
          JSON.stringify({ type, sequence_number: sequence_number++, ...payload }) +
          '\n\n',
      )
    send('response.created', { response: { id, status: 'in_progress', output: [] } })
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response: { id, status: 'completed', output: [item] } })
    res.end()
  })
})
server.listen(0, '127.0.0.1', () => {
  const home = path.join(f.dir, 'codex-home')
  fs.mkdirSync(home, { mode: 0o700 })
  fs.writeFileSync(
    path.join(home, 'config.toml'),
    `model = "gpt-5.4"
model_provider = "reviewhub_fixture"
[model_providers.reviewhub_fixture]
name = "Offline fixture"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
[analytics]
enabled = false
`,
  )
  const codex = process.env.REVIEWHUB_CODEX || 'codex'
  const env = {
    HOME: f.dir,
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    REVIEWHUB_HOME: f.home,
    REVIEWHUB_CODEX: codex,
    CODEX_HOME: home,
    NODE_NO_WARNINGS: '1',
  }
  console.log(execFileSync(codex, ['--version'], { env, encoding: 'utf8' }).trim())
  const args = [f.cli, 'tasks', 'run', task.id]
  if (isCheck) {
    const outfile = path.join(f.dir, 'inspection.cjs')
    require('esbuild').buildSync({
      entryPoints: ['src/inspection.ts'],
      platform: 'node',
      bundle: true,
      outfile,
    })
    const plan = f.rpc('ai.plan', r.id)
    args.splice(
      0,
      args.length,
      '-e',
      `
      const {inspect,batches}=require(process.argv[1])
      inspect(process.env.REVIEWHUB_CODEX,process.argv[2],'R1 不得使用神秘常量',
        batches(JSON.parse(process.argv[3])),AbortSignal.timeout(20000),()=>{},{provider:'codex',model:'gpt-5.4',effort:'high'})
        .then(f=>console.log(JSON.stringify(f))).catch(e=>{console.error(e);process.exitCode=1})
    `,
      outfile,
      path.resolve('schemas/precheck.v1.json'),
      JSON.stringify(plan.files),
    )
  }
  if (isAsk) {
    const outfile = path.join(f.dir, 'ask.cjs')
    require('esbuild').buildSync({ entryPoints: ['src/ask.ts'], platform: 'node', bundle: true, outfile })
    args.splice(
      0,
      args.length,
      '-e',
      `
      const {ask,prompt}=require(process.argv[1])
      const source={path:'src/中文.ts',line:1,end:1,text:'😀中文'}
      const turns=[]
      async function probe(){
        for(const question of ['解释一下','还有呢？']){
          const answer=await ask(process.env.REVIEWHUB_CODEX,process.cwd(),prompt(source,question,turns),AbortSignal.timeout(15000),()=>{},undefined,{provider:'codex',model:'gpt-5.4',effort:'high'})
          turns.push({source,question,answer})
        }
        console.log(JSON.stringify(turns.map(t=>t.answer)))
      }
      probe().catch(e=>{console.error(e);process.exitCode=1})
    `,
      outfile,
    )
  }
  if (session) {
    const { createInterface } = require('node:readline')
    const child = spawn(process.execPath, [f.cli, 'repair-worker', '--repo', f.repo], {
      cwd: f.repo,
      env,
      stdio: ['pipe', 'pipe', 'inherit'],
      timeout: 60000,
    })
    let turns = 0
    const submit = () => child.stdin.write(JSON.stringify({ id: task.id }) + '\n')
    createInterface({ input: child.stdout }).on('line', (line) => {
      const msg = JSON.parse(line)
      console.log(msg.activity ?? msg.message ?? msg.error ?? msg.result?.state)
      if (msg.message !== undefined) return
      assert.ok(msg.result?.events.some((e) => e.type === 'session ' + (turns ? 'continued' : 'new')))
      assert.equal(msg.result.state, turns ? 'needs_attention' : 'succeeded')
      if (++turns === 2) {
        child.stdin.end()
        return
      }
      f.comment(r, 'Review current code without editing')
      task = f.rpc('enqueue', r.id, {
        mode: 'codex',
        ai: { provider: 'codex', model: 'gpt-5.4', effort: 'high' },
      })
      report = f.report(task)
      report.changedPaths = []
      Object.assign(report.comments[0], { edits: [], testIndices: [] })
      submit()
    })
    child.on('close', (code) => {
      server.close()
      f.cleanup()
      assert.equal(code, 0)
      assert.equal(turns, 2)
      console.log('Codex app-server · two turns, same ephemeral thread passed')
    })
    submit()
    return
  }
  const runner = spawn(process.execPath, args, {
    cwd: f.repo,
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 45000,
  })
  let out = ''
  runner.stdout.on('data', (d) => (out += d))
  runner.on('close', (code) => {
    server.close()
    try {
      assert.equal(code, 0)
      const result = JSON.parse(out)
      if (isCheck) {
        assert.deepEqual(result, [finding])
        const { token } = f.rpc('ai.plan', r.id)
        assert.equal(
          f.rpc('ai.import', r.id, { report: { token, document: 'CR.md', findings: result } }).added,
          1,
        )
        assert.equal(f.git('status', '--porcelain'), '')
        console.log('Codex · scoped read-only inspection and structured annotation passed')
        return
      }
      if (isAsk) {
        assert.deepEqual(result, ['首轮解释', '追问回答'])
        assert.equal(f.git('status', '--porcelain'), '')
        console.log('Ask AI · 2 turns, contextual follow-up, worktree unchanged')
        return
      }
      console.log({ calls, state: result.state, warnings: result.warnings, events: result.events })
      assert.equal(result.state, 'succeeded')
      assert.equal(f.rpc('comment.get', comment.id).status, 'ready_for_review')
      assert.match(fs.readFileSync(path.join(f.repo, 'src/中文.ts'), 'utf8'), /😀中文[^]*answer = 43/)
    } finally {
      f.cleanup()
    }
  })
})
