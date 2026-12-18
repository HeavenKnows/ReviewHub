import * as v from 'vscode'
import { randomUUID } from 'node:crypto'
import type { Source } from './ask'
import type { Comment } from './model'
import { QuestionPanel, sameSource } from './questions'

type Tab = { token: string; source: Source; qa: boolean; count: number; temporary: boolean }
export class ThreadTabs {
  private tabs = new Map<v.CommentThread, Tab>()
  constructor(private questions: QuestionPanel) {}
  get(thread: v.CommentThread) {
    return this.tabs.get(thread)
  }
  lookup(token: string) {
    return [...this.tabs].find(([, tab]) => tab.token === token)?.[0]
  }
  forget(thread: v.CommentThread) {
    this.tabs.delete(thread)
  }
  clear() {
    for (const [t, tab] of this.tabs) if (tab.temporary) t.dispose()
    this.tabs.clear()
  }
  temporary() {
    return [...this.tabs].filter(([, tab]) => tab.temporary).map(([thread]) => thread)
  }
  bind(thread: v.CommentThread, source: Source, c?: Comment) {
    let tab = this.tabs.get(thread)
    if (!tab || !sameSource(tab.source, source)) {
      tab = { token: randomUUID(), source, qa: false, count: 0, temporary: !c }
      this.tabs.set(thread, tab)
    }
    tab.count = c ? c.replies.length + 1 : 0
    return tab
  }
  // Only this static navigation row gets a command allowlist. Never mix in model text.
  header(tab: Tab): v.Comment {
    const history = this.questions.history(tab.source)
    const link = (label: string, target: string) =>
      '[' +
      label +
      '](command:reviewhub.historyTab?' +
      encodeURIComponent(JSON.stringify([tab.token, target])) +
      ')'
    const comments = '评论 ' + tab.count,
      qa = '问答 ' + history.turns.length
    const body = new v.MarkdownString(
      [
        tab.qa ? link(comments, 'comments') : '**' + comments + '**',
        tab.qa ? '**' + qa + '**' : link(qa, 'questions'),
        ...(tab.qa ? [link('问答详情 ↗', 'open')] : []),
        ...(tab.qa && history.pending ? [link('停止', 'stop')] : []),
      ].join('　　'),
    )
    body.isTrusted = { enabledCommands: ['reviewhub.historyTab'] }
    return { author: { name: 'ReviewHub' }, body, mode: v.CommentMode.Preview }
  }
  refresh(source?: Source) {
    for (const [thread, tab] of this.tabs) {
      if (source && !sameSource(source, tab.source)) continue
      if (tab.temporary) {
        const { turns, pending, error } = this.questions.history(tab.source)
        if (!turns.length && !pending && !error) {
          this.forget(thread)
          thread.dispose()
          continue
        }
      }
      if (tab.qa) this.questionsTab(thread, tab)
      else if (
        thread.comments[0]?.author.name === 'ReviewHub' &&
        !thread.comments.some((x) => x.mode === v.CommentMode.Editing)
      )
        thread.comments = [this.header(tab), ...thread.comments.slice(1)]
    }
  }
  emptyComments(thread: v.CommentThread, tab: Tab) {
    tab.qa = false
    thread.label = '评论'
    thread.contextValue = 'newComment'
    thread.canReply = true
    thread.comments = [this.header(tab)]
  }
  questionsTab(thread: v.CommentThread, tab: Tab) {
    tab.qa = true
    const { turns, pending, error } = this.questions.history(tab.source)
    const { line, end } = tab.source
    thread.contextValue = 'questions'
    thread.label = '只读问答 · L' + line + (end !== line ? '–' + end : '')
    const rows: v.Comment[] = [this.header(tab)]
    const add = (who: string, body: v.MarkdownString | string) =>
      rows.push({ author: { name: who }, body, mode: v.CommentMode.Preview })
    for (const turn of turns) {
      add('我', turn.question)
      // Untrusted native Markdown. Strip image syntax to avoid remote loads.
      const body = new v.MarkdownString(turn.answer.replace(/!\[/g, '['))
      add('AI', body)
    }
    if (pending || error) {
      add('我', (pending || error)!.question)
      add('AI', (pending || error)!.message)
    }
    thread.canReply = false
    if (!pending)
      rows.push({
        author: { name: '追问 AI' },
        label: 'Enter 发送 · 只读',
        body: '',
        mode: v.CommentMode.Editing,
        contextValue: 'reviewhubQuestion',
      })
    thread.comments = rows
  }
  findEditor(input: v.Comment) {
    return [...this.tabs.keys()].find((t) => t.comments.includes(input))
  }
}
