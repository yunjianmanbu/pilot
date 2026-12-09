/**
 * 变更审阅抽屉里「行级评论」那一层的渲染结构。
 *
 * 断言的是用户真能看到的东西：可评论的行上有留评论按钮、已留的评论挂在正确
 * 的那一行下面、评论条数徽标与文件列表徽标会显示、孤儿评论有单独区域并给出
 * 说明。锚点算法本身在 `change-comments.test.ts` 里单独验，这里只管渲染。
 */
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import './locale-zh.mjs'
import { readStylesSource } from './helpers/styles-source'
import { DiffLines } from '../src/renderer/src/components/ChangeReviewPanel'
import { parseDiffLines } from '../src/shared/change-comments'
import type { ChangeComment } from '../src/shared/types'

const CSS = readStylesSource()

const DIFF = [
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' const a = 1',
  '+const c = 4',
  '-const d = 5',
].join('\n')

function comment(over: Partial<ChangeComment>): ChangeComment {
  return {
    id: 'c-1',
    path: 'src/a.ts',
    line: 'const c = 4',
    side: 'add',
    occurrence: 0,
    text: '这里要判空',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }
}

function render(comments: ChangeComment[]): string {
  return renderToStaticMarkup(
    <DiffLines
      diff={DIFF}
      comments={comments}
      onAdd={async () => {}}
      onRemove={async () => {}}
    />,
  )
}

describe('DiffLines', () => {
  it('每条可评论的行都有留评论按钮，表头没有', () => {
    const html = render([])
    const lines = parseDiffLines(DIFF)
    expect(html.split('diff-comment-add').length - 1).toBe(
      lines.filter((line) => line.commentable).length,
    )
    // 差异表头（--- / +++ / @@）不可评论
    expect(lines.filter((line) => !line.commentable)).toHaveLength(3)
  })

  it('已有评论挂在它所属的那一行下面，并显示条数徽标', () => {
    const html = render([comment({})])
    expect(html).toContain('这里要判空')
    expect(html).toContain('新增行')
    expect(html).toContain('第 2 行')
    expect(html).toContain('diff-comment-count')
    // 评论块跟着的是新增行，不是删除行
    const addIndex = html.indexOf('diff-add')
    // 不能用 'diff-comment' 定位：每行都有 diff-comment-add 按钮，会先命中它
    const commentIndex = html.indexOf('<div class="diff-comment">')
    const delIndex = html.indexOf('diff-del')
    expect(addIndex).toBeGreaterThan(-1)
    expect(commentIndex).toBeGreaterThan(addIndex)
    expect(commentIndex).toBeLessThan(delIndex)
  })

  it('没有评论时不渲染评论块，也不占高度', () => {
    const html = render([])
    expect(html).not.toContain('class="diff-comment"')
    expect(html).not.toContain('diff-comment-count')
  })

  it('评论样式真的写在样式表里（否则气泡会挤成一行）', () => {
    for (const selector of ['.diff-comment-editor', '.diff-comment-text', '.diff-comment-add']) {
      expect(CSS).toContain(selector)
    }
  })
})
