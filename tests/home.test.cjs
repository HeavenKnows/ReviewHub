const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const fixture = require('./fixture.cjs')
const noop = () => {}

function activate(t, setup = () => {}) {
  const f = fixture()
  t.after(f.cleanup)
  const { repositoryId } = f.rpc('identity', null, { repo: f.repo })
  const saved = new Map([
    ['reviewhub.ai.' + repositoryId, { provider: 'codex', model: 'sample-model', effort: 'high' }],
    ['reviewhub.standard.' + repositoryId, { skills: 'cpp-standard' }],
  ])
  const workspaceState = new Map()
  for (const map of [saved, workspaceState]) map.update = async (k, v) => map.set(k, v)
  const messages = [],
    commands = new Map(),
    subscriptions = []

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
    static joinPath(base, ...parts) {
      return new Uri(path.join(base?.fsPath || process.cwd(), ...parts))
    }
    toString() {
      return this.path
    }
    with({ path }) {
      return Object.assign(new Uri(path), { scheme: this.scheme, authority: this.authority })
    }
  }
  let tree, receive, resume, receiveChat
  const session = { visible: true, onDidChangeVisibility: noop, selection: [], reveal: async () => {} }
  const reveals = [],
    eventsFromHost = [],
    chatEvents = []
  const folder = { uri: new Uri(f.repo), name: 'example' }
  const threads = []
  const api = {
    Uri,
    Position: class {
      constructor(line, character) {
        this.line = line
        this.character = character
      }
    },
    ViewColumn: { Beside: -2 },
    TabInputText: class {},
    TabInputWebview: class {},
    EventEmitter: class {
      fire() {}
    },
    ThemeColor: class {},
    RelativePattern: class {
      constructor(baseUri, pattern) {
        this.baseUri = baseUri
        this.pattern = pattern
      }
    },
    OverviewRulerLane: {},
    StatusBarAlignment: {},
    ProgressLocation: { Window: 1 },
    env: {},
    Range: class {
      constructor(...points) {
        this.points = points
        this.start = points[0]
        this.end = points[1]
      }
      isEqual(other) {
        return this.points.every((x, i) => x === other.points[i])
      }
    },
    CommentThreadState: {},
    CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
    CommentMode: { Preview: 0, Editing: 1 },
    MarkdownString: class {
      appendText(text) {
        this.value = text
        return this
      }
    },
    comments: {
      createCommentController: () => ({
        createCommentThread(uri, range, comments) {
          const thread = { uri, range, comments, dispose: noop }
          threads.push(thread)
          return thread
        },
      }),
    },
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
      tabGroups: { all: [{ viewColumn: 1, tabs: [] }] },
      createWebviewPanel: (type) => {
        if (type === 'reviewhub.fixes')
          return {
            webview: {
              asWebviewUri: (x) => x,
              postMessage: (m) => chatEvents.push(m),
              onDidReceiveMessage(fn) {
                receiveChat = fn
                return { dispose: noop }
              },
            },
            onDidDispose: noop,
            dispose: noop,
            reveal: noop,
          }
        assert.equal(type, 'reviewhub.diff')
        return {
          active: true,
          viewColumn: 1,
          reveal: noop,
          dispose: noop,
          onDidChangeViewState: (fn) => {
            resume = fn
          },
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
  setup({ f, api, folder, saved, workspaceState })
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
    workspaceState,
    asAbsolutePath: (p) => path.resolve(p),
  })
  return {
    f,
    api,
    commands,
    tree,
    threads,
    session,
    workspaceState,
    saved,
    repositoryId,
    messages,
    reveals,
    eventsFromHost,
    chatEvents,
    receive: (message) => receive(message),
    receiveChat: (message) => receiveChat(message),
    resume: () => resume(),
  }
}

test('Home shows saved project settings, updates them, and a linked skill never launches inspection on create', async (t) => {
  const { f, commands, tree, session, saved, repositoryId, messages, reveals, eventsFromHost, receive } =
    activate(t)
  const rowFor = (key) => tree.getChildren().find((x) => x.action === key)
  const label = (key) => rowFor(key)?.detail
  await commands.get('reviewhub.refresh')()
  assert.equal(rowFor('configureBuild'), undefined)
  assert.equal(commands.has('reviewhub.configureBuild'), false)
  assert.equal(rowFor('configureAI').label, '修复模型')
  assert.equal(rowFor('configureQuestionAI').label, '问答模型')
  assert.match(label('configureQuestionAI'), /跟随修复.*sample-model/)
  saved.set('reviewhub.questionAI.' + repositoryId, { provider: 'codebuddy', model: 'fast-model' })
  await commands.get('reviewhub.refresh')()
  assert.match(label('configureQuestionAI'), /CodeBuddy CLI.*fast-model/)
  assert.match(label('configureAI'), /sample-model.*思考强度 高/)
  assert.equal(label('standard'), 'Skill · cpp-standard')
  saved.set('reviewhub.standard.' + repositoryId, 'docs/style.md')
  await commands.get('reviewhub.refresh')()
  assert.equal(label('standard'), 'style.md')
  saved.set('reviewhub.standard.' + repositoryId, { skills: 'cpp-standard' })
  f.write('main.ts', 'local change')
  f.write('src/中文.ts', 'second change')
  await commands.get('reviewhub.working')()
  assert.deepEqual(messages, [])
  assert.equal(label('standard'), 'Skill · cpp-standard')
  assert.equal(rowFor('new'), undefined)
  assert.equal(rowFor('configureAI'), undefined)
  assert.equal(rowFor('configureQuestionAI'), undefined)
  assert.match(label('questionHistory'), /CodeBuddy CLI.*fast-model/)
  assert.match(label('chat'), /sample-model.*思考强度 高/)
  const menus = require('../package.json').contributes.menus['view/item/context']
  assert.ok(!menus.some((m) => m.command === 'reviewhub.diff'))
  for (const [row, action] of [
    ['chat', 'configureAI'],
    ['questionHistory', 'configureQuestionAI'],
  ]) {
    assert.ok(
      menus.some(
        (m) =>
          m.command === 'reviewhub.' + action &&
          m.group.startsWith('inline') &&
          m.when.endsWith('viewItem == ' + rowFor(row).kind),
      ),
    )
  }
  const [r] = f.rpc('list', null, { repo: f.repo })
  assert.equal(saved.get('reviewhub.lastReview.' + r.worktreeId), r.id)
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
  await receive({
    type: 'comment',
    id: second.id,
    first: 0,
    side: 'after',
    last: 0,
    body: 'target comment',
  })
  assert.equal(f.rpc('comments', r.id)[0].anchors[0].status, 'exact')
  assert.equal(eventsFromHost.at(-1).type, 'done', eventsFromHost.at(-1).message)
  assert.deepEqual(messages, [])
})

