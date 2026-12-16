const test = require('node:test'),
  assert = require('node:assert/strict')
const fs = require('node:fs'),
  path = require('node:path')
const fixture = require('./fixture.cjs')
function loadAsk(f) {
  const outfile = path.join(f.dir, 'ask.cjs')
  require('esbuild').buildSync({ entryPoints: ['src/ask.ts'], platform: 'node', bundle: true, outfile })
  return require(outfile)
}
test('Jump targets are commentable outside scope, dependencies and ignored files are excluded', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  fs.mkdirSync(path.join(f.repo, 'node_modules'))
  f.write('node_modules/library.ts', 'export const thirdParty=1')
  f.write('ignored', 'ignored')
  const r = f.create([{ kind: 'directory', path: 'src' }])
  const state = f.rpc('state', r.id, { includeSources: true })
  assert.ok(state.sources.includes('main.ts'))
  assert.ok(!state.review.files.some((x) => x.path === 'main.ts'))
  assert.ok(!state.sources.includes('node_modules/library.ts'))
  assert.ok(!state.sources.includes('ignored'))
})
test(
  'Ask AI bounds history, passes user text via stdin and uses a read-only sandbox',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = fixture()
    t.after(f.cleanup)
    const { prompt, ask } = loadAsk(f)
    const source = { path: 'src/中文.ts', line: 1, end: 1, text: '😀中文' }
    const history = Array.from({ length: 8 }, (_, i) => ({
      source,
      question: 'previous ' + i,
      answer: 'answer ' + i,
    }))
    const input = prompt(source, '继续解释 $(echo hello)', history)
    const payload = JSON.parse(input.split('\n').at(-1))
    assert.equal(payload.history.length, 6)
    assert.equal(payload.history[0].question, 'previous 2')
    assert.equal(payload.source.text, '😀中文')
    const bin = path.join(f.dir, 'codex')
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
const assert=require('node:assert/strict')
assert.deepEqual(process.argv.slice(2),['exec','--ephemeral','--sandbox','read-only','--json','-'])
assert.ok(require('fs').readFileSync(0,'utf8').includes('继续解释 $(echo hello)'))
console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',text:'not an answer'}}))
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'回答 😀'}}))
`,
      { mode: 0o700 },
    )
    const signal = new AbortController()
    const answer = await ask(bin, f.repo, input, signal.signal, () => {})
    assert.equal(answer, '回答 😀')
    fs.writeFileSync(bin, '#!/usr/bin/env node\nsetInterval(()=>{},1000)')
    const call = ask(bin, f.repo, input, signal.signal, () => {})
    setTimeout(() => signal.abort(), 100)
    await assert.rejects(call, { name: 'AbortError' })
    assert.equal(f.git('status', '--porcelain'), '')
  },
)
