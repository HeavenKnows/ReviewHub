import * as v from 'vscode'
import { detailColumn } from './detailColumn'
import type { Preview } from './sourcePreview'
import { basename } from 'node:path'
import { randomBytes } from 'node:crypto'
import { AI, displayAI, providerNames } from './providers'
import { executableFor } from './projectAI'
import { ask, prompt, Source, Turn } from './ask'
type Jump = (path: string, line: number, column?: v.ViewColumn) => Promise<void>
export type Selection = { source: Source; column?: v.ViewColumn; display?: Promise<Preview> }
export function sameSource(a: Source, b: Source) {
  return (
    a.repair?.id === b.repair?.id &&
    a.path === b.path &&
    a.line === b.line &&
    a.end === b.end &&
    a.text.replace(/\r\n/g, '\n') === b.text.replace(/\r\n/g, '\n')
  )
}
type Pending = {
  source: Source
  question: string
  request: AbortController
  message: string
  accepted: boolean
  inline: boolean
}
export class QuestionPanel implements v.Disposable {
  private panel?: v.WebviewPanel
  private root?: string
  private selected?: Selection
  private ready = false
  private deferred?: string
  private turns: Turn[] = []
  private consent = ''
  private running?: Pending
  private failure?: { source: Source; question: string; message: string }
  constructor(
    private context: v.ExtensionContext,
    private jump: Jump,
    private changed: (source?: Source) => void = () => {},
  ) {}
  dispose() {
    this.running?.request.abort()
    this.running = undefined
    this.panel?.dispose()
    this.panel = undefined
    this.ready = false
    this.turns = []
    this.root = undefined
    this.consent = ''
    this.deferred = undefined
    this.failure = undefined
    this.selected = undefined
  }
  history(source: Source) {
    const matches = (entry?: { source: Source }) => entry && sameSource(entry.source, source)
    return {
      turns: this.turns.filter(matches),
      pending: matches(this.running) ? this.running : undefined,
      error: matches(this.failure) ? this.failure : undefined,
    }
  }
  stop(source: Source) {
    if (this.running && sameSource(this.running.source, source)) this.running.request.abort()
  }
  private send(type: string, data: object = {}) {
    if (this.ready) void this.panel?.webview.postMessage({ type, ...data })
  }
  private present(question?: string) {
    const selection = this.selected
    if (!this.panel || !this.ready) return
    if (!selection) {
      this.send('empty')
      return
    }
    this.panel.title =
      '问答详情 · ' +
      (selection.source.repair
        ? '评论 · ' + basename(selection.source.path) + ' L' + selection.source.line
        : basename(selection.source.path))
    this.send('source', { source: selection.source, question })
    // Function previews are for the reader only and never enter model history.
    void selection.display
      ?.then((preview) => {
        if (this.selected === selection) this.send('preview', { preview })
      })
      .catch(() => {})
  }
  private select(root: string, selection: Selection) {
    if (this.root !== root) this.dispose()
    if (this.running || this.deferred) throw Error('请先等待回答或停止当前提问，再切换选区。')
    this.root = root
    this.selected = selection
  }
  inline(root: string, selection: Selection, ai: AI, question: string) {
    if (!question.trim()) return
    this.select(root, selection)
    this.present()
    void this.submit(ai, question.trim(), true)
  }
  private async submit(ai: AI, question: string, inline = false) {
    if (this.running) return
    const root = this.root,
      selection = this.selected
    if (!root || !selection || !question.trim() || question.length > 4000) {
      this.send('error', { message: '请先圈选代码并输入 1 至 4000 个字符的问题。' })
      return
    }
    const { source } = selection
    const executable = executableFor(ai)
    const request = new AbortController()
    const pending: Pending = { source, question, request, inline, message: '等待确认…', accepted: false }
    this.running = pending
    this.failure = undefined
    this.changed(source)
    let timer: NodeJS.Timeout | undefined
    try {
      if (this.consent !== executable) {
        const accepted = await v.window.showInformationMessage(
          '允许本次对话使用 ' + displayAI(ai) + '？',
          {
            modal: true,
            detail: [
              root,
              source.path + ' · L' + source.line + '–' + source.end,
              source.repair
                ? '将向问答模型发送问题、这条评论、相关选区、修复结果和最近 6 轮相关问答。模型可只读检索仓库，可能产生费用。'
                : '将向配置的模型发送问题、当前选区以及该选区最近 6 轮问答。AI 可只读检索仓库中的其他文件，可能产生费用。',
              executable,
            ].join('\n'),
          },
          '发送',
        )
        if (this.running !== pending) return
        if (!accepted || request.signal.aborted) throw Error('未发送。')
        this.consent = executable
      }
      pending.accepted = true
      pending.message = '正在分析选区…'
      this.send('pending', { text: question, source, inline })
      this.changed(source)
      timer = setTimeout(() => request.abort('timeout'), 180000)
      const answer = await ask(
        executable,
        root,
        prompt(source, question, this.history(source).turns.slice(-6)),
        request.signal,
        (message) => {
          if (this.running !== pending || pending.message === message) return
          pending.message = message
          this.send('progress', { message })
          this.changed(source)
        },
        undefined,
        ai,
      )
      if (this.running !== pending) return
      request.signal.throwIfAborted()
      if (!answer.trim()) throw Error('AI 未返回回答，请重试。')
      this.turns.push({ source, question, answer })
      this.send('answer', { answer })
    } catch (e) {
      if (this.running !== pending) return
      const message = request.signal.aborted
        ? request.signal.reason === 'timeout'
          ? '回答超时，请重试。'
          : '已停止。'
        : e instanceof Error
          ? e.message
          : '请求失败。'
      this.failure = { source, question, message }
      this.send('error', { message, cancelled: !pending.accepted, inline, question })
    } finally {
      clearTimeout(timer)
      if (this.running === pending) {
        this.running = undefined
        this.changed(source)
      }
    }
  }
  show(
    root: string,
    source: Source | undefined,
    ai: AI,
    column?: v.ViewColumn,
    initialQuestion?: string,
    display?: Promise<Preview>,
  ) {
    if (this.root !== root) this.dispose()
    this.root = root
    if (initialQuestion && (this.running || this.deferred)) throw Error('请先等待当前问答结束或停止提问。')
    if (source && this.running && sameSource(source, this.running.source)) source = undefined
    if (source) this.select(root, { source, column, display })
    if (!this.ready) this.deferred = initialQuestion || this.deferred
    const existing = this.panel
    this.open(ai)
    if (existing && this.ready) {
      if (source) this.present(initialQuestion)
      else this.send('focus')
      if (initialQuestion) void this.submit(ai, initialQuestion, true)
    }
  }
  private open(ai: AI) {
    if (this.panel) {
      this.panel.reveal(this.panel.viewColumn, false)
      return
    }
    const assets = v.Uri.joinPath(this.context.extensionUri, 'media')
    const dist = v.Uri.joinPath(this.context.extensionUri, 'dist')
    const panel = v.window.createWebviewPanel('reviewhub.questions', '问答详情', detailColumn(), {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [assets, dist],
    })
    this.panel = panel
    const web = panel.webview
    const listener = web.onDidReceiveMessage(async (msg) => {
      if (this.panel !== panel || !msg) return
      switch (msg.type) {
        case 'ready': {
          if (this.ready) return
          this.ready = true
          const initial = this.deferred
          this.deferred = undefined
          this.present(initial)
          if (this.turns.length) this.send('history', { turns: this.turns })
          const pending = this.running
          if (pending?.accepted) {
            this.send('pending', { text: pending.question, source: pending.source, inline: true })
            this.send('progress', { message: pending.message })
          }
          if (initial) void this.submit(ai, initial, true)
          return
        }
        case 'open':
          if (typeof msg.path === 'string' && Number.isSafeInteger(msg.line) && msg.line > 0) {
            try {
              await this.jump(msg.path, msg.line, this.selected?.column)
            } catch {
              void v.window.showWarningMessage('无法打开引用，请核对仓库内的文件路径。')
            }
          }
          return
        case 'stop':
          this.running?.request.abort()
          return
        case 'detach':
        case 'clear':
          if (!this.running) {
            this.selected = undefined
            this.deferred = undefined
            panel.title = '问答详情'
            if (msg.type === 'clear') {
              this.turns = []
              this.failure = undefined
              this.changed()
            }
            this.send(msg.type)
          }
          return
        case 'ask':
          if (typeof msg.text === 'string' && msg.text.trim()) await this.submit(ai, msg.text.trim())
          return
      }
    })
    panel.onDidDispose(() => {
      listener.dispose()
      if (this.panel === panel) {
        if (!this.running?.inline) this.running?.request.abort()
        this.panel = undefined
        this.ready = false
        this.deferred = undefined
      }
    })
    const nonce = randomBytes(18).toString('hex')
    const asset = (file: string) => web.asWebviewUri(v.Uri.joinPath(assets, file))
    web.html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
 <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
 <meta name="viewport" content="width=device-width, initial-scale=1">
 <link rel="stylesheet" href="${asset('questions.css')}"><link rel="stylesheet" href="${asset('preview.css')}"><link rel="stylesheet" href="${asset('markdown.css')}"></head><body>
 <header><strong>问答详情</strong><span>${providerNames[ai.provider]} · 只读</span><button id="clear">清空对话</button></header>
 <details id="context" open hidden><summary><span id="location"></span><span id="lines"></span><button id="detach" type="button" aria-label="移除代码选区" title="移除代码选区，保留问答记录">×</button></summary><div id="preview"></div></details>
 <main><section id="start"><h2>想了解哪段代码？</h2>
 <p id="help">拖动代码行号旁的「+」圈选范围，点「问 AI（只读）」开始对话。也可以选中代码后点编辑器标题栏的星光图标。</p>
 <div id="suggestions" hidden><button>这段代码负责什么？</button><button>哪些地方会调用它？</button><button>这里有哪些边界情况？</button></div></section>
 <div id="turns" role="log" aria-live="polite"></div></main>
 <footer><form><textarea maxlength="4000" rows="2" aria-label="问题" placeholder="先在编辑器中选择代码…" disabled></textarea>
 <div id="actions"><span>Enter 发送 · Shift+Enter 换行</span><button id="send" type="submit" disabled>发送</button></div></form></footer>
 <script nonce="${nonce}" src="${web.asWebviewUri(v.Uri.joinPath(dist, 'markdown.js'))}"></script><script nonce="${nonce}" src="${asset('preview.js')}"></script><script nonce="${nonce}" src="${asset('questions.js')}"></script></body></html>`
  }
}
