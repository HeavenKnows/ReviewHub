import * as v from 'vscode'
import { randomBytes } from 'node:crypto'
import type { Task, Review, FollowUp } from './model'
import type { Activity } from './codexSession'
import { repairTurn, repairQuestion } from './chatView'
import { acceptanceQueue } from './acceptance'
import { ask } from './ask'
import { AI, displayAI } from './providers'
import { executableFor } from './projectAI'
import { zh } from './labels'

type Actions = {
  open: (id: string, path?: string) => void
  context: (id: string) => Promise<Record<string, import('./sourcePreview').Preview>>
  review: (taskId: string, commentId: string) => void
  source: (taskId: string, commentId: string) => void
  ai: () => AI
  adjust: (request: FollowUp) => Promise<void>
}
export class FixChat implements v.Disposable {
  private panel?: v.WebviewPanel
  private id?: string
  private turns: ReturnType<typeof repairTurn>[] = []
  private writable = false
  private live = new Map<string, Activity>()
  private ready = false
  private focus?: string
  private request?: AbortController
  constructor(
    private context: v.ExtensionContext,
    private actions: Actions,
  ) {}
  dispose() {
    this.request?.abort()
    this.panel?.dispose()
    this.panel = undefined
    this.id = undefined
    this.turns = []
    this.live.clear()
    this.ready = false
    this.focus = undefined
  }
  private publish() {
    if (!this.ready || !this.panel) return
    void this.panel.webview.postMessage({
      type: 'turns',
      turns: this.turns,
      live: Object.fromEntries(this.live),
      writable: this.writable,
      focus: this.focus,
    })
    this.focus = undefined
  }
  show(r: Review, tasks: Task[], taskId?: string) {
    if (this.id !== r.id) this.dispose()
    this.focus = taskId
    if (!this.panel) {
      const assets = v.Uri.joinPath(this.context.extensionUri, 'media')
      const panel = v.window.createWebviewPanel(
        'reviewhub.fixes',
        '修复对话 · ' + r.title,
        { viewColumn: v.ViewColumn.Beside, preserveFocus: !taskId },
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [assets] },
      )
      this.panel = panel
      this.id = r.id
      this.ready = false
      const web = panel.webview
      const root = r.root
      let consent = '',
        busy = false
      const history: { scope: string; question: string; answer: string }[] = []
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
        if (msg.type === 'stop') {
          this.request?.abort()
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
        if (busy || !['ask', 'adjust'].includes(msg.type) || typeof msg.text !== 'string') return
        const text = msg.text.trim()
        const turn = this.turns.find((t) => t.id === msg.scope)
        if (!text || text.length > 4000 || (!turn && msg.scope !== 'all')) {
          send({ type: 'error', message: '请核对修复轮次并输入 1 至 4000 个字符。' })
          return
        }
        busy = true
        const dialog = history
          .filter((x) => x.scope === msg.scope)
          .slice(-4)
          .map((x) => ({ question: x.question.slice(0, 800), answer: x.answer.slice(0, 2400) }))
        try {
          if (msg.type === 'adjust') {
            if (!this.writable) throw Error('当前审查只能查看。')
            await this.actions.adjust({
              ...(turn ? { kind: 'round', taskId: turn.id } : { kind: 'all' }),
              text,
              ...(dialog.length ? { context: JSON.stringify(dialog).slice(0, 16000) } : {}),
            })
            send({ type: 'submitted' })
            return
          }
          const ai = this.actions.ai()
          const executable = executableFor(ai)
          const key = JSON.stringify([ai, executable])
          const request = new AbortController()
          this.request = request
          if (consent !== key) {
            const ok = await v.window.showInformationMessage(
              '使用 ' + displayAI(ai) + ' 讨论修复结果？',
              {
                modal: true,
                detail:
                  '会发送本次问题、所选修复记录摘要和近期问答。AI 可只读检索当前仓库，可能产生费用。\n' +
                  root,
              },
              '发送',
            )
            if (!ok || request.signal.aborted) throw Error('未发送。')
            consent = key
          }
          const answer = await ask(
            executable,
            root,
            repairQuestion(turn ? [turn] : this.turns, text, dialog),
            AbortSignal.any([request.signal, AbortSignal.timeout(180000)]),
            (message) => send({ type: 'progress', message }),
            undefined,
            ai,
          )
          history.push({ scope: msg.scope, question: text, answer })
          if (history.length > 12) history.shift()
          send({ type: 'answer', question: text, answer, scope: msg.scope })
        } catch (e) {
          send({
            type: 'error',
            message: this.request?.signal.aborted
              ? '已停止。'
              : e instanceof Error
                ? zh(e.message)
                : '请求失败。',
          })
        } finally {
          busy = false
          if (panel === this.panel) this.request = undefined
        }
      })
      panel.onDidDispose(() => {
        listener.dispose()
        if (this.panel === panel) {
          this.request?.abort()
          this.request = undefined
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
<link rel="stylesheet" href="${asset('fixes.css')}"><link rel="stylesheet" href="${asset('preview.css')}"></head>
<body><main aria-label="修复记录"></main>
<section id="discussion" aria-live="polite"></section>
<form hidden>
<header id="activity" hidden><span id="indicator"></span><button type="button" id="state"><span id="stage" aria-live="polite"></span><span id="ticker"><span></span></span></button><span id="clock"></span></header>
<div class="scope"><select id="scope" aria-label="选择修复范围"></select><span id="count" class="meta"></span></div>
<textarea rows="2" maxlength="4000" aria-label="讨论或调整修复" placeholder="询问修复思路，或说明还需要怎样调整…"></textarea>
<div class="controls"><span role="status" id="hint" class="meta"></span><button type="submit" id="ask">只读提问</button><button type="button" id="adjust">继续修复</button></div>
</form>
<script nonce="${nonce}" src="${asset('preview.js')}"></script><script nonce="${nonce}" src="${asset('fixes.js')}"></script></body></html>`
    } else this.panel.reveal(this.panel.viewColumn, !taskId)
    this.update(r, tasks)
  }
  progress(task: Task, message: string, activity?: Activity) {
    if (!this.panel || this.id !== task.reviewId) return
    const id = task.id
    const old = this.live.get(id)
    const phase = message.startsWith('执行命令 · ')
      ? message.slice(7)
      : message === '正在执行本地命令…'
        ? '正在运行命令'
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
      turn = { ...repairTurn(task), issues: previous.issues }
      this.turns[index] = turn
    }
    if (this.ready) {
      const patch = turn && {
        state: turn.state,
        session: turn.session,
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
      if (turn.issues.every((c) => c.label === '已解决')) turn.label = '已解决'
      else if (!turn.eligible.length) turn.label = '历史记录'
      else if (turn.eligible.some((id) => queue.get(id)?.label === '需重新验收')) turn.label = '需重新验收'
      else if (turn.eligible.some((id) => queue.get(id)?.label === '需检查')) turn.label = '需检查'
      else turn.label = '待验收'
      return turn
    })
    for (const t of turns) if (t.end) this.live.delete(t.id)
    const writable = r.status === 'active' && !r.readOnly
    if (!this.focus && writable === this.writable && JSON.stringify(turns) === JSON.stringify(this.turns))
      return
    this.turns = turns
    this.writable = writable
    this.publish()
  }
}
