import * as v from 'vscode'
import path from 'node:path'
import { batches, inspect } from './inspection'
import { skillNames } from './reviewSkills'
import { relativePath } from './model'
import { executableFor } from './projectAI'
import { AI, displayAI } from './providers'
import type { Plan } from './precheck'
import type { Review } from './model'

type Project = Pick<Review, 'repositoryId' | 'root'>
type RPC = (operation: string, data: object, repo: string) => Promise<any>
const win = v.window
const key = (project: Project) => 'reviewhub.standard.' + project.repositoryId

// Older versions stored a document URI. Skills only need their names.
type Setting = string | { skills: string; document?: never } | { document: string; skills?: never }

function projectPath(root: v.Uri, document: v.Uri) {
  const relative = path.posix.relative(root.path, document.path)
  if (
    document.scheme !== root.scheme ||
    document.authority !== root.authority ||
    !relativePath.safeParse(relative).success
  )
    throw Error('请改用项目目录内的规范文件，或直接填写 Skill 名称。')
  return relative
}

export class Standards implements v.Disposable {
  private running?: AbortController
  constructor(private context: v.ExtensionContext) {}
  dispose() {
    this.running?.abort()
  }
  private setting(project: Project) {
    return this.context.globalState.get<Setting>(key(project))
  }
  linked(project: Project) {
    const setting = this.setting(project)
    if (typeof setting === 'string') return path.posix.basename(v.Uri.parse(setting).path)
    return setting?.document ? path.posix.basename(setting.document) : setting?.skills
  }
  skills(project: Project) {
    const setting = this.setting(project)
    return typeof setting === 'string' ? undefined : setting?.skills
  }
  async configure(project: Project, root: v.Uri) {
    const old = this.setting(project)
    const action = await win.showQuickPick(
      ['填写 Skill 名称', '选择项目内的规范文件', ...(old ? ['清除设置'] : [])],
      { title: '审查规范 · ' + (this.linked(project) || '未设置') },
    )
    if (!action) return
    if (action === '清除设置') return this.context.globalState.update(key(project), undefined)
    if (action === '填写 Skill 名称') {
      const value = await win.showInputBox({
        title: '审查和修复使用的 Skill',
        prompt: '只传名称，由 AI 自行查找。多个名称用逗号分隔，留空清除。',
        placeHolder: 'cpp-standard, project-review',
        value: this.skills(project),
        validateInput: (value) => {
          try {
            skillNames(value)
          } catch (e) {
            return (e as Error).message
          }
        },
      })
      if (value === undefined) return
      const skills = skillNames(value)
      await this.context.globalState.update(key(project), skills ? { skills } : undefined)
      return
    }
    const selected = await win.showOpenDialog({
      defaultUri: root,
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      title: '选择项目内的规范文件',
      filters: { 文本规范: ['md', 'txt', 'mdx', 'rst', 'adoc'] },
    })
    const uri = selected?.[0]
    if (!uri) return
    await this.context.globalState.update(key(project), { document: projectPath(root, uri) })
  }
  async run(review: Review, root: v.Uri, rpc: RPC, current: () => string | undefined, ai: AI) {
    if (this.running) throw Error('初审正在进行，请等待完成或取消。')
    if (review.status !== 'active') throw Error('审查已完成。')
    const controller = new AbortController()
    this.running = controller
    try {
      const setting = this.setting(review)
      const skills = this.skills(review)
      const uri =
        typeof setting === 'string'
          ? v.Uri.parse(setting)
          : setting?.document
            ? v.Uri.joinPath(root, relativePath.parse(setting.document))
            : undefined
      const document = uri && projectPath(root, uri)
      const label = skills ? 'Skill · ' + skills : (document ?? '通用代码审查')
      const verifyDocument = async () => {
        if (!document || !uri) return
        await rpc('validate', { id: review.id, path: document }, review.root)
        const stat = await v.workspace.fs.stat(uri)
        if (
          stat.type !== v.FileType.File ||
          v.workspace.textDocuments.some((d) => d.uri.toString() === uri.toString() && d.isDirty)
        )
          throw Error('请使用项目内已保存的规范文档。')
        return stat
      }
      const before = await verifyDocument()
      const plan: Plan = await rpc('ai.plan', { id: review.id }, review.root)
      const groups = batches(plan.files)
      if (!groups.length) throw Error('当前审查范围内没有可初审的文本。')
      const verify = (related: string[] = []) => {
        controller.signal.throwIfAborted()
        if (current() !== review.id || JSON.stringify(this.setting(review)) !== JSON.stringify(setting))
          throw Error('审查或规范关联已切换，请重新初审。')
        if (!review.readOnly || review.branch?.checkout) {
          const paths = new Set(
            [...plan.files.map((f) => f.path), ...related].map((p) => v.Uri.joinPath(root, p).toString()),
          )
          if (v.workspace.textDocuments.some((d) => d.isDirty && paths.has(d.uri.toString())))
            throw Error('待审或关联文件有未保存的改动，请保存后再初审。')
        }
      }
      verify()
      const executable = executableFor(ai)
      const detail = [
        root.fsPath,
        label,
        displayAI(ai) +
          ' 将在项目根目录运行，可使用工具查阅和评论整个项目的关联源码。初审只要求报告问题，可能发送源码并产生费用。',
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
        'AI 初审「' + review.title + '」？',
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
              root.fsPath,
              { skills, document, revision: plan.revision, exclusions: plan.exclusions },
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
      const after = await verifyDocument()
      if (after?.mtime !== before?.mtime || after?.size !== before?.size)
        throw Error('规范内容已变化，请重新初审。')
      verify(findings.map((f) => f.path))
      const report = { token: plan.token, document: label, findings }
      const result = await rpc('ai.import', { id: review.id, report }, review.root)
      void win.showInformationMessage(
        'AI 初审完成 · 新增 ' +
          result.added +
          ' 条待确认问题，忽略 ' +
          result.duplicates +
          ' 条重复结果。' +
          (result.ignored ? '已过滤 ' + result.ignored + ' 条排除范围内的问题。' : ''),
      )
    } catch (error) {
      if (!controller.signal.aborted) throw error
      void win.showInformationMessage('初审已取消，未导入本轮结果。')
    } finally {
      this.running = undefined
    }
  }
}
