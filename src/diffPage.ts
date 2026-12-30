import { check, hash, last as latest, type Review } from './model'
import { zh } from './labels'
import { preview } from './sourcePreview'
import { canContinue } from './followUp'

type Part = { index: number; oldIndex: number; count: number; oldCount: number }
export type Comparison = {
  related?: boolean
  moduleView?: 'plain' | 'repair' | 'later' | 'hidden'
  repairView?: 'original' | 'repaired'
  before: string
  after: string
  originalPath: string
  hunks: Part[]
}
type Selection = { side: 'before' | 'after'; first: number; last: number }
export type DiffMessage =
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'refresh'; automatic?: boolean; line?: number }
  | { type: 'returnReview' }
  | { type: 'toggleOriginal' }
  | { type: 'toggleModule'; line: number }
  | { type: 'mark' }
  | { type: 'file'; direction: number }
  | (Selection & { type: 'open'; column: number; editor?: boolean })
  | (Selection & { type: 'definition'; column: number })
  | (Selection & { type: 'ask'; body: string })
  | (Selection & {
      type: 'reply' | 'edit'
      body: string
      commentId: string
      revision?: number
      fix?: boolean
    })
  | { type: 'resolve' | 'reopen' | 'linkedDiff' | 'chat'; commentId: string; revision: number }
  | (Selection & { type: 'comment'; body: string; fix?: boolean })

// A page remains tied to the exact pair of texts used to render it. Use the
// same paths and hashes when displaying comments and accepting replies.
export class DiffPage {
  readonly reviewId: string
  private readonly version: string
  private readonly openedTarget?: string
  private readonly base: string
  private readonly hashes: { before: string; after: string }

  constructor(
    review: Review,
    readonly file: string,
    readonly data: Comparison,
    readonly comparisonOnly: boolean,
    readonly source = false,
    private readonly repair = false,
    private readonly hasRepair: (id: string) => boolean = () => false,
  ) {
    this.reviewId = review.id
    this.version = review.current
    if (repair) this.openedTarget = review.files.find((f) => f.path === file)?.contentHash
    this.base = review.base
    this.hashes = { before: hash(data.before), after: hash(data.after) }
  }

  private path(side: 'before' | 'after') {
    return side === 'before' ? this.data.originalPath : this.file
  }

  private current(r: Review, file = r.files.find((f) => f.path === this.file)) {
    if (this.comparisonOnly)
      return this.repair && !!file && !file.skip && file.contentHash === this.hashes.after
    return (
      r.current === this.version ||
      !!(
        this.base === r.base &&
        file &&
        !file.skip &&
        file.contentHash === this.hashes.after &&
        (this.source || !!this.data.moduleView || (file.from ?? file.path) === this.data.originalPath)
      )
    )
  }

  details(r: Review) {
    const file = r.files.find((f) => f.path === this.file)
    const current = this.current(r, file)
    const comments =
      this.comparisonOnly && !current
        ? []
        : r.comments.flatMap((c) => {
            const a = latest(c)
            const side = a.status === 'historical' ? 'before' : 'after'
            if (this.comparisonOnly && side === 'before') return []
            if (a.path !== this.path(side) || a.contentHash !== this.hashes[side]) return []
            return [
              {
                id: c.id,
                revision: c.revision,
                hasRepair: this.hasRepair(c.id),
                resolved: c.status === 'resolved',
                pending: !!c.ai?.pending,
                continuable: canContinue(c),
                side,
                first: a.range.startLine,
                last: Math.max(a.range.startLine, a.range.endLine - Number(a.range.endColumn === 0)),
                author: c.ai ? 'AI 初审' : '我',
                body: c.body,
                status: c.ai?.pending ? 'AI 待确认' : zh(c.status),
                replies: c.replies.map((reply) => ({
                  author: reply.author === 'human' ? '我' : 'AI',
                  body:
                    reply.author === 'agent'
                      ? reply.body.replace(
                          /^(fixed|partial|blocked|not_addressed) · /,
                          (_, key) => zh(key) + ' · ',
                        )
                      : reply.body,
                })),
              },
            ]
          })
    // A repair preview is historical evidence when opened explicitly. Follow the
    // review only if this file changes again while that preview is open.
    const followRepair =
      this.repair && !current && !!file && !file.skip && file.contentHash !== this.openedTarget
    const stale = this.data.related
      ? this.version !== r.current
      : !this.comparisonOnly && (!current || (!file && !this.source))
    const writable = !stale && current && r.status === 'active'
    return {
      comments,
      followRepair,
      canReturn: this.comparisonOnly && !this.source && !!file && !file.skip,
      stale,
      outsideBranch: !!r.branch?.checkout && !file && !this.source && !this.comparisonOnly,
      refreshable: !!this.data.related || (!!file && !file.skip && !this.source && !this.comparisonOnly),
      writable,
      fix: writable,
      frozen: r.readOnly && !r.branch?.checkout,
      reviewed: file?.progress === 'reviewed',
    }
  }

