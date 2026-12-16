import * as v from 'vscode'
import type { Preview } from './sourcePreview'
import { basename } from 'node:path'
import { randomBytes } from 'node:crypto'
import { AI, displayAI } from './providers'
import { executableFor } from './projectAI'
import { ask, prompt, Source, Turn } from './ask'
type Jump = (path: string, line: number, column?: v.ViewColumn) => Promise<void>
export class QuestionPanel implements v.Disposable {
  private panel?: v.WebviewPanel
  private state?: {
    root: string
    select: (source: Source, column?: v.ViewColumn, question?: string, display?: Promise<Preview>) => void
  }
  constructor(
    private context: v.ExtensionContext,
    private jump: Jump,
  ) {}
  dispose() {
    this.panel?.dispose()
  }
  show(
    root: string,
    source: Source,
    ai: AI,
    column?: v.ViewColumn,
    initialQuestion?: string,
    display?: Promise<Preview>,
  ) {
    if (this.state?.root !== root) this.dispose()
    if (this.panel && this.state) {
      this.panel.reveal(this.panel.viewColumn)
      this.state.select(source, column, initialQuestion, display)
      return
    }
    const assets = v.Uri.joinPath(this.context.extensionUri, 'media')
    const panel = v.window.createWebviewPanel(
      'reviewhub.questions',
      'ReviewHub · 问 AI',
      v.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [assets],
      },
    )
    this.panel = panel
    const state: {
      source: Source
      column?: v.ViewColumn
      turns: Turn[]
      running?: AbortController
      consent?: string
    } = { source, column, turns: [] }
    let ready = false,
      pendingQuestion = initialQuestion,
      pendingDisplay = display
    const web = panel.webview
    const send = (type: string, data: object = {}) => {
      if (this.panel === panel) void web.postMessage({ type, ...data })
    }
    // The first question must wait for the webview listener. Reusing a panel
    // keeps the same consent, history and cancellation rules as a follow-up.
    const select = (next: Source, target?: v.ViewColumn, text?: string, context?: Promise<Preview>) => {
      if (state.running || (!ready && pendingQuestion))
        throw Error('请先等待回答或停止本轮提问，再切换选区。')
      state.source = next
      state.column = target
      if (!ready) {
        pendingQuestion = text
        pendingDisplay = context
        return
      }
      panel.title = '问 AI · ' + basename(next.path)
      send('source', { source: next, question: text })
      // This side channel is for the local webview only. Never attach it to Source or Turn.
      void context
        ?.then((preview) => {
          if (state.source === next) send('preview', { preview })
        })
        .catch(() => {})
      if (text) void submit(text)
    }
    this.state = { root, select }
    const listener = web.onDidReceiveMessage(async (msg) => {
      if (this.panel !== panel || !msg) return
      switch (msg.type) {
        case 'ready':
          if (!ready) {
            ready = true
            select(state.source, state.column, pendingQuestion, pendingDisplay)
            pendingDisplay = undefined
            pendingQuestion = undefined
          }
          return
        case 'open':
          if (typeof msg.path === 'string' && Number.isSafeInteger(msg.line) && msg.line > 0) {
            try {
              await this.jump(msg.path, msg.line, state.column)
            } catch {
              void v.window.showWarningMessage('无法打开引用，请核对仓库内的文件路径。')
            }
          }
          return
        case 'stop':
          state.running?.abort()
          return
        case 'clear':
          if (!state.running) {
            state.turns = []
            send('clear')
          }
          return
        case 'ask':
          if (typeof msg.text === 'string') await submit(msg.text.trim())
          return
      }
    })
    const submit = async (question: string) => {
      if (state.running) return
      if (!question || question.length > 4000) {
        send('error', { message: '请输入 1 至 4000 个字符的问题。' })
        return
      }
      const selection = state.source
      const executable = executableFor(ai)
      const request = new AbortController()
      state.running = request
      let timer: NodeJS.Timeout | undefined
      try {
        if (state.consent !== executable) {
          const accepted = await v.window.showInformationMessage(
            '允许本次对话使用 ' + displayAI(ai) + '？',
            {
              modal: true,
              detail: [
                root,
                selection.path + ' · L' + selection.line + '–' + selection.end,
                '将向配置的模型发送问题、当前选区及最近 6 轮问答。AI 可只读检索仓库中的其他文件，可能产生费用。',
                executable,
              ].join('\n'),
            },
            '发送',
          )
          if (!accepted || request.signal.aborted) {
            send('error', { message: '未发送。', cancelled: true })
            return
          }
          state.consent = executable
        }
        send('pending', { text: question, source: selection })
        timer = setTimeout(() => request.abort('timeout'), 180000)
        const answer = await ask(
          executable,
          root,
          prompt(selection, question, state.turns),
          request.signal,
          (message) => send('progress', { message }),
          undefined,
          ai,
        )
        state.turns.push({ source: selection, question, answer })
        state.turns = state.turns.slice(-6)
        send('answer', { answer })
      } catch (e) {
        send('error', {
          message: request.signal.aborted
            ? request.signal.reason === 'timeout'
              ? '回答超时，请重试。'
              : '已停止。'
            : e instanceof Error
              ? e.message
              : '请求失败。',
        })
      } finally {
        clearTimeout(timer)
        state.running = undefined
      }
    }
    panel.onDidDispose(() => {
      listener.dispose()
      state.running?.abort()
      if (this.panel === panel) {
        this.panel = undefined
        this.state = undefined
      }
    })
    const nonce = randomBytes(18).toString('hex')
    const asset = (file: string) => web.asWebviewUri(v.Uri.joinPath(assets, file))
    web.html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
 <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
 <meta name="viewport" content="width=device-width, initial-scale=1">
 <link rel="stylesheet" href="${asset('questions.css')}"><link rel="stylesheet" href="${asset('preview.css')}"></head><body>
 <header><strong>代码问答</strong><span>${ai.provider === 'codex' ? 'Codex' : 'Claude Code'} · 只读</span><button id="clear">清空对话</button></header>
 <main><section id="start"><h2>想了解这段代码的哪一部分？</h2>
 <p>拖动行号旁的「+」圈选其他代码，点「问 AI（只读）」切换上下文。</p>
 <div id="suggestions"><button>这段代码负责什么？</button><button>哪些地方会调用它？</button><button>这里有哪些边界情况？</button></div></section>
 <div id="turns" role="log" aria-live="polite"></div></main>
 <footer><details open><summary id="location"></summary><div id="preview"></div></details>
 <form><textarea maxlength="4000" rows="3" aria-label="问题" placeholder="提问或继续追问…"></textarea>
 <div id="actions"><span role="status" id="status">Enter 发送 · Shift + Enter 换行</span><button id="send" type="submit">发送</button></div></form></footer>
 <script nonce="${nonce}" src="${asset('preview.js')}"></script><script nonce="${nonce}" src="${asset('questions.js')}"></script></body></html>`
  }
}
