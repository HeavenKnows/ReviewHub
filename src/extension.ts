import * as v from 'vscode'
import { zh } from './labels'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { RepositoryIndex, RepositoryEntry, moduleChoices, showWorkingChanges } from './repository'
import { ProjectAI, generateReport, executableFor } from './projectAI'
import { defaultAI, displayAI } from './providers'
import { FixChat } from './chat'
import { Standards } from './standards'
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
  const standards = new Standards(context)
  const projectAI = new ProjectAI(context)
  const chat = new FixChat()
  context.subscriptions.push(standards, chat)
  controller.options = { prompt: '保存评论或交给 AI 修复', placeHolder: '输入审查意见…' }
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
      getParent: (x) => items.find((group) => group.children?.includes(x)),
      getTreeItem: (x) => {
        const i = new v.TreeItem(
          x.label,
          x.children ? v.TreeItemCollapsibleState.Expanded : v.TreeItemCollapsibleState.None,
        )
        if (x.kind === 'file') i.id = 'source/' + r?.id + '/' + x.path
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
        if (
          directory &&
          r?.status === 'active' &&
          !r.readOnly &&
          !r.scopes.some((s) => s.kind === 'directory' && s.path === p)
        ) {
          i.contextValue = 'repositoryCandidate'
        }
        if (!directory) {
          const inReview = included.has(p)
          i.description = inReview ? '已加入审查' : undefined
          i.contextValue =
            !inReview && r?.status === 'active' && !r.readOnly ? 'repositoryCandidate' : 'repositoryFile'
          i.command = { command: 'reviewhub.browse', title: '打开仓库文件', arguments: [entry] }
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
      if (virtualSources.delete(d.uri.toString())) syncThreads()
    }),
  )
  const fail = (e: any) => {
    log.appendLine(e.message)
    void win.showErrorMessage('ReviewHub · ' + zh(e.message))
  }
  function rpc(
    op: string,
    data: any = {},
    repo = root?.fsPath,
    progress?: (message: string) => void,
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const config = ws.getConfiguration('reviewhub')
      const env = { ...process.env, NODE_NO_WARNINGS: '1' } as NodeJS.ProcessEnv
      if (config.get('dataDir')) env.REVIEWHUB_HOME = config.get('dataDir')
      env.REVIEWHUB_CODEX = executableFor(defaultAI)
      env.REVIEWHUB_CLAUDE = executableFor({ provider: 'claude', model: '' })

      const child = spawn(
        config.get<string>('node', 'node'),
        [context.asAbsolutePath('dist/cli.js'), 'rpc', ...(repo ? ['--repo', repo] : [])],
        { env, windowsHide: true, stdio: 'pipe' },
      )
      let out = '',
        error = ''
      child.stdout.setEncoding('utf8').on('data', (s) => (out += s))
      child.stderr.setEncoding('utf8').on('data', (s) => {
        error += s
        if (!progress) return
        const lines = error.split('\n')
        error = lines.pop()!
        for (const line of lines) {
          try {
            progress(JSON.parse(line).message)
          } catch {
            error = line + '\n' + error
          }
        }
      })
      child.once('error', () =>
        reject(Error('无法启动 Node.js，请检查仓库所在机器上的 reviewhub.node 设置。')),
      )
      child.once('close', (code) => {
        if (code) return reject(Error(error.trim().slice(-800) || '请检查仓库所在机器的 Node.js 和 Git。'))
        try {
          resolve(JSON.parse(out))
        } catch {
          reject(Error('仓库所在机器返回了无效数据。'))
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
    ensure(r, '请先新建或切换审查。')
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
    if (!r) {
      for (const thread of threads.keys()) thread.dispose()
      threads.clear()
      return
    }
    const keep = new Set<string>()
    for (const c of r.comments) {
      const a = latest(c)
      const frozen = r.readOnly || a.status === 'historical'
      const u = frozen
        ? ws.textDocuments.find((d) => {
            const meta = virtualSources.get(d.uri.toString())
            return (
              meta &&
              meta.id === r?.id &&
              meta.path === a.path &&
              meta.historical === (a.status === 'historical')
            )
          })?.uri
        : uri(a.path)
      if (!u) continue
      const doc = ws.textDocuments.find((d) => d.uri.toString() === u.toString())
      if (
        ['outdated', 'ambiguous'].includes(a.status) ||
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
      }
      thread.contextValue = c.ai?.pending ? 'aiPending' : 'saved'
      thread.label = zh(c.severity) + ' · ' + (c.ai?.pending ? 'AI 待确认' : zh(c.status))
      thread.state =
        c.status === 'resolved' ? v.CommentThreadState.Resolved : v.CommentThreadState.Unresolved
      thread.comments = [
        {
          author: c.ai ? 'AI 初审' : '审查人',
          body: c.ai ? c.body + '\n\n依据 · ' + c.ai.document + ' · ' + c.ai.rule : c.body,
        },
        ...c.replies,
      ].map((x) => ({
        body: x.body,
        mode: v.CommentMode.Preview,
        author: { name: zh(x.author) },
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
    if (
      !p ||
      !r ||
      r.readOnly ||
      !showWorkingChanges(r.scopes, p) ||
      !r.files.some((f) => f.path === p && !f.skip && f.status !== 'unchanged')
    )
      return
    const diff = await rpc('compare', { path: p })
    if (!r || id !== r.id || !showWorkingChanges(r.scopes, p) || hash(doc.getText()) !== diff.hash) return
    editor.setDecorations(
      highlights,
      diff.hunks.map((h: any) => new v.Range(h.start, 0, h.start + Math.max(0, h.count - 1), 0)),
    )
  }
  const byPath = new Map<string, Item>()
  function revealActive(editor = active()) {
    if (!tree.visible || !editor || !r) return
    const u = editor.document.uri
    const meta = virtualSources.get(u.toString())
    const p = meta && meta.id === r.id ? meta.path : relative(u)
    const file = p && byPath.get(p)
    if (file && !tree.selection.includes(file))
      void tree.reveal(file, { select: true, focus: false, expand: false }).then(undefined, () => {})
  }
  context.subscriptions.push(
    tree.onDidChangeVisibility((e) => {
      if (e.visible) revealActive()
    }),
  )
  async function reload(
    refresh = false,
    supplied?: { review: Review; sources: Iterable<string>; tasks: Task[] },
  ) {
    if (!r) return
    const id = r.id
    const data =
      supplied ??
      (await rpc(refresh && r.status === 'active' ? 'refresh' : 'state', { id, includeSources: true }))
    if (r?.id !== id) return
    if (
      tasks.some(
        (t) =>
          ['running', 'queued'].includes(t.state) &&
          data.tasks.some((n: Task) => n.id === t.id && !['running', 'queued'].includes(n.state)),
      )
    )
      void win.showInformationMessage('ReviewHub · 任务已更新，请在「任务」中查看结果。')
    const needsReview = new Set<string>(
      data.review.files
        .filter((f: Review['files'][number]) => f.progress === 'needs_rereview')
        .map((f: Review['files'][number]) => f.path),
    )
    if (
      r.current !== data.review.current &&
      r.files.some((f) => f.progress === 'reviewed' && needsReview.has(f.path))
    ) {
      void win.showInformationMessage('ReviewHub · 已审文件发生变化，请检查标记为「需复审」的文件。')
    }
    const refreshRanges =
      r.current !== data.review.current || r.status !== data.review.status || sources.size === 0
    if (r.updatedAt > data.review.updatedAt) return
    r = data.review as Review
    sources = new Set(data.sources)
    if (refreshRanges) controller.commentingRangeProvider = ranges
    if (refreshRanges || repository?.reviewId !== r.id) repository = new RepositoryIndex(r.id, sources)
    included = new Set(r.files.map((f) => f.path))
    browser.description = (r.readOnly ? '快照 · ' : '') + sources.size + ' 个文件'
    void cmd.executeCommand('setContext', 'reviewhub.hasReview', true)
    repositoryChange.fire()
    editorContext(active())
    tasks = data.tasks
    chat.update(r, tasks)
    void cmd.executeCommand('setContext', 'reviewhub.canAdd', !r.readOnly && r.status === 'active')
    const pending = r.comments.filter((c) => c.status !== 'resolved').length
    status.text = '$(comment-discussion) ' + r.title + ' · ' + pending + ' 条未解决'
    status.command = 'reviewhub.session.focus'
    status.show()
    tree.title = r.title + ' · ' + zh(r.status)
    const pendingAI = r.comments.filter((c) => c.ai?.pending)
    const commentItem = (c: Comment) => {
      const a = latest(c)
      return item(
        c.ai?.pending ? 'aiPending' : c.ai && c.status === 'draft' ? 'aiDraft' : 'comment',
        c.body,
        c.status === 'resolved' ? 'check' : c.ai ? 'sparkle' : 'comment',
        {
          id: c.id,
          path: a.path,
          action: 'comments',
          detail: c.ai
            ? [
                zh(c.severity),
                c.ai.pending ? '待确认' : zh(c.status),
                a.path + ' · L' + (a.range.startLine + 1),
                c.ai.rule,
              ].join(' · ')
            : [zh(c.status), zh(a.status)].join(' · '),
        },
      )
    }
    const linked = standards.linked(r)
    const counts = new Map<string, number>()
    for (const c of r.comments) {
      const p = latest(c).path
      counts.set(p, (counts.get(p) || 0) + 1)
    }
    const profile = projectAI.get(r)
    items = [
      item('ai', profile ? displayAI(profile) : '设置项目 AI 与模型', 'settings-gear', {
        action: 'configureAI',
      }),
      item('chat', '修复对话', 'comment-discussion', {
        action: 'chat',
        detail: tasks.some((t) => t.state === 'running') ? '执行中' : undefined,
      }),
      item('standard', linked ? '审查规范 · ' + path.basename(linked.fsPath) : '关联审查规范', 'book', {
        action: 'standard',
        detail: linked?.fsPath,
      }),
      ...(pendingAI.length ? [group('AI 初审 · 待确认', 'sparkle', pendingAI.map(commentItem))] : []),
      item(
        r.status === 'active' && !r.readOnly ? 'scopeGroup' : 'group',
        '审查范围 · ' + r.scopes.length,
        'target',
        {
          children: r.scopes.map((s, index) =>
            item('scope', s.path || zh(s.kind), s.kind === 'file' ? 'file' : 'folder', {
              index,
              detail: s.path ? zh(s.kind) : undefined,
            }),
          ),
        },
      ),
      group(
        '审查文件 · ' + r.files.filter((f) => f.progress === 'reviewed').length + ' 个已审',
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
            {
              path: f.path,
              detail: [
                counts.has(f.path) ? counts.get(f.path) + ' 条评论' : '',
                (f.skip && zh(f.skip)) || [zh(f.status), zh(f.progress)].join(' · '),
              ]
                .filter(Boolean)
                .join(' · '),
              action: 'source',
            },
          ),
        ),
      ),
      group('评论', 'comment-discussion', r.comments.filter((c) => !c.ai?.pending).map(commentItem)),
      group(
        '任务',
        'tasklist',
        [...tasks]
          .reverse()
          .map((t) =>
            item(
              'task',
              zh(t.mode) + ' · ' + t.payload.comments.length + ' 条评论',
              t.warnings.length ? 'warning' : 'tasklist',
              { id: t.id, detail: zh(t.state) + ' · ' + t.id.slice(0, 8), action: 'status' },
            ),
          ),
      ),
    ]
    byPath.clear()
    for (const group of items)
      for (const node of group.children ?? []) if (node.kind === 'file') byPath.set(node.path!, node)
    change.fire()
    revealActive()
    syncThreads()
    if (refreshRanges || refresh)
      await Promise.all(win.visibleTextEditors.map((editor) => decorate(editor)))
  }
  async function chooseRoot(u?: v.Uri) {
    const folders = ws.workspaceFolders || []
    const folder = u
      ? ws.getWorkspaceFolder(u)
      : folders.length === 1
        ? folders[0]
        : await win.showWorkspaceFolderPick()
    ensure(folder, '请先打开 Git 仓库文件夹。')
    return folder.uri
  }
  async function activateReview(next: Review, base: v.Uri, initial?: any) {
    if (next.id !== r?.id) {
      questions.dispose()
      chat.dispose()
      selectionMark = undefined
    }
    sources.clear()
    root = base.with({ path: v.Uri.file(next.root).path })
    r = next
    tasks = []
    await context.workspaceState.update('review', { id: r.id, folder: base.toString() })
    await reload(!initial, initial)
    await cmd.executeCommand('reviewhub.session.focus')
  }
  async function start(kind: string, u?: v.Uri, selection?: v.Uri[]) {
    const adding = kind === 'add' ? review() : undefined
    if (adding) ensure(!adding.readOnly && adding.status === 'active', '只能向进行中的工作树审查添加范围。')
    const base = kind === 'add' ? root! : await chooseRoot(u instanceof v.Uri ? u : undefined)
    if (kind === 'switch') {
      const list = await rpc('list', {}, base.fsPath)
      const pick =
        list.length === 1
          ? list[0]
          : await win.showQuickPick(
              list.map((x: Review) => ({
                label: x.title,
                description: zh(x.status) + ' ' + x.id.slice(0, 8),
                id: x.id,
              })) as { label: string; id: string }[],
            )
      if (pick) await activateReview((await rpc('state', { id: pick.id }, base.fsPath)).review, base)
      return
    }
    const scopes: Scope[] = []
    if (kind === 'new') {
      const choice = await win.showQuickPick(
        [
          { label: '工作树改动', value: 'working' },
          { label: '模块', description: '跨目录勾选多个文件夹和文件', value: 'module' },
          { label: '指定文件', description: '可跨目录多选', value: 'files' },
          { label: '工作树改动 + 模块', value: 'combined' },
          { label: '整个仓库', value: 'repository' },
          { label: '暂存区', value: 'staged' },
          { label: '对比两次提交', value: 'commit' },
          { label: '从分支共同祖先对比', value: 'branch' },
        ] as const,
        { title: '新建审查', placeHolder: '选择审查范围' },
      )
      if (!choice) return
      kind = choice.value
      if (choice.value === 'combined') {
        scopes.push({ kind: 'working' })
        kind = 'module'
      } else if (choice.value === 'repository' || choice.value === 'staged') {
        scopes.push({ kind: choice.value })
      } else if (choice.value === 'commit' || choice.value === 'branch') {
        const a = await win.showInputBox({ prompt: '基准分支或提交' })
        if (!a) return
        const b = await win.showInputBox({ prompt: '目标分支或提交' })
        if (!b) return
        scopes.push({ kind: choice.value, base: a, target: b, mergeBase: choice.value === 'branch' })
      }
    }
    if (kind === 'working') scopes.push({ kind: 'working' })
    if (['module', 'files', 'add'].includes(kind)) {
      const selected =
        selection?.length && selection.every((x) => x instanceof v.Uri)
          ? selection
          : u instanceof v.Uri
            ? [u]
            : []
      if (selected.length) {
        const info = await rpc('identity', {}, base.fsPath)
        for (const file of selected) {
          ensure(
            file.authority === base.authority && file.scheme === base.scheme,
            '请选择同一台机器上的文件。',
          )
          const rel = path.relative(info.root, file.fsPath)
          ensure(
            !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep),
            '请选择同一个 Git 仓库内的文件或文件夹。',
          )
          const p = rel.split(path.sep).join('/')
          const dir = (await ws.fs.stat(file)).type === v.FileType.Directory
          scopes.push(!p ? { kind: 'repository' } : { kind: dir ? 'directory' : 'file', path: p })
        }
      } else {
        const paths: string[] = await rpc('scopePaths', {}, base.fsPath)
        const choices = moduleChoices(paths, adding?.scopes, kind === 'files')
        ensure(choices.length, '仓库中没有可添加的路径。')
        const picked = await win.showQuickPick(
          choices.map((scope) => ({
            label: scope.path + (scope.kind === 'directory' ? '/' : ''),
            iconPath: scope.kind === 'directory' ? v.ThemeIcon.Folder : v.ThemeIcon.File,
            scope,
          })),
          {
            canPickMany: true,
            title: adding ? '添加审查范围' : kind === 'files' ? '选择文件' : '选择模块范围',
            placeHolder: '搜索路径并勾选，可清空搜索继续选，按 Enter 确认',
          },
        )
        if (!picked?.length) return
        for (const entry of picked) scopes.push(entry.scope)
      }
    }
    if (adding) {
      ensure(adding.id === r?.id, '审查已切换，请重新选择。')
      await rpc('addScope', { scopes })
      await reload()
      return
    }
    const title = await win.showInputBox({
      prompt: '审查名称',
      value:
        scopes
          .slice(0, 3)
          .map((x) => x.path || zh(x.kind))
          .join(' + ') + (scopes.length > 3 ? ' 等 ' + scopes.length + ' 项' : ''),
    })
    if (title) {
      const data = await rpc('create', { title, scopes, includeSources: true }, base.fsPath)
      const created = data.review
      await activateReview(created, base, data)
      if (r?.id === created.id && standards.linked(created)) await runInspection()
    }
  }
  async function selectComment(x?: any) {
    const id = threads.get(x) || x?.id
    return (
      review().comments.find((c) => c.id === id) ||
      (
        await win.showQuickPick(
          review().comments.map((c) => ({
            label: c.body,
            description: zh(c.status),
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
          [...tasks]
            .reverse()
            .map((t) => ({ label: zh(t.state) + ' · ' + zh(t.mode), description: t.id, t })),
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
    await cmd.executeCommand('vscode.diff', left, right, (t ? '修复' : '审查') + ' · ' + p)
    syncThreads()
  }
  async function open(p: string) {
    const f = review().files.find((f) => f.path === p)
    ensure(!f?.skip, '已跳过 · ' + zh(f?.skip ?? ''))
    const current = review()
    if (current.readOnly) return diff(p)
    if (f?.status === 'deleted') {
      if (showWorkingChanges(current.scopes, p)) return diff(p)
      const { before } = await rpc('compare', { path: p })
      ensure(current.id === r?.id, '审查已切换。')
      const u = virtual(p, before)
      virtualSources.set(u.toString(), { id: current.id, path: p, historical: true })
      return win.showTextDocument(u)
    }
    await rpc('validate', { path: p })
    return win.showTextDocument(uri(p))
  }
  async function browse(entry: RepositoryEntry) {
    const current = review()
    ensure(entry.reviewId === current.id && sources.has(entry.path), '文件列表已变化，请刷新后重新选择。')
    if (current.readOnly) {
      const text = await rpc('snapshotSource', { path: entry.path })
      ensure(r?.id === current.id, '审查已切换。')
      const u = virtual(entry.path, text)
      virtualSources.set(u.toString(), { id: current.id, path: entry.path, historical: false })
      return win.showTextDocument(u)
    }
    const target = uri(entry.path)
    await rpc('validate', { path: entry.path })
    ensure(r?.id === current.id, '审查已切换。')
    return win.showTextDocument(target, { preview: true })
  }
  async function findFile() {
    const choices = (repository?.files ?? []).map((entry) => ({
      label: entry.path,
      description: included.has(entry.path) ? '已加入审查' : undefined,
      entry,
    }))
    const pick = await win.showQuickPick(choices, {
      title: '查找仓库文件',
      placeHolder: '搜索文件名或路径，打开文件不会改变审查范围',
    })
    if (pick) return browse(pick.entry)
  }
  const questions = new QuestionPanel(context, async (p, line, column) => {
    ensure(sources.has(p), '引用超出可用源码范围。')
    await rpc('validate', { path: p })
    const editor = await win.showTextDocument(uri(p), { viewColumn: column, preview: true })
    const pos = editor.document.validatePosition(new v.Position(line - 1, 0))
    editor.selection = new v.Selection(pos, pos)
    editor.revealRange(new v.Range(pos, pos), v.TextEditorRevealType.InCenterIfOutsideViewport)
  })
  context.subscriptions.push(questions)
  async function launch(t: Task) {
    const target = review()
    ensure(
      t.reviewId === target.id && t.state === 'queued' && t.mode !== 'manual',
      '请选择当前审查中排队的 AI 任务。',
    )
    if (!tasks.some((x) => x.id === t.id)) tasks.push(t)
    chat.show(target, tasks)
    try {
      const result = await rpc('task.run', { id: t.id }, target.root, (message) => {
        if (r?.id !== t.reviewId) return
        const live = tasks.find((x) => x.id === t.id)
        if (live) {
          live.state = 'running'
          live.events.push({ at: new Date().toISOString(), type: 'chat ' + message })
          chat.update(r, tasks)
        }
      })
      log.appendLine(zh(t.mode) + ' ' + t.id + ' · ' + result.state)
      if (result.state !== 'succeeded')
        void win.showWarningMessage(
          'ReviewHub · ' + zh(result.state) + ' · ' + zh(result.warnings[0] || '请查看修复对话。'),
        )
      else void win.showInformationMessage('ReviewHub · 修复完成，请验收。')
    } finally {
      if (r?.id === t.reviewId) await reload()
    }
  }
  async function dispatch(comments: Comment[], manual = false) {
    ensure(comments.length, '没有待修复的草稿。')
    const target = review()
    ensure(target.status === 'active' && !target.readOnly, '只有进行中的工作树审查可以修复。')
    const ai = manual ? undefined : (projectAI.get(target) ?? (await projectAI.configure(target)))
    if (!manual && !ai) return
    ensure(target.id === r?.id, '审查已切换。')
    const t: Task = await rpc('enqueue', {
      id: target.id,
      ids: comments.map((c) => c.id),
      expected: comments.map((c) => ({
        id: c.id,
        revision: c.revision,
        path: latest(c).path,
        hash: latest(c).contentHash,
      })),
      mode: ai?.provider ?? 'manual',
      ai,
      key: randomUUID(),
    })
    ensure(target.id === r?.id, '审查已切换，任务仍在排队。')
    if (!manual) {
      if (t.state === 'queued') void launch(t).catch(fail)
      else chat.show(target, tasks)
    } else if (await win.showInformationMessage('手动任务已创建，等待领取。', '复制提示词'))
      await v.env.clipboard.writeText(await rpc('task.export', { id: t.id, format: 'markdown' }))
    await reload()
  }
  async function save(kind: string, input?: v.CommentReply) {
    if (kind === 'reply') ensure(input && threads.has(input.thread), '评论已变化，请重新打开讨论。')
    if (input?.thread && threads.has(input.thread)) {
      await rpc('comment.reply', { id: threads.get(input.thread), body: input.text, human: true })
      await reload()
      return
    }
    const editor = active(),
      doc = input ? await ws.openTextDocument(input.thread.uri) : editor?.document
    const snapshot = doc && virtualSources.get(doc.uri.toString())
    if (snapshot) ensure(snapshot.id === review().id, '请切回原审查。')
    const selection = input ? input.thread.range : editor?.selection,
      p = snapshot?.path || relative(doc?.uri)
    ensure(
      doc && selection && p && (snapshot || canComment(doc.uri)),
      '请选择当前仓库中的源码。外部库和已忽略文件不支持评论。',
    )
    ensure(!doc.isDirty, '评论前请先保存文件。')
    const reviewId = review().id
    const version = doc.version,
      text = doc.getText()
    const start = selection.isEmpty ? doc.lineAt(selection.start.line).range.start : selection.start
    const end = selection.isEmpty ? doc.lineAt(selection.end.line).range.end : selection.end
    const previous = kind === 'reanchor' ? await selectComment() : undefined
    if (kind === 'reanchor' && !previous) return
    const body = input?.text || previous?.body || (await win.showInputBox({ prompt: '输入审查意见' }))
    if (!body) return
    const severity = previous?.severity || 'note'
    const action = input
      ? kind
      : previous || snapshot?.historical || review().readOnly
        ? 'save'
        : await win.showQuickPick(['保存评论', '立即解决 · AI 修复'], {
            title: '如何处理这条评论？',
          })
    if (!action) return
    ensure(reviewId === r?.id, '审查已切换，请重新选择。')
    ensure(version === doc.version && !doc.isDirty, '源码已变化，请重新选择。')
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
    if (reviewId !== r?.id) return
    if ((action === 'send' || action === '立即解决 · AI 修复') && !r.readOnly && !snapshot?.historical) {
      try {
        await dispatch([c])
      } finally {
        if (!r?.comments.some((x) => x.id === c.id)) await reload()
      }
    } else await reload()
  }
  async function runInspection() {
    try {
      await standards.run(review(), root!, rpc, () => r?.id, projectAI.get(review()) ?? defaultAI)
    } finally {
      await reload()
    }
  }
  let selectionMark: { doc: v.TextDocument; line: number; version: number; id: string } | undefined
  function commentShortcut(k: string) {
    const editor = active()
    ensure(editor, '请打开源码文件。')
    const doc = editor.document
    if (k === 'markRange') {
      const line = editor.selection.active.line
      if (
        selectionMark?.doc !== doc ||
        selectionMark.version !== doc.version ||
        selectionMark.id !== review().id
      ) {
        selectionMark = { doc, line, version: doc.version, id: review().id }
        win.setStatusBarMessage(
          'ReviewHub · 已标记第 ' + (line + 1) + ' 行，移到终点后再次执行「选取评论范围」',
          8000,
        )
        return
      }
      const start = doc.lineAt(Math.min(selectionMark.line, line)).range.start
      const end = doc.lineAt(Math.max(selectionMark.line, line)).range.end
      selectionMark = undefined
      editor.selection = new v.Selection(start, end)
      return
    }
    if (k === 'compose') {
      selectionMark = undefined
      if (editor.selection.isEmpty) {
        const line = doc.lineAt(editor.selection.active.line).range
        editor.selection = new v.Selection(line.start, line.end)
      }
      if (canComment(doc.uri)) return cmd.executeCommand('workbench.action.addComment')
      return save('comment')
    }
    const matching = [...threads.keys()].filter((t) => t.uri.toString() === doc.uri.toString())
    const state = v.CommentThreadCollapsibleState
    const target =
      k === 'toggleThread'
        ? matching.filter(
            (t) =>
              t.range.start.line <= editor.selection.active.line &&
              t.range.end.line >= editor.selection.active.line,
          )
        : matching
    ensure(target.length, k === 'toggleThread' ? '当前行没有评论。' : '当前文件没有评论。')
    const expand =
      k === 'expandThreads' ||
      (k === 'toggleThread' && target.some((t) => t.collapsibleState !== state.Expanded))
    for (const t of target) t.collapsibleState = expand ? state.Expanded : state.Collapsed
  }
  async function clearReview() {
    r = undefined
    root = undefined
    repository = undefined
    tasks = []
    items = []
    selectionMark = undefined
    byPath.clear()
    sources.clear()
    included.clear()
    questions.dispose()
    chat.dispose()
    standards.dispose()
    status.hide()
    tree.title = '代码审查'
    syncThreads()
    change.fire()
    repositoryChange.fire()
    editorContext(active())
    controller.commentingRangeProvider = ranges
    for (const e of win.visibleTextEditors) e.setDecorations(highlights, [])
    await context.workspaceState.update('review', undefined)
    await cmd.executeCommand('setContext', 'reviewhub.hasReview', false)
    await cmd.executeCommand('setContext', 'reviewhub.canAdd', false)
  }
  async function command(k: string, x?: any, multi?: any[]) {
    if (k === 'configureAI' || k === 'deleteReview') {
      const folder = root ?? (await chooseRoot())
      if (k === 'configureAI') {
        const project = r ?? (await rpc('identity', {}, folder.fsPath))
        if (await projectAI.configure(project)) {
          questions.dispose()
          await reload()
        }
        return
      }
      const list: Review[] = await rpc('list', {}, folder.fsPath)
      ensure(list.length, '当前项目还没有审查。')
      const choice = await win.showQuickPick(
        list.map((x) => ({
          label: x.title,
          id: x.id,
          description: (x.id === r?.id ? '当前 · ' : '') + zh(x.status) + ' · ' + x.id.slice(0, 8),
          detail: new Date(x.updatedAt).toLocaleString(),
        })),
        { title: '选择要清理的审查' },
      )
      if (
        !choice ||
        !(await win.showWarningMessage(
          '永久删除「' + choice.label + '」？',
          {
            modal: true,
            detail:
              '会清理本次审查的评论、任务、对话及独占快照。保留工作树文件、项目设置和其他审查。此操作无法撤销。',
          },
          '删除审查',
        ))
      )
        return
      const result = await rpc('deleteReview', { id: choice.id, human: true }, folder.fsPath)
      if (choice.id === r?.id) await clearReview()
      if (result.leftovers.length)
        void win.showWarningMessage('部分任务目录未能清理 · ' + result.leftovers.join('、'))
      else void win.showInformationMessage('已删除审查 · ' + choice.label)
      return
    }
    if (k === 'chat') return chat.show(review(), tasks)
    if (k === 'report') return generateReport(review(), projectAI.get(review()) ?? defaultAI)

    if (k === 'standard') {
      const folder = root ?? (await chooseRoot())
      const project = r ?? (await rpc('identity', {}, folder.fsPath))
      await standards.configure(project, folder.with({ path: v.Uri.file(project.root).path }))
      await reload()
      return
    }
    if (k === 'inspect') return runInspection()
    if (['markRange', 'compose', 'toggleThread', 'expandThreads', 'collapseThreads'].includes(k))
      return commentShortcut(k)

    if (['new', 'working', 'module', 'files', 'add', 'switch'].includes(k)) return start(k, x, multi)
    const current = review()
    if (k === 'refresh') return reload(true)
    if (k === 'findFile') return findFile()
    if (k === 'browse') return browse(x)
    if (k === 'includeFile') {
      ensure(
        x?.reviewId === current.id &&
          !current.readOnly &&
          current.status === 'active' &&
          (x.directory ? repository?.children(x).length : sources.has(x.path)),
        '请选择当前工作树中的文件或文件夹。',
      )
      if (x.directory || !included.has(x.path)) {
        await rpc('addScope', { scopes: [{ kind: x.directory ? 'directory' : 'file', path: x.path }] })
        await reload()
      }
      return
    }
    if (k === 'remove') {
      const index =
        x?.index ??
        (
          await win.showQuickPick(
            current.scopes.map((s, index) => ({ label: s.path || zh(s.kind), index })),
          )
        )?.index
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
      ensure(editor && doc && p && canComment(doc.uri), '请选择当前审查仓库中的源码。')
      ensure(!doc.isDirty, '提问前请先保存文件。')
      const selection = editor.selection.isEmpty
        ? doc.lineAt(editor.selection.active.line).range
        : editor.selection
      const text = doc.getText(selection)
      ensure(text.length <= 16000, '选区最多支持 16,000 个字符。')
      await rpc('validate', { path: p })
      ensure(current.id === r?.id, '审查已切换。')
      questions.show(
        current.root,
        { path: p, line: selection.start.line + 1, end: selection.end.line + 1, text },
        projectAI.get(current) ?? defaultAI,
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
        '标记为已审前请先保存文件。',
      )
      ensure(r?.id === current.id, '审查已切换。')
      const updated = await rpc('reviewed', { path: p, snapshot: current.current })
      if (r?.id === current.id) await reload(false, { review: updated, sources, tasks })
      return
    }
    if (['accept', 'delete'].includes(k)) {
      const c = current.comments.find((c) => c.id === (threads.get(x) ?? x?.id))
      ensure(c?.ai, '请选择 AI 初审问题。')
      if (
        k === 'delete' &&
        !(await win.showWarningMessage('删除这条 AI 评论和回复？', { modal: true, detail: c.body }, '删除'))
      )
        return
      await rpc('comment.' + k, { id: c.id, revision: c.revision, human: true })
      await reload()
      return
    }
    if (['comments', 'resolve', 'reopen', 'edit'].includes(k)) {
      const c = await selectComment(x)
      if (!c) return
      if (k === 'comments') {
        const a = latest(c)
        if (['ambiguous', 'outdated'].includes(a.status))
          return win.showTextDocument(virtual('anchor.json', JSON.stringify(c, null, 2)))
        let editor
        if (current.readOnly || a.status === 'historical') {
          const f = current.files.find((f) => f.path === a.path || f.from === a.path)
          if (!f) return win.showTextDocument(virtual('anchor.json', JSON.stringify(c, null, 2)))
          const compare = await rpc('compare', { path: f.path })
          const historical = a.status === 'historical'
          const u = virtual(a.path, historical ? compare.before : compare.after)
          virtualSources.set(u.toString(), { id: current.id, path: a.path, historical })
          editor = await win.showTextDocument(u)
          syncThreads()
        } else editor = await open(a.path)
        if (editor && hash(editor.document.getText()) === a.contentHash) {
          editor.selection = new v.Selection(range(a.range).start, range(a.range).end)
          editor.revealRange(range(a.range))
          const thread = [...threads].find(([, id]) => id === c.id)?.[0]
          if (thread) thread.collapsibleState = v.CommentThreadCollapsibleState.Expanded
        }
        return
      }
      const body =
        k === 'edit'
          ? await win.showInputBox({
              value: c.body,
              prompt: c.ai?.pending ? '修改问题描述，保存后仍需采纳' : '编辑评论',
            })
          : undefined
      if (k === 'edit' && !body) return
      await rpc('comment.' + k, { id: c.id, human: true, body })
    }
    if (k === 'all' || k === 'selected' || k === 'manual') {
      let pending = current.comments.filter(
        (c) => c.status === 'draft' && !c.ai?.pending && latest(c).status !== 'historical',
      )
      if (k === 'selected' || k === 'manual') {
        const ids = (multi?.length ? multi : tree.selection.length ? tree.selection : [x])
          .filter((i) => i?.kind === 'comment' || i?.kind === 'aiDraft')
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
      ensure(current.id === r?.id, '审查已切换。')
      if (pending.length || k === 'all') return dispatch(pending, k === 'manual')
      return
    }
    if (['fix', 'status', 'copy', 'export', 'cancel', 'run'].includes(k)) {
      const t = await selectTask(x)
      if (!t) return
      if (k === 'status') return win.showTextDocument(virtual('task.json', JSON.stringify(t, null, 2)))
      if (k === 'fix') {
        ensure(t.changes?.length, '未检测到改动。')
        const p = await win.showQuickPick(t.changes.map((c) => c.path))
        if (p) return diff(p, t)
      }
      if (k === 'copy')
        await v.env.clipboard.writeText(await rpc('task.export', { id: t.id, format: 'markdown' }))
      if (k === 'export') {
        const dir = await rpc('task.pack', { id: t.id })
        await v.env.clipboard.writeText(dir)
        void win.showInformationMessage('已复制工作区路径 · ' + dir)
      }
      if (
        k === 'cancel' &&
        (await win.showWarningMessage(
          '确认取消任务？请确保手动写入已停止。已有改动将保留。',
          { modal: true },
          '取消任务',
        ))
      )
        await rpc('task.cancel', { id: t.id, confirm: true })
      if (
        k === 'run' &&
        (await win.showWarningMessage(
          '运行 ' +
            zh(t.mode) +
            ' · ' +
            (t.model || '默认模型') +
            '？ ' +
            current.root +
            '。仅在运行后检查修改范围。',
          { modal: true, detail: t.payload.fixScope.allowedPaths.join('\n') },
          '运行',
        ))
      )
        return launch(t)
    }
    if (k === 'complete') {
      await reload(true)
      const session = review()
      if (
        await win.showWarningMessage(
          '确认完成审查？',
          {
            modal: true,
            detail:
              session.comments.filter((c) => c.status !== 'resolved').length +
              ' 条评论未解决 · ' +
              session.files.filter((f) => f.progress !== 'reviewed').length +
              ' 个文件待审或需复审',
          },
          '完成审查',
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
      revealActive(e)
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
    const pollId = r.id
    try {
      const state = await rpc('poll', { updatedAt: r.updatedAt, states: tasks.map((t) => t.state) })
      if (!state || pollId !== r?.id) return
      if (
        state.review.updatedAt !== r.updatedAt ||
        JSON.stringify(state.tasks.map((t: Task) => t.state)) !== JSON.stringify(tasks.map((t) => t.state))
      )
        await reload(false, state)
      else {
        tasks = state.tasks
        chat.update(r, tasks)
      }
    } catch (e: any) {
      if (e.message === 'Unknown reviews ID' && r?.id === pollId) await clearReview()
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
      .catch((error) => {
        if (error.message === 'Unknown reviews ID' && !r)
          void context.workspaceState.update('review', undefined)
        else fail(error)
      })
  log.appendLine('Workspace host ' + process.platform + ' · ' + (v.env.remoteName || 'local'))
}