  action(m: DiffMessage, r: Review) {
    const current = this.current(r)
    if (m.type === 'returnReview') {
      check(
        this.comparisonOnly && !this.source && r.files.some((f) => f.path === this.file && !f.skip),
        '文件已不在审查中。',
      )
      return { type: m.type } as const
    }
    if (m.type === 'refresh')
      return {
        type: 'refresh',
        automatic: m.automatic === true,
        line: Number.isSafeInteger(m.line) ? m.line : undefined,
      } as const
    if (m.type === 'toggleModule') {
      check(this.data.moduleView && Number.isSafeInteger(m.line) && m.line > 0, '当前文件没有修复差异。')
      return { type: 'toggleModule', line: m.line, plain: this.data.moduleView !== 'hidden' } as const
    }
    if (m.type === 'toggleOriginal') {
      check(this.data.repairView, '当前差异没有修复前版本。')
      return { type: 'toggleOriginal', original: this.data.repairView === 'repaired' } as const
    }
    if (m.type === 'back' || m.type === 'forward') return { type: m.type } as const
    if (m.type === 'file') return { type: m.type, direction: m.direction === -1 ? -1 : 1 } as const
    if (m.type === 'mark') {
      check(!this.comparisonOnly && current, '审查已变化，请刷新。')
      return { type: m.type } as const
    }
    if (!('side' in m)) {
      const c = this.details(r).comments.find((x) => x.id === m.commentId && x.side === 'after')
      if (m.type === 'chat') {
        check(c?.hasRepair && c.revision === m.revision, '评论已变化，请刷新。')
        return { type: 'thread', command: 'chat', id: c.id } as const
      }
      check(
        current &&
          r.status === 'active' &&
          c &&
          !c.pending &&
          c.revision === m.revision &&
          ['resolve', 'reopen', 'linkedDiff'].includes(m.type),
        '评论已变化，请刷新。',
      )
      return { type: 'thread', command: m.type, id: c.id } as const
    }
    const side = m.side === 'before' ? 'before' : 'after'
    if (side === 'before') check(!this.comparisonOnly && m.type === 'reply', '请在目标侧圈选或跳转。')
    const file = this.path(side)
    const lines = this.data[side].split(/\r?\n/)
    const { first, last } = m
    check(
      Number.isInteger(first) &&
        Number.isInteger(last) &&
        first >= 0 &&
        last >= first &&
        last < lines.length,
      '代码范围无效。',
    )
    if (m.type === 'open' || m.type === 'definition') {
      const { column } = m
      check(Number.isInteger(column) && column >= 0 && column <= lines[first].length, '列号无效。')
      return {
        type: 'jump',
        path: m.type === 'open' ? this.file : file,
        lines,
        first,
        column,
        definition: m.type === 'definition',
        editor: m.type === 'open' && m.editor === true,
      } as const
    }
    check(current && r.status === 'active', '审查已变化，请刷新。')
    const body = m.body?.trim()
    check(body, '请先输入内容。')
    const selected = lines.slice(first, last + 1).join('\n')
    if (m.type === 'ask') {
      check(body.length <= 4000 && selected.length <= 16000, '问题最多 4000 字符，代码最多 16000 字符。')
      return {
        type: 'ask',
        body,
        source: { path: file, line: first + 1, end: last + 1, text: selected },
        preview: preview(lines, first, last),
      } as const
    }
    const digest = this.hashes[side]
    if (m.type === 'reply' || m.type === 'edit') {
      const comment = r.comments.find((c) => c.id === m.commentId)
      const anchor = comment && latest(comment)
      check(
        comment &&
          anchor?.path === file &&
          anchor.contentHash === digest &&
          (anchor.status === 'historical') === (side === 'before') &&
          (m.revision === undefined || m.revision === comment.revision),
        '讨论位置已变化。',
      )
      check(!m.fix || canContinue(comment), '当前评论无法继续修复。')
      return { type: m.type, id: comment.id, body, revision: comment.revision, fix: m.fix } as const
    }
    const historical = side === 'before'
    check(m.type === 'comment' && (!m.fix || !historical), '原始侧仅支持查看历史评论。')
    // Selecting a blank line captures its newline, when present.
    const blank = !selected.length && last + 1 < lines.length
    return {
      type: 'comment',
      fix: m.fix,
      comment: {
        path: file,
        body,
        historical,
        hash: digest,
        severity: 'note',
        range: {
          startLine: first,
          startColumn: 0,
          endLine: last + (blank ? 1 : 0),
          endColumn: blank ? 0 : lines[last].length,
        },
      },
    } as const
  }
}
