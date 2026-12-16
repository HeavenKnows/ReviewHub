import * as v from 'vscode'
import path from 'node:path'
import { batches, inspect } from './inspection'
import { executableFor } from './projectAI'
import { AI, displayAI } from './providers'
import type { Plan } from './precheck'
import type { Review } from './model'

type Project = Pick<Review, 'repositoryId' | 'root'>
type RPC = (operation: string, data: object, repo: string) => Promise<any>
const win = v.window
const key = (project: Project) => 'reviewhub.standard.' + project.repositoryId

async function readStandard(uri: v.Uri) {
  if (v.workspace.textDocuments.some((d) => d.uri.toString() === uri.toString() && d.isDirty))
    throw Error('请先保存审查规范。')
  const stat = await v.workspace.fs.stat(uri)
  if (stat.type !== v.FileType.File || stat.size > 65536)
    throw Error('请使用不超过 64 KiB 的 UTF-8 文本文档。')
  const bytes = await v.workspace.fs.readFile(uri)
  const text = Buffer.from(bytes).toString('utf8')
  if (!text.trim() || text.includes('\0') || !Buffer.from(text).equals(Buffer.from(bytes)))
    throw Error('规范为空或不是 UTF-8 文本。')
  return text
}

export class Standards implements v.Disposable {
  private running?: AbortController
  constructor(private context: v.ExtensionContext) {}
  dispose() {
    this.running?.abort()
  }
  linked(project: Project) {
    const stored = this.context.globalState.get<string>(key(project))
    return stored ? v.Uri.parse(stored) : undefined
  }
  async configure(project: Project, root: v.Uri) {
    const old = this.linked(project)
    if (old) {
      const action = await win.showQuickPick(['打开规范', '更换规范', '解除关联'], {
        title: '项目审查规范 · ' + old.fsPath,
      })
      if (action === '打开规范') {
        await win.showTextDocument(old)
        return
      }
      if (action === '解除关联') {
        await this.context.globalState.update(key(project), undefined)
        void win.showInformationMessage('已解除项目规范关联，原文件已保留。')
        return
      }
      if (action !== '更换规范') return
    }
    const selected = await win.showOpenDialog({
      defaultUri: root,
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      title: '关联项目审查规范',
      openLabel: '关联规范',
      filters: { 文本规范: ['md', 'txt', 'mdx', 'rst', 'adoc'] },
    })
    const uri = selected?.[0]
    if (!uri) return
    if (uri.scheme !== root.scheme || uri.authority !== root.authority)
      throw Error('请选择仓库所在机器上的规范文档。')
    await readStandard(uri)
    await this.context.globalState.update(key(project), uri.toString())
    void win.showInformationMessage('已关联项目审查规范 · ' + uri.fsPath)
    return uri
  }
  async run(review: Review, root: v.Uri, rpc: RPC, current: () => string | undefined, ai: AI) {
    if (this.running) throw Error('初审正在进行，请等待完成或取消。')
    if (review.status !== 'active') throw Error('审查已完成。')
    const controller = new AbortController()
    this.running = controller
    try {
      const document = this.linked(review) ?? (await this.configure(review, root))
      if (!document) return
      const spec = await readStandard(document)
      const plan: Plan = await rpc('ai.plan', { id: review.id }, review.root)
      const groups = batches(plan.files)
      if (!groups.length) throw Error('当前审查范围内没有可初审的文本。')
      const verify = () => {
        controller.signal.throwIfAborted()
        if (current() !== review.id || this.linked(review)?.toString() !== document.toString())
          throw Error('审查或规范关联已切换，请重新初审。')
        if (!review.readOnly) {
          const paths = new Set(plan.files.map((f) => v.Uri.joinPath(root, f.path).toString()))
          if (v.workspace.textDocuments.some((d) => d.isDirty && paths.has(d.uri.toString())))
            throw Error('审查范围内有未保存的改动，请保存后再初审。')
        }
      }
      verify()
      const executable = executableFor(ai)
      const detail = [
        document.fsPath,
        '将向 ' +
          displayAI(ai) +
          ' 发送规范和选定范围内的源码快照，可能产生费用。仅生成待确认评论，不执行修复。',
        plan.files.length +
          ' 个文件 · ' +
          groups.length +
          ' 批 · 跳过 ' +
          plan.skipped +
          ' 个空文件或不支持的文件',
        ...plan.files.slice(0, 8).map((f) => f.path),
        ...(plan.files.length > 8 ? ['…'] : []),
        executable,
      ]
      const accepted = await win.showInformationMessage(
        '按项目规范初审「' + review.title + '」？',
        { modal: true, detail: detail.join('\n') },
        '开始初审',
      )
      if (!accepted) return
      verify()
      const findings = await win.withProgress(
        { location: v.ProgressLocation.Notification, title: 'ReviewHub · AI 初审', cancellable: true },
        async (progress, token) => {
          const sub = token.onCancellationRequested(() => controller.abort())
          try {
            return await inspect(
              executable,
              this.context.asAbsolutePath('schemas/precheck.v1.json'),
              spec,
              groups,
              controller.signal,
              (message) => progress.report({ message }),
              ai,
            )
          } finally {
            sub.dispose()
          }
        },
      )
      if ((await readStandard(document)) !== spec) throw Error('规范内容已变化，请重新初审。')
      verify()
      const report = { token: plan.token, document: path.basename(document.fsPath), findings }
      const result = await rpc('ai.import', { id: review.id, report }, review.root)
      void win.showInformationMessage(
        'AI 初审完成 · 新增 ' + result.added + ' 条待确认问题，忽略 ' + result.duplicates + ' 条重复结果。',
      )
    } catch (error) {
      if (!controller.signal.aborted) throw error
      void win.showInformationMessage('初审已取消，未导入本轮结果。')
    } finally {
      this.running = undefined
    }
  }
}
