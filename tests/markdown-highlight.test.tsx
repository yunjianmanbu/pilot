import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown, sectionOutline } from '../src/renderer/src/components/Markdown'

/**
 * 端到端地盯着围栏代码块这一条链路：react-markdown 把语言写在内层 <code> 的
 * class 上 → CodeBlock 读出来 → 切成 tok-* 片段 → CSS 用 --syn-* 上色。
 * 前两步只有单元测试，这里补上「组件真的接上了」。
 */
function render(source: string, options: { sections?: boolean } = {}): string {
  return renderToStaticMarkup(<Markdown content={source} {...options} />)
}

describe('sectionOutline', () => {
  // 目录条靠标题文本对齐：序号遇到 `> ## x`（渲染出 <h2> 但不在行首）会错位，
  // 所以这里只关心「哪些行算标题」。
  it('collects ## headings and ignores deeper ones', () => {
    expect(sectionOutline('## 结果\n\n文字\n\n### 细节\n\n## 验证\n')).toEqual(['结果', '验证'])
  })

  it('skips hashes inside fenced blocks so shell comments are not titles', () => {
    const text = '## 结果\n\n```sh\n## this is a comment\n```\n\n## 验证\n'
    expect(sectionOutline(text)).toEqual(['结果', '验证'])
  })

  it('strips emphasis markers from the title and drops empty ones', () => {
    // 标题里的装饰（**、`、~）对目录条没有意义，只留人读的字。
    expect(sectionOutline('## **结果**\n\n## \n\n## `a.ts` 改了什么\n')).toEqual([
      '结果',
      'a.ts 改了什么',
    ])
  })
})

describe('Markdown code fences', () => {
  it('colours a fenced block using its language tag', () => {
    const html = render('```ts\nconst answer = 42 // note\n```\n')
    expect(html).toContain('<span class="tok-keyword">const</span>')
    expect(html).toContain('<span class="tok-number">42</span>')
    expect(html).toContain('<span class="tok-comment">// note</span>')
    expect(html).toContain('class="code-wrap"')
  })

  it('leaves an untagged fence as plain text', () => {
    const html = render('```\nsome plain output\n```\n')
    expect(html).not.toContain('tok-keyword')
    expect(html).toContain('some plain output')
  })

  it('keeps inline code and tables untouched', () => {
    const inline = render('use `const` here\n')
    expect(inline).toContain('<code>const</code>')
    expect(inline).not.toContain('tok-keyword')

    const table = render('| a | b |\n| - | - |\n| 1 | 2 |\n')
    expect(table).toContain('class="table-wrap"')
  })

  it('escapes angle brackets instead of injecting markup', () => {
    const html = render('```html\n<script>alert(1)</script>\n```\n')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })
})

describe('Markdown answer shape', () => {
  // 回复的排版契约要求四段报告写成 `##` 标题、结构关系写成 ```mermaid 图。
  // 这两条只有在渲染层真的产出 <h2> 和图块时才有意义，所以在这里钉住。
  it('renders section headings as real <h2>, not bold text', () => {
    const html = render('## 结果\n\n现在可以了。\n\n**验证**\n\n通过。\n')
    expect(html).toContain('<h2>结果</h2>')
    // 粗体行仍然是段落里的 <strong>：这正是读者找不到分区的那个写法。
    expect(html).toContain('<strong>验证</strong>')
  })

  it('turns a mermaid fence into a diagram block instead of a code block', () => {
    const html = render('```mermaid\nflowchart TD\n  A[输入] --> B[输出]\n```\n')
    expect(html).toContain('code-wrap-diagram')
    expect(html).toContain('code-toggle')
    // 同一个源码不能被当成普通代码块再画一遍。
    expect(html).not.toContain('tok-keyword')
  })

  it('keeps a long table cell inside the table wrapper', () => {
    const html = render('| 文件 | 现状 |\n| - | - |\n| `a.ts:1` | 很长的说明 |\n')
    expect(html).toContain('class="table-wrap"')
    expect(html).toContain('<code>a.ts:1</code>')
  })

  it('draws no section outline for a short answer', () => {
    // 两三个标题的短回复，目录条比正文还显眼。
    const html = render('## 结果\n\n好了。\n\n## 验证\n\n通过。\n', { sections: true })
    expect(html).not.toContain('answer-sections')
  })

  it('draws the outline only when asked, so a streaming answer stays still', () => {
    const source = '## 结果\n\n好了。\n\n## 验证\n\n通过。\n\n## 未验证\n\n无。\n'
    expect(render(source)).not.toContain('answer-sections')
    const html = render(source, { sections: true })
    expect(html).toContain('answer-sections')
    for (const title of ['结果', '验证', '未验证']) expect(html).toContain(`>${title}</button>`)
  })
})
