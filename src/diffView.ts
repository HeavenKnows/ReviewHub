import * as v from 'vscode'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import type { Review } from './model'
import { zh } from './labels'

type Part = { index: number; oldIndex: number; count: number; oldCount: number }
export type Comparison = { before: string; after: string; originalPath: string; hunks: Part[] }
export type DiffMessage = {
  type: string
  side: 'before' | 'after'
  first: number
  last: number
  column: number
  body: string
  fix?: boolean
  direction: number
  commentId?: string
}
type Page = {
  reviewId: string
  file: string
  data: Comparison
  line?: number
  historical?: boolean
  id: string
  task: boolean
  version: string
  handle: (m: DiffMessage) => Promise<void>
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
export class DiffView {
  private panel?: v.WebviewPanel
  private page?: Page
  private ready = false
  private review?: Review
  private hashes?: { before: string; after: string }
  constructor(
    private context: v.ExtensionContext,
    private reveal: (p: string) => void,
  ) {}
  get active() {
    return !!this.panel?.active
  }
  get path() {
    return this.page?.file
  }
  dispose() {
    this.panel?.dispose()
  }
  private details() {
    const page = this.page!,
      r = this.review!
    const file = r.files.find((f) => f.path === page.file)
    const comments = page.task
      ? []
      : r.comments.flatMap((c) => {
          const a = c.anchors.at(-1)!
          const side = a.status === 'historical' ? 'before' : 'after'
          if (
            a.path !== (side === 'before' ? page.data.originalPath : page.file) ||
            a.contentHash !== this.hashes?.[side]
          )
            return []
          return [
            {
              id: c.id,
              side,
              first: a.range.startLine,
              last: a.range.endLine,
              author: c.ai ? 'AI 初审' : '我',
              body: c.body,
              status: zh(c.status),
              replies: c.replies.map((reply) => ({
                author: reply.author === 'human' ? '我' : 'AI',
                body: reply.body,
              })),
            },
          ]
        })
    const stale = !page.task && (r.current !== page.version || !file)
    const writable = !stale && !page.task && r.status === 'active'
    return {
      comments,
      stale,
      writable,
      fix: writable && !r.readOnly,
      reviewed: file?.progress === 'reviewed',
    }
  }
  update(r: Review) {
    if (!this.page || this.page.reviewId !== r.id) return
    this.review = r
    if (this.ready)
      void this.panel?.webview.postMessage({ type: 'state', id: this.page.id, ...this.details() })
  }
  private send() {
    const p = this.page
    if (!p || !this.ready) return
    void this.panel?.webview.postMessage({
      type: 'diff',
      id: p.id,
      file: p.file,
      line: p.line,
      historical: p.historical,
      task: p.task,
      ...p.data,
      ...this.details(),
    })
    this.reveal(p.file)
  }
  show(
    column: v.ViewColumn,
    review: Review,
    file: string,
    data: Comparison,
    title: string,
    task: boolean,
    handle: Page['handle'],
    line?: number,
    historical?: boolean,
  ) {
    this.page = {
      id: randomUUID(),
      reviewId: review.id,
      version: review.current,
      file,
      data,
      task,
      handle,
      line,
      historical,
    }
    this.review = review
    this.hashes = { before: digest(data.before), after: digest(data.after) }
    if (this.panel) {
      this.panel.title = title
      this.panel.reveal(this.panel.viewColumn)
      this.send()
      return
    }
    const assets = v.Uri.joinPath(this.context.extensionUri, 'media')
    const panel = (this.panel = v.window.createWebviewPanel('reviewhub.diff', title, column, {
      enableScripts: true,
      enableFindWidget: true,
      retainContextWhenHidden: true,
      localResourceRoots: [assets],
    }))
    const web = panel.webview
    const visible = panel.onDidChangeViewState(() => {
      if (panel.active && this.page) this.reveal(this.page.file)
    })
    const listener = web.onDidReceiveMessage(async (m) => {
      if (!m || this.panel !== panel) return
      if (m.type === 'ready') {
        this.ready = true
        this.send()
        return
      }
      const page = this.page
      if (!page || page.id !== m.id) return
      try {
        await page.handle(m)
        if (this.page === page) void web.postMessage({ type: 'done', id: m.id, action: m.type })
      } catch (e) {
        if (this.page === page)
          void web.postMessage({
            type: 'error',
            id: m.id,
            message: e instanceof Error ? zh(e.message) : '操作失败',
          })
      }
    })
    panel.onDidDispose(() => {
      listener.dispose()
      visible.dispose()
      this.panel = undefined
      this.page = undefined
      this.ready = false
      this.review = undefined
    })
    const asset = (name: string) => web.asWebviewUri(v.Uri.joinPath(assets, name))
    const nonce = randomBytes(18).toString('hex')
    web.html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
    <link rel="stylesheet" href="${asset('reviewDiff.css')}"></head><body>
    <header hidden>
      <div class="files"><button id="prevFile" title="上一个文件 (Alt+↑)">‹ 上一文件</button><button id="nextFile" title="下一个文件 (Alt+↓)">下一文件 ›</button><span id="file"></span></div>
      <div class="tools">
        <button id="prev" title="上一处改动 (Shift+F7)">↑ 上一处</button><span id="number"></span><button id="next" title="下一处改动 (F7)">下一处 ↓</button>
        <button id="layout">单栏</button><button id="locate" title="在仓库文件中定位">定位</button><button id="open" title="打开工作树代码，Ctrl 或 Cmd 加单击可跳到定义">源码</button><button id="mark"></button>
      </div>
    </header>
    <div id="loading" role="status"><span>正在加载差异…</span><button id="retry" hidden>重试</button></div>
    <div id="notice" role="status" hidden></div>
    <main tabindex="0"><div id="columns"></div><div id="rows"></div></main>
    <script nonce="${nonce}" src="${asset('reviewDiff.js')}"></script></body></html>`
  }
}
