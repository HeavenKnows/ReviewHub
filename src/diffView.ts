import * as v from 'vscode'
import { randomBytes, randomUUID } from 'node:crypto'
import type { Review } from './model'
import { zh } from './labels'
import type { DiffPage, DiffMessage } from './diffPage'

export type Inspection = () =>
  | {
      position: number
      total: number
      label: string
      location: string
      comment: string
      instruction?: string
      report?: string
      warning?: string
    }
  | undefined
type Page = {
  inspection?: Inspection
  id: string
  title: string
  external?: boolean
  round?: number
  part?: number
  sinceRepair?: boolean
  committed?: boolean
  background?: boolean
  diff: DiffPage
  review: Review
  line?: number
  historical?: boolean
  handle: (message: DiffMessage | { type: 'inspect'; command: string }) => Promise<void>
}

export class DiffView {
  private panel?: v.WebviewPanel
  private page?: Page
  private history: Page[] = []
  private future: Page[] = []
  private ready = false
  constructor(
    private context: v.ExtensionContext,
    private reveal: (p: string) => void,
  ) {}
  get active() {
    return !!this.panel?.active
  }
  get path() {
    return this.page?.external ? undefined : this.page?.diff.file
  }
  get column() {
    return this.panel?.viewColumn
  }
  current(diff: DiffPage) {
    return this.page?.diff === diff
  }
  authorTarget(id: string) {
    const page = this.page
    if (!page || page.id !== id || page.external || !page.diff.data.after) return
    return {
      file: page.diff.file,
      text: page.diff.data.after,
      committed: page.committed,
      send: (data: object) => {
        if (this.page === page) void this.panel?.webview.postMessage({ type: 'authors', id, ...data })
      },
    }
  }
  navigate(review: Review, forward = false) {
    if (!this.panel || !this.page) return
    const page = (forward ? this.future : this.history).pop()
    if (!page || page.diff.reviewId !== review.id) return
    const destination = forward ? this.history : this.future
    destination.push(this.page)
    this.page = { ...page, review }
    this.panel.title = page.title
    this.send(true)
  }
  dispose() {
    this.panel?.dispose()
  }
  update(r: Review, resume = false) {
    const page = this.page
    if (!page || page.diff.reviewId !== r.id) return
    page.review = r
    if (this.ready)
      void this.panel?.webview.postMessage({
        type: 'state',
        resume,
        id: page.id,
        inspection: page.inspection?.(),
        ...page.diff.details(r),
      })
  }
  private send(restore = false) {
    if (!this.page || !this.ready) return
    const { id, diff, review, line, historical } = this.page
    void this.panel?.webview.postMessage({
      type: 'diff',
      restore,
      id,
      file: diff.file,
      source: diff.source,
      canBack: this.history.length > 0,
      canForward: this.future.length > 0,
      external: this.page.external,
      line,
      historical,
      task: diff.comparisonOnly,
      round: this.page.round,
      part: this.page.part,
      sinceRepair: this.page.sinceRepair,
      background: this.page.background,
      inspection: this.page.inspection?.(),
      ...diff.data,
      ...diff.details(review),
    })
    if (this.path) this.reveal(this.path)
  }
  show(column: v.ViewColumn, title: string, page: Omit<Page, 'id' | 'title'>, background = false) {
    if (
      this.page &&
      !background &&
      (page.diff.source ||
        this.page.diff.source ||
        !!page.inspection !== !!this.page.inspection ||
        page.diff.comparisonOnly !== this.page.diff.comparisonOnly ||
        this.page.diff.file !== page.diff.file)
    ) {
      this.history.push(this.page)
      this.future = []
      // Bound retained snapshots. Keep the originating Diff during deep definition jumps.
      if (this.history.length > 10) {
        const preserve = page.diff.source && this.history.slice(1).every((p) => p.diff.source)
        this.history.splice(preserve ? 1 : 0, 1)
      }
    }
    this.page = { id: randomUUID(), title, background, ...page }
    if (this.panel) {
      this.panel.title = title
      if (!background) this.panel.reveal(this.panel.viewColumn)
      this.send()
      return
    }
    const assets = v.Uri.joinPath(this.context.extensionUri, 'media')
    const dist = v.Uri.joinPath(this.context.extensionUri, 'dist')
    const panel = (this.panel = v.window.createWebviewPanel('reviewhub.diff', title, column, {
      enableScripts: true,
      enableFindWidget: true,
      retainContextWhenHidden: true,
      localResourceRoots: [assets, dist],
    }))
    const web = panel.webview
    const visible = panel.onDidChangeViewState(() => {
      if (panel.active && this.page) {
        if (this.path) this.reveal(this.path)
        // A retained, hidden webview can miss both state and full page replacements.
        this.update(this.page.review, true)
      }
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
        if (this.page === page || m.requestId)
          void web.postMessage({ type: 'done', id: m.id, action: m.type, requestId: m.requestId })
      } catch (e) {
        if (this.page === page || m.requestId)
          void web.postMessage({
            type: 'error',
            requestId: m.requestId,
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
      this.history = []
      this.future = []
      this.ready = false
    })
    const asset = (name: string) => web.asWebviewUri(v.Uri.joinPath(assets, name))
    const nonce = randomBytes(18).toString('hex')
    web.html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
    <link rel="stylesheet" href="${asset('reviewDiff.css')}"></head><body>
    <header hidden>
      <div class="files"><button id="back" title="返回上一个位置 (Alt+←)" hidden>← 返回</button><button id="forward" title="前进到下一位置 (Alt+→)" hidden>前进 →</button><span id="viewKind"></span><button id="returnReview" hidden>查看最新审查</button><span id="file"></span></div>
      <div class="tools">
        <button id="prev" title="上一处改动 (Shift+F7)">↑ 上一处</button><span id="number"></span><button id="next" title="下一处改动 (F7)">下一处 ↓</button>
        <button id="original" hidden>查看原版</button><button id="layout">单栏</button><button id="open" title="在编辑器中打开当前工作树文件并定位到对应行">在编辑器打开</button><div class="fileNav"><button id="mark"></button><button id="prevFile" title="上一个文件 (Alt+↑)">‹ 上一文件</button><button id="nextFile" title="下一个文件 (Alt+↓)">下一文件 ›</button></div>
      </div>
    </header>
    <section id="inspection" hidden aria-label="修复验收"></section>
    <div id="loading" role="status"><span>正在加载差异…</span><button id="retry" hidden>重试</button></div>
    <div id="notice" role="status" hidden></div>
    <main tabindex="0"><div id="columns"></div><div id="rows"></div></main>
    <script nonce="${nonce}" src="${web.asWebviewUri(v.Uri.joinPath(dist, 'diffSyntax.js'))}"></script>
    <script nonce="${nonce}" src="${asset('reviewDiff.js')}"></script></body></html>`
  }
}
