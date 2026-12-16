import * as v from 'vscode'
import type { Task, Review } from './model'
import { displayModel } from './providers'
import { zh } from './labels'
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
function turn(t: Task) {
  const user = t.payload.comments
    .map(
      (c) =>
        '<b>' + escape(c.path) + ' · L' + (c.range.startLine + 1) + '</b><p>' + escape(c.body) + '</p>',
    )
    .join('')
  const messages = t.events
    .filter((e) => e.type.startsWith('chat '))
    .map((e) => '<p>' + escape(e.type.slice(5)) + '</p>')
    .join('')
  const results =
    t.report?.comments
      .map((c) => '<p><b>' + escape(zh(c.outcome)) + '</b> · ' + escape(c.report) + '</p>')
      .join('') ?? ''
  const tests =
    t.report?.tests
      .map(
        (x) =>
          '<p>' + escape(x.command) + ' · ' + (x.exitCode ?? '未运行') + ' · ' + escape(x.summary) + '</p>',
      )
      .join('') ?? ''
  const warnings = t.warnings.map((w) => '<p class="warning">' + escape(zh(w)) + '</p>').join('')
  return (
    '<section><header>' +
    new Date(t.events[0].at).toLocaleString() +
    ' · ' +
    escape(t.id.slice(0, 8)) +
    '</header><article>' +
    user +
    '</article><h3>' +
    escape(zh(t.mode)) +
    ' · ' +
    escape(displayModel(t)) +
    ' · ' +
    escape(zh(t.state)) +
    '</h3>' +
    messages +
    results +
    tests +
    warnings +
    (t.state === 'succeeded' ? '<b>修复已完成，请在任务中验收。</b>' : '') +
    '</section>'
  )
}
export class FixChat implements v.Disposable {
  private panel?: v.WebviewPanel
  private id?: string
  private html = ''
  dispose() {
    this.panel?.dispose()
    this.panel = undefined
    this.id = undefined
    this.html = ''
  }
  show(r: Review, tasks: Task[]) {
    if (this.id !== r.id) this.dispose()
    if (!this.panel) {
      const panel = v.window.createWebviewPanel(
        'reviewhub.fixes',
        '修复对话 · ' + r.title,
        { viewColumn: v.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: false, localResourceRoots: [] },
      )
      this.panel = panel
      this.id = r.id
      panel.onDidDispose(() => {
        if (this.panel === panel) {
          this.panel = undefined
          this.html = ''
        }
      })
    } else this.panel.reveal(this.panel.viewColumn, true)
    this.update(r, tasks)
  }
  update(r: Review, tasks: Task[]) {
    if (!this.panel || this.id !== r.id) return
    const turns = tasks
      .filter((t) => t.mode !== 'manual')
      .map(turn)
      .join('')
    const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
   <style>body{margin:0;padding:0;line-height:1.55;overflow-wrap:anywhere}main{height:100vh;overflow-y:auto;display:flex;flex-direction:column-reverse}div{padding:0 18px 20px}section{padding-top:18px}header{font-size:12px;color:var(--vscode-descriptionForeground);margin-bottom:8px}article{background:var(--vscode-textBlockQuote-background);border-left:3px solid var(--vscode-focusBorder);padding:10px 14px;border-radius:4px}p{white-space:pre-wrap;margin:6px 0}h3{font-size:1em;color:var(--vscode-textLink-foreground)}.warning{color:var(--vscode-editorWarning-foreground)}</style></head>
   <body><main><div>${turns || '<p>在代码中写评论，点击「立即解决」或「批量修复待处理评论」开始对话。</p>'}</div></main></body></html>`
    if (this.html !== html) this.panel.webview.html = this.html = html
  }
}
