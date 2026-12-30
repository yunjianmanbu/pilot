import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import { describe, expect, it } from 'vitest'
import { FilePreviewBody } from '../src/renderer/src/components/FilePreviewBody'
import { FilePreviewPane } from '../src/renderer/src/components/SessionResourcesPanel'
import { exportBaseName } from '../src/renderer/src/export-document'
import type { FilePreview, WorkspaceSummary } from '../src/shared/types'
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

describe('文档预览的窗口入口', () => {
  const workspace: WorkspaceSummary = {
    path: 'C:\\work',
    name: 'work',
    addedAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt: '2026-01-01T00:00:00.000Z',
    sessionCount: 1,
    hasMemory: false,
  }

  it('offers exactly one way into the standalone window', () => {
    // 抽屉头部与预览工具栏都曾各放一颗“打开窗口”按钮，两处都调 `openDocument`。
    // 同一动作只留工具栏那颗带图标的「新窗口」。
    const markup = html(
      <FilePreviewPane
        preview={preview({})}
        workspace={workspace}
        onBack={() => undefined}
        onNotice={() => undefined}
      />,
    )
    // title 里还写着「在独立窗口打开，…」，所以只断言按钮文字本身没了。
    expect(markup).not.toContain('独立窗口打开</button>')
    expect(markup.split('新窗口').length - 1).toBe(1)
    // 文件级操作仍在：这两颗不能跟着一起被删掉
    expect(markup).toContain('在文件夹中显示')
    expect(markup).toContain('导出 PDF')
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

describe('docx 预览的文档模型导出入口', () => {
  const MODEL_TITLE = '按文档模型重新导出一份 .docx'

  it('offers the model export next to a docx preview inside a workspace', () => {
    const markup = html(
      <FilePreviewBody
        preview={preview({ path: 'docs/contract.docx', kind: 'docx', language: 'DOCX' })}
        workspacePath="C:\\work"
      />,
    )
    expect(markup).toContain('导出 Word')
    expect(markup).toContain(MODEL_TITLE)
    // Markdown 那条 HTML 导出不该出现：docx 预览里没有可截取的 DOM
    expect(markup).not.toContain('导出 PDF')
  })

  it('hides it when the file is outside any open workspace', () => {
    const markup = html(
      <FilePreviewBody preview={preview({ path: 'docs/contract.docx', kind: 'docx' })} />,
    )
    expect(markup).not.toContain(MODEL_TITLE)
  })

  it('offers a separate model export on markdown: the HTML export stays, the model one reads the .md into the model first', () => {
    const markup = html(<FilePreviewBody preview={preview({})} workspacePath="C:\\work" />)
    // docx 预览那条文案不该出现在 markdown 上，但 markdown 有自己的模型导出入口
    expect(markup).not.toContain(MODEL_TITLE)
    expect(markup).toContain('先把这份 Markdown 读进文档模型')
    expect(markup).toContain('导出 Word（按模型）')
    // 屏幕上那块 DOM 的导出依旧在，两条路并列可选
    expect(markup).toContain('导出 Word')
    expect(markup).toContain('导出 PDF')
  })
})
