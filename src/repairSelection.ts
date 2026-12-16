import * as v from 'vscode'
import type { Comment } from './model'

export function dispatchable(c: Comment) {
  return c.status === 'draft' && !c.ai?.pending && c.anchors.at(-1)?.status !== 'historical'
}

// The inline button is bound to its row, even when revealActive has moved tree focus.
export function singleDraft(comments: Comment[], id: string | undefined) {
  const c = comments.find((c) => c.id === id)
  if (!c || !dispatchable(c)) throw Error('这条评论当前无法派发，请确认它仍是待修复草稿。')
  return [c]
}

export function pickRepairs(comments: Comment[]) {
  const drafts = comments.filter(dispatchable)
  if (!drafts.length) throw Error('没有待修复的草稿。')
  const picker = v.window.createQuickPick<v.QuickPickItem & { comment: Comment }>()
  picker.canSelectMany = true
  picker.matchOnDescription = true
  picker.placeholder = '按评论或路径搜索，空格勾选，Enter 派发'
  const all = { iconPath: new v.ThemeIcon('check-all'), tooltip: '全选所有草稿' }
  const none = { iconPath: new v.ThemeIcon('clear-all'), tooltip: '取消全选' }
  picker.buttons = [all, none]
  picker.items = drafts.map((comment) => {
    const a = comment.anchors.at(-1)!
    return { label: comment.body, description: a.path + ' · L' + (a.range.startLine + 1), comment }
  })
  const count = () =>
    (picker.title = '批量修复 · 已选 ' + picker.selectedItems.length + ' / ' + drafts.length)
  count()
  return new Promise<Comment[]>((resolve) => {
    picker.onDidChangeSelection(count)
    picker.onDidTriggerButton((button) => {
      picker.value = ''
      picker.selectedItems = button === all ? picker.items : []
      count()
    })
    picker.onDidAccept(() => {
      if (!picker.selectedItems.length) return
      resolve(picker.selectedItems.map((i) => i.comment))
      picker.hide()
    })
    picker.onDidHide(() => {
      resolve([])
      picker.dispose()
    })
    picker.show()
  })
}
