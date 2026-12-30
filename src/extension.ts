import * as v from 'vscode'
import { zh } from './labels'
import { ReviewTree, item, type Item } from './reviewTree'
import { WorktreeSessions } from './worktrees'
import { exclusionFilter, extensionLabel, type exclusionChoices, type Exclusions } from './exclusions'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  RepositoryIndex,
  RepositoryEntry,
  moduleChoices,
  selectedFiles,
  nextFile,
  showWorkingChanges,
  commentSpans,
} from './repository'
import { ProjectAI, generateReport, executableFor } from './projectAI'
import { defaultAI, displayAI, displayModel } from './providers'
import { canContinue, followTargets } from './followUp'
import { pickRepairs, singleDraft } from './repairSelection'
import { functionsIn } from './editorPreview'
import { preview, type Bounds } from './sourcePreview'
import { interactiveOps } from './interactiveOps'
import { RepairWorker, ReviewWorker } from './repairWorker'
import type { Progress } from './codexSession'
import { acceptanceQueue, verificationPrompt } from './acceptance'
import { ask } from './ask'
import { FixChat } from './chat'
import { repairQuestionSource } from './chatView'
import { DiffView } from './diffView'
import { DiffPage, type Comparison } from './diffPage'
import { CommitPicker } from './commitPicker'
import { branchSummary, chooseBase, chooseBranch, reviewModes } from './reviewModes'
import { Standards } from './standards'
import { ThreadTabs } from './threadTabs'
import { QuestionPanel } from './questions'
import {
  hash,
  check as ensure,
  checkout,
  removableScope,
  last as latest,
  type AddComment,
  type Review,
  type Task,
  type Comment,
  type Range,
  type Scope,
  type FollowUp,
} from './model'

type ReviewState = { review: Review; sources: Iterable<string>; tasks: Task[] }
type CommentUpdate =
  | (ReviewState & { commentId?: string })
  | { reviewId: string; comment: Comment; updatedAt: string; previousUpdatedAt: string }
type CommentWrite =
  | ({ op: 'add' } & AddComment)
  | { op: 'comment.edit' | 'comment.reply'; id: string; body: string; revision?: number }

const win = v.window,
  ws = v.workspace,
  cmd = v.commands
const active = () => win.activeTextEditor
const range = (r: Range) => new v.Range(r.startLine, r.startColumn, r.endLine, r.endColumn)

