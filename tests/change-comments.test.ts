/**
 * 行级评论的锚点规则。
 *
 * 面板每次打开都重算 diff，所以评论不能记行号：撤销一个文件、智能体再改一次
 * 同一文件，下面每一行都会移位。这里断言的是「锚点跟着行内容走」这条规则本身：
 * 上方插入几行仍挂在同一行，锚点所在的行消失就变成未定位，同一段文本出现两次时
 * 靠 occurrence 区分。
 */
import { describe, expect, it } from 'vitest'
import type { ChangeComment, ChangeCommentSide } from '../src/shared/types'
import {
  commentAnchor,
  commentsForLine,
  commentsToMarkdown,
  matchComments,
  parseDiffLines,
} from '../src/shared/change-comments'

function diff(...lines: string[]): string {
  return [
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    ...lines,
  ].join('\n')
}

function comment(
  over: Partial<ChangeComment> & { side: ChangeCommentSide; line: string; occurrence: number },
): ChangeComment {
  return {
    id: `c-${over.line}-${over.occurrence}`,
    path: 'src/a.ts',
    text: '这里要改',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }
}

describe('parseDiffLines', () => {
  it('分开表头与正文，并给正文算出新旧行号', () => {
    const lines = parseDiffLines(diff('@@ -3,2 +3,3 @@', ' keep', '-old', '+new', '+extra'))

    expect(lines.map((line) => line.kind)).toEqual(['meta', 'meta', 'hunk', 'ctx', 'del', 'add', 'add'])
    // 表头不可评论：它们不在文件的任何一版里
    expect(lines.slice(0, 3).every((line) => !line.commentable)).toBe(true)
    expect(lines[3]).toMatchObject({ kind: 'ctx', lineNo: 3, text: 'keep' })
    // 删除行报的是旧文件行号（keep 已占旧 3），新增行报新文件行号
    expect(lines[4]).toMatchObject({ kind: 'del', lineNo: 4, text: 'old' })
    expect(lines[5]).toMatchObject({ kind: 'add', lineNo: 4, text: 'new' })
    expect(lines[6]).toMatchObject({ kind: 'add', lineNo: 5, text: 'extra' })
  })

  it('同一段文本出现多次时按出现次序编号', () => {
    const lines = parseDiffLines(diff('@@ -1,2 +1,3 @@', '+  }', '+  }', '+  }'))
    const braces = lines.filter((line) => line.text === '  }')
    expect(braces.map((line) => line.occurrence)).toEqual([0, 1, 2])
    // 空行同样是合法锚点，只靠 side + occurrence 区分
    const blanks = parseDiffLines(diff('@@ -1,1 +1,3 @@', '+', '+', '+')).filter((l) => l.commentable)
    expect(blanks.map((line) => line.occurrence)).toEqual([0, 1, 2])
  })
})

describe('matchComments', () => {
  const before = parseDiffLines(
    diff('@@ -1,2 +1,3 @@', ' const a = 1', '+const c = 4', '+const d = 5'),
  )
  const target = comment({ side: 'add', line: 'const c = 4', occurrence: 0 })

  it('上方的行增删后仍挂在同一行上、行号跟着变', () => {
    const after = parseDiffLines(
      diff('@@ -1,2 +1,5 @@', '+const zero = 0', ' const a = 1', '+const c = 4', '+const d = 5'),
    )
    const match = matchComments(after, [target])
    expect(match.orphans).toEqual([])
    const line = after.find((entry) => entry.text === 'const c = 4')!
    expect(commentsForLine(match, line)).toEqual([target])
    // 锚点不存行号，但显示用的行号取的是当前 diff 的
    expect(line.lineNo).toBe(3)
    const beforeLine = before.find((entry) => entry.text === 'const c = 4')!
    expect(beforeLine.lineNo).toBe(2)
  })

  it('它所在的那一行被删掉后变成未定位，评论本身不丢', () => {
    const after = parseDiffLines(diff('@@ -1,2 +1,2 @@', ' const a = 1', '-const c = 4'))
    const match = matchComments(after, [target])
    expect(match.orphans).toEqual([target])
    expect(match.byAnchor.size).toBe(0)
  })

  it('同文本不同位置的评论不会互相串行', () => {
    const lines = parseDiffLines(diff('@@ -1,2 +1,3 @@', '+  }', '+  }'))
    const second = comment({ side: 'add', line: '  }', occurrence: 1, id: 'second' })
    const match = matchComments(lines, [second])
    const first = lines.find((entry) => entry.commentable && entry.occurrence === 0)!
    const third = lines.find((entry) => entry.commentable && entry.occurrence === 1)!
    expect(commentsForLine(match, first)).toEqual([])
    expect(commentsForLine(match, third)).toEqual([second])
  })

  it('新增行与删除行的同一段文本互不影响', () => {
    const lines = parseDiffLines(diff('@@ -1,1 +1,1 @@', '-same', '+same'))
    const onDel = comment({ side: 'del', line: 'same', occurrence: 0, id: 'on-del' })
    const match = matchComments(lines, [onDel])
    const added = lines.find((entry) => entry.kind === 'add')!
    const removed = lines.find((entry) => entry.kind === 'del')!
    expect(commentsForLine(match, added)).toEqual([])
    expect(commentsForLine(match, removed)).toEqual([onDel])
  })

  it('锚点键包含 side、occurrence 与原文', () => {
    expect(commentAnchor({ side: 'add', line: 'x', occurrence: 0 })).not.toBe(
      commentAnchor({ side: 'del', line: 'x', occurrence: 0 }),
    )
    expect(commentAnchor({ side: 'add', line: 'x', occurrence: 1 })).not.toBe(
      commentAnchor({ side: 'add', line: 'x', occurrence: 0 }),
    )
  })
})

describe('commentsToMarkdown', () => {
  it('按文件分段，带当前行号与原文引用', () => {
    const lines = parseDiffLines(diff('@@ -1,2 +1,3 @@', ' const a = 1', '+const c = 4'))
    const markdown = commentsToMarkdown([
      {
        path: 'src/a.ts',
        lines,
        comments: [comment({ side: 'add', line: 'const c = 4', occurrence: 0 })],
      },
      { path: 'src/untouched.ts', lines: [], comments: [] },
    ])

    expect(markdown).toContain('### src/a.ts')
    expect(markdown).toContain('第 2 行（新增）')
    expect(markdown).toContain('> const c = 4')
    expect(markdown).toContain('这里要改')
    // 没有评论的文件不出现在 prompt 里
    expect(markdown).not.toContain('untouched.ts')
  })

  it('未定位的评论仍写进 Markdown，并标注已不在当前差异中', () => {
    const markdown = commentsToMarkdown([
      {
        path: 'src/a.ts',
        lines: parseDiffLines(diff('@@ -1,1 +1,1 @@', ' keep')),
        comments: [comment({ side: 'add', line: 'gone', occurrence: 0 })],
      },
    ])
    expect(markdown).toContain('已不在当前差异中')
    expect(markdown).toContain('另有 1 条评论所在的行已不在当前差异中')
  })
})
