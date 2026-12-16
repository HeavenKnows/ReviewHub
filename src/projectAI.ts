import * as v from 'vscode'
import { mkdtemp, rmdir } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { ask, codexExecutable } from './ask'
import { AI, displayAI, validModel } from './providers'
import type { Review } from './model'
import { reportPrompt } from './report'
type Project = Pick<Review, 'repositoryId' | 'root'>
const key = (p: Project) => 'reviewhub.ai.' + p.repositoryId
export function executableFor(ai: AI) {
  const config = v.workspace.getConfiguration('reviewhub')
  return ai.provider === 'claude'
    ? config.get('claude', process.env.REVIEWHUB_CLAUDE || 'claude')
    : codexExecutable(config.get('codex', 'codex'))
}
export class ProjectAI {
  constructor(private context: v.ExtensionContext) {}
  get(p: Project) {
    return this.context.globalState.get<AI>(key(p))
  }
  async configure(p: Project) {
    const old = this.get(p)
    const selected = await v.window.showQuickPick(
      (['codex', 'claude'] as const).map((provider) => ({
        provider,
        label: provider === 'codex' ? 'Codex CLI' : 'Claude Code CLI',
        description: provider === old?.provider ? '当前选择 · ' + (old.model || '默认模型') : undefined,
      })),
      { title: '设置项目 AI 与模型 · ' + p.root, placeHolder: '请先在仓库所在机器安装并登录 CLI' },
    )
    if (!selected) return
    const provider = selected.provider
    const model = await v.window.showInputBox({
      title: '项目 AI · ' + selected.label,
      prompt: '输入 CLI 支持的模型 ID，留空使用该 CLI 的默认模型',
      value: old?.provider === provider ? old.model : '',
      validateInput: (value) =>
        validModel(value.trim()) ? undefined : '请输入模型 ID，不要包含命令行参数。',
    })
    if (model === undefined) return
    const ai = { provider, model: model.trim() }
    if (
      await v.window.showWarningMessage(
        '将 ' + displayAI(ai) + ' 用于这个项目？',
        {
          modal: true,
          detail: [
            p.root,
            executableFor(ai),
            '初审、问答、报告和修复将使用此配置，可能发送代码和评论并产生费用。点击立即修复或批量修复后会直接启动 AI 修改工作树，事后核对路径，请人工验收。仅保存评论不会启动修复。',
          ].join('\n'),
        },
        '保存设置',
      )
    ) {
      await this.context.globalState.update(key(p), ai)
      return ai
    }
  }
}
export async function generateReport(review: Review, ai: AI) {
  const input = reportPrompt(review)
  if (
    !(await v.window.showInformationMessage(
      '生成「' + review.title + '」的 CR 报告？',
      {
        modal: true,
        detail:
          displayAI(ai) +
          ' 将收到审查名称、范围、' +
          review.comments.length +
          ' 条评论和回复，可能产生费用。不会附加源码快照。',
      },
      '生成报告',
    ))
  )
    return
  const dir = await mkdtemp(path.join(os.tmpdir(), 'reviewhub-report-'))
  const controller = new AbortController()
  try {
    const answer = await v.window.withProgress(
      {
        location: v.ProgressLocation.Notification,
        title: 'ReviewHub · 正在生成 CR 报告',
        cancellable: true,
      },
      async (_, token) => {
        const sub = token.onCancellationRequested(() => controller.abort())
        try {
          return await ask(
            executableFor(ai),
            dir,
            input,
            AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]),
            () => {},
            undefined,
            ai,
            true,
          )
        } finally {
          sub.dispose()
        }
      },
    )
    if (!controller.signal.aborted)
      await v.window.showTextDocument(
        await v.workspace.openTextDocument({ language: 'markdown', content: answer }),
        { preview: false },
      )
  } catch (e) {
    if (!controller.signal.aborted) throw e
  } finally {
    await rmdir(dir).catch(() => {})
  }
}
