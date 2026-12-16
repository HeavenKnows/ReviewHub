const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  { execFileSync } = require('node:child_process')
module.exports = function fixture(unborn = false) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ReviewHub 测试 ')))
  const repo = path.join(dir, 'sample project'),
    home = path.join(dir, 'data')
  fs.mkdirSync(repo)
  // Git for Windows rejects the device path returned by os.devNull.
  const gitConfig = path.join(dir, 'empty.gitconfig')
  fs.writeFileSync(gitConfig, '')
  const env = {
    ...process.env,
    REVIEWHUB_HOME: home,
    NODE_NO_WARNINGS: '1',
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], {
      cwd: repo,
      env,
      encoding: 'utf8',
    }).trim()
  const write = (p, s) => fs.writeFileSync(path.join(repo, p), s)
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  fs.mkdirSync(path.join(repo, 'src'))
  write('src/中文.ts', 'export const text = "😀中文"\r\nexport const answer = 42\r\n')
  write('main.ts', 'import { answer } from "./src/中文"\nconsole.log(answer)\n')
  write('tsconfig.json', '{"include":["**/*.ts"]}')
  write('.gitignore', 'ignored\n')
  if (!unborn) {
    git('add', '.')
    git('commit', '-qm', 'base')
  }
  const cli = path.resolve(__dirname, '../dist/cli.js')
  function call(...args) {
    return execFileSync(process.execPath, [cli, ...args], {
      env,
      encoding: 'utf8',
      stdio: 'pipe',
      cwd: repo,
    })
  }
  function rpc(op, id, opts = {}) {
    return JSON.parse(
      execFileSync(process.execPath, [cli, 'rpc'], {
        env,
        cwd: repo,
        input: JSON.stringify({ op, id, ...opts }),
        encoding: 'utf8',
        stdio: 'pipe',
      }),
    )
  }
  function create(scopes = [{ kind: 'directory', path: 'src' }, { kind: 'working' }]) {
    return rpc('create', null, { repo, scopes })
  }
  function comment(r, body = '中文评论') {
    return JSON.parse(
      call(
        'comments',
        'add',
        '--review',
        r.id,
        '--path',
        'src/中文.ts',
        '--range',
        '0,21,0,25',
        '--body',
        body,
      ),
    )
  }
  function report(t, outcome = 'fixed') {
    return {
      schemaVersion: 1,
      taskId: t.id,
      attempt: 1,
      changedPaths: ['src/中文.ts'],
      tests: [],
      comments: t.payload.comments.map((c) => ({
        commentId: c.id,
        revision: c.revision,
        outcome,
        report: 'done',
      })),
    }
  }
  return {
    repo,
    dir,
    home,
    git,
    env,
    write,
    rpc,
    cli,
    call,
    create,
    comment,
    report,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  }
}
