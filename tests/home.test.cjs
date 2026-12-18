const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const fixture = require('./fixture.cjs')

test('Home shows saved project settings, updates them, and a linked skill never launches inspection on create', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { repositoryId } = f.rpc('identity', null, { repo: f.repo })
  const saved = new Map([
    ['reviewhub.ai.' + repositoryId, { provider: 'codex', model: 'sample-model', effort: 'high' }],
    ['reviewhub.standard.' + repositoryId, { skills: 'cpp-standard' }],
  ])
  const messages = [],
    commands = new Map(),
    subscriptions = []
  const noop = () => {}
  const events = new Proxy({}, { get: () => noop })
  class Uri {
    constructor(file) {
      this.fsPath = this.path = file
      this.scheme = 'file'
    }
    static file(p) {
      return new Uri(p)
    }
    static parse(s) {
      return new Uri(s)
    }
    static joinPath() {
      return new Uri('icon')
    }
    toString() {
      return this.path
    }
    with({ path }) {
      return new Uri(path)
    }
  }
  let tree
  const folder = { uri: new Uri(f.repo), name: 'example' }
  const api = {
    Uri,
    EventEmitter: class {
      fire() {}
    },
    ThemeColor: class {},
    OverviewRulerLane: {},
    StatusBarAlignment: {},
    env: {},
    comments: { createCommentController: () => ({}) },
    commands: {
      registerCommand: (name, fn) => {
        commands.set(name, fn)
      },
      executeCommand: async () => {},
    },
    workspace: Object.assign(Object.create(events), {
      workspaceFolders: [folder],
      isTrusted: true,
      textDocuments: [],
      getConfiguration: () => ({
        get: (k, d) => (k === 'node' ? process.execPath : k === 'dataDir' ? f.home : d),
      }),
      createFileSystemWatcher: () => events,
    }),
    window: Object.assign(Object.create(events), {
      activeTextEditor: undefined,
      visibleTextEditors: [],
      registerWebviewViewProvider: () => ({ dispose: noop }),
      createOutputChannel: () => events,
      createStatusBarItem: () => Object.create(events),
      createTreeView: (id, options) => {
        if (id === 'reviewhub.session') tree = options.treeDataProvider
        return { visible: true, onDidChangeVisibility: noop }
      },
      showInputBox: async () => 'test',
      showInformationMessage: (msg) => {
        messages.push(msg)
      },
      showErrorMessage: (msg) => {
        messages.push(msg)
      },
    }),
  }
  const mock = path.join(f.dir, 'node_modules', 'vscode')
  fs.mkdirSync(mock, { recursive: true })
  fs.writeFileSync(path.join(mock, 'index.js'), 'module.exports={}')
  Object.assign(require(mock), api)
  const bundled = path.join(f.dir, 'extension.js')
  fs.copyFileSync(path.resolve('dist/extension.js'), bundled)
  t.after(() => {
    for (const d of subscriptions.reverse()) d?.dispose?.()
  })
  require(bundled).activate({
    extension: { packageJSON: require('../package.json') },
    subscriptions,
    globalState: saved,
    workspaceState: { get: noop, update: noop },
    asAbsolutePath: (p) => path.resolve(p),
  })
  const label = (key) => tree.getChildren().find((x) => x.action === key)?.label
  await commands.get('reviewhub.refresh')()
  assert.match(label('configureAI'), /sample-model.*思考强度 高/)
  assert.equal(label('standard'), 'Skill · cpp-standard')
  saved.set('reviewhub.standard.' + repositoryId, 'docs/style.md')
  await commands.get('reviewhub.refresh')()
  assert.equal(label('standard'), '审查规范 · style.md')
  saved.set('reviewhub.standard.' + repositoryId, { skills: 'cpp-standard' })
  f.write('main.ts', 'local change')
  await commands.get('reviewhub.working')()
  assert.deepEqual(messages, [])
  assert.equal(label('standard'), 'Skill · cpp-standard')
  assert.equal(label('new'), undefined)
  assert.equal(f.rpc('list', null, { repo: f.repo }).length, 1)
})
