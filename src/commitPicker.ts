import * as v from 'vscode'
import { randomBytes } from 'node:crypto'
import type { HistoryPage, Revision } from './git'

type Load = (ref: string, offset: number) => Promise<HistoryPage>
type ReadRefs = () => Promise<string[]>
type Pair = { base: string; target: string; title: string }
type Pick = {
  id: string
  load: Load
  readRefs: ReadRefs
  create: (pairs: Pair[]) => Promise<boolean>
  resolve: () => void
  creating?: boolean
  rows: Revision[]
  known: Map<string, Revision>
  tip: string
  label: string
  more: boolean
  busy: boolean
}

export class CommitPicker implements v.WebviewViewProvider, v.Disposable {
  private current?: Pick
  private view?: v.WebviewView
  private ready = false
  private registration: v.Disposable
  constructor(private context: v.ExtensionContext) {
    this.registration = v.window.registerWebviewViewProvider('reviewhub.history', this, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  }
  dispose() {
    this.current?.resolve()
    this.current = undefined
    this.registration.dispose()
    void v.commands.executeCommand('setContext', 'reviewhub.choosingCommits', false)
  }
  async choose(load: Load, readRefs: ReadRefs, create: Pick['create']) {
    if (this.current) {
      this.view?.show(false)
      return
    }
    let pick!: Pick
    const result = new Promise<void>((resolve) => {
      pick = {
        id: randomBytes(12).toString('hex'),
        load,
        readRefs,
        create,
        resolve,
        rows: [],
        known: new Map(),
        tip: 'HEAD',
        label: 'HEAD',
        more: false,
        busy: false,
      }
    })
    this.current = pick
    try {
      await v.commands.executeCommand('setContext', 'reviewhub.choosingCommits', true)
      await v.commands.executeCommand('reviewhub.history.focus')
      this.render()
      void this.fetch(pick, 'HEAD', 'HEAD')
      return await result
    } finally {
      if (this.current === pick) {
        this.current = undefined
        await v.commands.executeCommand('setContext', 'reviewhub.choosingCommits', false)
        await v.commands.executeCommand('reviewhub.session.focus')
      }
    }
  }
  resolveWebviewView(view: v.WebviewView) {
    this.view = view
    this.ready = false
    const web = view.webview
    const assets = v.Uri.joinPath(this.context.extensionUri, 'media')
    web.options = { enableScripts: true, localResourceRoots: [assets] }
    const asset = (name: string) => web.asWebviewUri(v.Uri.joinPath(assets, name))
    const nonce = randomBytes(18).toString('hex')
    const sub = web.onDidReceiveMessage(async (msg) => {
      if (this.view !== view || !msg) return
      if (msg.type === 'ready') {
        this.ready = true
        this.render()
        return
      }
      const p = this.current
      if (!p || msg.id !== p.id || p.creating) return
      if (msg.type === 'cancel') {
        p.resolve()
        return
      }
      if (p.busy) return
      try {
        if (msg.type === 'more' && p.more) await this.fetch(p, p.tip, p.label, true)
        if (msg.type === 'ref') {
          const refs = await p.readRefs()
          if (this.current !== p) return
          const item = await v.window.showQuickPick(
            [
              { label: 'HEAD', description: '当前检出版本', ref: 'HEAD' },
              ...refs.map((ref) => ({
                label: ref.replace(/^refs\/(heads|remotes|tags)\//, ''),
                description: ref.startsWith('refs/heads/')
                  ? '本地分支'
                  : ref.startsWith('refs/tags/')
                    ? '标签'
                    : '远程分支',
                ref,
              })),
            ],
            { title: '查看提交历史', placeHolder: '搜索分支或标签，已选的目标和基准会保留' },
          )
          if (item && this.current === p) await this.fetch(p, item.ref, item.label)
        }
        if (msg.type === 'locate') {
          const ref = await v.window.showInputBox({
            title: '跳转到提交',
            prompt: '输入提交 ID、分支名、标签或 HEAD~10 等 Git 版本表达式',
          })
          if (ref?.trim() && this.current === p) await this.fetch(p, ref.trim(), ref.trim())
        }
        if (msg.type === 'confirm') {
          if (!Array.isArray(msg.pairs) || !msg.pairs.length) return
          const pairs: Pair[] = []
          for (const item of msg.pairs) {
            const target = p.known.get(item?.target)
            const base = item?.base
            if (
              !target ||
              typeof base !== 'string' ||
              base === target.oid ||
              (!p.known.has(base) && target.parents[0] !== base)
            )
              return
            if (pairs.some((pair) => pair.base === base && pair.target === target.oid)) continue
            pairs.push({
              base,
              target: target.oid,
              title:
                base.slice(0, 8) + ' → ' + target.oid.slice(0, 8) + ' · ' + target.subject.slice(0, 72),
            })
          }
          p.creating = true
          void web.postMessage({ type: 'busy', creating: true })
          let error: string | undefined
          try {
            if (await p.create(pairs)) {
              p.resolve()
              return
            }
          } catch (e) {
            error = e instanceof Error ? e.message : '创建失败，请调整对比范围。'
          }
          p.creating = false
          if (this.current === p) this.render(error, true)
        }
      } catch (e) {
        if (this.current === p)
          void v.window.showWarningMessage(e instanceof Error ? e.message : '无法读取提交。')
      }
    })
    view.onDidDispose(() => {
      sub.dispose()
      if (this.view === view) {
        this.ready = false
        this.view = undefined
        this.current?.resolve()
      }
    })
    web.html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
    <link rel="stylesheet" href="${asset('graph.css')}"></head><body>
    <header>
      <div class="toolbar"><button id="ref" title="切换分支或标签">HEAD</button><button id="locate" title="用提交 ID 或 Git 版本表达式定位">定位</button><button id="cancel">取消</button></div>
      <div class="choices">
        <button id="target"><b>目标</b><span>选择要审查的提交</span></button>
        <button id="base"><b>基准</b><span>默认第一父提交</span></button>
        <button id="swap" aria-label="交换目标和基准" title="交换目标和基准">⇅</button>
      </div>
      <div id="basket" aria-label="已加入的对比"></div>
      <div class="actions"><button id="add" disabled title="加入这组对比，继续选择其他提交">＋ 加入</button><button id="confirm" disabled>选择提交</button></div>
      <div class="search"><input type="search" placeholder="查找说明、作者或哈希" aria-label="查找已加载的提交"><span id="count"></span><button id="prev" aria-label="上一条匹配">↑</button><button id="next" aria-label="下一条匹配">↓</button></div>
      <div id="hint" role="status"></div>
    </header>
    <main><div id="rows"></div><button id="more" hidden>加载更早的提交</button></main>
    <script nonce="${nonce}" src="${asset('graphLayout.js')}"></script><script nonce="${nonce}" src="${asset('graph.js')}"></script></body></html>`
  }
  private render(error?: string, append = false) {
    const p = this.current
    if (p && this.ready)
      void this.view?.webview.postMessage({
        type: 'history',
        id: p.id,
        rows: p.rows,
        label: p.label,
        more: p.more,
        busy: p.busy,
        error,
        append,
      })
  }
  private async fetch(p: Pick, ref: string, label: string, append = false) {
    p.busy = true
    if (this.ready) void this.view?.webview.postMessage({ type: 'busy' })
    let error: string | undefined
    try {
      const data = await p.load(ref, append ? p.rows.length : 0)
      if (this.current !== p) return
      p.rows = append ? [...p.rows, ...data.rows] : data.rows
      p.label = label
      p.tip = data.tip
      p.more = data.more
      for (const row of data.rows) p.known.set(row.oid, row)
    } catch (e) {
      error = e instanceof Error ? e.message : '无法读取提交。'
    } finally {
      p.busy = false
      if (this.current === p) this.render(error, append || !!error)
    }
  }
}
