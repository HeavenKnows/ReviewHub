import * as v from 'vscode'
import type { Branch, BranchPreview } from './git'
import { check } from './model'

export const reviewModes = [
  { label: '本地改动', description: '审查未提交的改动，可只看暂存区', value: 'local' },
  { label: '提交对比', description: '指定两个提交，或合并多组 Diff', value: 'commit' },
  { label: '分支对比', description: '从分支起点到当前工作树，含未提交改动', value: 'branch' },
  { label: '模块审查', description: '选择目录、文件或整个仓库，阅读完整源码', value: 'module' },
] as const

type Resolve = (target: string, base?: string) => Promise<BranchPreview | null>

export function branchSummary(start: BranchPreview) {
  const hint =
    start.method === 'created'
      ? '分支创建点'
      : (start.method === 'manual' ? '指定基准' : '共同祖先') +
        ' · ' +
        start.base.replace(/^refs\/(heads|remotes)\//, '')
  return hint + ' · ' + start.oid.slice(0, 8) + ' → 当前工作树 · Git 变更 ' + start.count + ' 项'
}

function item(branch: Branch) {
  return {
    label: branch.name,
    description:
      (branch.current ? '当前分支' : branch.remote ? '远程跟踪' : '本地') + ' · ' + branch.oid.slice(0, 8),
    detail: branch.worktree ? '工作树 · ' + branch.worktree : undefined,
    branch,
  }
}
const search = { matchOnDescription: true, matchOnDetail: true }
export async function chooseBase(
  branches: Branch[],
  target: string,
  resolve: Resolve,
  title: string,
  automatic?: BranchPreview | null,
) {
  const selected = await v.window.showQuickPick(
    [
      ...(automatic
        ? [
            {
              label: '自动识别',
              description: branchSummary(automatic),
              detail: automatic.subject,
              branch: undefined,
              automatic: true,
            },
          ]
        : []),
      ...branches.filter((b) => b.ref !== target).map((b) => ({ ...item(b), automatic: false })),
      { label: '输入基准提交 ID…', branch: undefined, automatic: false },
    ],
    { ...search, title, placeHolder: '使用与功能分支的共同祖先作为起点，可按名称搜索' },
  )
  if (!selected) return
  if (selected.automatic && automatic) return { base: undefined, start: automatic }
  const base = selected.branch?.ref ?? (await v.window.showInputBox({ prompt: '基准提交 ID' }))?.trim()
  if (!base) return
  const start = await resolve(target, base)
  check(start, '无法确定分支起点。')
  return { start, base }
}

export async function chooseBranch(branches: Branch[], resolve: Resolve) {
  const targets = branches
    .filter((b) => !b.remote && b.worktree)
    .sort((a, b) => Number(b.current) - Number(a.current))
    .map(item)
  check(targets.length, '没有已检出的本地分支。请先打开功能分支工作树，或用「提交对比」查看历史版本。')
  const choice = await v.window.showQuickPick(
    [...targets, { label: '$(settings-gear) 手动指定基准…', branch: undefined }],
    {
      ...search,
      title: '分支对比 · 选择功能分支',
      placeHolder: '自动识别起点，包含所选工作树已保存的未提交改动',
    },
  )
  if (!choice) return
  const target =
    choice.branch ??
    (await v.window.showQuickPick(targets, { ...search, title: '选择要审查的功能分支' }))?.branch
  if (!target) return
  const start = choice.branch ? await resolve(target.ref) : undefined
  if (start) return { target, start, base: undefined }
  const pair = await chooseBase(
    branches,
    target.ref,
    resolve,
    choice.branch ? '无法自动识别起点，请选择基准' : '选择基准',
  )
  if (pair) return { target, ...pair }
}
