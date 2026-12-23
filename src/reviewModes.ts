import * as v from 'vscode'
import type { Branch } from './git'
import { check } from './model'

export const reviewModes = [
  { label: '本地改动', description: '审查未提交的改动，可只看暂存区', value: 'local' },
  { label: '提交对比', description: '指定两个提交，或合并多组 Diff', value: 'commit' },
  { label: '分支对比', description: '审查功能分支相对基准分支的改动', value: 'branch' },
  { label: '模块审查', description: '选择目录、文件或整个仓库，阅读完整源码', value: 'module' },
] as const

export async function chooseBranch(branches: Branch[]) {
  check(branches.length >= 2, '需要至少两个分支。请先创建分支或更新远程跟踪分支。')
  const item = (branch: Branch, suggested = false) => ({
    label: branch.name,
    description: [
      suggested && '建议基准',
      branch.current ? '当前分支' : branch.remote ? '远程跟踪' : '本地',
      branch.oid.slice(0, 8),
    ]
      .filter(Boolean)
      .join(' · '),
    detail: branch.worktree ? '工作树 · ' + branch.worktree : undefined,
    branch,
  })
  const search = { matchOnDescription: true, matchOnDetail: true }
  const choice = await v.window.showQuickPick(
    branches.map((b) => item(b)),
    {
      ...search,
      title: '分支对比 · 1/2 选择要审查的分支',
      placeHolder: '按分支名或工作树路径搜索，仅包含已提交的改动',
    },
  )
  if (!choice) return
  const target = choice.branch
  const bases = branches.filter((b) => b.ref !== target.ref)
  // Git does not record a fork's intended integration branch. Always let the reviewer confirm.
  const suggested =
    bases.find((b) => b.defaultBase) ??
    ['refs/heads/main', 'refs/heads/master', 'refs/remotes/origin/main', 'refs/remotes/origin/master']
      .map((ref) => bases.find((b) => b.ref === ref))
      .find(Boolean) ??
    bases.find((b) => b.current)
  const ordered = suggested ? [suggested, ...bases.filter((b) => b !== suggested)] : bases
  const pick = await v.window.showQuickPick(
    ordered.map((b) => item(b, b === suggested)),
    {
      ...search,
      title: '分支对比 · 2/2 为 ' + target.name + ' 选择基准分支',
      placeHolder: '从共同祖先对比到 ' + target.name + '，不会切换工作树',
    },
  )
  if (pick) return { base: pick.branch, target }
}