test('Diff comments preserve tree rows until a concurrent change requires a full reload', async (t) => {
  const { f, commands, tree, threads, eventsFromHost, receive, messages } = activate(t)
  f.write('main.ts', 'hello\r\n\r\n😀\r\n')
  await commands.get('reviewhub.working')()
  const [r] = f.rpc('list', null, { repo: f.repo })
  const file = () => tree.getChildren().find((g) => g.icon === 'files').children[0]
  const comments = () => tree.getChildren().find((g) => g.viewKind === 'commentsGroup')
  const row = file()
  const group = comments()
  assert.equal(tree.getParent(row).icon, 'files')
  await commands.get('reviewhub.diff')(row)
  await receive({ type: 'ready' })
  const { id } = eventsFromHost.at(-1)
  const add = { type: 'comment', id, side: 'after', first: 1, last: 1, body: ' blank ' }
  await receive({ ...add, id: 'old-page' })
  assert.equal(eventsFromHost.length, 1)
  for (const [args, error] of [
    [{ last: 99 }, '代码范围无效。'],
    [{ type: 'definition', column: 1 }, '列号无效。'],
    [{ body: ' ' }, '请先输入内容。'],
    [{ side: 'before', fix: true }, '请在目标侧圈选或跳转。'],
    [{ type: 'reply', commentId: 'missing' }, '讨论位置已变化。'],
  ]) {
    await receive({ ...add, ...args })
    assert.equal(eventsFromHost.at(-1).message, error)
  }
  assert.equal(f.rpc('comments', r.id).length, 0)
  await receive(add)
  assert.equal(eventsFromHost.at(-1).type, 'done', eventsFromHost.at(-1).message)
  const [c] = f.rpc('comments', r.id)
  assert.equal(c.anchors[0].selectedText, '\n')
  assert.equal(file(), row)
  assert.match(row.detail, /1 条评论$/)
  assert.equal(comments(), group)
  const [child] = group.children
  assert.equal(child.label, 'blank')
  assert.equal(tree.getParent(child), group)
  await receive({ ...add, type: 'reply', commentId: c.id, body: 'reply' })
  assert.equal(group.children[0], child)
  assert.equal(eventsFromHost.at(-2).comments[0].replies[0].body, 'reply')
  const [thread] = threads
  thread.collapsibleState = 1
  const sending = commands.get('reviewhub.reply')({ thread, text: 'inline reply' })
  assert.equal(thread.collapsibleState, 0)
  await sending
  assert.equal(eventsFromHost.at(-1).comments[0].replies[1].body, 'inline reply')
  const editing = thread.comments.find((x) => x.id === c.id)
  editing.mode = 1
  editing.body = 'inline edit'
  await commands.get('reviewhub.applyEdit')(editing)
  assert.equal(group.children[0], child)
  assert.equal(child.label, 'inline edit')
  assert.equal(eventsFromHost.at(-1).comments[0].body, 'inline edit')
  f.rpc('comment.edit', c.id, { body: 'external edit', human: true })
  await receive({ ...add, first: 2, last: 2, body: 'emoji' })
  assert.equal(eventsFromHost.at(-1).type, 'done', eventsFromHost.at(-1).message)
  assert.notEqual(file(), row)
  assert.match(file().detail, /2 条评论$/)
  assert.deepEqual(
    comments().children.map((x) => x.label),
    ['external edit', 'emoji'],
  )
  assert.equal(tree.getParent(comments().children[1]), comments())
  assert.equal(f.rpc('comments', r.id)[1].anchors[0].range.endColumn, 2)
  f.write('main.ts', 'new content')
  await commands.get('reviewhub.refresh')()
  assert.equal(eventsFromHost.at(-1).stale, true)
  await receive(add)
  assert.equal(eventsFromHost.at(-1).message, '审查已变化，请刷新。')
  assert.deepEqual(messages, [])
})

