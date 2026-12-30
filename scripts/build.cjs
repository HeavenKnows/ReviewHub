const esbuild = require('esbuild'),
  fs = require('node:fs')
fs.mkdirSync('dist', { recursive: true })
esbuild.buildSync({
  entryPoints: ['src/markdown.js'],
  outfile: 'dist/markdown.js',
  platform: 'browser',
  bundle: true,
  globalName: 'reviewMarkdown',
  minify: true,
  target: 'es2022',
})
fs.copyFileSync('node_modules/markdown-it/LICENSE', 'dist/markdown-it-LICENSE.txt')
esbuild.buildSync({
  entryPoints: ['src/diffSyntax.js'],
  outfile: 'dist/diffSyntax.js',
  platform: 'browser',
  bundle: true,
  globalName: 'reviewSyntax',
  minify: true,
  target: 'es2022',
})
fs.copyFileSync('node_modules/highlight.js/LICENSE', 'dist/highlight-LICENSE.txt')
for (const name of ['cli', 'extension', 'model']) {
  if (!fs.existsSync('src/' + name + '.ts')) continue
  esbuild.buildSync({
    entryPoints: ['src/' + name + '.ts'],
    platform: 'node',
    target: 'node20',
    bundle: true,
    external: ['vscode'],
    outfile: 'dist/' + name + '.js',
    banner: name === 'cli' ? { js: '#!/usr/bin/env node' } : {},
  })
}
fs.chmodSync('dist/cli.js', 0o755)
const model = require('../dist/model.js')
for (const name of ['task', 'report', 'managed', 'precheck', 'inspection']) {
  const schema = require('zod').toJSONSchema(name === 'precheck' ? model.aiReport : model[name + 'Schema'])
  fs.writeFileSync('schemas/' + name + '.v1.json', JSON.stringify(schema, null, 2) + '\n')
}
fs.unlinkSync('dist/model.js')
