import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { importMarkdown } from '../src/shared/doc-import-markdown'
import type { DocBlockNode, DocInline, DocMark } from '../src/shared/doc-model'
import { reportTotals, renderReport } from '../src/shared/doc-report'
import { importDocxFile, writeDocumentDocx } from '../src/main/document-model'

const dirs: string[] = []

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true })
})

const SAMPLE = `# 项目周报

本周完成 **模型持久化**，详见 [设计文档](https://example.com/doc) 与 \`doc-edit.ts\`。

## 待办

- 补齐导出后端
- 补回归测试
  1. 先补单元测试
  2. 再跑 tsc

| 模块 | 状态 |
| --- | :---: |
| 模型 | 完成 |

> 引用块里的一句话

\`\`\`ts
const answer = 42
console.log(answer)
\`\`\`

---

![远程图](https://example.com/a.png)
`

function marks(runs: DocInline[]): DocMark['type'][] {
  return runs.flatMap((run) => (run.type === 'text' && run.marks ? run.marks.map((mark) => mark.type) : []))
}

function block(doc: ReturnType<typeof importMarkdown>['document'], type: DocBlockNode['type']): DocBlockNode[] {
  return doc.blocks.filter((node) => node.type === type)
}

describe('Markdown → 文档模型', () => {
  it('标题、列表（含嵌套）、表格、引用、代码块、段落按结构进模型，id 唯一', () => {
    const { document, report } = importMarkdown(SAMPLE, { path: '周报.md' })

    expect(document.provenance.format).toBe('markdown')
    expect(document.title).toBe('项目周报')
    expect(document.blocks.map((node) => node.type)).toEqual([
      'heading',
      'paragraph',
      'heading',
      'list',
      'table',
      'paragraph',
      'paragraph',
      'paragraph',
    ])

    const headings = block(document, 'heading')
    expect(headings.map((node) => (node.type === 'heading' ? node.level : 0))).toEqual([1, 2])

    const list = block(document, 'list')[0]
    expect(list?.type === 'list' && list.ordered).toBe(false)
    expect(list?.type === 'list' && list.items.length).toBe(2)
    const nested = list?.type === 'list' ? list.items[1]?.blocks[1] : undefined
    expect(nested?.type === 'list' && nested.ordered).toBe(true)
    expect(nested?.type === 'list' && nested.items.length).toBe(2)

    const table = block(document, 'table')[0]
    expect(table?.type === 'table' && table.rows.length).toBe(2)
    expect(table?.type === 'table' && table.rows[0]?.header).toBe(true)
    expect(table?.type === 'table' && table.rows[1]?.cells[1]?.align).toBe('center')

    const quote = document.blocks[5]
    expect(quote?.type === 'paragraph' && quote.format?.leftIndent).toBe(1)
    expect(quote?.type === 'paragraph' && quote.format?.borders?.left).toBeDefined()

    const code = document.blocks[6]
    expect(code?.type === 'paragraph' && code.format?.shade).toBe('#F6F8FA')
    expect(code && code.type === 'paragraph' ? marks(code.runs) : []).toContain('code')
    expect(code?.type === 'paragraph' && code.runs.some((run) => run.type === 'break')).toBe(true)

    const allIds = JSON.stringify(document).match(/"id":"[a-z]+\d+"/g) ?? []
    expect(new Set(allIds).size).toBe(allIds.length)

    // 报告说清缺口：表格/列表无损，代码块与引用块降级，分隔线与外链图片没带入
    expect(renderReport(report)).toContain('表格')
    expect(report.entries.find((entry) => entry.feature === '代码块')?.fidelity).toBe('degraded')
    expect(report.entries.find((entry) => entry.feature === '引用块')?.fidelity).toBe('degraded')
    expect(report.entries.find((entry) => entry.feature === '分隔线')?.fidelity).toBe('dropped')
    expect(report.entries.find((entry) => entry.feature === '图片（外链或超限）')?.count).toBe(1)
    expect(reportTotals(report).dropped).toBe(2)
  })

  it('行内：粗体、斜体、删除线、行内代码、链接与转义都按类型落标记，snake_case 不变斜体', () => {
    const { document } = importMarkdown('**粗**与*斜*与~~删~~与`码`与[文字](https://example.com)与 \\*星号\\* 与 snake_case_name')
    const paragraph = document.blocks[0]
    const runs = paragraph?.type === 'paragraph' ? paragraph.runs : []

    expect(marks(runs)).toEqual(expect.arrayContaining(['bold', 'italic', 'strike', 'code', 'link']))
    const link = runs.find((run) => run.type === 'text' && run.marks?.some((mark) => mark.type === 'link'))
    expect(link?.type === 'text' ? link.marks?.find((mark) => mark.type === 'link') : undefined).toEqual({
      type: 'link',
      href: 'https://example.com',
    })
    const plain = runs.map((run) => (run.type === 'text' ? run.text : '')).join('')
    expect(plain).toContain('*星号*')
    expect(plain).toContain('snake_case_name')
  })

  it('不安全的链接只留文字并记成未带入；内联 data URL 图片进模型', () => {
    const { document, report } = importMarkdown(
      '[点我](javascript:alert(1)) 与 ![图标](data:image/png;base64,iVBORw0KGgo=)',
    )
    const paragraph = document.blocks[0]
    const runs = paragraph?.type === 'paragraph' ? paragraph.runs : []
    expect(marks(runs)).not.toContain('link')
    expect(runs.some((run) => run.type === 'image' && run.alt === '图标')).toBe(true)
    expect(report.entries.find((entry) => entry.feature === '不安全的链接')?.fidelity).toBe('dropped')
    expect(report.entries.find((entry) => entry.feature === '图片（内嵌）')?.fidelity).toBe('preserved')
  })

  it('软换行合成空格、行尾两个空格变硬换行；setext 下划线认成标题；空文档得到空模型', () => {
    const soft = importMarkdown('第一行\n第二行').document.blocks[0]
    expect(soft?.type === 'paragraph' && soft.runs.map((run) => (run.type === 'text' ? run.text : '')).join('')).toBe(
      '第一行 第二行',
    )

    const hard = importMarkdown('第一行  \n第二行').document.blocks[0]
    expect(hard?.type === 'paragraph' && hard.runs.some((run) => run.type === 'break')).toBe(true)

    const setext = importMarkdown('大标题\n=====\n\n小标题\n---\n').document.blocks
    expect(setext.map((node) => (node.type === 'heading' ? node.level : node.type))).toEqual([1, 2])

    const empty = importMarkdown('')
    expect(empty.document.blocks).toEqual([])
    expect(empty.document.title).toBeUndefined()
  })

  it('Markdown 先进模型再按模型导出 .docx，重新导入后标题、列表与表格都还在', async () => {
    const { document } = importMarkdown(SAMPLE, { path: '周报.md' })
    const dir = await mkdtemp(join(tmpdir(), 'pilot-md-'))
    dirs.push(dir)
    const out = join(dir, '周报.docx')

    const { report } = await writeDocumentDocx(document, out)
    expect(report.direction).toBe('export')

    const back = await importDocxFile(out)
    const flat = JSON.stringify(back.document)
    expect(flat).toContain('项目周报')
    expect(flat).toContain('补齐导出后端')
    expect(flat).toContain('先补单元测试')
    expect(back.document.blocks.some((node) => node.type === 'table')).toBe(true)
    expect(back.document.blocks.some((node) => node.type === 'heading')).toBe(true)
  })
})
