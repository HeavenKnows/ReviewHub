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
  let tree, receive
  const session = { visible: true, onDidChangeVisibility: noop, selection: [], reveal: async () => {} }
  const reveals = [],
    eventsFromHost = []
  const folder = { uri: new Uri(f.repo), name: 'example' }
  const api = {
    Uri,
    TabInputText: class {},
    TabInputWebview: class {},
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
      tabGroups: { all: [{ viewColumn: 1 }] },
      createWebviewPanel: (type) => {
        assert.equal(type, 'reviewhub.diff')
        return {
          active: true,
          viewColumn: 1,
          reveal: noop,
          dispose: noop,
          onDidChangeViewState: noop,
          onDidDispose: noop,
          webview: {
            asWebviewUri: (x) => x,
            onDidReceiveMessage: (fn) => {
              receive = fn
            },
            postMessage: (m) => eventsFromHost.push(m),
          },
        }
      },
      createTreeView: (id, options) => {
        if (id === 'reviewhub.session') tree = options.treeDataProvider
        if (id === 'reviewhub.session') return session
        return {
          visible: true,
          selection: [],
          onDidChangeVisibility: noop,
          reveal: async (entry) =>
            reveals.push([entry.path, options.treeDataProvider.getParent(entry)?.path]),
        }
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
  f.write('src/中文.ts', 'second change')
  await commands.get('reviewhub.working')()
  assert.deepEqual(messages, [])
  assert.equal(label('standard'), 'Skill · cpp-standard')
  assert.equal(label('new'), undefined)
  const [r] = f.rpc('list', null, { repo: f.repo })
  const files = () => tree.getChildren().find((g) => g.icon === 'files').children
  session.selection = files()
  await commands.get('reviewhub.reviewed')(files()[0])
  assert.ok(files().every((f) => f.viewKind === 'reviewedFile'))
  await commands.get('reviewhub.unreviewed')(files()[0], files())
  assert.ok(files().every((f) => f.viewKind === 'file'))
  session.selection = []
  await commands.get('reviewhub.diff')(files()[0])
  assert.deepEqual(messages, [])
  // The webview must initiate the exchange without knowing a page ID.
  assert.equal(eventsFromHost.length, 0)
  const sent = []
  const element = () => ({ firstElementChild: {} })
  require('node:vm').runInNewContext(fs.readFileSync('media/reviewDiff.js', 'utf8'), {
    acquireVsCodeApi: () => ({ postMessage: (message) => sent.push(message) }),
    document: { querySelector: element, getElementById: element },
    window: { addEventListener: noop },
    setTimeout: noop,
    clearTimeout: noop,
  })
  assert.deepEqual(structuredClone(sent), [{ type: 'ready' }])
  await receive(sent[0])
  const first = eventsFromHost.at(-1)
  assert.equal(first.file, 'main.ts')
  assert.equal(first.after, 'local change')
  await receive({ type: 'file', id: first.id, direction: 1 })
  const second = eventsFromHost.at(-1)
  assert.equal(second.file, 'src/中文.ts')
  assert.deepEqual(reveals.at(-1), ['src/中文.ts', 'src'])
  await receive({ type: 'comment', id: second.id, first: 0, last: 1, side: 'before', body: 'base comment' })
  assert.equal(f.rpc('comments', r.id)[0].anchors[0].status, 'historical')
  assert.equal(eventsFromHost.at(-1).type, 'done')
  assert.deepEqual(messages, [])
})
