const path = require('node:path'),
  fs = require('node:fs'),
  { execFileSync } = require('node:child_process')
const manifest = require('../package.json')
const stage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'reviewhub-package-'))
const dir = path.join(stage, 'pack')
fs.mkdirSync(dir)
try {
  const { version, bin, description } = manifest
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'reviewhub-server',
        version,
        description,
        bin,
        engines: { node: manifest.engines.node },
        private: true,
      },
      null,
      2,
    ),
  )
  for (const name of ['dist/cli.js', 'schemas', 'docs', 'README.md']) {
    const target = path.join(dir, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.cpSync(name, target, { recursive: true })
  }
  execFileSync(
    process.execPath,
    [process.env.npm_execpath, 'pack', '--ignore-scripts', '--pack-destination', process.cwd()],
    { cwd: dir, stdio: 'inherit', env: { ...process.env, npm_config_cache: path.join(stage, 'cache') } },
  )
} finally {
  fs.rmSync(stage, { recursive: true, force: true })
}
