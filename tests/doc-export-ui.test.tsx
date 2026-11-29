import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import { describe, expect, it } from 'vitest'
import { FilePreviewBody } from '../src/renderer/src/components/FilePreviewBody'
import { exportBaseName } from '../src/renderer/src/export-document'
import type { FilePreview } from '../src/shared/types'
import { setLocale } from '../src/renderer/src/i18n'

// 界面上要看的是中文按钮；CI 机器的默认 locale 是 en-US，先钉住再渲染。
setLocale('zh-CN')

function preview(partial: Partial<FilePreview>): FilePreview {
  return {
    path: 'reports/run.md',
    size: 120,
    content: '# 标题\n\n正文',
    language: 'markdown',
    truncated: false,
    kind: 'markdown',
    ...partial,
  }
}

const html = (node: ReactElement): string => renderToStaticMarkup(node)

describe('markdown 预览的导出入口', () => {
  it('offers PDF and Word next to the file', () => {
    const markup = html(<FilePreviewBody preview={preview({})} workspacePath="C:\\work" />)
    expect(markup).toContain('导出 PDF')
    expect(markup).toContain('导出 Word')
    // 导出要按工作区解析相对图片，所以按钮不该在没绑工作区时也假装能用
    expect(markup).toContain('title="导出为 PDF，版面与当前预览一致"')
  })

  it('keeps the buttons in the standalone document window too', () => {
    const markup = html(<FilePreviewBody preview={preview({})} workspacePath="C:\\work" />)
    // 独立窗口不传 onOpenWindow（否则会套娃），但导出必须还在
    expect(markup).not.toContain('新窗口')
    expect(markup).toContain('导出 PDF')
  })

  it('does not offer export for files it cannot lay out', () => {
    const text = html(
      <FilePreviewBody
        preview={preview({ path: 'a.txt', kind: 'text', language: 'plaintext' })}
        workspacePath="C:\\work"
      />,
    )
    expect(text).not.toContain('导出 PDF')
    expect(text).not.toContain('导出 Word')

    const code = html(
      <FilePreviewBody
        preview={preview({ path: 'a.ts', kind: 'code', language: 'typescript' })}
        workspacePath="C:\\work"
      />,
    )
    expect(code).not.toContain('导出 PDF')
  })
})

describe('默认文件名', () => {
  it('drops the markdown extension and keeps the stem', () => {
    expect(exportBaseName('reports/run.md')).toBe('run')
    expect(exportBaseName('C:\\work\\说明.MARKDOWN')).toBe('说明')
    expect(exportBaseName('notes.mdx')).toBe('notes')
  })

  it('falls back to something the save dialog can show', () => {
    expect(exportBaseName('.md')).toBe('document')
    expect(exportBaseName('')).toBe('document')
  })
})
