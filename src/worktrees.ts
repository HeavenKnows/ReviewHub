import * as v from 'vscode'
import type { Review } from './model'

type Project = Pick<Review, 'root' | 'repositoryId' | 'worktreeId'>
type Summary = Pick<Review, 'id' | 'title' | 'status'>
type History = { worktreeId: string; reviews: Summary[] }
type Entry = History & { root: string; branch?: string; head?: string; current: boolean; locked: boolean }
type RPC = (operation: string, data: object, repo: string) => Promise<any>
const key = (id: string) => 'reviewhub.lastReview.' + id

export class WorktreeSessions {
  constructor(
    private context: v.ExtensionContext,
    private rpc: RPC,
  ) {}

  async remember(review: Review, folder: v.Uri) {
    await Promise.all([
      this.context.workspaceState.update('review', { id: review.id, folder: folder.toString() }),
      this.context.globalState.update(key(review.worktreeId), review.id),
    ])
  }

  private last(tree: History, legacy?: string) {
    const saved = this.context.globalState.get<string>(key(tree.worktreeId))
    return (
      tree.reviews.find((r) => r.id === saved) ??
      tree.reviews.find((r) => r.id === legacy) ??
      tree.reviews.find((r) => r.status === 'active')
    )
  }

  async restore() {
    const saved = this.context.workspaceState.get<{ id: string; folder: string }>('review')
    const folders = v.workspace.workspaceFolders ?? []
    const folder =
      folders.find((f) => f.uri.toString() === saved?.folder) ??
      (folders.length === 1 ? folders[0] : undefined)
    if (!folder || !v.workspace.isTrusted) return
    const base = folder.uri
    let project: Project & History
    try {
      project = await this.rpc('project', {}, base.fsPath)
    } catch (error) {
      // Activation also runs for non-Git folders.
      if (saved?.folder === base.toString()) throw error
      return
    }
    const review = this.last(project, saved?.folder === base.toString() ? saved.id : undefined)
    if (review) return { base, review }
  }

  async switch(base: v.Uri) {
    const { repositoryId, trees }: { repositoryId: string; trees: Entry[] } = await this.rpc(
      'worktrees',
      {},
      base.fsPath,
    )
    const newWindow = v.workspace.getConfiguration('reviewhub').get('worktreeOpenInNewWindow', true)
    const choices = trees.map((tree) => {
      const last = this.last(tree)
      const active = tree.reviews.filter((r) => r.status === 'active').length
      return {
        label:
          (tree.current ? '$(check) ' : '$(git-branch) ') + (tree.branch || '分离 HEAD · ' + tree.head),
        description: [
          tree.current && '当前',
          tree.locked && '已锁定',
          active > 0 && active + ' 个进行中',
          last ? '上次 · ' + last.title : !tree.reviews.length && '暂无审查',
        ]
          .filter(Boolean)
          .join(' · '),
        detail: tree.root,
        tree,
      }
    })
    const pick = await v.window.showQuickPick(choices, {
      title: '切换工作树 · ' + (newWindow ? '新窗口' : '当前窗口'),
      placeHolder: trees.length > 1 ? '搜索分支、路径或审查名称' : '当前仓库没有其他可用工作树',
      matchOnDescription: true,
      matchOnDetail: true,
    })
    if (!pick || pick.tree.current) return
    // The directory may have moved or been replaced while the picker was open.
    const target: Project | undefined = await this.rpc('identity', {}, pick.tree.root).catch(
      () => undefined,
    )
    if (!target || target.repositoryId !== repositoryId || target.worktreeId !== pick.tree.worktreeId)
      throw Error('目标工作树已移动或不可用，请重新选择。')
    const uri = base.with({ path: v.Uri.file(target.root).path })
    await v.commands.executeCommand(
      'vscode.openFolder',
      uri,
      newWindow ? { forceNewWindow: true } : { forceReuseWindow: true },
    )
  }
}