export function activate(context: v.ExtensionContext) {
  const log = win.createOutputChannel('ReviewHub'),
    status = win.createStatusBarItem(v.StatusBarAlignment.Left, 5)
  const controller = v.comments.createCommentController('reviewhub', 'ReviewHub')
  const standards = new Standards(context)
  const worktrees = new WorktreeSessions(context, rpc)
  const commits = new CommitPicker(context)
  context.subscriptions.push(commits)
  const projectAI = new ProjectAI(context)
  const worker = new RepairWorker()
  const interactive = new ReviewWorker()
  context.subscriptions.push(worker, interactive)
  const queuedInputs = new Map<string, Map<string, string>>()
  const steering = new Set<string>()
  const chat = new FixChat(context, {
    stop: stopTask,
    input(taskId) {
      return {
        queuedByComment: Object.fromEntries(queuedInputs.get(taskId) ?? []),
        acceptsInput: streamingTasks.has(taskId),
      }
    },
    askSeparate(commentId, text) {
      const current = review()
      questions.show(
        aiRoot(current),
        repairQuestionSource(tasks, commentId),
        projectAI.forQuestions(current),
        undefined,
        text,
      )
    },
    async supplement(taskId, text, steer, commentId) {
      const current = review()
      const t = tasks.find((x) => x.id === taskId && x.reviewId === current.id)
      ensure(
        t &&
          t.payload.comments.some((c) => c.id === commentId) &&
          !t.cancelRequested &&
          streamingTasks.has(taskId) &&
          ['running', 'queued'].includes(t.state),
        '本次修复已结束。请检查结果后发送。',
      )
      if (steer) {
        ensure(text && steering.has(taskId), '本次修复已无法实时接收补充，请核对后重试。')
        await worker.steer(taskId, text, commentId)
        if (r?.id === current.id) await reload()
        return
      }
      const queued = queuedInputs.get(taskId) ?? new Map<string, string>()
      const combined = [queued.get(commentId), text].filter(Boolean).join('\n')
      ensure(!text || combined.length <= 4000, '本次修复排队补充累计不能超过 4000 字。')
      if (text) queued.set(commentId, combined)
      else queued.delete(commentId)
      queuedInputs.set(taskId, queued)
      chat.update(current, tasks)
    },
    review(taskId, commentId) {
      if (queue.get(commentId)?.task.id === taskId) void inspectFix(commentId).catch(fail)
    },
    open(taskId, file) {
      const task = tasks.find((t) => t.id === taskId && t.reviewId === r?.id)
      if (!task) return
      if (file === undefined) void showCode(virtual('task.json', JSON.stringify(task, null, 2))).catch(fail)
      else if (task.changes?.some((c) => c.path === file)) {
        // If a frozen comparison could not absorb a repair, show its real working tree changes.
        if (task.inspection && r?.readOnly && !r.branch?.checkout && !r.repairedPaths?.includes(file))
          void diff(file, { related: true }).catch(fail)
        else void referenceDiff(file)?.catch(fail)
      }
    },
    async context(id) {
      const task = tasks.find((t) => t.id === id && t.reviewId === r?.id)
      if (!task) return {}
      const symbols: Record<string, Bounds> = {}
      const files = new Map(ws.textDocuments.map((doc) => [relative(doc.uri), doc]))
      const open = new Map<v.TextDocument, Promise<Bounds[]>>()
      for (const c of task.payload.comments) {
        const doc = files.get(c.path)
        if (!doc || doc.isDirty) continue
        if (!open.has(doc)) open.set(doc, functionsIn(doc))
      }
      await Promise.all(
        [...open].map(async ([doc, job]) => {
          const ranges = await job
          if (!ranges.length || doc.isDirty || r?.id !== task.reviewId) return
          const contentHash = hash(doc.getText())
          const p = relative(doc.uri)
          for (const c of task.payload.comments) {
            if (c.path !== p || (c.originalHash ?? c.contentHash) !== contentHash) continue
            const end = Math.max(c.range.startLine, c.range.endLine - Number(!c.range.endColumn))
            const match = ranges.find((x) => x.first <= c.range.startLine && x.last >= end)
            if (match) symbols[c.id] = match
          }
        }),
      )
      if (r?.id !== task.reviewId) return {}
      return rpc('task.context', { id, symbols })
    },
    source(taskId, commentId) {
      const t = tasks.find((t) => t.id === taskId && t.reviewId === r?.id)
      const item = t?.payload.comments.find((c) => c.id === commentId)
      if (!t || !item) return
      const comparison = referenceDiff(item.path, item.range.startLine + 1, commentId)
      if (comparison) {
        void comparison.catch(fail)
        return
      }
      const c = r?.comments.find((c) => c.id === commentId)
      if (
        c &&
        latest(c).contentHash === (item.originalHash ?? item.contentHash) &&
        latest(c).path === item.path &&
        JSON.stringify(latest(c).range) === JSON.stringify(item.range)
      ) {
        void command('comments', { id: c.id }).catch(fail)
        return
      }
      void (async () => {
        const text = await rpc('task.source', { id: taskId, commentId })
        if (r?.id !== t.reviewId) return
        const editor = await showCode(virtual(item.path, text))
        editor.selection = new v.Selection(range(item.range).start, range(item.range).end)
        editor.revealRange(range(item.range), v.TextEditorRevealType.InCenter)
      })().catch(fail)
    },
    jump: (path, line) => jumpToReference(path, line),
    async adjust(request, ids) {
      const current = review()
      const targets = followTargets(current, tasks).filter(
        (c) => request.kind === 'all' || ids.includes(c.id),
      )
      ensure(
        targets.length === ids.length && targets.every((c) => ids.includes(c.id)),
        '可修改的评论已变化，请重新选择。',
      )
      await dispatch(targets, false, request)
    },
  })
  context.subscriptions.push(chat)
  controller.options = {
    prompt: '写评论或向 AI 提问',
    placeHolder:
      process.platform === 'darwin'
        ? 'Enter 保存评论 · 点「问 AI」只读提问 · Cmd+Enter 修复'
        : 'Enter 保存评论 · 点「问 AI」只读提问 · Ctrl+Enter 修复',
  }
  const change = new v.EventEmitter<Item | void>()
  const content = new Map<string, string>(),
    threads = new Map<v.CommentThread, string>()
  const highlights = win.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new v.ThemeColor('diffEditor.insertedLineBackground'),
    overviewRulerColor: new v.ThemeColor('editorOverviewRuler.modifiedForeground'),
    overviewRulerLane: v.OverviewRulerLane.Left,
  })
  const commentEdge: v.DecorationRenderOptions = {
    isWholeLine: true,
    borderWidth: '0 0 0 2px',
    borderStyle: 'solid',
    light: { borderColor: 'rgba(45, 103, 178, 0.35)' },
    dark: { borderColor: 'rgba(135, 185, 245, 0.38)' },
  }
  const diffComments = win.createTextEditorDecorationType(commentEdge)
  const sourceComments = win.createTextEditorDecorationType({
    ...commentEdge,
    light: { ...commentEdge.light, backgroundColor: 'rgba(45, 103, 178, 0.05)' },
    dark: { ...commentEdge.dark, backgroundColor: 'rgba(135, 185, 245, 0.06)' },
  })
  context.subscriptions.push(diffComments, sourceComments)
  const virtualSources = new Map<
    string,
    { path: string; historical: boolean; id: string; originalComment?: string; reviewPath?: string }
  >()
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
    home: Item[] = [],
    reviewTree: ReviewTree | undefined,
    busy = false
  const tree = win.createTreeView<Item>('reviewhub.session', {
    canSelectMany: true,
    treeDataProvider: {
      onDidChangeTreeData: change.event,
      getChildren: (x) => (x ? x.children : (reviewTree?.rows ?? home)),
      getParent: (x) => reviewTree?.parent(x),
      getTreeItem: (x) => {
        const i = new v.TreeItem(
          x.label,
          x.children ? v.TreeItemCollapsibleState.Expanded : v.TreeItemCollapsibleState.None,
        )
        if (x === reviewTree?.comments) i.id = 'comments/' + r?.id
        if (x.kind === 'file') i.id = 'source/' + r?.id + '/' + x.path
        i.contextValue = x.viewKind ?? x.kind
        if (x.id && ['comment', 'aiDraft'].includes(x.kind) && reviewTree?.hasRepair(x.id))
          i.contextValue += 'WithRepair'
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
  let excluded = exclusionFilter()
  const browser = win.createTreeView<RepositoryEntry>('reviewhub.repository', {
    treeDataProvider: {
      onDidChangeTreeData: repositoryChange.event,
      getChildren: (parent) => repository?.children(parent) ?? [],
      getParent: (entry) => repository?.parent(entry),
      getTreeItem: (entry) => {
        const { directory, path: p, reviewId } = entry
        const i = new v.TreeItem(
          entry.label,
          directory ? v.TreeItemCollapsibleState.Collapsed : v.TreeItemCollapsibleState.None,
        )
        i.id = reviewId + '/' + p
        i.tooltip = p
        i.iconPath = directory ? v.ThemeIcon.Folder : v.ThemeIcon.File
        const filtered = excluded(p, directory)
        if (filtered) i.description = '已排除'
        if (!r?.readOnly) i.resourceUri = uri(p)
        if (
          directory &&
          !filtered &&
          r?.status === 'active' &&
          !r.scopes.some((s) => s.kind === 'directory' && s.path === p)
        ) {
          i.contextValue = 'repositoryCandidate'
        }
        if (!directory) {
          const inReview = included.has(p)
          i.description = !sources.has(p) ? '已删除' : inReview ? '已加入审查' : i.description
          i.contextValue =
            !filtered && !inReview && r?.status === 'active' ? 'repositoryCandidate' : 'repositoryFile'
          i.command = {
            command: sources.has(p) ? 'reviewhub.browse' : 'reviewhub.source',
            title: '打开仓库文件',
            arguments: [entry],
          }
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
  function runtime() {
    const config = ws.getConfiguration('reviewhub')
    const env = { ...process.env, NODE_NO_WARNINGS: '1' } as NodeJS.ProcessEnv
    if (config.get('dataDir')) env.REVIEWHUB_HOME = config.get('dataDir')
    env.REVIEWHUB_CODEX = executableFor(defaultAI)
    env.REVIEWHUB_CLAUDE = executableFor({ provider: 'claude', model: '' })
    env.REVIEWHUB_CODEBUDDY = executableFor({ provider: 'codebuddy', model: '' })
    return { env, node: config.get<string>('node', 'node'), cli: context.asAbsolutePath('dist/cli.js') }
  }
  function rpc(op: string, data: any = {}, repo = root?.fsPath, progress?: Progress): Promise<any> {
    const { node, env, cli } = runtime()
    const request = { op, id: r?.id, ...data }
    if (repo && !progress && interactiveOps.has(op)) return interactive.run(node, cli, repo, env, request)
    return new Promise((resolve, reject) => {
      const child = spawn(node, [cli, 'rpc', ...(repo ? ['--repo', repo] : [])], {
        env,
        windowsHide: true,
        stdio: 'pipe',
      })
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
            const event = JSON.parse(line)
            progress(event.message, event.activity)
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
      child.stdin.end(JSON.stringify(request))
    })
  }
  function aiRoot(current: Review) {
    ensure(!current.branch?.unavailable, '请恢复目标分支工作树并刷新，再使用 AI。')
    return checkout(current).root
  }
  function sourceRoot() {
    const location = r?.branch?.checkout
    return location ? root!.with({ path: v.Uri.file(location.root).path }) : root!
  }
  function uri(p: string) {
    return v.Uri.joinPath(sourceRoot(), p)
  }
  function relative(u?: v.Uri) {
    if (!u || !root || u.scheme !== root.scheme || u.authority !== root.authority) return
    const p = path.relative(sourceRoot().fsPath, u.fsPath)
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
  let hasThreads = false
  function threadContext(editor = active()) {
    const key = editor?.document.uri.toString()
    const available =
      !!key && [...threads.keys(), ...tabs.temporary()].some((t) => t.uri.toString() === key)
    if (available === hasThreads) return
    hasThreads = available
    void cmd.executeCommand('setContext', 'reviewhub.hasThreads', available)
  }
  function editorContext(editor?: v.TextEditor) {
    threadContext(editor)
    const u = editor?.document.uri
    const snapshot = u && virtualSources.get(u.toString())
    void cmd.executeCommand(
      'setContext',
      'reviewhub.canQueryAuthors',
      !!r && sources.has(relative(u) ?? ''),
    )
    const available =
      !!(snapshot && !snapshot.originalComment && snapshot.id === r?.id && r?.status === 'active') ||
      canComment(u)
    void cmd.executeCommand('setContext', 'reviewhub.canComment', available)
    const file = r?.status === 'active' && !r.readOnly ? reviewTree?.file(relative(u) ?? '') : undefined
    void cmd.executeCommand(
      'setContext',
      'reviewhub.reviewFile',
      file?.viewKind === 'reviewedFile'
        ? 'reviewed'
        : file && ['file', 'rereviewFile'].includes(file.viewKind ?? '')
          ? 'pending'
          : '',
    )
  }
  let lastCodeColumn = active()?.viewColumn
  function codeColumn() {
    const groups = win.tabGroups.all.filter((g) => !(g.activeTab?.input instanceof v.TabInputWebview))
    return (
      groups.find((g) => g.viewColumn === lastCodeColumn)?.viewColumn ??
      groups.find((g) => g.activeTab?.input instanceof v.TabInputText)?.viewColumn ??
      groups[0]?.viewColumn ??
      v.ViewColumn.Beside
    )
  }
  async function showCode(u: v.Uri) {
    return win.showTextDocument(u, { viewColumn: codeColumn(), preview: true })
  }
  const authorIcon = (name: string) => v.Uri.joinPath(context.extensionUri, 'media', name + '.svg')
  const humanAuthor = { name: '我', iconPath: authorIcon('reviewer') }
  const aiAuthor = { name: 'AI 修复', iconPath: authorIcon('assistant') }
  function resultBody(text: string) {
    const out = new v.MarkdownString()
    // Restrict model formatting to inline code and keep links and commands inert.
    for (const [i, part] of text.split(/`([^`\r\n]+)`/g).entries()) {
      if (i % 2) out.appendMarkdown('`' + part + '`')
      else out.appendText(part)
    }
    return out
  }
  let queue: ReturnType<typeof acceptanceQueue> = new Map()
  function proofComment(c: Comment, task: Task): v.Comment {
    const proof = task.evidence?.[c.id]
    const body = new v.MarkdownString()
    const warnings = task.warnings.filter(
      (w) =>
        !w.startsWith('Unverified attribution.') &&
        !w.startsWith('Superseded revision:') &&
        w !== 'No observed changes',
    )
    if (warnings.length) body.appendText(warnings.map(zh).join(' · ').slice(0, 300)).appendMarkdown('\n\n')
    if (proof?.stale)
      body.appendText('相关文件后来有变化，以下是修复当时的快照。请检查最新代码。').appendMarkdown('\n\n')
    if (!proof || proof.warning)
      body
        .appendText(proof?.warning ?? '旧版报告没有逐条关联，请检查本次修复完整 Diff。')
        .appendMarkdown('\n\n')
    for (const link of proof?.links.slice(0, 2) ?? []) {
      const location = link.added ? 'L' + link.line : '原 L' + link.oldLine
      body.appendText(
        (link.local ? '原位置' : '联动') +
          ' · ' +
          link.path +
          ' · ' +
          location +
          '  +' +
          link.added +
          ' −' +
          link.removed,
      )
      if (link.preview)
        body.appendCodeblock(
          link.preview.replace(/`{3,}/g, (m) => m.split('').join('\u200b')),
          'diff',
        )
    }
    if (proof && proof.links.length > 2)
      body
        .appendText('另有 ' + (proof.links.length - 2) + ' 处改动，查看关联 Diff。')
        .appendMarkdown('\n\n')
    const tests = proof?.tests.map((i) => task.report!.tests[i]) ?? []
    body.appendText(
      tests.length
        ? '关联测试 · 执行方自报'
        : task.report?.tests.length
          ? '本次修复有测试，未关联到此评论'
          : '未提供测试结果',
    )
    for (const test of tests.slice(0, 3)) {
      body
        .appendMarkdown('  \n')
        .appendText(
          (test.exitCode === null ? '未运行' : test.exitCode === 0 ? '通过' : '失败') +
            ' · ' +
            test.command.slice(0, 90) +
            ' · ' +
            test.summary.slice(0, 140),
        )
    }
    if (tests.length > 3) body.appendText(' 另有 ' + (tests.length - 3) + ' 项')
    return {
      author: { name: '修复验收' },
      label: proof?.links.length ? '快照 Diff · 需人工确认' : '需人工确认',
      body,
      mode: v.CommentMode.Preview,
    }
  }
  const rendered = new WeakMap<v.CommentThread, string>()
  type InlineComment = v.Comment & { id: string; revision: number }
  function renderThread(thread: v.CommentThread, c: Comment, mode?: 'edit' | 'reply') {
    const a = latest(c)
    const tab =
      r?.status === 'active' && !r.readOnly && a.status !== 'historical'
        ? tabs.bind(
            thread,
            {
              path: a.path,
              line: a.range.startLine + 1,
              end: Math.max(a.range.startLine + 1, a.range.endLine + Number(!!a.range.endColumn)),
              text: a.selectedText,
            },
            c,
          )
        : undefined
    if (!tab) tabs.forget(thread)
    else if (mode) tab.qa = false
    else if (tab.qa) return
    const entry = queue.get(c.id)
    const key = [
      entry?.task.id,
      entry?.index,
      entry?.label,
      entry && queue.size,
      c.updatedAt,
      c.revision,
      c.status,
      c.replies.length,
      a.status,
      r?.status,
    ].join('/')
    if (!mode && rendered.get(thread) === key) return
    const editable = r?.status === 'active'
    const fixable =
      editable &&
      !r?.readOnly &&
      !c.ai?.pending &&
      !['historical', 'outdated', 'ambiguous'].includes(a.status)
    const continuable = editable && !r?.readOnly && canContinue(c)
    thread.contextValue = !editable
      ? 'closed'
      : c.ai?.pending
        ? 'aiPending'
        : c.status === 'resolved'
          ? 'resolved'
          : entry
            ? 'acceptance'
            : continuable
              ? 'followable'
              : 'saved'
    thread.label = [
      ...(c.severity === 'note' ? [] : [zh(c.severity)]),
      c.ai?.pending
        ? 'AI 待确认'
        : entry
          ? entry.label + ' ' + (entry.index + 1) + '/' + queue.size
          : zh(c.status),
      ...(c.replies.length ? [c.replies.length + ' 条回复'] : []),
      ...(['ambiguous', 'outdated'].includes(a.status) ? ['原始代码 · ' + zh(a.status)] : []),
    ].join(' · ')
    thread.state = c.status === 'resolved' ? v.CommentThreadState.Resolved : v.CommentThreadState.Unresolved
    thread.canReply = editable && !mode
    const first: InlineComment = {
      id: c.id,
      revision: c.revision,
      author: c.ai ? { ...aiAuthor, name: 'AI 初审' } : humanAuthor,
      body: c.ai && mode !== 'edit' ? c.body + '\n\n依据 · ' + c.ai.document + ' · ' + c.ai.rule : c.body,
      mode: mode === 'edit' ? v.CommentMode.Editing : v.CommentMode.Preview,
      contextValue: mode === 'edit' ? (fixable ? 'reviewhubEditing' : 'reviewhubEditOnly') : undefined,
    }
    const comments: v.Comment[] = [
      ...(tab && mode !== 'edit' ? [tabs.header(tab)] : []),
      first,
      ...c.replies.map((x) => {
        const result = x.author === 'agent' && /^(fixed|partial|blocked|not_addressed) · /.exec(x.body)
        return {
          author: x.author === 'human' ? humanAuthor : aiAuthor,
          label: result ? (result[1] === 'fixed' ? '已提交修复' : zh(result[1])) : undefined,
          body: result ? resultBody(x.body.slice(result[0].length)) : x.body,
          mode: v.CommentMode.Preview,
        }
      }),
    ]
    if (entry && mode !== 'edit') comments.push(proofComment(c, entry.task))
    if (mode === 'reply') {
      const reply: InlineComment = {
        id: c.id,
        revision: c.revision,
        author: { ...humanAuthor, name: '补充意见' },
        label: continuable
          ? (process.platform === 'darwin' ? 'Cmd' : 'Ctrl') + '+Enter 回复并修复'
          : undefined,
        body: '',
        mode: v.CommentMode.Editing,
        contextValue: continuable ? 'reviewhubReplyFix' : 'reviewhubReply',
      }
      comments.push(reply)
    }
    thread.comments = comments
    rendered.set(thread, key)
  }
  function paintComments(editor: v.TextEditor, hashes = new Map<string, string>()) {
    const doc = editor.document,
      key = doc.uri.toString()
    const meta = virtualSources.get(key)
    const p = meta?.path ?? relative(doc.uri)
    const ranges: Range[] = []
    const diff = (!!meta && !meta.originalComment) || !!(p && r && showWorkingChanges(r.scopes, p))
    if (p && r && !doc.isDirty && (!meta || meta.id === r.id)) {
      for (const c of r.comments) {
        const a = latest(c)
        if (a.path !== p) continue
        if (
          meta?.originalComment
            ? c.id !== meta.originalComment
            : ['ambiguous', 'outdated'].includes(a.status) ||
              !!meta?.historical !== (a.status === 'historical')
        )
          continue
        if (!hashes.has(key)) hashes.set(key, hash(doc.getText()))
        if (hashes.get(key) === a.contentHash) ranges.push(a.range)
      }
    }
    const lines = commentSpans(ranges).map(
      (s) => new v.Range(s.start, 0, s.end, doc.lineAt(s.end).text.length),
    )
    editor.setDecorations(sourceComments, diff ? [] : lines)
    editor.setDecorations(diffComments, diff ? lines : [])
  }
  const syncThreads = (changed?: Comment) => {
    if (!r) {
      tabs.clear()
      for (const thread of threads.keys()) thread.dispose()
      threads.clear()
      threadContext()
      for (const e of win.visibleTextEditors) paintComments(e)
      return
    }
    for (const thread of tabs.temporary()) {
      const doc = ws.textDocuments.find((d) => d.uri.toString() === thread.uri.toString())
      if (
        r.status !== 'active' ||
        !doc ||
        doc.isDirty ||
        !canComment(doc.uri) ||
        doc.getText(thread.range) !== tabs.get(thread)?.source.text
      ) {
        tabs.forget(thread)
        thread.dispose()
      }
    }
    const keep = new Set<string>()
    const byId = new Map([...threads].map(([thread, id]) => [id, thread]))
    const openDocs = new Map(ws.textDocuments.map((d) => [d.uri.toString(), d]))
    const hashes = new Map<string, string>()
    for (const e of win.visibleTextEditors) {
      if (
        !changed ||
        (virtualSources.get(e.document.uri.toString())?.path ?? relative(e.document.uri)) ===
          latest(changed).path
      )
        paintComments(e, hashes)
    }
    for (const c of changed ? [changed] : r.comments) {
      const a = latest(c)
      const stale = ['outdated', 'ambiguous'].includes(a.status)
      const frozen = stale || r.readOnly || a.status === 'historical'
      const u = frozen
        ? ws.textDocuments.find((d) => {
            const meta = virtualSources.get(d.uri.toString())
            return (
              meta &&
              meta.id === r?.id &&
              (stale
                ? meta.originalComment === c.id
                : !meta.originalComment &&
                  meta.path === a.path &&
                  meta.historical === (a.status === 'historical'))
            )
          })?.uri
        : uri(a.path)
      if (!u) continue
      const key = u.toString()
      const doc = openDocs.get(key)
      if (doc) {
        if (doc.isDirty) continue
        if (!hashes.has(key)) hashes.set(key, hash(doc.getText()))
        if (hashes.get(key) !== a.contentHash) continue
      }
      keep.add(c.id)
      let thread = byId.get(c.id)
      if (thread && (thread.uri.toString() !== u.toString() || !thread.range?.isEqual(range(a.range)))) {
        threads.delete(thread)
        tabs.forget(thread)
        thread.dispose()
        thread = undefined
      }
      if (!thread) {
        thread = controller.createCommentThread(u, range(a.range), [])
        threads.set(thread, c.id)
      }
      renderThread(thread, c)
    }
    for (const [thread, id] of threads)
      if ((!changed || changed.id === id) && !keep.has(id)) {
        thread.dispose()
        threads.delete(thread)
      }
    threadContext()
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
  function revealPath(p: string, force = false) {
    const file = reviewTree?.file(p)
    if (tree.visible && file && !tree.selection.some((x) => x.path === p) && tree.selection.length < 2)
      void tree.reveal(file, { select: true, focus: false }).then(undefined, () => {})
    const entry = repository?.find(p)
    if ((browser.visible || force) && entry && (force || browser.selection[0] !== entry))
      void browser.reveal(entry, { select: true, focus: false }).then(undefined, () => {})
    else if (force && !entry) void win.showInformationMessage('仓库快照中没有该路径。')
  }
  function activePath(editor = active()) {
    if (!r) return
    if (diffView.active) return diffView.path
    if (!editor) return
    const u = editor.document.uri
    const meta = virtualSources.get(u.toString())
    return meta?.id === r.id ? (meta.reviewPath ?? meta.path) : relative(u)
  }
  function revealActive(editor = active()) {
    const p = activePath(editor)
    if (p) revealPath(p)
  }
  context.subscriptions.push(
    tree.onDidChangeVisibility((e) => {
      if (e.visible) revealActive()
    }),
    browser.onDidChangeVisibility((e) => {
      if (e.visible) revealActive()
    }),
  )
  function updateStatus(review: Review) {
    const pending = review.comments.filter((c) => c.status !== 'resolved').length
    status.text = '$(comment-discussion) ' + review.title + ' · ' + pending + ' 条未解决'
  }
  async function writeComment(write: CommentWrite, fix = false, draft?: v.CommentThread) {
    const { id, updatedAt } = review()
    const { op, ...fields } = write
    const data: CommentUpdate = await rpc(op, {
      ...fields,
      ...(op === 'add' ? {} : { human: true, reviewId: id }),
      since: updatedAt,
      includeSources: true,
    })
    if (draft) {
      tabs.forget(draft)
      draft.dispose()
    }
    if (r?.id !== id) return
    await applyComment(data)
    if (!fix || r?.id !== id) return
    // Full add responses identify the new comment. Edits keep the requested ID.
    const saved =
      'comment' in data
        ? data.comment
        : data.review.comments.find((c) => c.id === (write.op === 'add' ? data.commentId : write.id))
    ensure(saved, '评论已变化，请重新打开讨论。')
    // The comment is durable now. Don't hold the input open during AI configuration or enqueue.
    void dispatch([saved]).catch((e) => {
      void win.showWarningMessage('评论已保存。' + (e instanceof Error ? zh(e.message) : '未能派发修复。'))
    })
  }

  async function applyComment(data: CommentUpdate) {
    if ('review' in data) {
      if (data.review.id === r?.id) await reload(false, data)
      return
    }
    if (data.reviewId !== r?.id) return
    // A poll or concurrent save may have advanced our copy while the request was running.
    if (r.updatedAt !== data.previousUpdatedAt || !reviewTree) return reload()
    const c = data.comment
    const index = r.comments.findIndex((x) => x.id === c.id)
    r.updatedAt = data.updatedAt
    const previousQueue = queue
    if (index < 0) {
      r.comments.push(c)
      for (const row of reviewTree.appendComment(c)) change.fire(row)
    } else {
      r.comments[index] = c
      if (queue.has(c.id)) queue = acceptanceQueue(r, tasks)
      for (const row of reviewTree.updateComment(c, queue)) change.fire(row)
    }
    diffView.update(r)
    updateStatus(r)
    if (index >= 0) chat.update(r, tasks)
    syncThreads(previousQueue === queue ? c : undefined)
  }
  function projectSettings(project: Pick<Review, 'root' | 'repositoryId'>, folder?: string) {
    const ai = projectAI.get(project)
    const linked = standards.linked(project)
    return [
      item('worktree', '切换工作树', 'git-branch', {
        action: 'switchWorktree',
        folder,
        detail: path.basename(project.root),
      }),
      item('ai', '修复模型', 'settings-gear', {
        action: 'configureAI',
        folder,
        detail: ai ? displayAI(ai) : '未设置',
      }),
      item('questionAI', '问答模型', 'comment-discussion', {
        action: 'configureQuestionAI',
        folder,
        detail:
          (projectAI.question(project) ? '' : '跟随修复 · ') + displayAI(projectAI.forQuestions(project)),
      }),
      item('standard', '审查规范', 'book', {
        action: 'standard',
        folder,
        detail: linked ? (standards.skills(project) ? 'Skill · ' : '') + linked : '未设置',
      }),
    ]
  }
  let homeRequest = 0
  async function showHome(known?: { base: v.Uri; project: Pick<Review, 'root' | 'repositoryId'> }) {
    if (r || !tree.visible || !ws.isTrusted) return
    const request = ++homeRequest
    const folders = ws.workspaceFolders ?? []
    const rows = await Promise.all(
      folders.map(async (folder) => {
        try {
          const project =
            known?.base.toString() === folder.uri.toString()
              ? known.project
              : await rpc('identity', {}, folder.uri.fsPath)
          const settings = projectSettings(project, folder.uri.toString())
          return folders.length > 1
            ? [item('group', folder.name, 'repo', { children: settings, detail: project.root })]
            : settings
        } catch {
          return [
            item('unavailable', folder.name, 'warning', {
              detail: '无法读取 Git 项目，请检查 Git 和 Node.js',
            }),
          ]
        }
      }),
    )
    if (r || homeRequest !== request) return
    home = [
      item('new', '新建审查', 'add', { action: 'new' }),
      item('switch', '切换审查', 'history', { action: 'switch' }),
      ...rows.flat(),
    ]
    change.fire()
  }
  function settingsFolder(x?: Item) {
    return root ?? ws.workspaceFolders?.find((f) => f.uri.toString() === x?.folder)?.uri ?? chooseRoot()
  }
  async function reload(refresh = false, supplied?: ReviewState) {
    if (!r) return showHome()
    const id = r.id
    const data: ReviewState =
      supplied ??
      (await rpc(refresh && r.status === 'active' ? 'refresh' : 'state', { id, includeSources: true }))
    if (r?.id !== id) return
    if (
      tasks.some(
        (t) =>
          ['running', 'queued'].includes(t.state) &&
          data.tasks.some((n) => n.id === t.id && !['running', 'queued'].includes(n.state)),
      )
    )
      void win.showInformationMessage('ReviewHub · 修复状态已更新，请在「修复详情」中查看。')
    const needsReview = new Set<string>(
      data.review.files.filter((f) => f.progress === 'needs_rereview').map((f) => f.path),
    )
    if (
      r.current !== data.review.current &&
      r.files.some((f) => f.progress === 'reviewed' && needsReview.has(f.path))
    ) {
      void win.showInformationMessage('ReviewHub · 已审文件发生变化，请检查标记为「需复审」的文件。')
    }
    const refreshRanges =
      r.current !== data.review.current ||
      r.status !== data.review.status ||
      sources.size === 0 ||
      JSON.stringify(r.exclusions) !== JSON.stringify(data.review.exclusions)
    if (r.updatedAt > data.review.updatedAt) return
    r = data.review
    watchBranch(r)
    excluded = exclusionFilter(r.exclusions)
    sources = new Set(data.sources)
    if (refreshRanges) controller.commentingRangeProvider = ranges
    if (refreshRanges || repository?.reviewId !== r.id || refresh) {
      const paths = new Set(sources)
      for (const f of r.files) if (f.status === 'deleted' && !f.skip) paths.add(f.path)
      repository = new RepositoryIndex(r.id, paths)
    }
    const scopeChanged = included.size !== r.files.length || r.files.some((f) => !included.has(f.path))
    included = new Set(r.files.map((f) => f.path))
    browser.description =
      (r.branch?.checkout
        ? r.branch.unavailable
          ? '上次快照 · '
          : '分支工作树 · '
        : r.readOnly
          ? '快照 · '
          : '') +
      sources.size +
      ' 个文件'
    void cmd.executeCommand('setContext', 'reviewhub.hasReview', true)
    if (scopeChanged || refreshRanges || refresh || !supplied) repositoryChange.fire()
    tasks = data.tasks
    queue = acceptanceQueue(r, tasks)
    chat.update(r, tasks)
    void cmd.executeCommand('setContext', 'reviewhub.canAdd', !r.readOnly && r.status === 'active')
    void cmd.executeCommand('setContext', 'reviewhub.canExtend', r.status === 'active')
    updateStatus(r)
    status.command = 'reviewhub.session.focus'
    status.show()
    tree.title = r.title + ' · ' + zh(r.status)
    reviewTree = new ReviewTree(r, tasks, queue, projectSettings(r))
    editorContext(active())
    home = []
    diffView.update(r)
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
  async function activateReview(next: Review, base: v.Uri, initial?: ReviewState) {
    if (next.id !== r?.id) {
      clearAuthors()
      diffView.dispose()
      interactive.dispose()
      worker.dispose()
      tabs.clear()
      questions.dispose()
      chat.dispose()
      selectionMark = undefined
    }
    sources.clear()
    root = base.with({ path: v.Uri.file(next.root).path })
    r = next
    tasks = []
    queue.clear()
    await worktrees.remember(r, base)
    await reload(!initial, initial)
    await cmd.executeCommand('reviewhub.session.focus')
  }
  async function start(kind: string, u?: v.Uri, selection?: v.Uri[]) {
    const adding = kind === 'add' ? review() : undefined
    if (adding) ensure(adding.status === 'active', '只能向进行中的审查添加范围。')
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
    const create = async (ranges: Scope[], value: string) => {
      const title = await win.showInputBox({ prompt: '审查名称', value })
      if (title?.trim())
        return rpc('create', { title: title.trim(), scopes: ranges, includeSources: true }, base.fsPath)
    }
    const openCreated = async (data?: ReviewState) => {
      if (!data) return
      const created = data.review
      await activateReview(created, base, data)
      if (r?.id === created.id && created.overrides?.length)
        void win.showWarningMessage(
          '有 ' +
            created.overrides.length +
            ' 处冲突采用了后一组代码。请在侧栏「合并覆盖」中核对，工作区未改动。',
        )
    }
    if (kind === 'new') {
      const choice = await win.showQuickPick(reviewModes, {
        title: '新建审查',
        placeHolder: '选择审查方式',
        matchOnDescription: true,
      })
      if (!choice) return
      kind = choice.value
      if (choice.value === 'local') {
        const local = await win.showQuickPick(
          [
            {
              label: '全部未提交改动',
              description: '包含已暂存、未暂存及未忽略的新文件',
              value: 'working',
            },
            { label: '仅暂存区', description: '只看准备提交的内容，创建时固定快照', value: 'staged' },
          ] as const,
          { title: '本地改动', placeHolder: '选择要审查的本地改动' },
        )
        if (!local) return
        return openCreated(await create([{ kind: local.value }], zh(local.value)))
      } else if (choice.value === 'commit') {
        let data
        await commits.choose(
          (ref, offset) => rpc('history', { ref, offset }, base.fsPath),
          () => rpc('history.refs', {}, base.fsPath),
          async (pairs) => {
            data = await create(
              pairs.map(({ base, target }) => ({ kind: 'commit', base, target })),
              pairs.length === 1 ? pairs[0].title : '合并审查 · ' + pairs.length + ' 组对比',
            )
            return !!data
          },
        )
        return openCreated(data)
      } else if (choice.value === 'branch') {
        const pair = await chooseBranch(await rpc('branches', {}, base.fsPath), (target, ref) =>
          rpc('branchStart', { target, base: ref, preview: true }, base.fsPath),
        )
        if (!pair) return
        const { target, start } = pair
        const title = await win.showInputBox({
          title: branchSummary(start),
          prompt: start.subject + ' · ' + start.root,
          value: target.name + ' · 分支审查',
        })
        if (!title?.trim()) return
        return openCreated(
          await rpc(
            'createBranch',
            {
              title: title.trim(),
              target: target.ref,
              base: pair.base,
              start: start.oid,
              includeSources: true,
            },
            base.fsPath,
          ),
        )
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
        const info = adding?.branch?.checkout ?? (await rpc('identity', {}, base.fsPath))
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
          const dir = adding?.readOnly
            ? repository?.find(p)?.directory
            : (await ws.fs.stat(file)).type === v.FileType.Directory
          scopes.push(!p ? { kind: 'repository' } : { kind: dir ? 'directory' : 'file', path: p })
        }
      } else {
        const paths: string[] = adding?.readOnly ? [...sources] : await rpc('scopePaths', {}, base.fsPath)
        const choices = moduleChoices(paths, adding?.scopes, kind === 'files')
        ensure(choices.length, '没有可添加的路径。')
        const items: (v.QuickPickItem & { scope: Scope })[] = choices.map((scope) => ({
          label: scope.path + (scope.kind === 'directory' ? '/' : ''),
          iconPath: scope.kind === 'directory' ? v.ThemeIcon.Folder : v.ThemeIcon.File,
          scope,
        }))
        if (kind === 'module')
          items.unshift({
            label: '整个仓库',
            description: '包含所有可审查文件，单独勾选即可',
            scope: { kind: 'repository' },
          })
        const picked = await win.showQuickPick(items, {
          canPickMany: true,
          title: adding?.branch?.checkout
            ? '从分支工作树添加范围'
            : adding?.readOnly
              ? '从目标快照添加范围'
              : adding
                ? '添加审查范围'
                : kind === 'files'
                  ? '选择文件'
                  : '模块审查',
          placeHolder: '搜索路径并勾选，可清空搜索继续选，按 Enter 确认',
        })
        if (!picked?.length) return
        if (picked.some((entry) => entry.scope.kind === 'repository')) scopes.push({ kind: 'repository' })
        else for (const entry of picked) scopes.push(entry.scope)
      }
    }
    if (adding) {
      ensure(adding.id === r?.id, '审查已切换，请重新选择。')
      await rpc('addScope', { scopes })
      await reload()
      return
    }
    const name =
      scopes
        .slice(0, 3)
        .map((x) => x.path || zh(x.kind))
        .join(' + ') + (scopes.length > 3 ? ' 等 ' + scopes.length + ' 项' : '')
    await openCreated(await create(scopes, name))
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
          [...tasks].reverse().map((t) => {
            if (t.inspection)
              return { label: 'AI 初审', description: t.inspection.label, detail: zh(t.state), t }
            const c = t.payload.comments[0]
            return {
              label: c.body,
              description: c.path + ' · L' + (c.range.startLine + 1),
              detail: [
                zh(t.state),
                zh(t.mode),
                t.payload.comments.length + ' 条评论',
                t.events[0]?.at,
              ].join(' · '),
              t,
            }
          }),
        )
      )?.t
    )
  }
  const diffView = new DiffView(context, (p) => revealPath(p))
  context.subscriptions.push(diffView)
  let diffRequest = 0
  async function jumpFromDiff(
    page: DiffPage,
    sourceUri: v.Uri | undefined,
    p: string,
    lines: string[],
    row: number,
    column: number,
    definition: boolean,
    editor: boolean,
  ) {
    const id = review().id
    if (!sourceUri) await rpc('validate', { path: p })
    ensure(r?.id === id, '审查已切换。')
    const doc = await ws.openTextDocument(sourceUri ?? uri(p))
    const requested = lines[row]
    let line = Math.min(row, doc.lineCount - 1)
    if (doc.lineAt(line).text !== requested) {
      const live = doc.getText().split(/\r?\n/)
      const same = live.indexOf(requested)
      if (same >= 0 && same === live.lastIndexOf(requested)) line = same
      else if (definition) throw Error('当前工作树中没有唯一对应的代码行，无法跳转定义。')
      else void win.showInformationMessage('工作树内容与审查版本不同，已打开附近行。')
    }
    const position = doc.validatePosition(new v.Position(line, column))
    if (!definition) return showJump(page, doc.uri, new v.Range(position, position), editor || !!sourceUri)
    const locations = await cmd.executeCommand<(v.Location | v.LocationLink)[]>(
      'vscode.executeDefinitionProvider',
      doc.uri,
      position,
    )
    ensure(locations?.length, '未找到定义。请检查仓库所在机器的语言服务与索引。')
    return showDefinitions(
      page,
      locations.map((loc) =>
        'targetUri' in loc
          ? new v.Location(loc.targetUri, loc.targetSelectionRange ?? loc.targetRange)
          : loc,
      ),
    )
  }
  async function showDefinitions(page: DiffPage, locations: v.Location[]) {
    const target =
      locations.length === 1
        ? locations[0]
        : (
            await win.showQuickPick(
              locations.map((loc) => ({
                label: ws.asRelativePath(loc.uri),
                description: 'L' + (loc.range.start.line + 1),
                loc,
              })),
              { title: '选择定义' },
            )
          )?.loc
    if (target) await showJump(page, target.uri, target.range)
  }
  async function showJump(page: DiffPage, u: v.Uri, selection: v.Range, editor = false) {
    if (!diffView.current(page)) return
    const beside = ws.getConfiguration('reviewhub').get<string>('diffJumpTarget', 'inline') === 'beside'
    if (editor || beside) {
      await win.showTextDocument(u, {
        viewColumn: beside ? v.ViewColumn.Beside : diffView.column,
        preview: true,
        selection,
      })
      return
    }
    const doc = await ws.openTextDocument(u)
    if (!diffView.current(page)) return
    const projectPath = relative(u)
    // Only repository paths are used for anchors. For SDKs and virtual
    // documents keep the original URI and show just its filename.
    const p = projectPath || path.basename(u.fsPath || u.path) || '外部源码'
    const text = doc.getText()
    ensure(text.length <= 2 * 1024 * 1024, '文件过大，无法在差异页预览。')
    let writable =
      !!projectPath && sources.has(p) && !doc.isDirty && (!page.comparisonOnly || !!page.data.related)
    if (writable && review().readOnly) writable = (await rpc('snapshotSource', { path: p })) === text
    if (!diffView.current(page)) return
    await diff(p, {
      line: selection.start.line + 1,
      source: { uri: u, text, external: !projectPath, writable },
    })
  }
  type AuthorGroup = ReturnType<typeof import('./git').lineAuthors>[number]
  type AuthorRange = { first: number; last: number }
  const authorDecoration = win.createTextEditorDecorationType({
    after: { color: new v.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 2em' },
  })
  context.subscriptions.push(authorDecoration)
  let authorEditor: v.TextEditor | undefined
  let authorRequest = 0
  function clearAuthors() {
    authorRequest++
    authorEditor?.setDecorations(authorDecoration, [])
    authorEditor = undefined
    void cmd.executeCommand('setContext', 'reviewhub.hasAuthors', false)
  }
  async function authors(p: string, text: string, ranges: AuthorRange[], committed = false) {
    const { groups }: { groups: AuthorGroup[] } = await rpc('lineAuthors', {
      path: p,
      text,
      ranges,
      committed,
    })
    return groups.map((g) => ({
      ...g,
      label: [g.author, g.date, g.oid && g.summary].filter(Boolean).join(' · '),
      detail: [g.author, g.date, g.oid.slice(0, 10), g.summary].filter(Boolean).join(' · '),
    }))
  }
  async function editorAuthors() {
    const editor = active()
    const p = relative(editor?.document.uri)
    ensure(editor && p && sources.has(p), '请在项目代码中选中行。')
    const doc = editor.document,
      version = doc.version
    const limit = doc.lineCount - Number(doc.lineAt(doc.lineCount - 1).text === '')
    const ranges = editor.selections
      .map(({ start, end }) => ({
        first: start.line + 1,
        last: Math.min(limit, end.line + 1 - Number(end.character === 0 && end.line > start.line)),
      }))
      .filter((range) => range.last >= range.first)
    if (!ranges.length) return clearAuthors()
    const request = ++authorRequest
    const groups = await authors(p, doc.getText(), ranges)
    if (request !== authorRequest || active() !== editor || doc.version !== version) return
    const options: v.DecorationOptions[] = []
    for (const group of groups) {
      const hoverMessage = new v.MarkdownString().appendText(group.detail)
      for (let line = group.first; line <= group.last; line++) {
        const range = doc.lineAt(line - 1).range
        options.push({ range, hoverMessage, renderOptions: { after: { contentText: group.label } } })
      }
    }
    editor.setDecorations(authorDecoration, options)
    authorEditor = options.length ? editor : undefined
    void cmd.executeCommand('setContext', 'reviewhub.hasAuthors', !!options.length)
  }
  function moduleFile(current: Review, p: string) {
    return (
      !current.readOnly &&
      !showWorkingChanges(current.scopes, p) &&
      current.files.some((f) => f.path === p && !f.skip)
    )
  }
  type DiffOptions = {
    moduleView?: boolean
    related?: boolean
    plain?: boolean
    original?: boolean
    background?: DiffPage
    source?: { uri: v.Uri; text: string; external: boolean; writable: boolean }
    task?: Task
    inspect?: { id: string; revision: number }
    line?: number
    sinceRepair?: boolean
    historical?: boolean
    override?: number
  }
  async function diff(p: string, options: DiffOptions = {}): Promise<void> {
    const { task, line, sinceRepair = false, historical = false, override, source } = options
    const current = review(),
      request = ++diffRequest
    const mark = override === undefined ? undefined : current.overrides?.[override]
    const moduleView = options.moduleView && moduleFile(current, p)
    const repairId = options.related
      ? tasks.find((t) => t.after && t.changes?.some((c) => c.path === p))?.id
      : undefined
    const data: Comparison = source
      ? { before: '', after: source.text, originalPath: p, hunks: [] }
      : mark
        ? await rpc('merge.preview', { index: override, withHunks: true })
        : await rpc('compare', {
            path: p,
            taskId: task?.id,
            sinceRepair,
            original: options.original,
            moduleView,
            repairId,
            related: options.related,
            plain: options.plain,
          })
    if (
      request !== diffRequest ||
      r?.id !== current.id ||
      (options.background && !diffView.current(options.background))
    )
      return
    const title =
      (source
        ? '源码'
        : mark
          ? '覆盖 · ' + mark.target.slice(0, 8)
          : sinceRepair
            ? '修复后至当前'
            : task
              ? '修复验收'
              : options.original
                ? '创建时快照'
                : '审查') +
      ' · ' +
      path.posix.basename(p)
    const page = new DiffPage(
      current,
      p,
      data,
      source ? !source.writable : !!task || !!mark || !!options.original || !!options.related,
      !!source,
      !!task && !sinceRepair,
      (id) => !!reviewTree?.hasRepair(id),
    )
    const inspection = options.inspect
    function inspectState() {
      if (!inspection || !task || r?.id !== current.id) return
      const c = r.comments.find((c) => c.id === inspection.id)
      const entry = queue.get(inspection.id)
      if (!entry || entry.task.id !== task.id || !c || c.revision !== inspection.revision) return
      const proof = entry.task.evidence?.[c.id]
      const origin = task.payload.comments.find((item) => item.id === c.id)!
      return {
        position: entry.index + 1,
        total: queue.size,
        label: entry.label,
        location: origin.path + ' · L' + (origin.range.startLine + 1),
        comment: c.body,
        instruction: task.payload.followUp?.text,
        report: task.report?.comments.find((item) => item.commentId === c.id)?.report,
        warning: proof?.stale ? '关联文件已变化，请核对最新代码。' : proof?.warning,
      }
    }
    diffView.show(
      codeColumn(),
      title,
      {
        diff: page,
        inspection: inspection ? inspectState : undefined,
        external: source?.external,
        repair: !!task,
        sinceRepair,
        committed: !options.related && !task && !mark && !source && data.repairView !== 'repaired',
        review: r,
        line,
        historical,
        async handle(message) {
          ensure(r?.id === page.reviewId, '审查已切换。')
          if (message.type === 'inspect') {
            ensure(inspection && inspectState(), '验收版本已变化，请重新打开。')
            const c = r.comments.find((c) => c.id === inspection.id)!
            if (message.command === 'follow') {
              const text = await win.showInputBox({
                title: '继续修复这条评论',
                prompt: '说明还需要怎样调整，按 Enter 发送给修复模型。',
              })
              if (!text?.trim()) return
              ensure(inspectState() && diffView.current(page), '验收版本已变化，请重新打开。')
              return dispatch([c], false, { kind: 'thread', text: text.trim() })
            }
            ensure(['resolveNext', 'nextFix', 'previousFix'].includes(message.command), '未知验收操作。')
            return acceptAction(message.command, c, true)
          }
          const action = page.action(message, r)
          switch (action.type) {
            case 'back':
            case 'forward':
              diffRequest++
              return diffView.navigate(r, action.type === 'forward')
            case 'returnReview':
              return diff(p, { moduleView: moduleFile(r, p) })
            case 'toggleModule':
              return diff(p, { moduleView: true, plain: action.plain, line: action.line })
            case 'toggleOriginal':
              return diff(p, { original: action.original })
            case 'refresh':
              if (source) return diffView.navigate(r)
              if (options.related && r.files.some((f) => f.path === p && !f.skip))
                return diff(p, { moduleView: moduleFile(r, p), background: page, line: action.line })
              if (task && action.automatic) {
                if (!page.details(r).followRepair || inspectState()) return
                // Re-compare against the review base, never the old task's frozen 'after'.
                return diff(p, { moduleView: moduleFile(r, p), background: page, line: action.line })
              }
              return diff(p, {
                ...options,
                background: action.automatic ? page : undefined,
                plain: false,
                line: moduleView && action.automatic ? undefined : (action.line ?? options.line),
              })
            case 'file': {
              const target = nextFile(task?.changes ?? r.files, p, action.direction)
              ensure(target, '没有其他可查看的文件。')
              return diff(target, {
                task,
                inspect: options.inspect,
                moduleView: !task && moduleFile(r, target),
              })
            }
            case 'mark': {
              ensure(reviewTree?.file(p), '文件已不在审查中。')
              const reviewed = r.files.find((f) => f.path === p)?.progress === 'reviewed'
              const beforeMark = diffRequest
              await command(reviewed ? 'unreviewed' : 'reviewed', { path: p })
              if (
                reviewed ||
                !diffView.current(page) ||
                beforeMark !== diffRequest ||
                r?.id !== page.reviewId
              )
                return
              if (r.files.find((f) => f.path === p)?.progress !== 'reviewed') return
              const next = nextFile(
                r.files.filter((f) => f.path === p || f.progress !== 'reviewed'),
                p,
                1,
              )
              if (next) await diff(next, { moduleView: moduleFile(r, next) })
              return
            }
            case 'jump':
              return jumpFromDiff(
                page,
                source?.uri,
                action.path,
                action.lines,
                action.first,
                action.column,
                action.definition,
                action.editor,
              )
            case 'ask':
              return questions.show(
                aiRoot(r),
                action.source,
                projectAI.forQuestions(r),
                undefined,
                action.body,
                Promise.resolve(action.preview),
              )
            case 'thread':
              await command(action.command, { kind: 'comment', id: action.id })
              return
            case 'edit':
              return writeComment(
                { op: 'comment.edit', id: action.id, body: action.body, revision: action.revision },
                action.fix,
              )
            case 'reply':
              if (action.fix)
                return dispatch([r.comments.find((c) => c.id === action.id)!], false, {
                  kind: 'thread',
                  text: action.body,
                })
              return writeComment({
                op: 'comment.reply',
                id: action.id,
                body: action.body,
                revision: action.revision,
              })
            case 'comment': {
              const { comment } = action
              ensure(
                comment.historical ||
                  r.readOnly ||
                  !ws.textDocuments.some((d) => relative(d.uri) === comment.path && d.isDirty),
                '请先保存工作树文件。',
              )
              return writeComment({ op: 'add', ...comment }, action.fix)
            }
          }
        },
      },
      !!options.background,
    )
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
      return showCode(u)
    }
    await rpc('validate', { path: p })
    return showCode(uri(p))
  }
  async function browse(entry: RepositoryEntry) {
    const current = review()
    ensure(entry.reviewId === current.id && sources.has(entry.path), '文件列表已变化，请刷新后重新选择。')
    if (current.readOnly) {
      const text = await rpc('snapshotSource', { path: entry.path })
      ensure(r?.id === current.id, '审查已切换。')
      const u = virtual(entry.path, text)
      virtualSources.set(u.toString(), { id: current.id, path: entry.path, historical: false })
      return showCode(u)
    }
    const target = uri(entry.path)
    await rpc('validate', { path: entry.path })
    ensure(r?.id === current.id, '审查已切换。')
    return showCode(target)
  }
  async function findFile() {
    const choices = (repository?.files ?? []).map((entry) => ({
      label: entry.path,
      description: included.has(entry.path) ? '已加入审查' : excluded(entry.path) ? '已排除' : undefined,
      entry,
    }))
    const pick = await win.showQuickPick(choices, {
      title: '查找仓库文件',
      placeHolder: '搜索文件名或路径，打开文件不会改变审查范围',
    })
    if (pick) return browse(pick.entry)
  }
  // Repair conversations are navigation entry points. Only explicit acceptance
  // actions should pin the right pane to a task's after-snapshot.
  function referenceDiff(p: string, line?: number, commentId?: string) {
    const current = review()
    const comment = commentId && current.comments.find((c) => c.id === commentId)
    const anchor = comment ? latest(comment) : undefined
    if (anchor && !['outdated', 'ambiguous'].includes(anchor.status)) {
      p = anchor.path
      line = anchor.range.startLine + 1
    }
    const file =
      current.files.find((f) => !f.skip && f.path === p) ??
      current.files.find((f) => !f.skip && f.from === p)
    if (file) {
      const historical = file.status === 'deleted' || file.from === p || anchor?.status === 'historical'
      return diff(file.path, {
        line,
        historical,
        moduleView: !historical && moduleFile(current, file.path),
      })
    }
    const related = [...tasks]
      .reverse()
      .find(
        (t) => t.reviewId === current.id && t.after && t.changes?.some((c) => c.path === p || c.from === p),
      )
    const edit = related?.changes?.find((c) => c.path === p || c.from === p)
    if (edit)
      return diff(edit.path, {
        line,
        related: true,
        historical: edit.status === 'deleted' || edit.from === p,
      })
  }
  async function jumpToReference(p: string, line: number) {
    const comparison = referenceDiff(p, line)
    if (comparison) return comparison
    const id = review().id
    ensure(sources.has(p), '引用超出可用源码范围。')
    await rpc('validate', { path: p })
    ensure(r?.id === id, '审查已切换。')
    const editor = await win.showTextDocument(uri(p), { viewColumn: codeColumn(), preview: true })
    const pos = editor.document.validatePosition(new v.Position(line - 1, 0))
    editor.selection = new v.Selection(pos, pos)
    editor.revealRange(new v.Range(pos, pos), v.TextEditorRevealType.InCenterIfOutsideViewport)
  }
  const questions = new QuestionPanel(
    context,
    (p, line) => jumpToReference(p, line),
    (source) => {
      tabs.refresh(source)
      if (!source) threadContext()
    },
  )
  const tabs = new ThreadTabs(questions)
  context.subscriptions.push(questions)
  async function askSelection(input?: v.CommentReply, full = false) {
    const current = review()
    const question = input?.text.trim()
    const tab = input && tabs.get(input.thread)
    if (input && !question && !full) {
      if (tab) tabs.questionsTab(input.thread, tab)
      else if (!threads.has(input.thread)) emptyComposer(input.thread, true)
      return
    }
    // Dragging the gutter + moves the editor cursor to the last line. The thread
    // retains the actual range and URI, even when focus moves to another editor.
    const editor = input
      ? win.visibleTextEditors.find((e) => e.document.uri.toString() === input.thread.uri.toString())
      : active()
    const doc = editor?.document
    const p = relative(doc?.uri)
    const selected = input ? input.thread.range : editor?.selection
    if (input && tab && threads.has(input.thread) && (!doc || virtualSources.has(doc.uri.toString()))) {
      ensure(tab.source.text.length <= 16000, '选区最多支持 16,000 个字符。')
      const ai = projectAI.forQuestions(current)
      if (full) return questions.show(aiRoot(current), tab.source, ai)
      questions.inline(aiRoot(current), { source: tab.source }, ai, input.text.trim())
      tabs.questionsTab(input.thread, tab)
      return
    }
    ensure(editor && doc && selected && p && canComment(doc.uri), '请选择当前审查仓库中的源码。')
    ensure(!doc.isDirty, '提问前请先保存文件。')
    const version = doc.version
    const selection = selected.isEmpty ? doc.lineAt(selected.start.line).range : selected
    const text = doc.getText(selection)
    ensure(text.length <= 16000, '选区最多支持 16,000 个字符。')
    ensure(!question || question.length <= 4000, '问题最多支持 4,000 个字符。')
    await rpc('validate', { path: p })
    ensure(current.id === r?.id && canComment(doc.uri), '审查已切换。')
    ensure(!doc.isDirty && doc.version === version, '源码已变化，请重新选择。')
    const end = selection.end.line + (selection.end.character === 0 && !selection.isEmpty ? 0 : 1)
    const contents = doc.getText()
    const display = functionsIn(doc).then((ranges) =>
      preview(
        contents.split(/\r?\n/),
        selection.start.line,
        end - 1,
        ranges.find((x) => x.first <= selection.start.line && x.last >= end - 1),
      ),
    )
    const source = { path: p, line: selection.start.line + 1, end, text }
    const ai = projectAI.forQuestions(current)
    if (!input || full)
      return questions.show(aiRoot(current), source, ai, editor.viewColumn, undefined, display)
    questions.inline(aiRoot(current), { source, column: editor.viewColumn, display }, ai, question ?? '')
    let thread = input.thread
    if (!tab) {
      const existing = [...threads.keys(), ...tabs.temporary()].find(
        (t) => t.uri.toString() === doc.uri.toString() && t.range.isEqual(selection) && tabs.get(t),
      )
      thread = existing ?? controller.createCommentThread(doc.uri, selection, [])
      input.thread.dispose()
    }
    const view = tabs.get(thread) ?? tabs.bind(thread, source)
    rendered.delete(thread)
    tabs.questionsTab(thread, view)
    thread.collapsibleState = v.CommentThreadCollapsibleState.Expanded
    threadContext(editor)
  }
  async function stopTask(id: string) {
    const current = review()
    const t = tasks.find((x) => x.reviewId === current.id && x.id === id)
    ensure(t && ['queued', 'running', 'interrupted'].includes(t.state), '该修复已结束。')
    const external = t.state === 'interrupted' || (t.state === 'running' && t.mode === 'manual')
    if (
      external &&
      !(await win.showWarningMessage(
        '请先确认外部写入进程已经停止。已有改动将保留。',
        { modal: true },
        '已停止，取消修复',
      ))
    )
      return
    ensure(r?.id === current.id, '审查已切换。')
    await rpc('task.cancel', { id, confirm: external })
    queuedInputs.delete(id)
    if (r?.id === current.id) await reload()
  }
  const streamingTasks = new Set<string>()
  async function launch(t: Task) {
    const target = review()
    ensure(
      t.reviewId === target.id && t.state === 'queued' && t.mode !== 'manual',
      '请选择当前审查中排队的修复。',
    )
    if (streamingTasks.has(t.id)) return
    if (!tasks.some((x) => x.id === t.id)) tasks.push(t)
    streamingTasks.add(t.id)
    chat.show(target, tasks)
    let completed = false
    try {
      const progress: Progress = (message, activity) => {
        if (r?.id !== t.reviewId) return
        const live = tasks.find((x) => x.id === t.id)
        if (!live || !['queued', 'running'].includes(live.state)) return
        if (activity?.steerable === true) steering.add(t.id)
        if (activity?.steerable === false) steering.delete(t.id)
        if (activity?.session || message) live.state = 'running'
        if (activity?.sessionInfo) live.sessionInfo = activity.sessionInfo
        if (activity?.session)
          live.events.push({ at: new Date().toISOString(), type: 'session ' + activity.session })
        if (message) live.events.push({ at: new Date().toISOString(), type: 'chat ' + message })
        chat.progress(live, message, activity)
      }
      const { node, cli, env } = runtime()
      if (t.mode !== 'codex') worker.dispose()
      const result: Task =
        t.mode === 'codex'
          ? await worker.run(node, cli, env, t, progress, target.root)
          : await rpc('task.run', { id: t.id }, target.root, progress)
      if (r?.id === t.reviewId) {
        const index = tasks.findIndex((x) => x.id === t.id)
        if (index >= 0) tasks[index] = result
        chat.update(r, tasks)
      }
      completed = !!result.report
      log.appendLine(zh(t.mode) + ' ' + t.id + ' · ' + result.state)
      if (result.state === 'cancelled')
        void win.showInformationMessage('ReviewHub · 修复已取消，已有改动保留，请核对。')
      else if (result.state !== 'succeeded')
        void win.showWarningMessage(
          'ReviewHub · ' + zh(result.state) + ' · ' + zh(result.warnings[0] || '请查看修复对话。'),
        )
      else
        void win.showInformationMessage(
          t.inspection
            ? 'ReviewHub · 初审完成，' +
                (result.changes?.length
                  ? '检测到 ' + result.changes.length + ' 个文件变化，请审查差异。'
                  : '未检测到代码改动。')
            : 'ReviewHub · 修复完成，请验收。',
        )
    } finally {
      streamingTasks.delete(t.id)
      steering.delete(t.id)
      const queued = queuedInputs.get(t.id)
      queuedInputs.delete(t.id)
      if (r?.id === t.reviewId) await reload()
      for (const [id, text] of queued ?? []) {
        const c =
          completed && r?.id === t.reviewId && followTargets(r, tasks, t.id).find((c) => c.id === id)
        if (!c) void win.showWarningMessage('修复中断或评论已变化，未发送该评论的排队补充。')
        else await dispatch([c], false, { kind: 'thread', text }).catch(fail)
      }
    }
  }
  async function dispatch(comments: Comment[], manual = false, followUp?: FollowUp) {
    ensure(comments.length, '没有待修复的草稿。')
    const target = review()
    ensure(target.status === 'active', '审查已结束。')
    ensure(!target.readOnly || !manual, '历史对比请使用 AI 修复工作树。')
    const paths = new Set(comments.map((c) => latest(c).path))
    ensure(
      !ws.textDocuments.some((d) => d.isDirty && paths.has(relative(d.uri) ?? '')),
      '存在未保存的修改，请先保存目标文件。',
    )
    const ai = manual ? undefined : (projectAI.get(target) ?? (await projectAI.configure(target)))
    if (!manual && !ai) {
      ensure(!followUp, '未设置项目 AI，未发送补充意见。')
      return
    }
    ensure(target.id === r?.id, '审查已切换。')
    const t: Task = await win.withProgress(
      {
        location: v.ProgressLocation.Window,
        title: 'ReviewHub · 正在派发 ' + comments.length + ' 条评论…',
      },
      () =>
        rpc('enqueue', {
          id: target.id,
          ids: comments.map((c) => c.id),
          ...(target.readOnly ? { human: true, worktreeRepair: true } : {}),
          ...(followUp ? { human: true, followUp } : {}),
          expected: comments.map((c) => ({
            id: c.id,
            revision: c.revision,
            path: latest(c).path,
            hash: latest(c).contentHash,
          })),
          mode: ai?.provider ?? 'manual',
          ai: ai && { ...ai, skills: standards.skills(target) },
          key: randomUUID(),
        }),
    )
    ensure(target.id === r?.id, '审查已切换，修复仍在排队。')
    if (!manual) {
      if (t.state === 'queued') void launch(t).catch(fail)
      else chat.show(target, tasks)
    } else if (await win.showInformationMessage('已准备好手动修复。', '复制提示词'))
      await v.env.clipboard.writeText(await rpc('task.export', { id: t.id, format: 'markdown' }))
    await reload()
  }
  // Only the native submit action can supply the focused thread and its current input.
  // Match the one-shot shortcut to the active review and already open draft text.
  let pendingFix: { editing: boolean; reviewId: string; drafts: Set<string>; expires: number } | undefined
  async function submitFix(editing: boolean) {
    const current = review()
    ensure(!current.readOnly && current.status === 'active', '当前审查无法派发修复。')
    const drafts = new Set(
      ws.textDocuments
        .filter(
          (d) =>
            d.uri.scheme === 'comment' &&
            (d.uri.authority === 'reviewhub' || (editing && !d.uri.authority)),
        )
        .map((d) => d.getText())
        .filter((x) => x.trim()),
    )
    if (!drafts.size || pendingFix) return
    const intent = (pendingFix = { editing, reviewId: current.id, drafts, expires: Date.now() + 1800 })
    const reset = () => {
      if (pendingFix === intent) pendingFix = undefined
    }
    try {
      await cmd.executeCommand('editor.action.submitComment')
    } catch (e) {
      reset()
      throw e
    }
    setTimeout(reset, 1800)
  }
  function consumeFix(body: string, editing = false) {
    const intent = pendingFix
    pendingFix = undefined
    return (
      !!intent &&
      intent.editing === editing &&
      intent.reviewId === r?.id &&
      Date.now() <= intent.expires &&
      intent.drafts.has(body)
    )
  }
  async function save(kind: string, input?: v.CommentReply) {
    if (input && !input.text.trim()) return
    if (input) ensure(!tabs.get(input.thread)?.qa, '请切换到评论后再保存。')
    if (input && kind === 'save' && consumeFix(input.text)) kind = 'send'

    if (kind === 'reply' || kind === 'replyFix')
      ensure(input && threads.has(input.thread), '评论已变化，请重新打开讨论。')
    if (input?.thread && threads.has(input.thread)) {
      if (kind === 'replyFix' || (kind === 'reply' && consumeFix(input.text))) {
        const c = review().comments.find((c) => c.id === threads.get(input.thread))
        ensure(c && canContinue(c) && input.text.trim(), '请填写补充意见并确认评论仍可修复。')
        return dispatch([c], false, { kind: 'thread', text: input.text.trim() })
      }
      return writeComment({ op: 'comment.reply', id: threads.get(input.thread)!, body: input.text })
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
    const body = input?.text ?? previous?.body ?? (await win.showInputBox({ prompt: '输入审查意见' }))
    if (!body?.trim()) return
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
    const fix =
      (action === 'send' || action === '立即解决 · AI 修复') && !r.readOnly && !snapshot?.historical
    return writeComment(
      {
        op: 'add',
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
      },
      fix,
      input?.thread,
    )
  }
  async function finishEdit(k: string, input: InlineComment) {
    const current = review()
    const c = current.comments.find((x) => x.id === input?.id)
    const thread = [...threads.keys()].find((t) => t.comments.includes(input))
    ensure(thread && c && input.mode === v.CommentMode.Editing, '评论已变化，请重新打开。')
    const body = String(input.body)
    if (!body.trim()) {
      rendered.delete(thread)
      renderThread(thread, c)
      return
    }
    if (k === 'commitReplyFix' || (k === 'commitReply' && consumeFix(body, true))) {
      ensure(
        input.contextValue === 'reviewhubReplyFix' &&
          c.revision === input.revision &&
          canContinue(c) &&
          body.trim(),
        '请填写补充意见并确认评论仍可修复。',
      )
      return dispatch([c], false, { kind: 'thread', text: body.trim() })
    }
    const immediate = k === 'fixEdit' || (k === 'applyEdit' && consumeFix(body, true))
    rendered.delete(thread)
    if (k === 'cancelEdit') {
      renderThread(thread, c)
      return
    }
    try {
      await writeComment(
        {
          op: k === 'commitReply' ? 'comment.reply' : 'comment.edit',
          id: c.id,
          revision: input.revision,
          body,
        },
        immediate && input.contextValue === 'reviewhubEditing',
      )
    } catch (error) {
      if (r?.id === current.id) syncThreads()
      throw error
    }
  }
  async function runInspection() {
    try {
      const current = review()
      const task: Task | undefined = await standards.run(
        current,
        sourceRoot(),
        rpc,
        () => r?.id,
        projectAI.get(current) ?? defaultAI,
      )
      if (task) {
        if (r?.id === current.id) void launch(task).catch(fail)
        else {
          await rpc('task.cancel', { id: task.id }, current.root)
          void win.showWarningMessage('已切换审查，未启动初审。')
        }
      }
    } finally {
      await reload()
    }
  }
  let selectionMark: { doc: v.TextDocument; line: number; version: number; id: string } | undefined
  function commentShortcut(k: string, escape = false): Thenable<unknown> | void {
    const editor = active()
    if (escape && !editor) return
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
      const temp = tabs
        .temporary()
        .find((t) => t.uri.toString() === doc.uri.toString() && t.range.contains(editor.selection.active))
      if (temp) {
        temp.collapsibleState = v.CommentThreadCollapsibleState.Expanded
        return
      }
      if (editor.selection.isEmpty) {
        const line = doc.lineAt(editor.selection.active.line).range
        editor.selection = new v.Selection(line.start, line.end)
      }
      const existing = [...threads].find(
        ([t]) => t.uri.toString() === doc.uri.toString() && t.range.contains(editor.selection.active),
      )
      if (existing) return command('comments', { id: existing[1] })
      if (canComment(doc.uri)) return cmd.executeCommand('workbench.action.addComment')
      return save('comment')
    }
    const matching = [...threads.keys(), ...tabs.temporary()].filter(
      (t) => t.uri.toString() === doc.uri.toString(),
    )
    const state = v.CommentThreadCollapsibleState
    if (escape && !matching.some((t) => t.collapsibleState === state.Expanded)) {
      if (!editor.selection.isEmpty) return cmd.executeCommand('cancelSelection')
      return
    }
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
    clearAuthors()
    diffView.dispose()
    interactive.dispose()
    worker.dispose()
    r = undefined
    watchBranch()
    root = undefined
    repository = undefined
    tasks = []
    queue.clear()
    home = []
    selectionMark = undefined
    reviewTree = undefined
    sources.clear()
    included.clear()
    questions.dispose()
    chat.dispose()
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
    await cmd.executeCommand('setContext', 'reviewhub.canExtend', false)
    await showHome()
  }
  async function inspectFix(id: string) {
    const entry = queue.get(id)
    const c = review().comments.find((c) => c.id === id)
    ensure(entry && c, '这条评论没有待验收的修复。')
    const task = entry.task
    const links = task.evidence?.[id]?.links ?? []
    const link = links.find((l) => l.local) ?? links[0]
    if (!link) return command('comments', { id })
    await diff(link.path, {
      task,
      inspect: { id, revision: c.revision },
      line: link.added ? link.line : link.oldLine,
      historical: !link.added,
    })
  }
  async function acceptAction(k: string, c: Comment, inDiff = false) {
    const current = review(),
      entry = queue.get(c.id)
    ensure(entry, '这条评论没有待验收的修复。')
    const { task, index, label } = entry
    const proof = task.evidence?.[c.id]
    if (k === 'linkedDiff') {
      const linked = proof?.links ?? []
      const options = [
        ...(proof?.stale ?? []).map((path) => ({
          label: path,
          description: '需重新验收 · 修复后至当前',
          line: undefined,
          sinceRepair: true,
        })),
        ...linked.map((l) => ({
          label: l.path,
          description:
            (l.local ? '原位置' : '联动') +
            ' · ' +
            (l.added ? 'L' + l.line : '原 L' + l.oldLine) +
            '  +' +
            l.added +
            ' −' +
            l.removed,
          line: l.line,
          sinceRepair: false,
        })),
        ...(task.changes ?? [])
          .filter((change) => !linked.some((l) => l.path === change.path))
          .map((change) => ({
            label: change.path,
            description: '本次修复其他修改 · 未关联',
            line: undefined,
            sinceRepair: false,
          })),
      ]
      ensure(options.length, '本次修复未检测到改动。')
      const selected =
        options.length === 1
          ? options[0]
          : await win.showQuickPick(options, { title: '修复快照 · 选择位置查看完整 Diff' })
      if (selected && r?.id === current.id)
        await diff(selected.label, { task, line: selected.line, sinceRepair: selected.sinceRepair })
      return
    }
    if (k === 'verifyFix') {
      const ai = projectAI.get(current) ?? defaultAI
      if (
        !(await win.showInformationMessage(
          '使用 ' + displayAI(ai) + ' 独立复核这条评论？',
          {
            modal: true,
            detail:
              '新建只读会话，发送评论、修复要求、原选区及局部差异，可检索当前仓库。可能产生费用，复核结果不会改变评论状态。',
          },
          '开始复核',
        ))
      )
        return
      const answer = await win.withProgress(
        { location: v.ProgressLocation.Notification, title: 'ReviewHub · 独立复核', cancellable: true },
        async (progress, token) => {
          const cancel = new AbortController()
          const listener = token.onCancellationRequested(() => cancel.abort())
          try {
            return await ask(
              executableFor(ai),
              aiRoot(current),
              verificationPrompt(c, task),
              AbortSignal.any([cancel.signal, AbortSignal.timeout(180000)]),
              (message) => progress.report({ message }),
              undefined,
              ai,
            )
          } finally {
            listener.dispose()
          }
        },
      )
      if (r?.id === current.id) await showCode(virtual('独立复核.txt', c.body + '\n\n' + answer))
      return
    }
    const ids = [...queue.keys()]
    const next = ids[(index + (k === 'previousFix' ? -1 : 1) + ids.length) % ids.length]
    if (k === 'resolveNext' || k === 'resolve') {
      const confirmed = label !== '待验收'
      if (
        confirmed &&
        !(await win.showWarningMessage(
          label + ' · 仍要标记为已解决？',
          {
            modal: true,
            detail: proof?.stale
              ? '关联文件已变化，请先检查最新代码。'
              : (proof?.warning ?? '请确认已核对修复结果和本次修复警告。'),
          },
          '已核对，标记已解决',
        ))
      )
        return
      ensure(r?.id === current.id && queue.get(c.id)?.task.id === task.id, '验收版本已变化，请重新打开。')
      const files = new Set(proof?.files.map((f) => f.path) ?? [latest(c).path])
      ensure(
        !ws.textDocuments.some((d) => d.isDirty && files.has(relative(d.uri) ?? '')),
        '关联文件有未保存的更改，请先保存再验收。',
      )
      await rpc('comment.resolve', {
        id: c.id,
        reviewId: current.id,
        human: true,
        revision: c.revision,
        taskId: task.id,
        snapshot: current.current,
        observed: proof?.observed,
        confirmed,
      })
      await reload()
      if (k === 'resolve' || r?.id !== current.id) return
      if (!queue.size) {
        void win.showInformationMessage('ReviewHub · 待验收评论已全部处理。')
        return
      }
    }
    const target = queue.has(next) ? next : [...queue.keys()][0]
    if (target === c.id) return
    for (const [thread, id] of threads)
      if (id === c.id) thread.collapsibleState = v.CommentThreadCollapsibleState.Collapsed
    if (inDiff) return inspectFix(target)
    // Cursor batches native thread updates. Let the previous input close before
    // opening the next one, or focus can jump back to the source editor.
    await new Promise((resolve) => setTimeout(resolve, 140))
    if (r?.id === current.id && queue.has(target)) await command('comments', { id: target })
  }
  // Keep the native zero-comment template disposable until an actual submission.
  function emptyComposer(thread: v.CommentThread, question: boolean) {
    thread.contextValue = question ? 'newQuestion' : 'newComment'
    thread.label = question ? '只读问答' : '评论'
  }
  async function chooseExclusions(current: Review) {
    ensure(current.status === 'active', '审查已完成。')
    const choices: ReturnType<typeof exclusionChoices> = await rpc('exclusionOptions', { id: current.id })
    type Pick = v.QuickPickItem & { group?: keyof Exclusions; value?: string }
    const items: Pick[] = []
    for (const group of ['extensions', 'directories', 'files'] as const) {
      if (!choices[group].length) continue
      const types = group === 'extensions'
      items.push({
        label: types ? '文件类型' : group === 'files' ? '单个文件' : '目录（含子目录）',
        kind: v.QuickPickItemKind.Separator,
      })
      for (const { value, count, picked } of choices[group]) {
        items.push({
          group,
          value,
          picked,
          label: types ? extensionLabel(value) : group === 'files' ? value : value + '/',
          description: group === 'files' ? (count ? undefined : '当前不在范围内') : count + ' 个文件',
        })
      }
    }
    ensure(items.length, '当前审查范围内没有可排除的文件。')
    const picked = await win.showQuickPick(items, {
      title: '排除文件 · 仅本次审查',
      placeHolder: '搜索后缀、目录或文件路径，勾选排除，取消勾选恢复，Enter 保存',
      canPickMany: true,
    })
    if (!picked) return
    const exclusions: Exclusions = { extensions: [], directories: [] }
    for (const item of picked)
      if (item.group && item.value !== undefined) (exclusions[item.group] ??= []).push(item.value)
    ensure(r?.id === current.id, '审查已切换。')
    const updated: Review = await rpc('setExclusions', {
      id: current.id,
      human: true,
      previous: current.exclusions,
      exclusions,
    })
    if (r?.id !== current.id) return
    if (r.current !== updated.current) return reload()
    await reload(false, { review: updated, sources, tasks })
  }
  async function command(k: string, x?: any, multi?: any[] | string): Promise<any> {
    if (k === 'resetReview') {
      const current = review()
      const folder = root!
      ensure(
        !tasks.some((t) => ['running', 'queued', 'interrupted'].includes(t.state)),
        '请先停止初审或修复，再重置审查。',
      )
      const confirm = '重置审查'
      const answer = await win.showWarningMessage(
        '重置「' + current.title + '」？',
        {
          modal: true,
          detail:
            '清空这次审查的评论、问答、AI 初审和修复记录、验收及已审进度。保留名称、范围、排除规则、项目设置和磁盘上的所有代码改动。此操作无法撤销。',
        },
        confirm,
      )
      if (answer !== confirm) return
      ensure(r?.id === current.id, '审查已切换。')
      const fresh = await rpc(
        'resetReview',
        { id: current.id, human: true, updatedAt: current.updatedAt },
        folder.fsPath,
      )
      if (!r || r.id === current.id) {
        queuedInputs.clear()
        steering.clear()
        await activateReview(fresh.review, folder, fresh)
      }
      if (fresh.leftovers.length)
        void win.showWarningMessage('部分修复记录目录未能清理 · ' + fresh.leftovers.join('、'))
      else void win.showInformationMessage('审查已重置，工作树改动已保留。')
      return
    }
    if (k === 'switchWorktree') return worktrees.switch(await settingsFolder(x))
    if (k === 'configureAI' || k === 'configureQuestionAI' || k === 'deleteReview') {
      const folder = await settingsFolder(x)
      if (k !== 'deleteReview') {
        const project = r ?? (await rpc('identity', {}, folder.fsPath))
        if (await projectAI.configure(project, k === 'configureQuestionAI')) {
          if (k === 'configureQuestionAI' || !projectAI.question(project)) questions.dispose()
          tabs.refresh()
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
              '会清理本次审查的评论、修复记录、对话及独占快照。保留工作树文件、项目设置和其他审查。此操作无法撤销。',
          },
          '删除审查',
        ))
      )
        return
      const result = await rpc('deleteReview', { id: choice.id, human: true }, folder.fsPath)
      if (choice.id === r?.id) await clearReview()
      if (result.leftovers.length)
        void win.showWarningMessage('部分修复记录目录未能清理 · ' + result.leftovers.join('、'))
      else void win.showInformationMessage('已删除审查 · ' + choice.label)
      return
    }
    if (k === 'chat') {
      const commentId = threads.get(x) ?? (['comment', 'aiDraft'].includes(x?.kind) ? x.id : undefined)
      const selected =
        commentId && [...tasks].reverse().find((t) => t.payload.comments.some((c) => c.id === commentId))
      ensure(!commentId || selected, '此评论还没有修复记录。')
      return chat.show(review(), tasks, selected?.id, true, commentId)
    }
    if (k === 'report') return generateReport(review(), projectAI.get(review()) ?? defaultAI)

    if (k === 'standard') {
      const folder = await settingsFolder(x)
      const project = r ?? (await rpc('identity', {}, folder.fsPath))
      await standards.configure(project, folder.with({ path: v.Uri.file(project.root).path }))
      await reload()
      return
    }
    if (k === 'inspect') return runInspection()
    if (['markRange', 'compose', 'toggleThread', 'expandThreads', 'collapseThreads'].includes(k))
      return commentShortcut(k, k === 'collapseThreads' && x === 'escape')

    if (['new', 'working', 'module', 'files', 'add', 'switch'].includes(k))
      return start(k, x, Array.isArray(multi) ? multi : undefined)
    if (k === 'locate') {
      const p = activePath()
      ensure(p, '请先打开审查文件。')
      revealPath(p, true)
      return
    }
    if (k === 'refresh') {
      await reload(true)
      if (x?.kind === 'submodule') {
        const note = r?.submodules?.find((m) => m.path === x.path)?.note
        if (note)
          void win.showWarningMessage(x.path + ' · ' + note + '。请在仓库所在机器检查子模块及对应提交。')
      }
      return
    }
    const current = review()
    if (k === 'adjustBranch') {
      ensure(
        current.branch?.checkout && current.status === 'active' && (!x?.id || x.id === current.id),
        '请打开进行中的分支工作树审查。',
      )
      const { target } = current.branch
      const resolve = (target: string, base?: string) =>
        rpc('branchStart', { target, base, preview: true }, current.root)
      const pair = await chooseBase(
        await rpc('branches', {}, current.root),
        target,
        resolve,
        '调整基准 · ' +
          target.replace(/^refs\/heads\//, '') +
          ' · 当前 ' +
          current.scopes[0].base!.slice(0, 8),
        await resolve(target),
      )
      if (!pair || r?.id !== current.id) return
      const { start, base } = pair
      if (
        !(await win.showInformationMessage(
          branchSummary(start),
          {
            modal: true,
            detail: [
              start.subject,
              start.root,
              '保留评论、附加范围和排除规则，按新基准重新计算差异。',
            ].join('\n'),
          },
          '应用基准',
        ))
      )
        return
      ensure(r?.id === current.id, '审查已切换。')
      const data = await rpc(
        'adjustBranch',
        {
          id: current.id,
          base,
          start: start.oid,
          root: start.root,
          previous: current.base,
          snapshot: current.current,
          human: true,
        },
        current.root,
      )
      if (r?.id === current.id) await reload(true, data)
      return
    }
    if (k === 'exclusions') {
      ensure(!x?.id || current.id === x.id, '审查已切换。')
      return chooseExclusions(current)
    }
    if (k === 'findFile') return findFile()
    if (k === 'browse') return browse(x)
    if (k === 'includeFile') {
      ensure(
        x?.reviewId === current.id &&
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
            current.scopes.flatMap((s, index) =>
              removableScope(current, s) ? [{ label: s.path || zh(s.kind), index }] : [],
            ),
          )
        )?.index
      if (index === undefined) return
      await rpc('removeScope', { index })
    }
    // Editor menus may supply a URI. Only thread actions supply a CommentReply.
    if (k === 'submitFix') return submitFix(x === 'edit')
    if (['applyEdit', 'fixEdit', 'cancelEdit', 'commitReply', 'commitReplyFix'].includes(k))
      return finishEdit(k, x)
    if (k === 'comment') return commentShortcut('compose')
    if (k === 'reanchor') return save(k)
    if (['save', 'send', 'reply', 'replyFix'].includes(k)) {
      if (!x?.thread || !x.text?.trim()) return save(k, x)
      const thread: v.CommentThread = x.thread
      const previous = thread.collapsibleState
      thread.collapsibleState = v.CommentThreadCollapsibleState.Collapsed
      try {
        return await save(k, x)
      } catch (error) {
        if (r?.id === current.id) thread.collapsibleState = previous
        throw error
      }
    }
    if (k === 'questionHistory' || (k === 'ask' && !canComment(active()?.document.uri))) {
      return questions.show(aiRoot(current), undefined, projectAI.forQuestions(current))
    }
    if (k === 'ask') return askSelection()
    if (k === 'historyTab' || k === 'questionTab' || k === 'commentsTab') {
      const thread = k === 'historyTab' ? tabs.lookup(x) : x
      ensure(thread?.uri, '请在代码评论框里切换。')
      const tab = tabs.get(thread)
      const action = k === 'historyTab' ? multi : k === 'questionTab' ? 'questions' : 'comments'
      if (action === 'stop' && tab) return questions.stop(tab.source)
      if (action === 'comments' && !tab && !threads.has(thread)) return emptyComposer(thread, false)
      if (action === 'comments' && tab) {
        const c = current.comments.find((c) => c.id === threads.get(thread))
        if (c) {
          rendered.delete(thread)
          renderThread(thread, c, 'reply')
        } else if (tab.temporary) tabs.emptyComments(thread, tab)
        return
      }
      if (action === 'questions' && tab) {
        rendered.delete(thread)
        tabs.questionsTab(thread, tab)
        return
      }
      if (action === 'open' || action === 'questions') {
        return askSelection({ thread, text: '' }, action === 'open')
      }
      return
    }
    if (k === 'askInline') {
      const thread = tabs.findEditor(x)
      ensure(thread && tabs.get(thread)?.qa, '请重新打开问答。')
      const text = String(x.body).trim()
      if (!text) return
      ensure(text.length <= 4000, '请输入 1 至 4000 个字符的问题。')
      return askSelection({ thread, text })
    }
    if (k === 'askRange') {
      ensure(x?.thread, '请在圈选的代码范围内提问。')
      return askSelection(x)
    }
    if (k === 'lineAuthors' || k === 'clearAuthors') {
      if (x?.webviewSection === 'reviewhubTarget') {
        const target = diffView.authorTarget(x.reviewhubPage)
        ensure(target, '审查页已变化，请重新选择。')
        if (k === 'clearAuthors') return target.send({ clear: true })
        const query = x.reviewhubQuery
        const ranges = JSON.parse(x.reviewhubRanges)
        target.send({ query, loading: true })
        try {
          const groups = await authors(target.file, target.text, ranges, target.committed)
          target.send({ query, groups })
        } catch (e) {
          target.send({ query, failed: true })
          throw e
        }
        return
      }
      return k === 'clearAuthors' ? clearAuthors() : editorAuthors()
    }
    if (k === 'source' && x?.kind === 'override') {
      const mark = current.overrides?.[x.index]
      ensure(mark && x.id === current.id, '审查已切换，请重新选择。')
      return diff(mark.path, { override: x.index })
    }
    if (['source', 'diff', 'reviewed', 'unreviewed'].includes(k)) {
      const p =
        (x instanceof v.Uri ? relative(x) : x?.path) ||
        activePath() ||
        (await win.showQuickPick(current.files.map((f) => f.path)))
      if (!p) return
      if (k === 'source' && x?.kind === 'file') {
        ensure(x.id === current.id, '审查已切换。')
        const file = current.files.find((f) => f.path === p)
        ensure(file && !file.skip, '文件不可用或已跳过 · ' + zh(file?.skip ?? p))
        return diff(p, { moduleView: moduleFile(current, p) })
      }
      if (k === 'source') return open(p)
      if (k === 'diff') return diff(p)
      ensure(!x?.id || x.id === current.id, '审查已切换。')
      const paths = selectedFiles(x, p, Array.isArray(multi) ? multi : undefined, tree.selection)
      const selected = new Set(paths)
      ensure(
        k === 'unreviewed' ||
          (current.readOnly && !current.branch?.checkout) ||
          !ws.textDocuments.some((d) => d.isDirty && selected.has(relative(d.uri) ?? '')),
        '标记为已审前请先保存选中的文件。',
      )
      ensure(r?.id === current.id, '审查已切换。')
      const updated = await rpc(k, { paths, snapshot: current.current, base: current.base })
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
    if (k === 'inspectFixes') {
      ensure(queue.size, '当前没有待验收的评论。')
      return inspectFix([...queue.keys()][0])
    }
    if (['previousFix', 'nextFix', 'linkedDiff', 'resolveNext', 'verifyFix'].includes(k)) {
      const id = threads.get(x) ?? x?.id
      const c = id
        ? current.comments.find((c) => c.id === id)
        : (
            await win.showQuickPick(
              current.comments
                .filter((c) => queue.has(c.id))
                .map((c) => ({ label: c.body, description: latest(c).path, c })),
              { title: '选择待验收评论' },
            )
          )?.c
      if (!c && !id) return
      ensure(c, '当前没有待验收的评论。')
      return acceptAction(k, c)
    }
    if (['comments', 'resolve', 'reopen', 'edit'].includes(k)) {
      const c = await selectComment(x)
      if (!c) return
      if (k === 'resolve' && queue.has(c.id)) return acceptAction(k, c)
      if (k === 'comments' || k === 'edit') {
        if (k === 'edit') ensure(current.status === 'active', '审查已完成。')
        const a = latest(c)
        if (
          k === 'comments' &&
          (current.readOnly || diffView.active || a.status === 'historical') &&
          !['outdated', 'ambiguous'].includes(a.status)
        ) {
          const file = current.files.find((f) => f.path === a.path || f.from === a.path)
          if (file && !file.skip)
            return diff(file.path, {
              line: a.range.startLine + 1,
              historical: a.status === 'historical',
              moduleView: a.status !== 'historical' && moduleFile(current, file.path),
            })
        }
        let editor
        if (['ambiguous', 'outdated'].includes(a.status)) {
          const previous = ws.textDocuments.find(
            (d) => virtualSources.get(d.uri.toString())?.originalComment === c.id,
          )
          const u = previous?.uri ?? virtual(a.path, await rpc('comment.source', { id: c.id }))
          ensure(r?.id === current.id, '审查已切换。')
          virtualSources.set(u.toString(), {
            id: current.id,
            path: a.path,
            historical: true,
            originalComment: c.id,
          })
          editor = await showCode(u)
          syncThreads()
        } else if (current.readOnly || a.status === 'historical') {
          const historical = a.status === 'historical'
          // Pending findings can point to frozen files outside the initial diff.
          const u = virtual(a.path, await rpc('comment.source', { id: c.id }))
          virtualSources.set(u.toString(), { id: current.id, path: a.path, historical })
          editor = await showCode(u)
          syncThreads()
        } else editor = await open(a.path)
        ensure(
          editor && !editor.document.isDirty && hash(editor.document.getText()) === a.contentHash,
          '文件已变化，请先保存并刷新快照。',
        )
        ensure(r?.id === current.id, '审查已切换。')
        editor.selection = new v.Selection(range(a.range).start, range(a.range).end)
        editor.revealRange(range(a.range))
        const thread = [...threads].find(([, id]) => id === c.id)?.[0]
        if (thread) {
          thread.collapsibleState = v.CommentThreadCollapsibleState.Expanded
          if (
            current.status === 'active' &&
            (tabs.get(thread)?.qa ||
              k === 'edit' ||
              !thread.comments.some((comment) => comment.mode === v.CommentMode.Editing))
          )
            renderThread(thread, c, k === 'edit' ? 'edit' : 'reply')
        }
        return
      }
      await rpc('comment.' + k, { id: c.id, human: true, revision: c.revision })
    }
    if (k === 'selected') return dispatch(singleDraft(current.comments, x?.id))
    if (k === 'all' || k === 'manual') {
      const pending = await pickRepairs(current.comments)
      ensure(current.id === r?.id, '审查已切换。')
      if (pending.length) return dispatch(pending, k === 'manual')
      return
    }
    if (['fix', 'status', 'copy', 'export', 'cancel', 'run'].includes(k)) {
      const t = await selectTask(x)
      if (!t) return
      if (k === 'status') return chat.show(current, tasks, t.id)
      if (k === 'fix') {
        ensure(t.changes?.length, '未检测到改动。')
        const file = await win.showQuickPick(
          t.changes.map((c) => ({
            label: c.path,
            description: t.payload.fixScope.allowedPaths.includes(c.path)
              ? '评论或指定文件'
              : t.payload.fixScope.includeRelated
                ? '联动改动'
                : '范围外改动',
          })),
          { title: '验收修复 · 选择文件查看差异' },
        )
        if (file) return diff(file.label, { task: t })
      }
      if (k === 'copy')
        await v.env.clipboard.writeText(await rpc('task.export', { id: t.id, format: 'markdown' }))
      if (k === 'export') {
        const dir = await rpc('task.pack', { id: t.id })
        await v.env.clipboard.writeText(dir)
        void win.showInformationMessage('已复制工作区路径 · ' + dir)
      }
      if (k === 'cancel') return stopTask(t.id)
      if (
        k === 'run' &&
        (await win.showWarningMessage(
          '运行 ' +
            zh(t.mode) +
            ' · ' +
            displayModel(t) +
            '？ ' +
            t.payload.repositoryRoot +
            '。仅在运行后检查修改范围。',
          {
            modal: true,
            detail:
              (t.payload.fixScope.includeRelated
                ? '可以联动修改本仓库中与评论相关的文件和测试。评论位置如下。'
                : '仅限以下文件。') +
              '\n' +
              t.payload.fixScope.allowedPaths.join('\n'),
          },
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
          // A resolved comment-form action clears the input, including on validation errors.
          if (
            [
              'reviewhub.askRange',
              'reviewhub.askInline',
              'reviewhub.commitReplyFix',
              'reviewhub.replyFix',
              'reviewhub.reply',
              'reviewhub.commitReply',
            ].includes(name)
          )
            throw e
          fail(e)
        }
      }),
    )
  }
  let timer: NodeJS.Timeout
  let branchWatcher: v.FileSystemWatcher | undefined
  let watched: string | undefined
  function watchBranch(current?: Review) {
    const tree = current?.branch?.checkout
    const next =
      tree &&
      tree.worktreeId !== current?.worktreeId &&
      current?.status === 'active' &&
      !current.branch?.unavailable
        ? tree.root
        : undefined
    if (watched === next) return
    branchWatcher?.dispose()
    branchWatcher = undefined
    watched = next
    clearTimeout(timer)
    if (!next) return
    branchWatcher = ws.createFileSystemWatcher(new v.RelativePattern(sourceRoot(), '**/*'))
    branchWatcher.onDidChange(onSourceChange)
    branchWatcher.onDidCreate(schedule)
    branchWatcher.onDidDelete(schedule)
  }
  context.subscriptions.push({ dispose: () => branchWatcher?.dispose() })
  let refreshing = false
  function scheduleRefresh(id: string, delay = 800) {
    clearTimeout(timer)
    timer = setTimeout(async () => {
      if (r?.id !== id || r.status !== 'active') return
      // Collapse bursts of test outputs into a single trailing refresh. No concurrent
      // repository scans from this watcher, even if a scan exceeds the debounce window.
      if (refreshing || tasks.some((t) => t.state === 'running' && t.mode !== 'manual'))
        return scheduleRefresh(id, 2000)
      refreshing = true
      try {
        const state: ReviewState | null = await rpc('refresh', {
          id,
          includeSources: true,
          automatic: true,
        })
        if (r?.id !== id) return
        if (state) await reload(true, state)
        else scheduleRefresh(id, 2000)
      } catch (e) {
        if (r?.id === id) fail(e)
      } finally {
        refreshing = false
      }
    }, delay)
  }
  function schedule(u: v.Uri) {
    const p = relative(u)
    if (!r || (r.readOnly && !r.branch?.checkout) || r.status !== 'active' || !p) return
    if (
      !included.has(p) &&
      /(^|\/)(\.git|node_modules|vendor|dist|build|coverage|\.venv|\.next)(\/|$)/.test(p)
    )
      return
    scheduleRefresh(r.id)
  }
  function onSourceChange(u: v.Uri) {
    // Changes to ignored logs and build outputs must not queue full repository scans.
    const file = relative(u)
    if (
      file &&
      (sources.has(file) ||
        included.has(file) ||
        path.posix.basename(file) === '.gitignore' ||
        r?.submodules?.some((m) => file.startsWith(m.path + '/')))
    )
      schedule(u)
  }
  const watcher = ws.createFileSystemWatcher('**/*')
  context.subscriptions.push(
    watcher,
    watcher.onDidChange(onSourceChange),
    watcher.onDidCreate(schedule),
    watcher.onDidDelete(schedule),
    win.onDidChangeVisibleTextEditors((editors) => {
      for (const editor of editors) paintComments(editor)
    }),
    win.onDidChangeTextEditorSelection((e) => {
      if (e.kind !== v.TextEditorSelectionChangeKind.Mouse || !e.selections.length) return
      const u = e.textEditor.document.uri.toString()
      for (const thread of [...threads.keys(), ...tabs.temporary()]) {
        if (thread.uri.toString() === u && !e.selections.some((s) => thread.range.contains(s.active)))
          thread.collapsibleState = v.CommentThreadCollapsibleState.Collapsed
      }
    }),
    win.onDidChangeActiveTextEditor((e) => {
      clearAuthors()
      if (e?.viewColumn && e.document.uri.scheme !== 'comment') lastCodeColumn = e.viewColumn
      editorContext(e)
      revealActive(e)
      void decorate(e).catch(fail)
    }),
    ws.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length && relative(e.document.uri)) {
        if (authorEditor?.document === e.document) clearAuthors()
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
      const state = await rpc('poll', {
        updatedAt: r.updatedAt,
        states: tasks.map((t) => t.state),
        streaming: [...streamingTasks],
      })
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
  context.subscriptions.push(
    tree.onDidChangeVisibility(({ visible }) => {
      if (visible) void showHome()
    }),
    ws.onDidChangeWorkspaceFolders(() => void showHome()),
    ws.onDidGrantWorkspaceTrust(() => void showHome()),
  )
  async function restoreReview() {
    const resume = await worktrees.restore()
    if (r) return
    if (!resume?.review) {
      // A manual refresh or visibility event already owns the home view if it started first.
      if (!homeRequest) await showHome(resume)
      return
    }
    const { base, review } = resume
    const data: ReviewState = await rpc(
      review.status === 'active' ? 'refresh' : 'state',
      { id: review.id, includeSources: true },
      base.fsPath,
    )
    if (r || !ws.workspaceFolders?.some((f) => f.uri.toString() === base.toString())) return
    r = data.review
    root = base.with({ path: v.Uri.file(r.root).path })
    await reload(true, data)
    if (r?.id === review.id) await worktrees.remember(r, base)
  }
  void restoreReview().catch((error) => {
    fail(error)
    if (!homeRequest) void showHome()
  })
  log.appendLine('Workspace host ' + process.platform + ' · ' + (v.env.remoteName || 'local'))
}
