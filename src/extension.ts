import * as v from 'vscode'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { RepositoryIndex, RepositoryEntry } from './repository'
import { QuestionPanel } from './questions'
import type { Review, Task, Comment, Range, Scope } from './model'

type Item = {
  kind: string
  label: string
  detail?: string
  icon: string
  id?: string
  path?: string
  index?: number
  children?: Item[]
  action?: string
}
const win = v.window,
  ws = v.workspace,
  cmd = v.commands
const active = () => win.activeTextEditor
const latest = (c: Comment) => c.anchors.at(-1)!
const range = (r: Range) => new v.Range(r.startLine, r.startColumn, r.endLine, r.endColumn)
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
function ensure(ok: unknown, msg: string): asserts ok {
  if (!ok) throw Error(msg)
}
function item(kind: string, label: string, icon: string, other: Partial<Item> = {}): Item {
  return { kind, label, icon, ...other }
}
function group(label: string, icon: string, children: Item[]) {
  return item('group', label + ' · ' + children.length, icon, { children })
}

export function activate(context: v.ExtensionContext) {
  const log = win.createOutputChannel('ReviewHub'),
    status = win.createStatusBarItem(v.StatusBarAlignment.Left, 5)
  const controller = v.comments.createCommentController('reviewhub', 'ReviewHub')
  const change = new v.EventEmitter<void>()
  const content = new Map<string, string>(),
    threads = new Map<v.CommentThread, string>()
  const highlights = win.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new v.ThemeColor('diffEditor.insertedLineBackground'),
    overviewRulerColor: new v.ThemeColor('editorOverviewRuler.modifiedForeground'),
    overviewRulerLane: v.OverviewRulerLane.Left,
  })
  const virtualSources = new Map<string, { path: string; historical: boolean; id: string }>()
  const history = ws.registerTextDocumentContentProvider('reviewhub', {
    provideTextDocumentContent: (u) => content.get(u.toString()) || '',
  })
  const virtual = (name: string, text: string) => {
    const u = v.Uri.from({ scheme: 'reviewhub', path: '/' + randomUUID() + '/' + name })
    content.set(u.toString(), text)
    return u
  }
  let root: v.Uri | undefined,
    r: Review | undefined,
    tasks: Task[] = [],
    items: Item[] = [],
    busy = false
  const tree = win.createTreeView<Item>('reviewhub.session', {
    canSelectMany: true,
    treeDataProvider: {
      onDidChangeTreeData: change.event,
      getChildren: (x) => (x ? x.children : items),
      getTreeItem: (x) => {
        const i = new v.TreeItem(
          x.label,
          x.children ? v.TreeItemCollapsibleState.Expanded : v.TreeItemCollapsibleState.None,
        )
        i.contextValue = x.kind
        i.description = x.detail
        i.iconPath = new v.ThemeIcon(x.icon)
        i.tooltip = [x.label, x.detail].filter(Boolean).join('\n')
        if (x.action) i.command = { command: 'reviewhub.' + x.action, title: x.label, arguments: [x] }
        return i
      },
    },
  })
  const repositoryChange = new v.EventEmitter<void>()
  let repository: RepositoryIndex | undefined
  let included = new Set<string>()
  const browser = win.createTreeView<RepositoryEntry>('reviewhub.repository', {
    treeDataProvider: {
      onDidChangeTreeData: repositoryChange.event,
      getChildren: (parent) => repository?.children(parent) ?? [],
      getTreeItem: (entry) => {
        const { directory, path: p, reviewId } = entry
        const i = new v.TreeItem(
          entry.label,
          directory ? v.TreeItemCollapsibleState.Collapsed : v.TreeItemCollapsibleState.None,
        )
        i.id = reviewId + '/' + p
        i.tooltip = p
        i.iconPath = directory ? v.ThemeIcon.Folder : v.ThemeIcon.File
        if (!r?.readOnly) i.resourceUri = uri(p)
        if (!directory) {
          const inReview = included.has(p)
          i.description = inReview ? 'In review' : undefined
          i.contextValue =
            !inReview && r?.status === 'active' && !r.readOnly ? 'repositoryCandidate' : 'repositoryFile'
          i.command = { command: 'reviewhub.browse', title: 'Open Repository File', arguments: [entry] }
        }
        return i
      },
    },
  })
  context.subscriptions.push(
    browser,
    repositoryChange,
    log,
    status,
    controller,
    tree,
    history,
    change,
    highlights,
    ws.onDidCloseTextDocument((d) => {
      content.delete(d.uri.toString())
      virtualSources.delete(d.uri.toString())
    }),
  )
  const fail = (e: any) => {
    log.appendLine(e.message)
    void win.showErrorMessage('ReviewHub · ' + e.message)
  }
  function rpc(op: string, data: any = {}, repo = root?.fsPath): Promise<any> {
    return new Promise((resolve, reject) => {
      const config = ws.getConfiguration('reviewhub')
      const env = { ...process.env, NODE_NO_WARNINGS: '1' } as NodeJS.ProcessEnv
      if (config.get('dataDir')) env.REVIEWHUB_HOME = config.get('dataDir')
      if (config.get('codex') !== 'codex') env.REVIEWHUB_CODEX = config.get('codex')

      const child = spawn(
        config.get<string>('node', 'node'),
        [context.asAbsolutePath('dist/cli.js'), 'rpc', ...(repo ? ['--repo', repo] : [])],
        { env, windowsHide: true, stdio: 'pipe' },
      )
      let out = '',
        error = ''
      child.stdout.setEncoding('utf8').on('data', (s) => (out += s))
      child.stderr.setEncoding('utf8').on('data', (s) => (error += s))
      child.once('error', reject)
      child.once('close', (code) => {
        if (code) return reject(Error(error.trim().slice(-800) || 'Check workspace Node.js and Git'))
        try {
          resolve(JSON.parse(out))
        } catch {
          reject(Error('Invalid response from workspace host'))
        }
      })
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify({ op, id: r?.id, ...data }))
    })
  }
  function uri(p: string) {
    return v.Uri.joinPath(root!, p)
  }
  function relative(u?: v.Uri) {
    if (!u || !root || u.scheme !== root.scheme || u.authority !== root.authority) return
    const p = path.relative(root.fsPath, u.fsPath)
    if (p && !p.startsWith('..' + path.sep) && p !== '..' && !path.isAbsolute(p))
      return p.split(path.sep).join('/')
  }
  function review() {
    ensure(r, 'Create or switch to a review first')
    return r
  }
  let sources = new Set<string>()
  const canComment = (u?: v.Uri) =>
    !!r && !r.readOnly && r.status === 'active' && sources.has(relative(u) ?? '')
  const ranges: v.CommentingRangeProvider = {
    provideCommentingRanges(doc) {
      if (!canComment(doc.uri)) return []
      return [new v.Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length)]
    },
  }
  function editorContext(editor?: v.TextEditor) {
    const u = editor?.document.uri
    const snapshot = u && virtualSources.get(u.toString())
    const available = !!(snapshot && snapshot.id === r?.id && r?.status === 'active') || canComment(u)
    void cmd.executeCommand('setContext', 'reviewhub.canComment', available)
  }
  const syncThreads = () => {
    if (!r || r.readOnly) {
      for (const thread of threads.keys()) thread.dispose()
      threads.clear()
      return
    }
    const keep = new Set<string>()
    for (const c of r.comments) {
      const a = latest(c),
        u = uri(a.path)
      const doc = ws.textDocuments.find((d) => d.uri.toString() === u.toString())
      if (
        ['outdated', 'ambiguous', 'historical'].includes(a.status) ||
        (doc && (doc.isDirty || hash(doc.getText()) !== a.contentHash))
      )
        continue
      keep.add(c.id)
      let thread = [...threads].find(([_, id]) => id === c.id)?.[0]
      if (thread && (thread.uri.toString() !== u.toString() || !thread.range?.isEqual(range(a.range)))) {
        threads.delete(thread)
        thread.dispose()
        thread = undefined
      }
      if (!thread) {
        thread = controller.createCommentThread(u, range(a.range), [])
        threads.set(thread, c.id)
        thread.contextValue = 'saved'
      }
      thread.label = c.severity + ' · ' + c.status
      thread.state =
        c.status === 'resolved' ? v.CommentThreadState.Resolved : v.CommentThreadState.Unresolved
      thread.comments = [{ author: 'Reviewer', body: c.body }, ...c.replies].map((x) => ({
        body: x.body,
        mode: v.CommentMode.Preview,
        author: { name: x.author },
      }))
    }
    for (const [thread, id] of threads)
      if (!keep.has(id)) {
        thread.dispose()
        threads.delete(thread)
      }
  }
  async function decorate(editor = active()) {
    if (!editor) return
    const doc = editor.document,
      p = relative(doc.uri),
      id = r?.id
    editor.setDecorations(highlights, [])
    if (!p || !r || r.readOnly || !r.files.some((f) => f.path === p && !f.skip && f.status !== 'unchanged'))
      return
    const diff = await rpc('compare', { path: p })
    if (id !== r?.id || hash(doc.getText()) !== diff.hash) return
    editor.setDecorations(
      highlights,
      diff.hunks.map((h: any) => new v.Range(h.start, 0, h.start + Math.max(0, h.count - 1), 0)),
    )
  }
  async function reload(refresh = false) {
    if (!r) return
    const id = r.id
    if (refresh && r.status === 'active') await rpc('refresh')
    const data = await rpc('state', { id, includeSources: true })
    if (r?.id !== id) return
    if (
      tasks.some(
        (t) =>
          ['running', 'queued'].includes(t.state) &&
          data.tasks.some((n: Task) => n.id === t.id && !['running', 'queued'].includes(n.state)),
      )
    )
      void win.showInformationMessage('ReviewHub · Task updated. Inspect the result in Tasks.')
    if (
      r.current !== data.review.current &&
      r.files.some(
        (f) =>
          f.progress === 'reviewed' &&
          data.review.files.some(
            (next: Review['files'][number]) => next.path === f.path && next.progress === 'needs_rereview',
          ),
      )
    ) {
      void win.showInformationMessage(
        'ReviewHub · Previously reviewed files changed. Check needs_rereview.',
      )
    }
    const refreshRanges =
      r.current !== data.review.current || r.status !== data.review.status || sources.size === 0
    r = data.review as Review
    sources = new Set(data.sources)
    if (refreshRanges) controller.commentingRangeProvider = ranges
    if (refreshRanges || repository?.reviewId !== r.id) repository = new RepositoryIndex(r.id, sources)
    included = new Set(r.files.map((f) => f.path))
    browser.description = (r.readOnly ? 'Snapshot · ' : '') + sources.size + ' files'
    void cmd.executeCommand('setContext', 'reviewhub.hasReview', true)
    repositoryChange.fire()
    editorContext(active())
    tasks = data.tasks
    const pending = r.comments.filter((c) => c.status !== 'resolved').length
    status.text = '$(comment-discussion) ' + r.title + ' · ' + pending + ' open'
    status.command = 'reviewhub.session.focus'
    status.show()
    tree.title = r.title + ' · ' + r.status
    items = [
      group(
        'Scope',
        'target',
        r.scopes.map((s, index) => item('scope', s.path || s.kind, 'folder', { index, detail: s.kind })),
      ),
      group(
        'Files ' + r.files.filter((f) => f.progress === 'reviewed').length + ' reviewed',
        'files',
        r.files.map((f) =>
          item(
            'file',
            f.path,
            f.skip
              ? 'warning'
              : f.progress === 'reviewed'
                ? 'pass-filled'
                : f.progress === 'needs_rereview'
                  ? 'history'
                  : 'file-code',
            { path: f.path, detail: f.skip || [f.status, f.progress].join(' · '), action: 'source' },
          ),
        ),
      ),
      group(
        'Comments',
        'comment-discussion',
        r.comments.map((c) =>
          item('comment', c.body, c.status === 'resolved' ? 'check' : 'comment', {
            id: c.id,
            path: latest(c).path,
            detail: [c.status, latest(c).status].join(' · '),
            action: 'comments',
          }),
        ),
      ),
      group(
        'Tasks',
        'tasklist',
        [...tasks]
          .reverse()
          .map((t) =>
            item(
              'task',
              t.mode + ' · ' + t.payload.comments.length,
              t.warnings.length ? 'warning' : 'tasklist',
              { id: t.id, detail: t.state + ' · ' + t.id.slice(0, 8), action: 'status' },
            ),
          ),
      ),
    ]
    change.fire()
    syncThreads()
    await decorate()
  }
  async function chooseRoot(u?: v.Uri) {
    const folders = ws.workspaceFolders || []
    const folder = u
      ? ws.getWorkspaceFolder(u)
      : folders.length === 1
        ? folders[0]
        : await win.showWorkspaceFolderPick()
    ensure(folder, 'Open a Git workspace folder')
    return folder.uri
  }
  async function activateReview(next: Review, base: v.Uri) {
    if (next.id !== r?.id) questions.dispose()
    sources.clear()
    root = base.with({ path: v.Uri.file(next.root).path })
    r = next
    tasks = []
    await context.workspaceState.update('review', { id: r.id, folder: base.toString() })
    await reload(true)
    await cmd.executeCommand('reviewhub.session.focus')
  }
  async function start(kind: string, u?: v.Uri, selection?: v.Uri[]) {
    if (kind === 'add') review()
    const base = kind === 'add' ? root! : await chooseRoot(u instanceof v.Uri ? u : undefined)
    const list = await rpc('list', {}, base.fsPath)
    if (kind === 'switch') {
      const pick =
        list.length === 1
          ? list[0]
          : await win.showQuickPick(
              list.map((x: Review) => ({
                label: x.title,
                description: x.status + ' ' + x.id.slice(0, 8),
                id: x.id,
              })) as { label: string; id: string }[],
            )
      if (pick) await activateReview((await rpc('state', { id: pick.id }, base.fsPath)).review, base)
      return
    }
    const scopes: Scope[] = []
    if (kind === 'new') {
      const choice = await win.showQuickPick([
        'Working tree',
        'Module',
        'Selected files',
        'Working tree + module',
        'Repository',
        'Staged',
        'Commit pair',
        'Branch merge base',
      ])
      if (!choice) return
      if (choice.includes('Working')) scopes.push({ kind: 'working' })
      if (choice === 'Repository') scopes.push({ kind: 'repository' })
      if (choice === 'Staged') scopes.push({ kind: 'staged' })
      if (choice === 'Commit pair' || choice === 'Branch merge base') {
        const a = await win.showInputBox({ prompt: 'Base ref' }),
          b = await win.showInputBox({ prompt: 'Target ref' })
        if (!a || !b) return
        scopes.push({
          kind: choice === 'Commit pair' ? 'commit' : 'branch',
          base: a,
          target: b,
          mergeBase: choice !== 'Commit pair',
        })
      }
      kind = choice.toLowerCase().includes('module')
        ? 'module'
        : choice === 'Selected files'
          ? 'files'
          : 'new'
    }
    if (kind === 'working') scopes.push({ kind: 'working' })
    if (['module', 'files', 'add'].includes(kind)) {
      const selected = selection?.length
        ? selection
        : u instanceof v.Uri
          ? [u]
          : kind === 'add' && active()
            ? [active()!.document.uri]
            : await win.showOpenDialog({
                defaultUri: base,
                canSelectFiles: kind !== 'module',
                canSelectFolders: kind === 'module',
                canSelectMany: true,
              })
      if (!selected) return
      const info = await rpc('identity', {}, base.fsPath)
      for (const file of selected) {
        ensure(file.authority === base.authority && file.scheme === base.scheme, 'Wrong workspace host')
        const p = path.relative(info.root, file.fsPath).split(path.sep).join('/')
        const dir = (await ws.fs.stat(file)).type === v.FileType.Directory
        scopes.push(!p ? { kind: 'repository' } : { kind: dir ? 'directory' : 'file', path: p })
      }
    }
    if (kind === 'add') {
      await rpc('addScope', { scopes })
      await reload()
      return
    }
    const title = await win.showInputBox({
      prompt: 'Review title',
      value: scopes.map((x) => x.path || x.kind).join(' + '),
    })
    if (title) await activateReview(await rpc('create', { title, scopes }, base.fsPath), base)
  }
  async function selectComment(x?: any) {
    const id = threads.get(x) || x?.id
    return (
      review().comments.find((c) => c.id === id) ||
      (
        await win.showQuickPick(
          review().comments.map((c) => ({
            label: c.body,
            description: c.status,
            detail: latest(c).path,
            c,
          })),
        )
      )?.c
    )
  }
  async function selectTask(x?: Item) {
    return (
      tasks.find((t) => t.id === x?.id) ||
      (
        await win.showQuickPick(
          [...tasks].reverse().map((t) => ({ label: t.state + ' · ' + t.mode, description: t.id, t })),
        )
      )?.t
    )
  }
  async function diff(p: string, t?: Task) {
    const d = await rpc('compare', { path: p, taskId: t?.id })
    const left = virtual(p, d.before),
      right = virtual(p, d.after)
    if (!t) {
      virtualSources.set(left.toString(), { id: review().id, path: d.originalPath, historical: true })
      virtualSources.set(right.toString(), { id: review().id, path: p, historical: false })
    }
    await cmd.executeCommand('vscode.diff', left, right, (t ? 'Fix' : 'Review') + ' · ' + p)
  }
  async function open(p: string) {
    const f = review().files.find((f) => f.path === p)
    ensure(!f?.skip, 'Skipped: ' + f?.skip)
    if (f?.status === 'deleted' || review().readOnly) return diff(p)
    await rpc('validate', { path: p })
    return win.showTextDocument(uri(p))
  }
  async function browse(entry: RepositoryEntry) {
    const current = review()
    ensure(
      entry.reviewId === current.id && sources.has(entry.path),
      'File list changed. Refresh and select again.',
    )
    if (current.readOnly) {
      const text = await rpc('snapshotSource', { path: entry.path })
      ensure(r?.id === current.id, 'Review switched.')
      const u = virtual(entry.path, text)
      virtualSources.set(u.toString(), { id: current.id, path: entry.path, historical: false })
      return win.showTextDocument(u)
    }
    const target = uri(entry.path)
    await rpc('validate', { path: entry.path })
    ensure(r?.id === current.id, 'Review switched.')
    return win.showTextDocument(target, { preview: true })
  }
  async function findFile() {
    const choices = (repository?.files ?? []).map((entry) => ({
      label: entry.path,
      description: included.has(entry.path) ? 'In review' : undefined,
      entry,
    }))
    const pick = await win.showQuickPick(choices, {
      title: 'Find Repository File',
      placeHolder: 'Search by file name or path · opening a file keeps your scope unchanged',
    })
    if (pick) return browse(pick.entry)
  }
  const questions = new QuestionPanel(context, async (p, line, column) => {
    ensure(sources.has(p), 'Reference is outside the available sources.')
    await rpc('validate', { path: p })
    const editor = await win.showTextDocument(uri(p), { viewColumn: column, preview: true })
    const pos = editor.document.validatePosition(new v.Position(line - 1, 0))
    editor.selection = new v.Selection(pos, pos)
    editor.revealRange(new v.Range(pos, pos), v.TextEditorRevealType.InCenterIfOutsideViewport)
  })
  context.subscriptions.push(questions)
  async function launch(t: Task) {
    try {
      const result = await rpc('task.run', { id: t.id })
      log.appendLine('Codex ' + t.id + ' · ' + result.state)
      if (result.state !== 'succeeded')
        void win.showWarningMessage('ReviewHub · ' + result.state + ' · ' + result.warnings[0])
    } finally {
      await reload()
    }
  }
  async function dispatch(comments: Comment[]) {
    ensure(comments.length, 'No pending comments')
    const mode = await win.showQuickPick([
      { label: 'Manual · prepare task only', value: 'manual' },
      { label: 'Codex CLI · run now on workspace host', value: 'codex' },
    ])
    if (!mode) return
    const target = review()
    const allowed = [...new Set(comments.map((c) => latest(c).path))]
    if (
      (await win.showWarningMessage(
        'Queue ' + comments.length + ' comments · ' + mode.value,
        {
          modal: true,
          detail: [
            target.root,
            ...allowed,
            'Scope is audited after execution, not enforced by a path sandbox.',
            mode.value === 'codex'
              ? 'Codex can edit files and use your API quota.'
              : 'Copy the prompt to your agent after queueing.',
          ].join('\n'),
        },
        'Queue',
      )) !== 'Queue'
    )
      return
    ensure(target.id === r?.id, 'Review switched')
    const t = await rpc('enqueue', {
      ids: comments.map((c) => c.id),
      expected: comments.map((c) => ({
        id: c.id,
        revision: c.revision,
        path: latest(c).path,
        hash: latest(c).contentHash,
      })),
      mode: mode.value,
      key: randomUUID(),
    })
    await reload()
    if (t.mode === 'codex') void launch(t).catch(fail)
    else if (
      (await win.showInformationMessage('Prepared manual task. Awaiting claim.', 'Copy prompt')) ===
      'Copy prompt'
    )
      await v.env.clipboard.writeText(await rpc('task.export', { id: t.id, format: 'markdown' }))
  }
  async function save(kind: string, input?: v.CommentReply) {
    if (kind === 'reply') ensure(input && threads.has(input.thread), 'Comment changed. Re-open the thread.')
    if (input?.thread && threads.has(input.thread)) {
      await rpc('comment.reply', { id: threads.get(input.thread), body: input.text, human: true })
      await reload()
      return
    }
    const editor = active(),
      doc = input ? await ws.openTextDocument(input.thread.uri) : editor?.document
    const snapshot = doc && virtualSources.get(doc.uri.toString())
    if (snapshot) ensure(snapshot.id === review().id, 'Switch back to the source review')
    const selection = input ? input.thread.range : editor?.selection,
      p = snapshot?.path || relative(doc?.uri)
    ensure(
      doc && selection && p && (snapshot || canComment(doc.uri)),
      'Select a supported file in the active review repository. External libraries and ignored files are excluded.',
    )
    ensure(!doc.isDirty, 'Save your changes before commenting.')
    const reviewId = review().id
    const version = doc.version,
      text = doc.getText()
    const start = selection.isEmpty ? doc.lineAt(selection.start.line).range.start : selection.start
    const end = selection.isEmpty ? doc.lineAt(selection.end.line).range.end : selection.end
    const previous = kind === 'reanchor' ? await selectComment() : undefined
    if (kind === 'reanchor' && !previous) return
    const body = input?.text || previous?.body || (await win.showInputBox({ prompt: 'Review comment' }))
    if (!body) return
    const severity =
      previous?.severity ||
      (await win.showQuickPick(['note', 'warning', 'blocking'], {
        title: p + ' · L' + (start.line + 1) + '–' + (end.line + 1),
        placeHolder:
          'Confirm selection and severity · ' + doc.getText(new v.Range(start, end)).slice(0, 100),
      }))
    if (!severity) return
    const action = input
      ? kind
      : previous || snapshot?.historical || review().readOnly
        ? 'save'
        : await win.showQuickPick(['Save', 'Save & Send'])
    if (!action) return
    ensure(reviewId === r?.id, 'Review switched. Select again.')
    ensure(version === doc.version && !doc.isDirty, 'Source changed. Select again.')
    const c = await rpc('add', {
      path: p,
      body,
      version,
      hash: hash(text),
      severity,
      historical: snapshot?.historical,
      commentId: previous?.id,
      range: {
        startLine: start.line,
        startColumn: start.character,
        endLine: end.line,
        endColumn: end.character,
      },
    })
    input?.thread.dispose()
    await reload()
    if (['send', 'Save & Send'].includes(action)) await dispatch([c])
  }
  async function command(k: string, x?: any, multi?: any[]) {
    if (['new', 'working', 'module', 'files', 'add', 'switch'].includes(k)) return start(k, x, multi)
    const current = review()
    if (k === 'refresh') return reload(true)
    if (k === 'findFile') return findFile()
    if (k === 'browse') return browse(x)
    if (k === 'includeFile') {
      ensure(
        x?.reviewId === current.id && sources.has(x.path) && !current.readOnly,
        'Select a file in the active worktree.',
      )
      if (!included.has(x.path)) {
        await rpc('addScope', { scopes: [{ kind: 'file', path: x.path }] })
        await reload()
      }
      return
    }
    if (k === 'remove') {
      const index =
        x?.index ??
        (await win.showQuickPick(current.scopes.map((s, index) => ({ label: s.path || s.kind, index }))))
          ?.index
      if (index === undefined) return
      await rpc('removeScope', { index })
    }
    // Editor menus may supply a URI. Only thread actions supply a CommentReply.
    if (k === 'comment' || k === 'reanchor') return save(k)
    if (['save', 'send', 'reply'].includes(k)) return save(k, x)
    if (k === 'ask') {
      const editor = active()
      const doc = editor?.document
      const p = relative(doc?.uri)
      ensure(
        editor && doc && p && canComment(doc.uri),
        'Select a source file in the active review repository.',
      )
      ensure(!doc.isDirty, 'Save changes before asking about this file.')
      const selection = editor.selection.isEmpty
        ? doc.lineAt(editor.selection.active.line).range
        : editor.selection
      const text = doc.getText(selection)
      ensure(text.length <= 16000, 'Select at most 16,000 characters.')
      await rpc('validate', { path: p })
      ensure(current.id === r?.id, 'Review switched.')
      questions.show(
        current.root,
        { path: p, line: selection.start.line + 1, end: selection.end.line + 1, text },
        editor.viewColumn,
      )
      return
    }
    if (['source', 'diff', 'reviewed'].includes(k)) {
      const p =
        (x instanceof v.Uri ? relative(x) : x?.path) ||
        relative(active()?.document.uri) ||
        (await win.showQuickPick(current.files.map((f) => f.path)))
      if (!p) return
      if (k === 'source') return open(p)
      if (k === 'diff') return diff(p)
      ensure(
        !ws.textDocuments.some((d) => relative(d.uri) === p && d.isDirty),
        'Save before marking reviewed',
      )
      await rpc('reviewed', { path: p, snapshot: current.current })
    }
    if (['comments', 'resolve', 'reopen', 'edit'].includes(k)) {
      const c = await selectComment(x)
      if (!c) return
      if (k === 'comments') {
        const a = latest(c)
        if (['ambiguous', 'outdated', 'historical'].includes(a.status) || current.readOnly)
          return win.showTextDocument(virtual('anchor.json', JSON.stringify(c, null, 2)))
        const editor = await open(a.path)
        if (editor && hash(editor.document.getText()) === a.contentHash) {
          editor.selection = new v.Selection(range(a.range).start, range(a.range).end)
          editor.revealRange(range(a.range))
        }
        return
      }
      const body = k === 'edit' ? await win.showInputBox({ value: c.body }) : undefined
      if (k === 'edit' && !body) return
      await rpc('comment.' + k, { id: c.id, human: true, body })
    }
    if (k === 'all' || k === 'selected') {
      let pending = current.comments.filter(
        (c) => c.status === 'draft' && latest(c).status !== 'historical',
      )
      if (k === 'selected') {
        const ids = (multi?.length ? multi : tree.selection.length ? tree.selection : [x])
          .filter((i) => i?.kind === 'comment')
          .map((i) => i.id)
        if (ids.length) pending = pending.filter((c) => ids.includes(c.id))
        else
          pending =
            (
              await win.showQuickPick(
                pending.map((c) => ({ label: c.body, description: latest(c).path, c })),
                { canPickMany: true },
              )
            )?.map((i) => i.c) || []
      }
      return dispatch(pending)
    }
    if (['fix', 'status', 'copy', 'export', 'cancel', 'run'].includes(k)) {
      const t = await selectTask(x)
      if (!t) return
      if (k === 'status') return win.showTextDocument(virtual('task.json', JSON.stringify(t, null, 2)))
      if (k === 'fix') {
        ensure(t.changes?.length, 'No observed changes')
        const p = await win.showQuickPick(t.changes.map((c) => c.path))
        if (p) return diff(p, t)
      }
      if (k === 'copy')
        await v.env.clipboard.writeText(await rpc('task.export', { id: t.id, format: 'markdown' }))
      if (k === 'export') {
        const dir = await rpc('task.pack', { id: t.id })
        await v.env.clipboard.writeText(dir)
        void win.showInformationMessage('Workspace path copied · ' + dir)
      }
      if (
        k === 'cancel' &&
        (await win.showWarningMessage(
          'Cancel task? Manual writers must already be stopped. Existing changes will remain.',
          { modal: true },
          'Cancel task',
        ))
      )
        await rpc('task.cancel', { id: t.id, confirm: true })
      if (
        k === 'run' &&
        (await win.showWarningMessage(
          'Run Codex on ' + current.root + '? Scope is audited only.',
          { modal: true, detail: t.payload.fixScope.allowedPaths.join('\n') },
          'Run',
        ))
      )
        return launch(t)
    }
    if (k === 'complete') {
      await reload(true)
      const session = review()
      if (
        await win.showWarningMessage(
          'Complete review?',
          {
            modal: true,
            detail:
              session.comments.filter((c) => c.status !== 'resolved').length +
              ' unresolved · ' +
              session.files.filter((f) => f.progress !== 'reviewed').length +
              ' unreviewed or stale files',
          },
          'Complete',
        )
      )
        await rpc('complete', { confirm: true })
    }
    await reload()
  }
  for (const { command: name } of context.extension.packageJSON.contributes.commands) {
    context.subscriptions.push(
      cmd.registerCommand(name, async (...args) => {
        try {
          return await command(name.split('.')[1], args[0], args[1])
        } catch (e) {
          fail(e)
        }
      }),
    )
  }
  let timer: NodeJS.Timeout
  function schedule(u: v.Uri) {
    const p = relative(u)
    if (!p || /(^|\/)(\.git|node_modules|dist|build)\//.test(p)) return
    clearTimeout(timer)
    timer = setTimeout(() => reload(true).catch(fail), 800)
  }
  const watcher = ws.createFileSystemWatcher('**/*')
  context.subscriptions.push(
    watcher,
    watcher.onDidChange(schedule),
    watcher.onDidCreate(schedule),
    watcher.onDidDelete(schedule),
    win.onDidChangeActiveTextEditor((e) => {
      editorContext(e)
      void decorate(e).catch(fail)
    }),
    ws.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length && relative(e.document.uri)) {
        syncThreads()
        if (!e.document.isDirty) schedule(e.document.uri)
      }
    }),
  )
  const poll = setInterval(async () => {
    if (!r || busy) return
    busy = true
    try {
      const state = await rpc('state')
      if (
        state.review.updatedAt !== r?.updatedAt ||
        JSON.stringify(state.tasks.map((t: Task) => t.state)) !== JSON.stringify(tasks.map((t) => t.state))
      )
        await reload()
    } catch (e: any) {
      log.appendLine(e.message)
    } finally {
      busy = false
    }
  }, 5000)
  context.subscriptions.push({
    dispose: () => {
      clearTimeout(timer)
      clearInterval(poll)
    },
  })
  const saved = context.workspaceState.get<{ id: string; folder: string }>('review')
  const folder = ws.workspaceFolders?.find((f) => f.uri.toString() === saved?.folder)
  if (saved && folder)
    void rpc('state', { id: saved.id }, folder.uri.fsPath)
      .then(async (data) => {
        if (r) return
        r = data.review
        root = folder.uri.with({ path: v.Uri.file(data.review.root).path })
        await reload(true)
      })
      .catch(fail)
  log.appendLine('Workspace host ' + process.platform + ' · ' + (v.env.remoteName || 'local'))
}
