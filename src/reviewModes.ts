import * as v from 'vscode'
import type { Branch, branchStart } from './git'
import { check } from './model'

export const reviewModes = [
  { label: '本地改动', description: '审查未提交的改动，可只看暂存区', value: 'local' },
  { label: '提交对比', description: '指定两个提交，或合并多组 Diff', value: 'commit' },
  { label: '分支对比', description: '从分支起点到当前工作树，含未提交改动', value: 'branch' },
  { label: '模块审查', description: '选择目录、文件或整个仓库，阅读完整源码', value: 'module' },
] as const

type Start = ReturnType<typeof branchStart>

export async function chooseBranch(
  branches: Branch[],
  resolve: (target: string, base?: string) => Promise<Start>,
) {
  const item = (branch: Branch) => ({
    label: branch.name,
    description:
      (branch.current ? '当前分支' : branch.remote ? '远程跟踪' : '本地') + ' · ' + branch.oid.slice(0, 8),
    detail: branch.worktree ? '工作树 · ' + branch.worktree : undefined,
    branch,
  })
  const targets = branches
    .filter((b) => !b.remote && b.worktree)
    .sort((a, b) => Number(b.current) - Number(a.current))
    .map(item)
  check(targets.length, '没有已检出的本地分支。请先打开功能分支工作树，或用「提交对比」查看历史版本。')
  const search = { matchOnDescription: true, matchOnDetail: true }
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
  let base: string | undefined
  let start = choice.branch ? await resolve(target.ref) : undefined
  if (!start) {
    const selected = await v.window.showQuickPick(
      [
        ...branches.filter((b) => b.ref !== target.ref).map(item),
        { label: '输入基准提交 ID…', branch: undefined },
      ],
      {
        ...search,
        title: choice.branch ? '无法自动识别起点，请选择基准' : '选择基准',
        placeHolder: '使用与功能分支的共同祖先作为起点',
      },
    )
    if (!selected) return
    base = selected.branch?.ref ?? (await v.window.showInputBox({ prompt: '基准提交 ID' }))?.trim()
    if (!base) return
    start = await resolve(target.ref, base)
  }
  check(start, '无法确定分支起点。')
  return { target, start, base }
}
