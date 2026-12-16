import * as v from 'vscode'
import { randomBytes } from 'node:crypto'
import type { Task, Review } from './model'
import { repairTurn } from './chatView'

export class FixChat implements v.Disposable {
  private panel?: v.WebviewPanel
  private id?: string
  private turns: ReturnType<typeof repairTurn>[] = []
  private ready = false
  constructor(
    private context: v.ExtensionContext,
    private openDiff: (id: string, path: string) => void,
  ) {}
  dispose() {
    this.panel?.dispose()
    this.panel = undefined
    this.id = undefined
    this.turns = []
    this.ready = false
  }
  show(r: Review, tasks: Task[]) {
    if (this.id !== r.id) this.dispose()
    if (!this.panel) {
      const assets = v.Uri.joinPath(this.context.extensionUri, 'media')
      const panel = v.window.createWebviewPanel(
        'reviewhub.fixes',
        '修复对话 · ' + r.title,
        { viewColumn: v.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [assets] },
      )
      this.panel = panel
      this.id = r.id
      this.ready = false
      const web = panel.webview
      const listener = web.onDidReceiveMessage((msg) => {
        if (panel !== this.panel || !msg) return
        if (msg.type === 'ready') {
          this.ready = true
          void web.postMessage(this.turns)
        }
        if (msg.type === 'diff' && typeof msg.id === 'string' && typeof msg.path === 'string')
          this.openDiff(msg.id, msg.path)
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
<link rel="stylesheet" href="${asset('fixes.css')}"></head>
<body><main aria-label="修复记录"></main>
<script nonce="${nonce}" src="${asset('fixes.js')}"></script></body></html>`
    } else this.panel.reveal(this.panel.viewColumn, true)
    this.update(r, tasks)
  }
  update(r: Review, tasks: Task[]) {
    if (!this.panel || this.id !== r.id) return
    const turns = tasks.filter((t) => t.mode !== 'manual').map(repairTurn)
    if (JSON.stringify(turns) === JSON.stringify(this.turns)) return
    this.turns = turns
    if (this.ready) void this.panel.webview.postMessage(turns)
  }
}
