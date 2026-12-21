import { check, hash, last as latest, type Review } from './model'
import { zh } from './labels'
import { preview } from './sourcePreview'

type Part = { index: number; oldIndex: number; count: number; oldCount: number }
export type Comparison = { before: string; after: string; originalPath: string; hunks: Part[] }
type Selection = { side: 'before' | 'after'; first: number; last: number }
export type DiffMessage =
  | { type: 'locate' }
  | { type: 'refresh' }
  | { type: 'mark' }
  | { type: 'file'; direction: number }
  | (Selection & { type: 'open'; column: number })
  | (Selection & { type: 'definition'; column: number })
  | (Selection & { type: 'ask'; body: string })
  | (Selection & { type: 'reply'; body: string; commentId: string })
  | (Selection & { type: 'comment'; body: string; fix?: boolean })

// A page remains tied to the exact pair of texts used to render it. Use the
// same paths and hashes when displaying comments and accepting replies.
export class DiffPage {
  readonly reviewId: string
  private readonly version: string
  private readonly hashes: { before: string; after: string }

  constructor(
    review: Review,
    readonly file: string,
    readonly data: Comparison,
    readonly comparisonOnly: boolean,
  ) {
    this.reviewId = review.id
    this.version = review.current
    this.hashes = { before: hash(data.before), after: hash(data.after) }
  }

  private path(side: 'before' | 'after') {
    return side === 'before' ? this.data.originalPath : this.file
  }

  details(r: Review) {
    const file = r.files.find((f) => f.path === this.file)
    const comments = this.comparisonOnly
      ? []
      : r.comments.flatMap((c) => {
          const a = latest(c)
          const side = a.status === 'historical' ? 'before' : 'after'
          if (a.path !== this.path(side) || a.contentHash !== this.hashes[side]) return []
          return [
            {
              id: c.id,
              side,
              first: a.range.startLine,
              last: a.range.endLine,
              author: c.ai ? 'AI 初审' : '我',
              body: c.body,
              status: zh(c.status),
              replies: c.replies.map((reply) => ({
                author: reply.author === 'human' ? '我' : 'AI',
                body: reply.body,
              })),
            },
          ]
        })
    const stale = !this.comparisonOnly && (r.current !== this.version || !file)
    const writable = !stale && !this.comparisonOnly && r.status === 'active'
    return {
      comments,
      stale,
      writable,
      fix: writable && !r.readOnly,
      reviewed: file?.progress === 'reviewed',
    }
  }

  action(m: DiffMessage, r: Review) {
    const current = !this.comparisonOnly && r.current === this.version
    if (m.type === 'locate' || m.type === 'refresh') return { type: m.type } as const
    if (m.type === 'file') return { type: m.type, direction: m.direction === -1 ? -1 : 1 } as const
    if (m.type === 'mark') {
      check(current, '审查已变化，请刷新。')
      return { type: m.type } as const
    }
    const side = m.side === 'before' ? 'before' : 'after'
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
    if (m.type === 'reply') {
      const comment = r.comments.find((c) => c.id === m.commentId)
      const anchor = comment && latest(comment)
      check(comment && anchor?.path === file && anchor.contentHash === digest, '讨论位置已变化。')
      return { type: 'reply', id: comment.id, body } as const
    }
    const historical = side === 'before'
    check(m.type === 'comment' && (!m.fix || (!historical && !r.readOnly)), '当前快照仅支持保存评论。')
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
