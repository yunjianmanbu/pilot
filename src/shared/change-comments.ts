/**
 * Line-level review comments on a change diff.
 *
 * The panel recomputes the diff every time it opens, so nothing position-based
 * survives: reverting one file, or the agent editing the same file again,
 * moves every line below the edit. A comment therefore stores the path plus the
 * text of the line it was written on, and — when one diff contains the same
 * text several times (blank lines, `}` ) — which occurrence it meant. This
 * module is the single place that turns a unified diff into anchorable lines and
 * back, so the renderer and the tests agree on the rule.
 */
import type { ChangeComment, ChangeCommentSide } from './types'

export type DiffLineKind = 'meta' | 'hunk' | 'add' | 'del' | 'ctx'

export interface DiffLine {
  kind: DiffLineKind
  /** Line number in the new file (add/ctx) or the old file (del); null on headers. */
  lineNo: number | null
  /** The line without its `+`/`-`/space prefix. */
  text: string
  /** The line exactly as the diff stored it, prefix included. */
  raw: string
  /** Zero-based index among lines that share the same kind and text. */
  occurrence: number
  /** Whether a review comment can be anchored to this line. */
  commentable: boolean
}

const HUNK_PATTERN = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

/**
 * Split a unified diff into displayable lines.
 *
 * Header lines (`---`, `+++`, `@@`) are kept so the panel can show them, but
 * they are not commentable: they do not exist in either version of the file.
 */
export function parseDiffLines(diff: string): DiffLine[] {
  const out: DiffLine[] = []
  const seen = new Map<string, number>()
  let oldNo = 0
  let newNo = 0

  for (const raw of diff.split('\n')) {
    if (raw === '') continue
    if (raw.startsWith('---') || raw.startsWith('+++')) {
      out.push({ kind: 'meta', lineNo: null, text: raw, raw, occurrence: 0, commentable: false })
      continue
    }
    if (raw.startsWith('@@')) {
      const match = HUNK_PATTERN.exec(raw)
      if (match) {
        oldNo = Number(match[1])
        newNo = Number(match[2])
      }
      out.push({ kind: 'hunk', lineNo: null, text: raw, raw, occurrence: 0, commentable: false })
      continue
    }

    const prefix = raw[0] ?? ' '
    let kind: DiffLineKind
    let lineNo: number | null
    let text: string
    if (prefix === '+') {
      kind = 'add'
      lineNo = newNo
      newNo += 1
      text = raw.slice(1)
    } else if (prefix === '-') {
      kind = 'del'
      lineNo = oldNo
      oldNo += 1
      text = raw.slice(1)
    } else if (prefix === ' ') {
      kind = 'ctx'
      lineNo = newNo
      oldNo += 1
      newNo += 1
      text = raw.slice(1)
    } else {
      // `\ No newline at end of file` and similar markers.
      out.push({ kind: 'meta', lineNo: null, text: raw, raw, occurrence: 0, commentable: false })
      continue
    }

    const counterKey = `${kind}\u0000${text}`
    const occurrence = seen.get(counterKey) ?? 0
    seen.set(counterKey, occurrence + 1)
    out.push({
      kind,
      lineNo,
      text,
      raw,
      occurrence,
      commentable: kind === 'add' || kind === 'del' || kind === 'ctx',
    })
  }
  return out
}

/** Stable identity of a commentable position: side + occurrence + line text. */
export function commentAnchor(value: {
  side: ChangeCommentSide
  line: string
  occurrence: number
}): string {
  return JSON.stringify([value.side, value.occurrence, value.line])
}

export interface CommentMatch {
  /** Anchor key → comments, in the order they were written. */
  byAnchor: Map<string, ChangeComment[]>
  /** Comments whose line is no longer in the diff (reverted, edited away, truncated). */
  orphans: ChangeComment[]
}

/**
 * Place comments onto the current version of a diff.
 *
 * Matching is the whole point of the anchor scheme: a comment survives edits
 * elsewhere in the file, and become an orphan — still readable, no longer
 * attached — when its own line disappears.
 */
export function matchComments(lines: DiffLine[], comments: ChangeComment[]): CommentMatch {
  const anchors = new Set<string>()
  for (const line of lines) {
    if (!line.commentable) continue
    anchors.add(
      commentAnchor({ side: line.kind as ChangeCommentSide, line: line.text, occurrence: line.occurrence }),
    )
  }
  const byAnchor = new Map<string, ChangeComment[]>()
  const orphans: ChangeComment[] = []
  for (const comment of comments) {
    const key = commentAnchor(comment)
    if (!anchors.has(key)) {
      orphans.push(comment)
      continue
    }
    const list = byAnchor.get(key)
    if (list) list.push(comment)
    else byAnchor.set(key, [comment])
  }
  return { byAnchor, orphans }
}

/** Comments attached to one line, addressed by that line. */
export function commentsForLine(match: CommentMatch, line: DiffLine): ChangeComment[] {
  if (!line.commentable) return []
  return (
    match.byAnchor.get(
      commentAnchor({ side: line.kind as ChangeCommentSide, line: line.text, occurrence: line.occurrence }),
    ) ?? []
  )
}

const SIDE_LABEL: Record<ChangeCommentSide, string> = {
  add: '新增',
  del: '删除',
  ctx: '上下文',
}

/**
 * Render comments as Markdown for the clipboard (and, later, for a re-run).
 * `lines` is needed only to recover the line number; a comment that no longer
 * anchors is listed by its own text.
 */
export function commentsToMarkdown(
  entries: Array<{ path: string; lines: DiffLine[]; comments: ChangeComment[] }>,
): string {
  const blocks: string[] = []
  for (const entry of entries) {
    if (entry.comments.length === 0) continue
    const match = matchComments(entry.lines, entry.comments)
    const lineNumbers = new Map<string, number | null>()
    for (const line of entry.lines) {
      if (!line.commentable) continue
      lineNumbers.set(
        commentAnchor({ side: line.kind as ChangeCommentSide, line: line.text, occurrence: line.occurrence }),
        line.lineNo,
      )
    }
    const rows = entry.comments.map((comment) => {
      const key = commentAnchor(comment)
      const lineNo = lineNumbers.get(key) ?? null
      const where =
        lineNo === null
          ? `${SIDE_LABEL[comment.side]}行（已不在当前差异中）`
          : `第 ${lineNo} 行（${SIDE_LABEL[comment.side]}）`
      const source = comment.line.trim() ? `\n  > ${comment.line.trim()}` : ''
      return `- \`${entry.path}\` ${where}：${comment.text}${source}`
    })
    blocks.push(`### ${entry.path}\n${rows.join('\n')}`)
    if (match.orphans.length > 0) {
      blocks.push(
        `（另有 ${match.orphans.length} 条评论所在的行已不在当前差异中，见面板底部的“未定位评论”。）`,
      )
    }
  }
  return blocks.join('\n\n')
}