test('Diff uses the same panel by default, returns to the original and honors the beside setting', async (t) => {
  const { api, f, commands, tree, eventsFromHost, receive } = activate(t)
  f.write('main.ts', 'int target();')
  await commands.get('reviewhub.working')()
  const row = tree.getChildren().find((x) => x.icon === 'files').children[0]
  await commands.get('reviewhub.diff')(row)
  await receive({ type: 'ready' })
  const initial = eventsFromHost.at(-1)
  let shown
  api.window.showTextDocument = async (u, opt) => {
    shown = opt.viewColumn
  }
  // On Windows the runner's temporary directory can have a short name.
  // Resolve the target from the URI opened by the host, like a language service.
  let external = false
  const outside = new api.Uri(path.join(f.dir, 'sdk', 'header.hpp'))
  let text = 'int target();'
  api.workspace.openTextDocument = async (uri) => ({
    uri,
    lineCount: 1,
    lineAt: () => ({ text }),
    getText: () => text,
    validatePosition: (p) => p,
  })
  api.commands.executeCommand = async (name, uri) =>
    name === 'vscode.executeDefinitionProvider'
      ? [{ uri: external ? outside : uri, range: { start: { line: 0, character: 4 } } }]
      : undefined
  const jump = { id: initial.id, type: 'definition', side: 'after', first: 0, last: 0, column: 5 }
  await receive({ ...jump, type: 'open', editor: true })
  assert.equal(shown, 1, eventsFromHost.at(-1).message)
  assert.equal(eventsFromHost.at(-1).type, 'done')
  shown = undefined
  await receive({ ...jump, type: 'open' })
  assert.equal(shown, undefined)
  assert.equal(eventsFromHost.at(-1).source, true)
  await receive({ id: eventsFromHost.at(-1).id, type: 'back' })
  await receive(jump)
  const source = eventsFromHost.at(-1)
  assert.equal(source.source, true, source.message)
  assert.equal(source.file, 'main.ts')
  assert.equal(source.writable, true)
  assert.equal(source.after, text)
  assert.equal(shown, undefined)
  await receive({ id: source.id, type: 'back' })
  assert.equal(eventsFromHost.at(-1).id, initial.id)
  assert.equal(eventsFromHost.at(-1).canForward, true)
  await receive({ id: initial.id, type: 'forward' })
  assert.equal(eventsFromHost.at(-1).id, source.id)
  await receive({ id: source.id, type: 'back' })
  external = true
  await receive(jump)
  assert.equal(eventsFromHost.at(-1).canForward, false)
  const library = eventsFromHost.at(-1)
  assert.equal(library.file, 'header.hpp', library.message)
  assert.equal(library.external, true)
  assert.equal(library.writable, false)
  await receive({ id: library.id, type: 'back' })
  external = false
  text = 'removed'
  await receive(jump)
  assert.match(eventsFromHost.at(-1).message, /无法跳转/)
  text = 'int target();'
  const old = api.workspace.getConfiguration
  api.workspace.getConfiguration = () => ({
    get: (k, d) => (k === 'diffJumpTarget' ? 'beside' : old().get(k, d)),
  })
  await receive(jump)
  assert.equal(shown, -2)
})

test('Worktree picker opens the selected SSH root in a new window and validates stale entries', async (t) => {
  const opened = []
  const { f, api, commands, tree, messages } = activate(t, ({ api, folder }) => {
    Object.assign(folder.uri, { scheme: 'vscode-remote', authority: 'ssh-remote+host' })
    api.commands.executeCommand = async (name, ...args) => {
      if (name === 'vscode.openFolder') opened.push(args)
    }
  })
  const other = path.join(f.dir, '功能 分支')
  f.git('worktree', 'add', '-q', '-b', 'feature/test', other)
  f.rpc('create', null, { repo: other, title: '模块审核', scopes: [{ kind: 'directory', path: 'src' }] })
  await commands.get('reviewhub.refresh')()
  const row = tree.getChildren().find((r) => r.action === 'switchWorktree')
  assert.ok(row)
  const select = commands.get('reviewhub.switchWorktree')
  api.window.showQuickPick = async (items) => items.find((i) => i.tree.current)
  await select(row)
  assert.equal(opened.length, 0)
  const pickOther = (items) => items.find((i) => i.label.includes('feature/test'))
  api.window.showQuickPick = async (items) => {
    const item = pickOther(items)
    assert.match(item.description, /1 个进行中.*模块审核/)
    return item
  }
  await select(row)
  assert.deepEqual(messages, [])
  assert.equal(opened[0][0].scheme, 'vscode-remote')
  assert.equal(opened[0][0].authority, 'ssh-remote+host')
  assert.equal(fs.realpathSync.native(opened[0][0].fsPath), fs.realpathSync.native(other))
  assert.deepEqual(opened[0][1], { forceNewWindow: true })
  const config = api.workspace.getConfiguration()
  api.workspace.getConfiguration = () => ({
    get: (k, d) => (k === 'worktreeOpenInNewWindow' ? false : config.get(k, d)),
  })
  await select()
  assert.deepEqual(opened[1][1], { forceReuseWindow: true })
  api.window.showQuickPick = async (items) => {
    f.git('worktree', 'remove', other)
    return pickOther(items)
  }
  await select()
  assert.equal(opened.length, 2)
  assert.match(messages.at(-1), /工作树已移动或不可用/)
})

