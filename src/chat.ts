import * as v from 'vscode'
import { detailColumn } from './detailColumn'
import { randomBytes } from 'node:crypto'
import type { Task, Review, FollowUp } from './model'
import type { Activity } from './codexSession'
import { repairTurn } from './chatView'
import { acceptanceQueue, acceptanceLabel } from './acceptance'
import { zh } from './labels'

type Actions = {
  open: (id: string, path?: string) => void
  context: (id: string) => Promise<Record<string, import('./sourcePreview').Preview>>
  review: (taskId: string, commentId: string) => void
  source: (taskId: string, commentId: string) => void
  jump: (path: string, line: number, taskId?: string) => Promise<void>
  stop: (taskId: string) => Promise<void>
  input: (taskId: string) => { queuedByComment: Record<string, string>; acceptsInput: boolean }
  askSeparate: (commentId: string, text: string) => void
  supplement: (taskId: string, text: string, steer: boolean, commentId: string) => Promise<void>
  adjust: (request: FollowUp, ids: string[]) => Promise<void>
}
export class FixChat implements v.Disposable {
  private panel?: v.WebviewPanel
  private id?: string
  private turns: ReturnType<typeof repairTurn>[] = []
  private writable = false
  private live = new Map<string, Activity>()
  private ready = false
  private focus?: string
  private focusComment?: string
  constructor(
    private context: v.ExtensionContext,
    private actions: Actions,
  ) {}
  dispose() {
    this.panel?.dispose()
    this.panel = undefined
    this.id = undefined
    this.turns = []
    this.live.clear()
    this.ready = false
    this.focus = undefined
    this.focusComment = undefined
  }
  private publish() {
    if (!this.ready || !this.panel) return
    void this.panel.webview.postMessage({
      type: 'turns',
      turns: this.turns,
      live: Object.fromEntries(this.live),
      writable: this.writable,
      focus: this.focus,
      focusComment: this.focusComment,
    })
    this.focus = undefined
    this.focusComment = undefined
  }
  show(r: Review, tasks: Task[], taskId?: string, focusPanel = false, commentId?: string) {
    if (this.id !== r.id) this.dispose()
    this.focus = taskId
    this.focusComment = commentId
    if (!this.panel) {
      const assets = v.Uri.joinPath(this.context.extensionUri, 'media')
      const dist = v.Uri.joinPath(this.context.extensionUri, 'dist')
      const panel = v.window.createWebviewPanel(
        'reviewhub.fixes',
        '修复详情 · ' + r.title,
        { viewColumn: detailColumn(), preserveFocus: !taskId && !focusPanel },
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [assets, dist] },
      )
      this.panel = panel
      this.id = r.id
      this.ready = false
      const web = panel.webview
      let busy = false
      const send = (data: object) => {
        if (this.panel === panel) void web.postMessage(data)
      }
      const listener = web.onDidReceiveMessage(async (msg) => {
        if (this.panel !== panel || !msg) return
        if (msg.type === 'ready') {
          this.ready = true
          this.publish()
          return
        }
        if (msg.type === 'open') {
          if (
            typeof msg.path === 'string' &&
            Number.isSafeInteger(msg.line) &&
            msg.line > 0 &&
            (!msg.id || this.turns.some((t) => t.id === msg.id))
          )
            await this.actions.jump(msg.path, msg.line, msg.id).catch(() => {
              void v.window.showWarningMessage('无法打开引用，请核对仓库内的文件路径。')
            })
          return
        }
        if (msg.type === 'diff' && typeof msg.id === 'string' && typeof msg.path === 'string') {
          this.actions.open(msg.id, msg.path)
          return
        }
        if (msg.type === 'context' && this.turns.some((t) => t.id === msg.id)) {
          const contexts = await this.actions.context(msg.id).catch(() => ({}))
          send({ type: 'context', id: msg.id, contexts })
          return
        }
        if (msg.type === 'acceptance') {
          if (
            this.writable &&
            this.turns.some((t) => t.id === msg.id && t.eligible.includes(msg.commentId))
          )
            this.actions.review(msg.id, msg.commentId)
          return
        }
        if (msg.type === 'source') {
          if (this.turns.some((t) => t.id === msg.id && t.issues.some((c) => c.id === msg.commentId)))
            this.actions.source(msg.id, msg.commentId)
          return
        }
        if (msg.type === 'raw' && typeof msg.id === 'string') {
          this.actions.open(msg.id)
          return
        }
        if (msg.type === 'stop') {
          const task = this.turns.find((t) => t.id === msg.id)
          if (task?.cancellable && !task.stopping)
            await this.actions.stop(task.id).catch((e) => v.window.showWarningMessage(zh(e.message)))
          return
        }
        const selected = this.turns.find((t) => t.id === msg.scope)
        const issue = selected?.issues.find((c) => c.id === msg.commentId)
        if (msg.type === 'askSeparate') {
          try {
            const text = typeof msg.text === 'string' ? msg.text.trim() : ''
            if (busy || !text || text.length > 4000 || !issue) throw Error('请确认问题和关联评论。')
            this.actions.askSeparate(issue.id, text)
            send({ type: 'asked' })
          } catch (e) {
            send({ type: 'error', message: e instanceof Error ? zh(e.message) : '提问失败。' })
          }
          return
        }
        if (msg.type === 'supplement' && !busy) {
          const t = this.turns.find((t) => t.id === msg.scope)
          busy = true
          try {
            if (
              !this.writable ||
              !t?.acceptsInput ||
              !issue ||
              typeof msg.text !== 'string' ||
              msg.text.length > 4000 ||
              (!msg.text.trim() && !t.queuedByComment[issue.id])
            )
              throw Error('评论状态已变化，请核对后再发送。')
            await this.actions.supplement(t.id, msg.text.trim(), msg.steer === true, issue.id)
            send({ type: msg.text.trim() ? 'submitted' : 'withdrawn', scope: issue.id })
          } catch (e) {
            send({ type: 'error', message: e instanceof Error ? zh(e.message) : '发送失败。' })
          } finally {
            busy = false
          }
          return
        }
        if (busy || msg.type !== 'adjust' || typeof msg.text !== 'string') return
        const text = msg.text.trim()
        const targets =
          msg.scope === 'all'
            ? this.turns.flatMap((t) => t.eligible)
            : issue && selected?.eligible.includes(issue.id)
              ? [issue.id]
              : []
        if (
          !this.writable ||
          !text ||
          text.length > 4000 ||
          !targets?.length ||
          !Array.isArray(msg.ids) ||
          JSON.stringify(targets) !== JSON.stringify(msg.ids)
        ) {
          send({ type: 'error', message: '修复范围已变化或不可用，请重新选择待调整的评论。' })
          return
        }
        busy = true
        try {
          await this.actions.adjust(
            {
              kind: msg.scope === 'all' ? 'all' : 'thread',
              text,
            },
            targets,
          )
          send({ type: 'submitted', scope: issue?.id })
        } catch (e) {
          send({ type: 'error', message: e instanceof Error ? zh(e.message) : '请求失败。' })
        } finally {
          busy = false
        }
      })
      panel.onDidDispose(() => {
        listener.dispose()
        if (this.panel === panel) {
          this.panel = undefined
          this.turns = []
          this.ready = false
        }
      })
      const nonce = randomBytes(18).toString('hex')
      const asset = (name: string) => web.asWebviewUri(v.Uri.joinPath(assets, name))
      web.html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${asset('fixes.css')}"><link rel="stylesheet" href="${asset('preview.css')}"><link rel="stylesheet" href="${asset('markdown.css')}"></head>
<body><main aria-label="修复记录"></main>

<form hidden>
<header id="activity" hidden><span id="indicator"></span><button type="button" id="state"><span id="stage" aria-live="polite"></span><span id="ticker"><span></span></span></button><button type="button" id="stop">停止</button></header>
<div class="composer">
<textarea rows="2" maxlength="4000" aria-label="补充修复指令或单独提问" placeholder="告诉 AI 接下来要怎么修改…"></textarea>
<div class="controls"><span id="target"></span><button type="button" id="batch" hidden></button><button type="button" id="askSeparate">单独提问</button><button type="submit" id="adjust" title="Enter 发送，Shift+Enter 换行">发送</button></div>
</div><div role="alert" id="error" hidden></div>
</form>
<script nonce="${nonce}" src="${web.asWebviewUri(v.Uri.joinPath(dist, 'markdown.js'))}"></script><script nonce="${nonce}" src="${asset('preview.js')}"></script><script nonce="${nonce}" src="${asset('fixes.js')}"></script></body></html>`
    } else this.panel.reveal(this.panel.viewColumn, !taskId && !focusPanel)
    this.update(r, tasks)
  }
  progress(task: Task, message: string, activity?: Activity) {
    if (!this.panel || this.id !== task.reviewId) return
    const id = task.id
    const old = this.live.get(id)
    const phase =
      message.startsWith('执行命令 · ') && message !== '执行命令 · 执行本地命令'
        ? message.slice(7)
        : message === '正在执行本地命令…' || message === '执行命令 · 执行本地命令'
          ? '正在处理代码'
          : message.startsWith('修改文件')
            ? '正在修改文件'
            : '正在分析代码'
    const state = { ...old, ...(activity ?? { phase, preview: '' }) }
    this.live.set(id, state)
    const index = this.turns.findIndex((t) => t.id === id)
    if (index < 0) return
    // Text deltas never serialize history, write SQLite, or rebuild the task cards.
    const previous = this.turns[index]
    let turn
    if (message || previous.state !== task.state || activity?.session) {
      turn = {
        ...repairTurn(task),
        ...this.actions.input?.(task.id),
        issues: previous.issues,
      }
      this.turns[index] = turn
    }
    if (this.ready) {
      const patch = turn && {
        state: turn.state,
        started: turn.started,
        session: turn.session,
        sessionInfo: turn.sessionInfo,
        label: turn.label,
        progress: turn.progress,
        steps: turn.steps,
        commands: turn.commands,
        failed: turn.failed,
        tools: turn.tools,
      }
      void this.panel.webview.postMessage({ type: 'activity', id, state, turn: patch })
    }
  }
  update(r: Review, tasks: Task[]) {
    if (!this.panel || this.id !== r.id) return
    const queue = acceptanceQueue(r, tasks)
    const comments = new Map(r.comments.map((c) => [c.id, c]))
    const available = new Map([...queue.keys()].map((id) => [id, comments.get(id)!.revision]))
    const findings = new Set(r.comments.filter((c) => c.ai).map((c) => c.id))
    const turns = tasks.map((task) => {
      const turn = repairTurn(task, available, findings)
      if (task.inspection) return turn
      if (!turn.end && !turn.stopping) Object.assign(turn, this.actions.input?.(task.id))
      if (!task.report) return turn
      turn.eligible = turn.eligible.filter((id) => queue.get(id)?.task.id === task.id)
      for (const [i, issue] of turn.issues.entries()) {
        const c = comments.get(issue.id)
        if (c?.status === 'resolved' && c.revision === task.payload.comments[i].revision + 1)
          issue.label = '已解决'
        else if (
          turn.eligible.includes(issue.id) &&
          issue.outcome === 'fixed' &&
          issue.label !== '未检测到改动'
        )
          issue.label = queue.get(issue.id)!.label
      }
      turn.label = acceptanceLabel(task, comments, queue)
      return turn
    })
    for (const t of turns) if (t.end) this.live.delete(t.id)
    const writable = r.status === 'active'
    if (!this.focus && writable === this.writable && JSON.stringify(turns) === JSON.stringify(this.turns))
      return
    this.turns = turns
    this.writable = writable
    this.publish()
  }
}
