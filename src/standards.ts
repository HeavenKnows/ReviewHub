import * as v from 'vscode'
import path from 'node:path'
import { skillNames } from './reviewSkills'
import { relativePath } from './model'
import { executableFor } from './projectAI'
import { AI, displayAI } from './providers'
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

export class Standards {
  private preparing = false
  constructor(private context: v.ExtensionContext) {}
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
    if (this.preparing) throw Error('正在准备初审。')
    if (review.status !== 'active') throw Error('审查已完成。')
    this.preparing = true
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
      const files = review.files.filter((f) => !f.skip)
      if (!files.length) throw Error('没有可初审的文件。')
      const confirm = '开始初审并修改'
      const accepted = await win.showInformationMessage(
        'AI 初审「' + review.title + '」？',
        {
          modal: true,
          detail: [
            root.fsPath,
            label,
            displayAI(ai) +
              ' 会按审查规范或 Skill 直接修改工作树，修改后按项目流程编译验证。请在修复详情核对改动。可能向模型发送代码并产生费用。',
            ...(review.readOnly && !review.branch?.checkout
              ? ['当前审查是冻结版本。修复写入当前工作树，原提交和暂存区保持不变。']
              : []),
            files.length + ' 个文件',
            ...files.slice(0, 8).map((f) => f.path),
            ...(files.length > 8 ? ['…'] : []),
            executableFor(ai),
          ].join('\n'),
        },
        confirm,
      )
      if (accepted !== confirm) return
      if (document && uri) {
        await rpc('validate', { id: review.id, path: document }, review.root)
        if ((await v.workspace.fs.stat(uri)).type !== v.FileType.File)
          throw Error('请选择项目内的规范文档。')
      }
      if (current() !== review.id || JSON.stringify(this.setting(review)) !== JSON.stringify(setting))
        throw Error('审查或规范已切换，请重新初审。')
      const paths = new Set(files.map((f) => v.Uri.joinPath(root, f.path).toString()))
      if (uri) paths.add(uri.toString())
      if (v.workspace.textDocuments.some((d) => d.isDirty && paths.has(d.uri.toString())))
        throw Error('请保存审查文件和规范文档后再启动初审。')
      return await rpc(
        'ai.inspect',
        {
          id: review.id,
          human: true,
          document,
          ai: { ...ai, skills },
          snapshot: review.current,
          base: review.base,
        },
        review.root,
      )
    } finally {
      this.preparing = false
    }
  }
}