for (const mode of ['remembered', 'legacy', 'stale']) {
  test('Worktree restore keeps review selection isolated · ' + mode, async (t) => {
    let expected, folderPath
    const { session, messages, workspaceState, saved } = activate(
      t,
      ({ f, folder, saved, workspaceState }) => {
        const main = f.create()
        const repo = path.join(f.dir, 'topic')
        f.git('worktree', 'add', '-q', '--detach', repo)
        const scopes = [{ kind: 'directory', path: 'src' }]
        const first = f.rpc('create', null, { repo, scopes, title: '第一次' })
        const second = f.rpc('create', null, { repo, scopes, title: '第二次' })
        folderPath = path.join(repo, 'src')
        folder.uri = folder.uri.with({ path: folderPath })
        saved.set('reviewhub.lastReview.' + main.worktreeId, main.id)
        if (mode !== 'legacy')
          saved.set('reviewhub.lastReview.' + first.worktreeId, mode === 'stale' ? main.id : first.id)
        workspaceState.set('review', { folder: folderPath, id: mode === 'legacy' ? first.id : main.id })
        expected = mode === 'stale' ? second : first
      },
    )
    const deadline = Date.now() + 15000
    while (!session.title && !messages.length && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25))
    assert.deepEqual(messages, [])
    assert.ok(session.title?.startsWith(expected.title), session.title)
    assert.deepEqual(workspaceState.get('review'), { id: expected.id, folder: folderPath })
    assert.equal(saved.get('reviewhub.lastReview.' + expected.worktreeId), expected.id)
  })
}

test('Sidebar offers multi-select file types and directories, cancel preserves rules and clearing restores files', async (t) => {
  const { f, commands, api, tree, messages } = activate(t, ({ api }) => {
    api.QuickPickItemKind = { Separator: -1 }
  })
  f.write('a.md', 'text')
  f.write('src/b.ts', 'source')
  f.write('main.ts', 'changed')
  await commands.get('reviewhub.working')()
  const row = () =>
    tree
      .getChildren()
      .find((x) => x.kind === 'scopeGroup')
      .children.find((x) => x.kind === 'exclusions')
  const files = () =>
    tree
      .getChildren()
      .find((x) => x.icon === 'files')
      .children.map((x) => x.path)
  const choose = () => commands.get('reviewhub.exclusions')(row())
  api.window.showQuickPick = async (items, options) => {
    assert.equal(options.canPickMany, true)
    return items.filter((x) => x.label === '*.md' || x.label === 'src/')
  }
  await choose()
  assert.deepEqual(messages, [])
  assert.deepEqual(files(), ['main.ts'])
  assert.match(row().detail, /已排除 2 个文件/)
  api.window.showQuickPick = async (items) => {
    assert.equal(items.filter((x) => x.picked).length, 2)
    return undefined
  }
  await choose()
  assert.deepEqual(files(), ['main.ts'])
  api.window.showQuickPick = async () => []
  await choose()
  assert.deepEqual(messages, [])
  assert.equal(files().length, 3)
  api.window.showQuickPick = async (items) => items.filter((x) => x.label === 'src/b.ts')
  await choose()
  assert.deepEqual(files(), ['a.md', 'main.ts'])
})

test('New review offers four modes, with local options and a unified module picker', async (t) => {
  const { api, f, commands, messages, tree, eventsFromHost, receive, resume } = activate(t, ({ api }) => {
    api.ThemeIcon = { Folder: {}, File: {} }
  })
  const start = commands.get('reviewhub.new')
  const list = () => f.rpc('list', null, { repo: f.repo })
  const last = () => f.rpc('state', list()[0].id).review
  let mode = 'local',
    local = 'staged',
    all = false
  api.window.showQuickPick = async (items, options) => {
    if (options.title === '新建审查') {
      assert.deepEqual(
        items.map((i) => i.label),
        ['本地改动', '提交对比', '分支对比', '模块审查'],
      )
      return items.find((i) => i.value === mode)
    }
    if (options.title === '本地改动') {
      assert.deepEqual(
        items.map((i) => i.value),
        ['working', 'staged'],
      )
      return items.find((i) => i.value === local)
    }
    assert.equal(options.title, '模块审查')
    assert.equal(options.canPickMany, true)
    return items.filter(
      (i) => (all && i.scope.kind === 'repository') || ['src/', 'main.ts'].includes(i.label),
    )
  }
  f.write('main.ts', 'staged')
  f.git('add', 'main.ts')
  f.write('other.md', 'untracked')
  await start()
  assert.deepEqual(messages, [])
  assert.deepEqual(
    last().files.map((f) => f.path),
    ['main.ts'],
  )
  assert.equal(last().readOnly, true)
  local = 'working'
  await start()
  assert.deepEqual(
    last().files.map((f) => f.path),
    ['main.ts', 'other.md'],
  )
  mode = 'module'
  await start()
  assert.deepEqual(messages, [])
  assert.deepEqual(last().scopes, [
    { kind: 'directory', path: 'src' },
    { kind: 'file', path: 'main.ts' },
  ])
  const row = tree
    .getChildren()
    .find((g) => g.icon === 'files')
    .children.find((x) => x.path === 'main.ts')
  await commands.get('reviewhub.' + row.action)(row)
  await receive({ type: 'ready' })
  const opened = eventsFromHost.at(-1)
  assert.equal(opened.moduleView, 'working')
  assert.match(opened.before, /answer/)
  assert.equal(opened.after, 'staged')
  const menu = {
    webviewSection: 'reviewhubTarget',
    reviewhubPage: opened.id,
    reviewhubQuery: 31,
    reviewhubRanges: '[{"first":1,"last":1}]',
  }
  await commands.get('reviewhub.lineAuthors')(menu)
  assert.equal(eventsFromHost.at(-1).type, 'authors')
  assert.equal(eventsFromHost.at(-1).query, 31)
  assert.equal(eventsFromHost.at(-1).groups[0].first, 1)
  await commands.get('reviewhub.clearAuthors')(menu)
  assert.equal(eventsFromHost.at(-1).clear, true)
  resume()
  assert.equal(eventsFromHost.at(-1).resume, true)
  assert.equal(eventsFromHost.at(-1).writable, true)
  await receive({ type: 'mark', id: opened.id })
  assert.equal(last().files.find((x) => x.path === 'main.ts').progress, 'reviewed')
  assert.notEqual(eventsFromHost.filter((m) => m.type === 'diff').at(-1).file, 'main.ts')
  all = true
  await start()
  assert.deepEqual(last().scopes, [{ kind: 'repository' }])
  assert.deepEqual(messages, [])
})

