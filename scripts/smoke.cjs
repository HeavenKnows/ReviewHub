const fs = require('node:fs'),
  path = require('node:path'),
  { execFileSync } = require('node:child_process')
const fixture = require('../tests/fixture.cjs')
const f = fixture()
const { env, repo, dir } = f
const binary = process.argv[2] || 'code'
const extension = path.join(dir, 'probe')
fs.mkdirSync(extension)
fs.writeFileSync(
  path.join(extension, 'package.json'),
  JSON.stringify({
    publisher: 'local',
    name: 'reviewhub-probe',
    version: '1.0.0',
    engines: { vscode: '^1.96.0' },
    main: './index.js',
  }),
)
fs.writeFileSync(path.join(extension, 'index.js'), 'exports.activate=()=>{}')
const modelProbe = path.join(dir, 'fixture-codex')
if (process.platform !== 'win32') {
  env.RH_MODEL_RESULT = path.join(dir, 'models.json')
  fs.writeFileSync(
    modelProbe,
    `#!/usr/bin/env node
  const send=msg=>console.log(JSON.stringify(msg))
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const q=JSON.parse(line)
    if(q.method==='initialize')send({id:q.id,result:{}})
    if(q.method==='model/list'){
      require('node:fs').writeFileSync(process.env.RH_MODEL_RESULT,'ok')
      send({id:q.id,result:{data:[{model:'fixture-model',displayName:'Fixture Model',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}]}]}})
    }
  })
  `,
    { mode: 0o700 },
  )
}
const data = path.join(dir, 'profile')
fs.mkdirSync(path.join(data, 'User'), { recursive: true })
fs.writeFileSync(
  path.join(data, 'User/settings.json'),
  JSON.stringify({
    'reviewhub.node': process.execPath,
    'reviewhub.codex': modelProbe,
    'reviewhub.dataDir': f.home,
    'telemetry.telemetryLevel': 'off',
    'extensions.autoUpdate': false,
    'update.mode': 'none',
    'git.autoRepositoryDetection': false,
    'workbench.startupEditor': 'none',
  }),
)
const base = ['--user-data-dir', data, '--extensions-dir', path.join(dir, 'extensions')]
fs.appendFileSync(path.join(repo, 'src/中文.ts'), '// pending change\r\n')
const r = f.create([{ kind: 'directory', path: 'src' }]),
  c = f.comment(r)
const extra = f.rpc('add', r.id, {
  path: 'src/中文.ts',
  hash: c.anchors[0].contentHash,
  body: '验收下一条',
  range: { startLine: 1, startColumn: 0, endLine: 1, endColumn: 24 },
})
env.RH_TEST_EXTRA = extra.id
f.rpc('comment.reply', c.id, { body: '回复', human: true })
const task = f.rpc('enqueue', r.id)
f.rpc('task.claim', task.id, { agent: 'fixture' })
fs.appendFileSync(path.join(repo, 'src/中文.ts'), '// fixture repair\r\n')
const result = f.report(task)
for (const item of result.comments) item.edits = [{ path: 'src/中文.ts', side: 'after', line: 4 }]
f.rpc('task.report', task.id, { result })
env.RH_TEST_TASK = task.id
env.RH_TEST_RESULT = path.join(dir, 'result.json')
env.RH_TEST_COMMENT = c.id
env.RH_TEST_REVIEW = r.id
console.log('Isolated fixture', dir)
const options = { env, stdio: 'inherit', timeout: 90000 }
execFileSync(binary, [...base, '--install-extension', path.resolve('reviewhub.vsix')], options)
execFileSync(
  binary,
  [
    ...base,
    '--new-window',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-workspace-trust',
    '--extensionDevelopmentPath=' + extension,
    '--extensionTestsPath=' + path.resolve('tests/host.cjs'),
    repo,
  ],
  options,
)
for (let n = 0; n < 75 && !fs.existsSync(env.RH_TEST_RESULT); n++)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400)
if (!fs.existsSync(env.RH_TEST_RESULT)) {
  for (const name of fs.readdirSync(path.join(data, 'logs'))) {
    const log = path.join(data, 'logs', name, 'window1', 'renderer.log')
    if (fs.existsSync(log))
      console.log(
        fs
          .readFileSync(log, 'utf8')
          .split('\n')
          .filter((line) => line.includes('[error]'))
          .slice(-5),
      )
  }
  throw Error('No smoke test result')
}
console.log(fs.readFileSync(env.RH_TEST_RESULT, 'utf8'))
const state = f.rpc('state', r.id)
if (!state.review.files.find((f) => f.path === 'src/中文.ts' && f.progress === 'reviewed'))
  throw Error('Mark reviewed failed')
console.log('Reviewed state persisted')
if (state.review.comments.find((x) => x.id === extra.id)?.status !== 'resolved')
  throw Error('Acceptance was not persisted')
console.log('Linked diff and resolve-next passed')
if (state.review.comments.length !== 3 || state.tasks.length !== 1)
  throw Error('Question created a comment or repair task')
const edited = state.review.comments.find((x) => x.id === c.id)
if (!edited.body.includes('补充') || !edited.replies.some((x) => x.body === '行内回复'))
  throw Error('Inline edit or reply failed ' + JSON.stringify(edited))
console.log('Reopened inline reply and edit persisted')
if (
  state.review.files.some((f) => f.path === '.gitignore') ||
  !state.review.files.some((f) => f.path === 'tsconfig.json')
)
  throw Error('Browsing and explicit add were not independent')
console.log('Repository view, quick open and explicit scope addition passed')
const jump = state.review.comments.find((c) => c.body === '跳转评论')
if (!jump || jump.anchors[0].path !== 'main.ts' || !state.review.files.some((x) => x.path === 'main.ts'))
  throw Error('Jump comment or scope expansion missing')
if (jump.anchors[0].range.startLine !== 0 || jump.anchors[0].range.endLine !== 1)
  throw Error('Shortcut selection did not persist both lines')
console.log('Native comment on jump target and scope expansion passed')
const latest = f.rpc('list', null, { repo })[0]
const moduleReview = f.rpc('state', latest.id).review
require('node:assert/strict').deepEqual(moduleReview.scopes, [
  { kind: 'directory', path: 'src' },
  { kind: 'file', path: 'main.ts' },
])
console.log('Mixed module picker persisted a directory and a separate file')
f.cleanup()
