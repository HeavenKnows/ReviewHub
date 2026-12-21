const path = require('node:path')
const { readFileSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const assert = require('node:assert/strict')
const fixture = require('../tests/fixture.cjs')()
const { env, dir, repo } = fixture
try {
  if (process.platform === 'linux') {
    for (const asset of [
      'media/reviewDiff.js',
      'media/reviewDiff.css',
      'dist/extension.js',
      'dist/diffSyntax.js',
      'dist/highlight-LICENSE.txt',
    ]) {
      const packaged = execFileSync('unzip', ['-p', 'reviewhub.vsix', 'extension/' + asset], {
        maxBuffer: 8 * 1024 * 1024,
      })
      assert.ok(packaged.equals(readFileSync(asset)), 'VSIX asset mismatch: ' + asset)
    }
    console.log('VSIX contains the tested Diff scripts and styles')
  }
  const archive = path.resolve('reviewhub-server-' + require('../package.json').version + '.tgz')
  // Let Node handle Unicode paths instead of passing them to Windows tar.
  execFileSync('tar', ['-xzf', '-'], { cwd: dir, input: readFileSync(archive) })
  const cli = path.join(dir, 'package/dist/cli.js')
  function request(msg) {
    return JSON.parse(
      execFileSync(process.execPath, [cli, 'serve', '--repo', repo], {
        cwd: dir,
        env,
        input: JSON.stringify({ schemaVersion: 1, ...msg }) + '\n',
        encoding: 'utf8',
      }),
    ).result
  }
  const review = request({
    op: 'create',
    title: 'Standalone',
    scopes: [{ kind: 'directory', path: 'src' }],
  })
  assert.equal(request({ op: 'list' })[0].id, review.id)
  assert.match(request({ op: 'compare', id: review.id, path: 'src/中文.ts' }).after, /😀中文/)
  console.log('Standalone service · create → restart → list → compare passed')
} finally {
  fixture.cleanup()
}