test('Branch picker automatically reviews a linked worktree from its creation point without a base prompt', async (t) => {
  const { api, f, commands, messages, tree } = activate(t, ({ api }) => {
    api.ThemeIcon = { Folder: {}, File: {} }
  })
  const { git, repo, write, rpc } = f
  git('branch', '-M', 'main')
  const ancestor = git('rev-parse', 'HEAD')
  git('checkout', '-qb', 'feature/login')
  write('main.ts', 'feature content')
  git('commit', '-qam', 'feature')
  const tip = git('rev-parse', 'HEAD')
  git('checkout', '-q', 'main')
  write('src/中文.ts', 'base only')
  git('commit', '-qam', 'advance base')
  git('worktree', 'add', '-q', path.join(f.dir, 'AI checkout'), 'feature/login')
  fs.writeFileSync(path.join(f.dir, 'AI checkout', 'main.ts'), 'uncommitted feature')
  git('tag', 'not-a-branch')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  write('local-only.txt', 'local')
  const seen = []
  api.window.showQuickPick = async (items, options) => {
    seen.push(options.title)
    if (options.title === '新建审查') return items.find((i) => i.value === 'branch')
    if (options.title === '分支对比 · 选择功能分支') {
      assert.ok(items.every((i) => !['origin/HEAD', 'not-a-branch'].includes(i.label)))
      assert.ok(items.find((i) => i.label === 'main').branch.current)
      const feature = items.find((i) => i.label === 'feature/login')
      assert.match(feature.detail, /AI checkout/)
      return feature
    }
    assert.equal(options.title, '从分支工作树添加范围')
    assert.ok(!items.some((i) => i.label === 'local-only.txt'))
    return items.filter((i) => i.label === 'src/')
  }
  api.window.showInputBox = async ({ value }) => value
  await commands.get('reviewhub.new')()
  assert.deepEqual(messages, [])
  assert.equal(seen.length, 2)
  const [row] = rpc('list', null, { repo })
  const state = () => rpc('state', row.id).review
  const r = state()
  assert.equal(r.title, 'feature/login · 分支审查')
  assert.equal(r.branch.method, 'created')
  assert.equal(tree.getChildren().find((i) => i.action === 'questionHistory').label, '问答详情')
  assert.equal(rpc('compare', r.id, { path: 'main.ts' }).after, 'uncommitted feature')
  assert.equal(r.scopes[0].base, ancestor)
  assert.equal(r.scopes[0].target, tip)
  assert.deepEqual(
    r.files.map((f) => f.path),
    ['main.ts'],
  )
  const group = () => tree.getChildren().find((x) => x.kind === 'scopeGroup')
  assert.equal(group().children[0].viewKind, 'group')
  assert.equal(group().children[0].action, 'adjustBranch')
  assert.match(group().children[0].detail, /分支创建点/)
  assert.match(group().children[0].label, /feature\/login · 当前工作树/)
  await commands.get('reviewhub.add')(group())
  assert.deepEqual(messages, [])
  assert.equal(state().current, r.current)
  assert.equal(group().children[1].viewKind, 'scope')
  assert.equal(state().files.find((x) => x.path === 'src/中文.ts').status, 'unchanged')
  assert.match(rpc('snapshotSource', r.id, { path: 'src/中文.ts' }), /export const/)
  assert.throws(() => rpc('addScope', r.id, { scopes: [{ kind: 'file', path: 'local-only.txt' }] }))
  assert.throws(() => rpc('removeScope', r.id, { index: 0 }))
  await commands.get('reviewhub.remove')(group().children[1])
  assert.deepEqual(messages, [])
  assert.deepEqual(state().files, r.files)
  assert.equal(git('branch', '--show-current'), 'main')
  assert.equal(fs.readFileSync(path.join(repo, 'src/中文.ts'), 'utf8'), 'base only')
})

test('Diff mark advances to the next unread file, preserves history and stays on the last one', async (t) => {
  const { f, commands, tree, eventsFromHost, receive } = activate(t)
  for (const name of ['a.ts', 'b.ts', 'c.ts']) f.write(name, 'int target();')
  await commands.get('reviewhub.working')()
  const files = () => tree.getChildren().find((x) => x.icon === 'files').children
  await commands.get('reviewhub.reviewed')(files()[1])
  await commands.get('reviewhub.diff')(files()[0])
  await receive({ type: 'ready' })
  const initial = eventsFromHost.at(-1)
  assert.equal(initial.file, 'a.ts')
  await receive({ type: 'mark', id: initial.id })
  const last = eventsFromHost.at(-1)
  assert.equal(last.file, 'c.ts', last.message)
  assert.equal(last.canBack, true)
  await receive({ type: 'back', id: last.id })
  assert.equal(eventsFromHost.at(-1).reviewed, true)
  await receive({ type: 'forward', id: initial.id })
  assert.equal(eventsFromHost.at(-1).id, last.id)
  await receive({ type: 'mark', id: last.id })
  assert.equal(eventsFromHost.at(-1).type, 'done')
  assert.ok(files().every((f) => f.viewKind === 'reviewedFile'))
  await receive({ type: 'mark', id: last.id })
  assert.equal(eventsFromHost.at(-1).id, last.id)
  assert.equal(files()[2].viewKind, 'file')
})

