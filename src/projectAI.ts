import * as v from 'vscode'
import { mkdtemp, rmdir } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { ask, codexExecutable } from './ask'
import { choices, listModels, ModelOption, effortChoices } from './modelList'
import { AI, defaultAI, displayAI, displayModel, providerNames, validModel } from './providers'
import type { Review } from './model'
import { reportPrompt } from './report'
type Project = Pick<Review, 'repositoryId' | 'root'>
const key = (p: Project, question = false) =>
  (question ? 'reviewhub.questionAI.' : 'reviewhub.ai.') + p.repositoryId
export function executableFor(ai: AI) {
  const config = v.workspace.getConfiguration('reviewhub')
  if (ai.provider === 'codex') return codexExecutable(config.get('codex', 'codex'))
  const configured = config.get<string>(ai.provider, ai.provider)
  return configured === ai.provider
    ? process.env['REVIEWHUB_' + ai.provider.toUpperCase()] || configured
    : configured
}
async function selectModel(
  project: Project,
  provider: AI['provider'],
  label: string,
  version: string,
  current?: string,
) {
  const picker = v.window.createQuickPick<ModelOption>()
  const refresh = { iconPath: new v.ThemeIcon('refresh'), tooltip: '重新读取模型列表' }
  const custom = { iconPath: new v.ThemeIcon('edit'), tooltip: '手动指定自定义模型 ID' }
  picker.title = '选择模型 · ' + label
  picker.buttons = [refresh, custom]
  picker.matchOnDescription = true
  const manual = Symbol('manual')
  let available: ModelOption[] = []
  const selected = await new Promise<ModelOption | undefined | typeof manual>((resolve) => {
    let active: AbortController | undefined
    function update(items: ModelOption[]) {
      available = items
      const options = choices(items, current)
      picker.items = options
      if (!picker.value) picker.activeItems = [options.find((x) => x.model === current) ?? options[0]]
    }
    async function load() {
      active?.abort()
      const controller = (active = new AbortController())
      picker.busy = true
      picker.placeholder = '正在读取模型列表…'
      try {
        const items = await listModels(
          provider,
          executableFor({ provider, model: '' }),
          project.root,
          AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
          version,
        )
        if (controller.signal.aborted) return
        update(items)
        picker.placeholder = items.length
          ? '输入名称或 ID 筛选模型'
          : 'CLI 未返回其他模型，可使用默认模型或刷新重试。'
      } catch (e) {
        if (!controller.signal.aborted)
          picker.placeholder = e instanceof Error ? e.message : '读取模型失败，请刷新重试。'
      } finally {
        if (!controller.signal.aborted) picker.busy = false
      }
    }
    function finish(value: ModelOption | typeof manual) {
      active?.abort()
      resolve(value)
      picker.hide()
    }
    picker.onDidTriggerButton((button) => {
      if (button === refresh) void load()
      else if (button === custom) finish(manual)
    })
    picker.onDidAccept(() => {
      if (picker.busy) return
      const item = picker.selectedItems[0] ?? picker.activeItems[0]
      if (item) finish(item)
    })
    picker.onDidHide(() => {
      active?.abort()
      resolve(undefined)
    })
    update([])
    picker.show()
    void load()
  })
  picker.dispose()
  if (selected !== manual) return selected
  const model = (
    await v.window.showInputBox({
      title: '自定义模型 · ' + label,
      prompt: '仅用于 CLI 列表未包含的模型',
      value: current,
      validateInput: (value) =>
        value.trim() && validModel(value.trim()) ? undefined : '请输入有效的模型 ID。',
    })
  )?.trim()
  if (!model) return
  return available.find((x) => x.model === model) ?? { model, label: model }
}
export class ProjectAI {
  constructor(private context: v.ExtensionContext) {}
  get(p: Project) {
    return this.context.globalState.get<AI>(key(p))
  }
  skipBuild(p: Project) {
    return this.context.globalState.get<boolean>('reviewhub.skipBuild.' + p.repositoryId) === true
  }
  setSkipBuild(p: Project, value: boolean) {
    return this.context.globalState.update('reviewhub.skipBuild.' + p.repositoryId, value)
  }
  question(p: Project) {
    return this.context.globalState.get<AI>(key(p, true))
  }
  forQuestions(p: Project) {
    return this.question(p) ?? this.get(p) ?? defaultAI
  }
  async configure(p: Project, question = false) {
    const old = question ? this.forQuestions(p) : this.get(p)
    const role = question ? '问答' : '修复'

    const selected = await v.window.showQuickPick(
      [
        ...(question
          ? [
              {
                label: '跟随修复模型',
                description: displayAI(this.get(p) ?? defaultAI),
                provider: undefined,
              },
            ]
          : []),
        ...(Object.keys(providerNames) as AI['provider'][]).map((provider) => ({
          provider,
          label: provider === 'claude' ? 'Claude Code CLI' : providerNames[provider],
          description: provider === old?.provider ? '当前选择 · ' + displayModel(old) : undefined,
        })),
      ],
      { title: '设置' + role + '模型 · ' + p.root, placeHolder: '请先在仓库所在机器安装并登录 CLI' },
    )
    if (!selected) return
    const provider = selected.provider
    if (!provider) {
      await this.context.globalState.update(key(p, true), undefined)
      return this.forQuestions(p)
    }
    const option = await selectModel(
      p,
      provider,
      selected.label,
      this.context.extension.packageJSON.version,
      old?.provider === provider ? old.model : undefined,
    )
    if (!option) return
    const model = option.model
    const ai: AI = { provider, model }
    const current = old?.provider === provider && old.model === model ? old.effort : undefined
    if (option.efforts?.length) {
      const levels = effortChoices(option, current)
      const selection = await v.window.showQuickPick(levels, {
        title: '选择思考强度 · ' + option.label,
        placeHolder: '较高强度可能增加耗时和费用',
        matchOnDescription: true,
      })
      if (!selection) return
      if (selection.effort) ai.effort = selection.effort
    } else if (option.efforts === undefined && current) {
      const selection = await v.window.showQuickPick(
        [
          { label: '保留原有强度 · ' + current, effort: current },
          { label: '跟随 CLI 默认设置', effort: undefined },
        ],
        { title: '未能读取此模型的思考强度' },
      )
      if (!selection) return
      if (selection.effort) ai.effort = selection.effort
    }
    if (
      await v.window.showWarningMessage(
        '将 ' + displayAI(ai) + ' 用于这个项目的' + role + '？',
        {
          modal: true,
          detail: [
            p.root,
            executableFor(ai),
            ...(!option.efforts?.length && !ai.effort
              ? ['CLI 未提供此模型的可选思考强度，将使用默认设置。']
              : []),
            question
              ? '用于代码问答和追问，可能发送源码并产生费用。不会修改修复模型。'
              : '初审、报告、复核和修复将使用此配置，未单独设置的问答也会跟随，可能发送代码和评论并产生费用。点击立即修复或批量修复后会直接启动 AI，允许在本仓库联动修改相关模块和测试。请核对所有改动并人工验收。仅保存评论不会启动修复。',
          ].join('\n'),
        },
        '保存设置',
      )
    ) {
      await this.context.globalState.update(key(p, question), ai)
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
            'isolated',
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