test('Immediate fix acknowledges a saved comment before dispatch completes and reports failure', async (t) => {
  const { f, api, commands, tree, eventsFromHost, receive } = activate(t)
  f.write('main.ts', 'int target();')
  await commands.get('reviewhub.working')()
  const row = tree.getChildren().find((x) => x.icon === 'files').children[0]
  await commands.get('reviewhub.diff')(row)
  await receive({ type: 'ready' })
  const { id } = eventsFromHost.at(-1)
  let rejectDispatch, warning
  api.window.withProgress = () =>
    new Promise((_, reject) => {
      rejectDispatch = reject
    })
  api.window.showWarningMessage = (msg) => {
    warning = msg
  }
  await receive({ id, type: 'comment', side: 'after', first: 0, last: 0, body: 'durable', fix: true })
  assert.equal(eventsFromHost.at(-1).type, 'done')
  assert.equal(eventsFromHost.at(-2).comments[0].body, 'durable')
  assert.equal(typeof rejectDispatch, 'function')
  rejectDispatch(Error('test error'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.match(warning, /评论已保存/)
  const [review] = f.rpc('list', null, { repo: f.repo })
  assert.equal(f.rpc('comments', review.id)[0].status, 'draft')
})

test('Continuous acceptance opens the linked repair, skips without resolving, then advances on approval', async (t) => {
  const { commands, f, receive, receiveChat, eventsFromHost, messages, tree, chatEvents } = activate(t)
  const file = 'src/中文.ts'
  f.write(file, 'export const text = "😀中文"\nexport const answer = 41\n')
  await commands.get('reviewhub.working')()
  const [review] = f.rpc('list', null, { repo: f.repo })
  f.comment(review, 'first')
  f.comment(review, 'second')
  const task = f.rpc('enqueue', review.id)
  f.rpc('task.claim', task.id, { agent: 'fixture' })
  f.write(file, 'export const text = "updated"\nexport const answer = 41\n')
  const result = f.report(task)
  result.comments.forEach((c) => {
    c.edits = [{ path: file, line: 1, side: 'after' }]
    c.testIndices = []
  })
  f.rpc('task.report', task.id, { result })
  await commands.get('reviewhub.refresh')()
  await commands.get('reviewhub.chat')()
  await receiveChat({ type: 'ready' })
  await receiveChat({ type: 'open', id: task.id, path: file, line: 2 })
  await receive({ type: 'ready' })
  const viaLink = eventsFromHost.at(-1)
  assert.ok(!viaLink.task && viaLink.writable && viaLink.after.includes('updated'))
  assert.equal(viaLink.repair, false)
  assert.equal(viaLink.line, 2)
  await receiveChat({ type: 'source', id: task.id, commentId: task.payload.comments[0].id })
  for (let i = 0; i < 100 && eventsFromHost.at(-1).id === viaLink.id; i++)
    await new Promise((resolve) => setTimeout(resolve, 20))
  const viaCard = eventsFromHost.at(-1)
  assert.equal(viaCard.line, 1)
  assert.ok(!viaCard.task && viaCard.after.includes('updated'))
  await commands.get('reviewhub.inspectFixes')()
  await receive({ type: 'ready' })
  const first = eventsFromHost.at(-1)
  assert.equal(first.repair, true)
  assert.equal(first.inspection.comment, 'first')
  assert.equal(first.inspection.report, 'done')
  assert.equal(first.line, 1)
  assert.ok(first.after.includes('updated'))
  await receive({ type: 'inspect', id: first.id, command: 'nextFix' })
  const second = eventsFromHost.at(-1)
  assert.equal(second.inspection.comment, 'second')
  assert.equal(second.inspection.total, 2)
  await receive({ type: 'inspect', id: second.id, command: 'resolveNext' })
  const remaining = eventsFromHost.at(-1)
  assert.equal(remaining.inspection?.comment, 'first', JSON.stringify({ remaining, messages }))
  assert.equal(remaining.inspection.total, 1)
  await receive({ type: 'inspect', id: second.id, command: 'resolveNext' })
  const state = () => f.rpc('state', review.id).review.comments.map((c) => c.status)
  assert.deepEqual(state(), ['ready_for_review', 'resolved'])
  await receive({ type: 'inspect', id: remaining.id, command: 'resolveNext' })
  assert.deepEqual(state(), ['resolved', 'resolved'])
  const rows = tree.getChildren()
  assert.match(rows.find((row) => row.kind === 'chat').detail, /已解决/)
  assert.ok(!rows.some((row) => row.icon === 'tasklist' || row.label.startsWith('任务')))
  const comment = rows.find((row) => row.viewKind === 'commentsGroup').children[1]
  assert.match(comment.detail, /中文.ts · L/)
  await commands.get('reviewhub.chat')(comment)
  assert.equal(chatEvents.findLast((e) => e.type === 'turns')?.focusComment, comment.id)
})

test('An open repair diff follows the next edit without reopening the file or stealing focus', async (t) => {
  const { api, commands, f, receive, receiveChat, eventsFromHost } = activate(t)
  const file = 'src/中文.ts'
  f.write(file, 'export const text = "start"\nexport const answer = 41\n')
  await commands.get('reviewhub.working')()
  const [review] = f.rpc('list', null, { repo: f.repo })
  async function repair(value) {
    f.comment(review, value)
    const task = f.rpc('enqueue', review.id)
    f.rpc('task.claim', task.id, { agent: 'fixture' })
    f.write(file, 'export const text = "' + value + '"\nexport const answer = 41\n')
    f.rpc('task.report', task.id, { result: f.report(task) })
    await commands.get('reviewhub.refresh')()
    return task
  }
  const first = await repair('first')
  await commands.get('reviewhub.chat')()
  await receiveChat({ type: 'ready' })
  await receiveChat({ type: 'open', id: first.id, path: file, line: 1 })
  await receive({ type: 'ready' })
  const snapshot = eventsFromHost.at(-1)
  assert.equal(snapshot.task, false)
  assert.equal(snapshot.followRepair, false)
  await repair('second')
  const updated = eventsFromHost.findLast((m) => m.type === 'state' && m.id === snapshot.id)
  assert.ok(updated.stale && updated.refreshable)
  await receive({ type: 'refresh', id: snapshot.id, automatic: true, line: 1 })
  const latest = eventsFromHost.at(-1)
  assert.equal(latest.type, 'diff')
  assert.equal(latest.task, false)
  assert.ok(latest.background && latest.writable)
  assert.match(latest.after, /second/)
  assert.doesNotMatch(latest.before, /first/)
  await receiveChat({ type: 'open', id: first.id, path: file, line: 2 })
  const reopened = eventsFromHost.at(-1)
  assert.equal(reopened.task, false)
  assert.equal(reopened.line, 2)
  assert.match(reopened.after, /second/)
  const documentText = reopened.after
  api.workspace.openTextDocument = async (uri) => ({
    uri,
    lineCount: 3,
    lineAt: (n) => ({ text: documentText.split('\n')[n] }),
    getText: () => documentText,
    validatePosition: (p) => p,
  })
  api.commands.executeCommand = async (name, uri) =>
    name === 'vscode.executeDefinitionProvider'
      ? [{ uri, range: { start: { line: 0, character: 0 } } }]
      : undefined
  await receive({ id: reopened.id, type: 'definition', side: 'after', first: 0, last: 0, column: 5 })
  const definition = eventsFromHost.at(-1)
  assert.ok(definition.source && definition.writable, JSON.stringify(definition))
  await receive({ id: definition.id, type: 'back' })
  assert.equal(eventsFromHost.at(-1).id, reopened.id)
  assert.ok(eventsFromHost.at(-1).writable)
})

test('Author context commands decorate disjoint editor selections and clear on demand', async (t) => {
  const { api, commands, f, messages } = activate(t)
  const text = 'alpha\nbeta\ngamma\n'
  f.write('main.ts', text)
  await commands.get('reviewhub.working')()
  const lines = text.split('\n')
  let decorations
  const range = (a, b, c = 1) => ({ start: { line: a, character: 0 }, end: { line: b, character: c } })
  api.window.activeTextEditor = {
    document: {
      uri: api.Uri.file(path.join(f.repo, 'main.ts')),
      lineCount: lines.length,
      getText: () => text,
      lineAt: (i) => ({ text: lines[i], range: range(i, i) }),
    },
    selections: [range(0, 1, 0), range(2, 2)],
    setDecorations(_, items) {
      decorations = items
    },
  }
  await commands.get('reviewhub.lineAuthors')()
  assert.deepEqual(messages, [])
  assert.deepEqual(
    decorations.map((d) => d.range.start.line),
    [0, 2],
  )
  assert.ok(decorations.every((d) => d.renderOptions.after.contentText && d.hoverMessage.value))
  await commands.get('reviewhub.clearAuthors')()
  assert.deepEqual(decorations, [])
  const menus = require('../package.json').contributes.menus
  for (const menu of ['webview/context', 'editor/context'])
    assert.ok(menus[menu].some((x) => x.command === 'reviewhub.lineAuthors'))
  assert.ok(!menus['editor/title'].some((x) => x.command === 'reviewhub.lineAuthors'))
})

test(
  'Initial inspection stays interactive while scanning and compiling and reports observed edits',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { f, commands, api, tree, receiveChat, chatEvents, messages, receive, eventsFromHost } =
      activate(t)
    const executable = path.join(f.dir, 'mock-codex')
    const file = 'src/中文.ts'
    const signal = (name) => path.join(f.dir, name)
    const waitFor = async (predicate) => {
      const end = Date.now() + 15000
      while (!predicate()) {
        if (Date.now() > end) throw Error(JSON.stringify({ messages, events: chatEvents.slice(-2) }))
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    fs.writeFileSync(
      executable,
      `#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv,assert=require('node:assert/strict')
if(args.includes('app-server'))process.exit(1)
if(args.includes('--version')){ console.log('codex-cli fake');process.exit(0) }
if(args.includes('--help')){ console.log('--output-schema');process.exit(0) }
const input=fs.readFileSync(0,'utf8')
const block = stage=>{
 const path=__dirname+'/'+stage
 fs.writeFileSync(path,'')
 const until=Date.now()+18000
 while(!fs.existsSync(path+'.go')){
   if(Date.now()>until)process.exit(1)
   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30)
 }
}
const path=${JSON.stringify(file)}
assert.ok(args.includes('workspace-write'))
assert.match(input,/cpp-standard/)
assert.match(input,/compile the affected targets/)
assert.match(input,/中文.ts/)
assert.ok(!input.includes('mechanical style'))
const p=JSON.parse(input.split('\\n').find(line=>line.startsWith('{"schemaVersion":')))
block('scan')
fs.writeFileSync(path,'export const answer = 41\\n')
block('compile')
const report={...p,changedPaths:[path],summary:'已处理',tests:[{command:'build',exitCode:0,summary:'ok'}]}
fs.writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(report))
`,
      { mode: 0o700 },
    )
    const configuration = api.workspace.getConfiguration()
    api.workspace.getConfiguration = () => ({
      get: (k, d) => (k === 'codex' ? executable : configuration.get(k, d)),
    })
    api.window.showInformationMessage = (msg, options, ...choices) =>
      choices.find((x) => x === '开始初审并修改')
    api.window.showWarningMessage = (m) => messages.push(m)
    f.write(file, 'export const answer  = 41\n')
    f.write('main.ts', 'other file\n')
    await commands.get('reviewhub.working')()
    const [review] = f.rpc('list', null, { repo: f.repo })
    const start = commands.get('reviewhub.inspect')()
    await waitFor(() => fs.existsSync(signal('scan')))
    await receiveChat({ type: 'ready' })
    assert.equal(chatEvents.at(-1).turns[0].inspection.count, 2)
    const row = () =>
      tree
        .getChildren()
        .find((g) => g.icon === 'files')
        .children.find((x) => x.path === 'main.ts')
    await commands.get('reviewhub.reviewed')(row())
    assert.equal(row().viewKind, 'reviewedFile')
    fs.writeFileSync(signal('scan.go'), '')
    await start
    await waitFor(() => fs.existsSync(signal('compile')))
    await commands.get('reviewhub.unreviewed')(row())
    await commands.get('reviewhub.source')(row())
    await receive({ type: 'ready' })
    const page = eventsFromHost.at(-1)
    await receive({
      type: 'comment',
      id: page.id,
      side: 'after',
      first: 0,
      last: 0,
      body: 'review while compiling',
    })
    assert.equal(eventsFromHost.at(-1).type, 'done')
    await commands.get('reviewhub.reviewed')(row())
    assert.equal(row().viewKind, 'reviewedFile')
    fs.writeFileSync(signal('compile.go'), '')
    await waitFor(() => chatEvents.some((e) => e.turns?.some((t) => t.state === 'succeeded')))
    const state = f.rpc('state', review.id)
    assert.deepEqual(
      state.review.comments.map((c) => c.body),
      ['review while compiling'],
    )
    assert.equal(state.review.files.find((x) => x.path === 'main.ts').progress, 'reviewed')
    const result = chatEvents.findLast((e) => e.type === 'turns')
    assert.equal(result.turns[0].inspection.summary, '已处理')
    assert.equal(result.turns[0].issues.length, 0)
    assert.equal(result.turns[0].files[0].path, file)
  },
)

test('Review toolbar has one entry per action and reset requires explicit confirmation in overflow', async (t) => {
  const { commands, api, f, tree, saved, repositoryId, workspaceState } = activate(t)
  const menus = require('../package.json').contributes.menus
  const top = menus['view/title']
  assert.equal(new Set(top.map((x) => x.command)).size, top.length)
  assert.deepEqual(
    top
      .filter((x) => x.when.includes('reviewhub.session') && x.group.startsWith('navigation'))
      .map((x) => x.command),
    ['reviewhub.new', 'reviewhub.switch', 'reviewhub.refresh', 'reviewhub.inspect'],
  )
  assert.ok(!top.find((x) => x.command === 'reviewhub.resetReview').group.startsWith('navigation'))
  assert.ok(menus.commandPalette.some((x) => x.command === 'reviewhub.resetReview' && x.when === 'false'))
  f.write('main.ts', 'local\n')
  await commands.get('reviewhub.working')()
  const id = workspaceState.get('review').id
  const row = () => tree.getChildren().find((g) => g.icon === 'files').children[0]
  await commands.get('reviewhub.reviewed')(row())
  api.window.showWarningMessage = async () => undefined
  await commands.get('reviewhub.resetReview')()
  assert.equal(row().viewKind, 'reviewedFile')
  api.window.showWarningMessage = async (_, opt, action) => opt.modal && action
  await commands.get('reviewhub.resetReview')()
  const fresh = workspaceState.get('review').id
  assert.notEqual(fresh, id)
  assert.equal(row().viewKind, 'file')
  assert.equal(f.rpc('list', null, { repo: f.repo }).length, 1)
  assert.equal(saved.get('reviewhub.standard.' + repositoryId).skills, 'cpp-standard')
  assert.equal(saved.get('reviewhub.ai.' + repositoryId).model, 'sample-model')
})

test('Diff annotations include the Git subject inline and keep the hash in the hover', async (t) => {
  const { f, commands, tree, receive, eventsFromHost } = activate(t)
  f.write('main.ts', 'a\n   \nb\n')
  f.git('commit', '-qam', '修复跨模块跳转')
  f.write('main.ts', 'a\n   \nb\nnew\n')
  await commands.get('reviewhub.working')()
  const row = tree.getChildren().find((x) => x.icon === 'files').children[0]
  await commands.get('reviewhub.source')(row)
  await receive({ type: 'ready' })
  const page = eventsFromHost.at(-1)
  await commands.get('reviewhub.lineAuthors')({
    webviewSection: 'reviewhubTarget',
    reviewhubPage: page.id,
    reviewhubQuery: 55,
    reviewhubRanges: '[{"first":1,"last":4}]',
  })
  const groups = eventsFromHost.at(-1).groups
  assert.deepEqual(
    groups.map((x) => x.first),
    [1, 3, 4],
  )
  assert.match(groups[0].label, /Fixture · \d{4}-\d\d-\d\d · 修复跨模块跳转/)
  assert.ok(groups[0].detail.includes(f.git('rev-parse', 'HEAD').slice(0, 10)))
  assert.doesNotMatch(groups[2].label, /修复跨模块跳转/)
})
