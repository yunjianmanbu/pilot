import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DOC_MODEL_VERSION,
  DocModelError,
  createDocument,
  documentText,
  parseDocument,
  stringifyDocument,
  summarizeDocument,
  validateDocument,
  type DocBlockNode,
  type DocDocument,
} from '../src/shared/doc-model'
import { renderReport, reportTotals } from '../src/shared/doc-report'
import { importDocxXml, type DocxParts } from '../src/shared/doc-import-docx'
import { renderDocumentHtml, renderDocumentPage, safeHref } from '../src/shared/doc-render-html'
import { exportDocumentDocx } from '../src/shared/doc-export-docx'
import { importDocxFile, writeDocumentDocx } from '../src/main/document-model'

/**
 * 文档三层架构的第一层：Canonical 文档模型（模型为本体、HTML 为视图、DOCX 为
 * 边界适配器）。这里断言的全是往返回归——导入后模型里到底是什么、渲染/导出
 * 出来后是什么、边界上丢了什么有没有写进报告。
 */

/* ------------------------------------------------------------------ */
/* 一段真实形状的 OOXML 正文：标题、多标记段落、超链接、嵌套列表、      */
/* 合并单元格表格、批注/脚注/修订/图片/空段落                            */
/* ------------------------------------------------------------------ */

const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/doc?a=1&amp;b=2" TargetMode="External"/>
</Relationships>`

const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`

const DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>合同标题</w:t></w:r></w:p>
<w:p><w:pPr><w:jc w:val="both"/></w:pPr>
<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">甲方：</w:t></w:r>
<w:r><w:rPr><w:i/><w:u w:val="single"/></w:rPr><w:t>示例公司</w:t></w:r>
<w:r><w:rPr><w:strike/></w:rPr><w:t>已废止</w:t></w:r>
<w:r><w:t xml:space="preserve">，详见 </w:t></w:r>
<w:hyperlink r:id="rId5"><w:r><w:t>附件</w:t></w:r></w:hyperlink>
<w:r><w:t>。</w:t></w:r>
<w:r><w:br/><w:t>第二行</w:t></w:r>
</w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>第一条</w:t></w:r></w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>细则</w:t></w:r></w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>第二条</w:t></w:r></w:p>
<w:p><w:pPr/>
<w:r><w:t xml:space="preserve">正文 </w:t></w:r>
<w:r><w:rPr><w:color w:val="FF0000"/><w:sz w:val="28"/></w:rPr><w:t>红字</w:t></w:r>
<w:r><w:commentReference w:id="0"/></w:r>
<w:r><w:footnoteReference w:id="2"/></w:r>
<w:r><w:drawing><wp:inline/></w:drawing></w:r>
<w:del w:id="7"><w:r><w:delText>旧条款</w:delText></w:r></w:del>
</w:p>
<w:p/>
<w:tbl>
<w:tblPr><w:tblBorders/></w:tblPr>
<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>金额</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>首付</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>100 元</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>合计</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>200 元</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc><w:p><w:r><w:t>300 元</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
<w:sectPr><w:headerReference w:type="default" r:id="rId9"/></w:sectPr>
</w:body></w:document>`

const PARTS: DocxParts = {
  document: DOCUMENT,
  rels: RELS,
  numbering: NUMBERING,
  extraParts: ['word/header1.xml', 'word/media/image1.png'],
}

function importFixture() {
  return importDocxXml(PARTS, { title: '合同' })
}

/* ------------------------------------------------------------------ */

describe('Canonical 文档模型：校验与序列化', () => {
  it('空文档是合法模型，结构摘要全为 0', () => {
    const doc = createDocument({ format: 'model' }, '新文档')
    expect(validateDocument(doc)).toEqual([])
    expect(summarizeDocument(doc)).toEqual({
      paragraphs: 0,
      headings: 0,
      lists: 0,
      listItems: 0,
      tables: 0,
      tableRows: 0,
      inline: 0,
      breaks: 0,
      characters: 0,
    })
  })

  it('序列化 → 读回得到同一份模型，且两次序列化字节相同', () => {
    const { document } = importFixture()
    const once = stringifyDocument(document)
    expect(stringifyDocument(document)).toBe(once)
    expect(parseDocument(once)).toEqual(JSON.parse(JSON.stringify(document)))
    expect(parseDocument(once).blocks).toEqual(document.blocks)
  })

  it('校验能指出具体问题所在的字段路径', () => {
    const broken = {
      version: DOC_MODEL_VERSION,
      provenance: { format: 'model' },
      blocks: [
        { type: 'heading', level: 9, runs: [] },
        { type: 'paragraph', runs: [{ type: 'text', text: 'x', marks: [{ type: 'blink' }] }] },
        { type: 'list', ordered: 'yes', items: [] },
        { type: 'table', rows: [{ cells: [{ runs: 'oops' }] }] },
        { type: 'video' },
      ],
    }
    const problems = validateDocument(broken)
    expect(problems.some((line) => line.includes('blocks[0].level'))).toBe(true)
    expect(problems.some((line) => line.includes('blocks[1].runs[0].marks[0]'))).toBe(true)
    expect(problems.some((line) => line.includes('blocks[2].ordered'))).toBe(true)
    expect(problems.some((line) => line.includes('blocks[3].rows[0].cells[0].runs'))).toBe(true)
    expect(problems.some((line) => line.includes('blocks[4].type'))).toBe(true)
    expect(() => parseDocument(JSON.stringify(broken))).toThrow(DocModelError)
    expect(() => parseDocument('{not json')).toThrow(DocModelError)
    // 字号必须在 4–200 磅之间且精确到半磅（OOXML `w:sz` 的单位是半磅）
    const badSize = validateDocument({
      version: DOC_MODEL_VERSION,
      provenance: { format: 'model' },
      blocks: [
        {
          type: 'paragraph',
          runs: [
            { type: 'text', text: 'a', marks: [{ type: 'size', value: 10.3 }] },
            { type: 'text', text: 'b', marks: [{ type: 'size', value: 3 }] },
            { type: 'text', text: 'c', marks: [{ type: 'size', value: 10.5 }] },
          ],
        },
      ],
    })
    expect(badSize.some((line) => line.includes('blocks[0].runs[0].marks[0].value'))).toBe(true)
    expect(badSize.some((line) => line.includes('blocks[0].runs[1].marks[0].value'))).toBe(true)
    expect(badSize.some((line) => line.includes('blocks[0].runs[2]'))).toBe(false)
  })
})

describe('DOCX → 模型：结构与转换报告', () => {
  const { document, report } = importFixture()
  const heading = document.blocks[0] as Extract<DocBlockNode, { type: 'heading' }>

  it('标题与段落里的行内语义完整落到模型', () => {
    expect(heading.type).toBe('heading')
    expect(heading.level).toBe(1)
    expect(heading.runs).toEqual([{ type: 'text', text: '合同标题' }])
    const paragraph = document.blocks[1] as Extract<DocBlockNode, { type: 'paragraph' }>
    expect(paragraph.runs).toEqual([
      { type: 'text', text: '甲方：', marks: [{ type: 'bold' }] },
      { type: 'text', text: '示例公司', marks: [{ type: 'italic' }, { type: 'underline' }] },
      { type: 'text', text: '已废止', marks: [{ type: 'strike' }] },
      { type: 'text', text: '，详见 ' },
      { type: 'text', text: '附件', marks: [{ type: 'link', href: 'https://example.com/doc?a=1&b=2' }] },
      { type: 'text', text: '。' },
      { type: 'break' },
      { type: 'text', text: '第二行' },
    ])
    // 段落对齐（`w:jc w:val="both"`）已经写进模型，不再算降级
    expect(paragraph.align).toBe('justify')
    const colored = document.blocks[3] as Extract<DocBlockNode, { type: 'paragraph' }>
    // 字号（`w:sz w:val="28"` = 14pt）也进模型：Word 里的大字标题不会在视图里缩回正文
    expect(colored.runs[1]).toEqual({
      type: 'text',
      text: '红字',
      marks: [{ type: 'color', value: '#FF0000' }, { type: 'size', value: 14 }],
    })
  })

  it('列表按 numFmt 区分有无序，并按 ilvl 嵌套', () => {
    const list = document.blocks[2] as Extract<DocBlockNode, { type: 'list' }>
    expect(list.type).toBe('list')
    expect(list.ordered).toBe(true)
    expect(list.items).toHaveLength(2)
    expect(list.items[0]?.blocks[0]).toMatchObject({ type: 'paragraph', runs: [{ type: 'text', text: '第一条' }] })
    const nested = list.items[0]?.blocks[1] as Extract<DocBlockNode, { type: 'list' }>
    expect(nested.ordered).toBe(false)
    expect(nested.items[0]?.blocks[0]).toMatchObject({ type: 'paragraph', runs: [{ type: 'text', text: '细则' }] })
    expect(list.items[1]?.blocks[0]).toMatchObject({ type: 'paragraph', runs: [{ type: 'text', text: '第二条' }] })
  })

  it('编号写在段落样式里（List Bullet / List Number）也能还原成列表，包括 basedOn 继承出来的样式', () => {
    const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:style w:type="paragraph" w:styleId="ListNumber"><w:name w:val="List Number"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="ListBullet"><w:name w:val="List Bullet"/><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="MyBullet"><w:name w:val="My Bullet"/><w:basedOn w:val="ListBullet"/></w:style>
<w:style w:type="paragraph" w:styleId="Plain"><w:name w:val="Plain"/><w:pPr><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr></w:style>
</w:styles>`
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:pPr><w:pStyle w:val="ListNumber"/></w:pPr><w:r><w:t>第一步</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="ListBullet"/></w:pPr><w:r><w:t>要点一</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="MyBullet"/></w:pPr><w:r><w:t>要点二</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="Plain"/></w:pPr><w:r><w:t>只是普通段落</w:t></w:r></w:p>
<w:sectPr/>
</w:body></w:document>`
    const { document, report } = importDocxXml({ document: xml, numbering: NUMBERING, styles } as DocxParts)
    expect(document.blocks.map((block) => block.type)).toEqual(['list', 'list', 'paragraph'])
    const ordered = document.blocks[0] as Extract<DocBlockNode, { type: 'list' }>
    expect(ordered.ordered).toBe(true)
    expect(ordered.items[0]?.blocks[0]).toMatchObject({ type: 'paragraph', runs: [{ type: 'text', text: '第一步' }] })
    const bullets = document.blocks[1] as Extract<DocBlockNode, { type: 'list' }>
    expect(bullets.ordered).toBe(false)
    expect(bullets.items.map((item) => item.blocks[0])).toMatchObject([
      { runs: [{ type: 'text', text: '要点一' }] },
      { runs: [{ type: 'text', text: '要点二' }] },
    ])
    // `numId=0` 在 OOXML 里就是「无编号」，不能被当成列表
    expect(document.blocks[2]).toMatchObject({ type: 'paragraph', runs: [{ type: 'text', text: '只是普通段落' }] })
    // 样式名已识别成列表，不再记成「其他段落样式」降级；只剩那个真正的普通样式 Plain
    const unknownStyle = report.entries.find((entry) => entry.feature === '其他段落样式')
    expect(unknownStyle).toMatchObject({ fidelity: 'degraded', count: 1 })
    expect(unknownStyle?.detail).toContain('Plain')
    expect(report.entries.find((entry) => entry.feature === '列表项')).toMatchObject({ fidelity: 'preserved', count: 3 })
  })

  it('表格保留表头行，横纵合并写进 colSpan / rowSpan，续格不重复进模型', () => {
    const table = document.blocks[4] as Extract<DocBlockNode, { type: 'table' }>
    expect(table.type).toBe('table')
    expect(table.rows.map((row) => row.header === true)).toEqual([true, false, false, false])
    expect(table.rows[0]?.cells.map((cell) => cell.runs)).toEqual([
      [{ type: 'text', text: '项目' }],
      [{ type: 'text', text: '金额' }],
    ])
    // 横向合并（w:gridSpan）：第二行第二格跨两列
    expect(table.rows[1]?.cells[1]).toMatchObject({ colSpan: 2, runs: [{ type: 'text', text: '100 元' }] })
    // 纵向合并（w:vMerge）：第三行首格 rowSpan=2，第四行的续格（空）不单独成格
    expect(table.rows[2]?.cells[0]).toMatchObject({ rowSpan: 2, runs: [{ type: 'text', text: '合计' }] })
    expect(table.rows[3]?.cells.map((cell) => cell.runs)).toEqual([[{ type: 'text', text: '300 元' }]])
  })

  it('没带进模型的东西都写进报告，并给出人话说明', () => {
    const find = (feature: string) => report.entries.find((entry) => entry.feature === feature)
    expect(find('图片/图形/嵌入对象')).toMatchObject({ fidelity: 'dropped', count: 1 })
    expect(find('批注')).toMatchObject({ fidelity: 'dropped', count: 1 })
    expect(find('脚注')).toMatchObject({ fidelity: 'dropped', count: 1 })
    expect(find('修订删除内容')).toMatchObject({ fidelity: 'dropped', count: 1 })
    // 空段落不直接丢：折算成相邻段落的段间距，可见层的空白行还在
    expect(find('空段落（折算为段间距）')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(find('空段落')).toBeUndefined()
    expect(find('页眉/页脚')).toMatchObject({ fidelity: 'dropped', count: 1 })
    expect(find('合并单元格')).toMatchObject({ fidelity: 'preserved', count: 2 })
    expect(find('表格边框与样式')).toMatchObject({ fidelity: 'degraded', count: 1 })
    expect(find('段落对齐')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(find('文字颜色')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(find('字号')).toMatchObject({ fidelity: 'preserved', count: 1 })
    // `rFonts` 只声明了字体名称才会降级；没有字体名的 run 不该报成「字号与字体名称」
    expect(find('字号与字体名称')).toBeUndefined()
    expect(find('字体名称')).toBeUndefined()
    // 对齐与颜色都无损，报告里不应再有「段落格式」「字符颜色/高亮」这两条旧降级项
    expect(find('段落格式（对齐/缩进/行距/底纹/分页）')).toBeUndefined()
    expect(find('字符颜色/高亮')).toBeUndefined()
    expect(find('标题')).toMatchObject({ fidelity: 'preserved', count: 1 })
    // 两个顶层段落：甲方那一段 + 带红字/批注/脚注/图片/修订的那一段（列表项里的段落不重复计）
    expect(find('段落')).toMatchObject({ fidelity: 'preserved', count: 2 })
    expect(find('列表')).toMatchObject({ fidelity: 'preserved', count: 2 })
    expect(find('列表项')).toMatchObject({ fidelity: 'preserved', count: 3 })
    expect(find('表格（行列结构 + 表头）')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(find('超链接')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(find('粗体')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(find('段内换行')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(reportTotals(report).dropped).toBeGreaterThanOrEqual(5)
    const text = renderReport(report)
    expect(text).toContain('导入报告：Word（.docx） → 文档模型')
    expect(text).toContain('无损保留：')
    expect(text).toContain('降级：')
    expect(text).toContain('未带入：')
    expect(text).toContain('合并单元格（2）')
  })

  it('正文文字能整份取出（段落换行、单元格制表符、不含被删内容）', () => {
    const text = documentText(document)
    expect(text).toContain('合同标题')
    expect(text).toContain('第二行')
    expect(text).toContain('细则')
    expect(text).toContain('合计\t200 元')
    expect(text).not.toContain('旧条款')
    // 红字已经连颜色一起进了模型（见上方行内断言），文字更不会丢
    expect(text).toContain('红字')
    expect(summarizeDocument(document)).toMatchObject({ headings: 1, lists: 2, listItems: 3, tables: 1, tableRows: 4, breaks: 1 })
  })

  it('字号写进模型；只带 hint 的 rFonts 与正文默认字号不算降级', () => {
    const xml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:rPr><w:rFonts w:hint="eastAsia"/><w:sz w:val="22"/></w:rPr><w:t>正文十一磅</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="宋体"/><w:sz w:val="44"/></w:rPr><w:t>大标题</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:sz w:val="5000"/></w:rPr><w:t>超大字号</w:t></w:r></w:p>
</w:body></w:document>`
    const imported = importDocxXml({ document: xml } as DocxParts)
    const [body, title, huge] = imported.document.blocks as Extract<DocBlockNode, { type: 'paragraph' }>[]
    // 默认字号 11pt 不写标记（与 align 的 left 同理），正文不会因为 WPS 给每个 run 都写 sz 而满屏标记
    expect(body?.runs[0]).toEqual({ type: 'text', text: '正文十一磅' })
    // 22pt 的标题：字号跟字体名称分开记，字号无损、字体名降级
    expect(title?.runs[0]).toMatchObject({ text: '大标题', marks: [{ type: 'size', value: 22 }] })
    // 2500pt 超出模型范围：不写标记，按正文大小保留并在报告里记一笔
    expect(huge?.runs[0]).toEqual({ type: 'text', text: '超大字号' })
    const find = (feature: string, fidelity?: string) =>
      imported.report.entries.find((entry) => entry.feature === feature && (!fidelity || entry.fidelity === fidelity))
    expect(find('字号', 'preserved')).toMatchObject({ count: 1 })
    expect(find('字号', 'degraded')).toMatchObject({ count: 1 })
    expect(find('字号与字体名称')).toBeUndefined()
    expect(find('字体名称')).toMatchObject({ fidelity: 'degraded', count: 1 })
  })

  it('styles.xml 的 docDefaults 字号被正文继承，标题不继承；默认字体名写进报告', () => {
    const xml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>正文靠 docDefaults 定字号</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>一级标题</w:t></w:r></w:p>
</w:body></w:document>`
    // 12pt（小四）+ 宋体：Word 里正文靠 docDefaults 继承，run 上不写 w:sz
    const styles = `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults>
<w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="宋体"/><w:sz w:val="24"/></w:rPr></w:rPrDefault>
<w:pPrDefault/></w:docDefaults></w:styles>`
    const imported = importDocxXml({ document: xml, styles } as DocxParts)
    const [paragraph, heading] = imported.document.blocks as [
      Extract<DocBlockNode, { type: 'paragraph' }>,
      Extract<DocBlockNode, { type: 'heading' }>,
    ]
    expect(paragraph.runs[0]).toEqual({ type: 'text', text: '正文靠 docDefaults 定字号', marks: [{ type: 'size', value: 12 }] })
    // 标题字号由渲染层按层级决定，不能被 docDefaults 压成正文字号
    expect(heading.runs[0]).toEqual({ type: 'text', text: '一级标题' })
    const fontEntry = imported.report.entries.find((entry) => entry.feature === '字体名称')
    expect(fontEntry).toMatchObject({ fidelity: 'degraded', count: 1 })
    expect(fontEntry?.detail).toContain('宋体')
  })
})

describe('模型 → HTML 渲染视图', () => {
  const doc: DocDocument = {
    version: DOC_MODEL_VERSION,
    title: '视图测试 <b>',
    provenance: { format: 'model' },
    blocks: [
      { type: 'heading', level: 2, runs: [{ type: 'text', text: '章节 <1>' }] },
      {
        type: 'paragraph',
        runs: [
          { type: 'text', text: '<script>alert(1)</script>' },
          { type: 'text', text: ' 危险链接', marks: [{ type: 'link', href: 'javascript:alert(1)' }] },
          { type: 'text', text: ' 安全链接', marks: [{ type: 'link', href: 'https://ok.example/a?b=1&c=2' }] },
          { type: 'text', text: ' 强调', marks: [{ type: 'bold' }, { type: 'italic' }, { type: 'underline' }, { type: 'strike' }] },
          { type: 'text', text: ' const x = 1', marks: [{ type: 'code' }] },
          { type: 'text', text: ' 大字', marks: [{ type: 'size', value: 22 }] },
          { type: 'break' },
          { type: 'text', text: '下一行' },
        ],
      },
      {
        type: 'list',
        ordered: true,
        start: 3,
        items: [
          {
            blocks: [
              { type: 'paragraph', runs: [{ type: 'text', text: '第三项' }] },
              { type: 'list', ordered: false, items: [{ blocks: [{ type: 'paragraph', runs: [{ type: 'text', text: '子项' }] }] }] },
            ],
          },
          { blocks: [{ type: 'paragraph', runs: [{ type: 'text', text: '第四项' }] }] },
        ],
      },
      {
        type: 'table',
        rows: [
          { header: true, cells: [{ runs: [{ type: 'text', text: '列 A' }] }, { runs: [{ type: 'text', text: '列 B' }] }] },
          { cells: [{ runs: [{ type: 'text', text: '1' }] }, { runs: [] }] },
        ],
      },
    ],
  }

  it('文字一律转义，脚本与危险链接只当普通文字', () => {
    const html = renderDocumentHtml(doc)
    expect(html).not.toContain('<script')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('<h2>章节 &lt;1&gt;</h2>')
    expect(html).not.toContain('javascript:')
    expect(html).toContain(' 危险链接')
    expect(html).toContain('<a href="https://ok.example/a?b=1&amp;c=2" rel="noopener noreferrer" target="_blank"> 安全链接</a>')
    expect(html).toContain('<strong><em><u><s> 强调</s></u></em></strong>')
    expect(html).toContain('<code> const x = 1</code>')
    expect(html).toContain('<span style="font-size:22pt"> 大字</span>')
    expect(html).toContain('<br>下一行')
  })

  it('列表、嵌套列表、表格表头与单元格各就其位', () => {
    const html = renderDocumentHtml(doc)
    expect(html).toContain('<ol start="3"><li><p>第三项</p>\n<ul><li>子项</li></ul></li><li>第四项</li></ol>')
    expect(html).toContain('<table><thead><tr><th>列 A</th><th>列 B</th></tr></thead><tbody><tr><td>1</td><td></td></tr></tbody></table>')
  })

  it('safeHref 只放行 http(s)、mailto 与页内锚点', () => {
    expect(safeHref('https://a.example/x')).toBe('https://a.example/x')
    expect(safeHref('mailto:a@b.example')).toBe('mailto:a@b.example')
    expect(safeHref('#sec-1')).toBe('#sec-1')
    expect(safeHref('javascript:alert(1)')).toBeUndefined()
    expect(safeHref('data:text/html,<b>')).toBeUndefined()
    expect(safeHref('file:///etc/passwd')).toBeUndefined()
    expect(safeHref('rel/path.md')).toBeUndefined()
    expect(safeHref('https://a.example/x y')).toBeUndefined()
  })

  it('整页视图带固定版式、没有脚本，标题也转义', () => {
    const page = renderDocumentPage(doc, { theme: { fg: '#111', bg: 'rgb(250, 250, 250)' } })
    expect(page.startsWith('<!doctype html>')).toBe(true)
    expect(page).toContain('<title>视图测试 &lt;b&gt;</title>')
    expect(page).not.toContain('<script')
    expect(page).toContain('color: #111;')
    expect(page).toContain('background: rgb(250, 250, 250);')
  })
})

describe('模型 → DOCX 导出', () => {
  it('导出部件里有真正的 Word 结构：标题样式、下划线、超链接、表格表头、自动编号与合并单元格', () => {
    const { document } = importFixture()
    const { parts, report } = exportDocumentDocx(document, {
      title: '合同',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    })
    const part = (name: string) => parts.find((entry) => entry.name === name)?.xml ?? ''
    const body = part('word/document.xml')
    expect(body).toContain('<w:pStyle w:val="Heading1"/>')
    expect(body).toContain('<w:u w:val="single"/>')
    expect(body).toContain('<w:hyperlink r:id="rIdLink1">')
    expect(body).toContain('<w:tbl>')
    expect(body).toContain('<w:tblHeader/>')
    expect(body).toContain('合同标题')
    // run 上不写死字号（否则会把 Heading 样式自己的字号盖掉）；只有模型里显式带了字号的 run
    // （样例里的红字，14pt）才写 `w:sz`，其余由 styles.xml 的 docDefaults 决定。
    expect(body.match(/<w:sz /g)).toHaveLength(1)
    expect(body).toContain('<w:sz w:val="28"/><w:szCs w:val="28"/>')
    expect(body).toContain('<w:jc w:val="both"/>')
    expect(body).toContain('<w:color w:val="FF0000"/>')
    // 列表是 Word 自动编号（numbering.xml），不是「1.」文字前缀
    expect(body).toContain('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>')
    expect(body).not.toContain('1. 第一条')
    expect(part('word/numbering.xml')).toContain('<w:numFmt w:val="decimal"/>')
    expect(part('word/numbering.xml')).toContain('<w:numFmt w:val="bullet"/>')
    // 合并单元格是真合并
    expect(body).toContain('<w:gridSpan w:val="2"/>')
    expect(body).toContain('<w:vMerge w:val="restart"/>')
    expect(part('word/_rels/document.xml.rels')).toContain('Target="https://example.com/doc?a=1&amp;b=2"')
    expect(part('docProps/core.xml')).toContain('<dc:title>合同</dc:title>')
    expect(body).not.toContain('javascript:')
    // 导出报告：对齐、颜色、合并单元格、自动编号都是无损项
    expect(report.entries.find((entry) => entry.feature === '标题（Word 内置 Heading 样式，出现在导航窗格）')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(report.entries.find((entry) => entry.feature === '下划线')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(report.entries.find((entry) => entry.feature === '段落对齐')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(report.entries.find((entry) => entry.feature === '文字颜色')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(report.entries.find((entry) => entry.feature === '字号（直接格式，写进 w:sz）')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(report.entries.find((entry) => entry.feature === '合并单元格')).toMatchObject({ fidelity: 'preserved', count: 2 })
    expect(report.entries.find((entry) => entry.feature === '列表编号（Word 自动编号：编号样式与起始值可续号）')).toMatchObject({ fidelity: 'preserved', count: 2 })
    expect(report.entries.find((entry) => entry.feature === '列表编号形式')).toBeUndefined()
    expect(reportTotals(report).dropped).toBe(0)
    expect(renderReport(report)).toContain('导出报告：文档模型 → Word（.docx）')
  })

  it('空表格不导出、并在报告里记一笔；超链接按安全白名单过滤', () => {
    const doc: DocDocument = {
      version: DOC_MODEL_VERSION,
      provenance: { format: 'model' },
      blocks: [
        { type: 'table', rows: [] },
        {
          type: 'paragraph',
          runs: [
            { type: 'text', text: '外链', marks: [{ type: 'link', href: 'https://ok.example/' }] },
            { type: 'text', text: '内链', marks: [{ type: 'link', href: 'javascript:alert(1)' }] },
          ],
        },
      ],
    }
    const { parts, report } = exportDocumentDocx(doc)
    const body = parts.find((entry) => entry.name === 'word/document.xml')?.xml ?? ''
    expect(body).not.toContain('<w:tbl>')
    expect(body).toContain('<w:hyperlink r:id="rIdLink1">')
    expect(body).not.toContain('javascript:')
    expect(report.entries.find((entry) => entry.feature === '空表格')).toMatchObject({ fidelity: 'dropped', count: 1 })
  })
})

describe('真实 zip 往返：模型 → .docx → 模型', () => {
  let dir = ''
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pilot-doc-model-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('标题、段落、粗斜上下标颜色高亮、超链接、合并表格、自动编号列表都能来回走通', async () => {
    const source: DocDocument = {
      version: DOC_MODEL_VERSION,
      title: '往返样例',
      provenance: { format: 'model' },
      blocks: [
        { type: 'heading', level: 1, runs: [{ type: 'text', text: '总则' }] },
        {
          type: 'paragraph',
          align: 'center',
          runs: [
            { type: 'text', text: '加粗', marks: [{ type: 'bold' }] },
            { type: 'text', text: '斜体', marks: [{ type: 'italic' }] },
            { type: 'text', text: '下划线', marks: [{ type: 'underline' }] },
            { type: 'text', text: '删除', marks: [{ type: 'strike' }] },
            { type: 'text', text: '上标', marks: [{ type: 'sup' }] },
            { type: 'text', text: '下标', marks: [{ type: 'sub' }] },
            { type: 'text', text: '代码', marks: [{ type: 'code' }] },
            { type: 'text', text: '红字', marks: [{ type: 'color', value: '#FF0000' }] },
            { type: 'text', text: '高亮', marks: [{ type: 'highlight', value: 'yellow' }] },
            { type: 'text', text: '大字标题', marks: [{ type: 'bold' }, { type: 'size', value: 22 }] },
            { type: 'text', text: '官网', marks: [{ type: 'link', href: 'https://pilot.example/docs' }] },
          ],
        },
        {
          type: 'table',
          rows: [
            { header: true, cells: [{ runs: [{ type: 'text', text: '项目' }] }, { runs: [{ type: 'text', text: '金额' }] }] },
            {
              cells: [
                { runs: [{ type: 'text', text: '合计' }], rowSpan: 2 },
                { runs: [{ type: 'text', text: '100 元', marks: [{ type: 'bold' }] }] },
              ],
            },
            { cells: [{ runs: [{ type: 'text', text: '300 元' }] }] },
            { cells: [{ runs: [{ type: 'text', text: '跨两列' }], colSpan: 2 }] },
          ],
        },
        {
          type: 'list',
          ordered: true,
          start: 3,
          format: 'lowerRoman',
          items: [{ blocks: [{ type: 'paragraph', runs: [{ type: 'text', text: '第三项' }] }] }],
        },
        {
          type: 'list',
          ordered: false,
          items: [
            { blocks: [{ type: 'paragraph', runs: [{ type: 'text', text: '要点一' }] }] },
            { blocks: [{ type: 'paragraph', runs: [{ type: 'text', text: '要点二' }] }] },
          ],
        },
      ],
    }
    const outPath = join(dir, 'roundtrip.docx')
    const written = await writeDocumentDocx(source, outPath, { language: 'zh-CN' })
    expect(written.report.direction).toBe('export')
    const bytes = await readFile(outPath)
    expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK')

    const imported = await importDocxFile(outPath)
    expect(imported.document.version).toBe(DOC_MODEL_VERSION)
    expect(imported.document.title).toBe('roundtrip')
    expect(imported.document.provenance.anchor).toMatchObject({ format: 'docx', bytes: bytes.byteLength })
    expect(imported.document.provenance.anchor?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(imported.report.source).toEqual(imported.document.provenance.anchor)

    const blocks = imported.document.blocks
    expect(blocks[0]).toMatchObject({ type: 'heading', level: 1, runs: [{ type: 'text', text: '总则' }] })
    const paragraph = blocks[1] as Extract<DocBlockNode, { type: 'paragraph' }>
    expect(paragraph.align).toBe('center')
    const runs = paragraph.runs
    const marksOf = (text: string) => {
      const node = runs.find((entry) => entry.type === 'text' && entry.text === text)
      return node && node.type === 'text' ? (node.marks ?? []).map((mark) => mark.type) : []
    }
    expect(marksOf('加粗')).toEqual(['bold'])
    expect(marksOf('斜体')).toEqual(['italic'])
    expect(marksOf('下划线')).toEqual(['underline'])
    expect(marksOf('删除')).toEqual(['strike'])
    expect(marksOf('上标')).toEqual(['sup'])
    expect(marksOf('下标')).toEqual(['sub'])
    expect(marksOf('代码')).toEqual(['code'])
    expect(marksOf('红字')).toEqual(['color'])
    expect(marksOf('高亮')).toEqual(['highlight'])
    expect(marksOf('大字标题')).toEqual(['bold', 'size'])
    const big = runs.find((entry) => entry.type === 'text' && entry.text === '大字标题')
    expect(big?.type === 'text' ? big.marks : undefined).toEqual([{ type: 'bold' }, { type: 'size', value: 22 }])
    // 颜色、高亮的值也要原样回来
    const red = runs.find((entry) => entry.type === 'text' && entry.text === '红字')
    expect(red?.type === 'text' ? red.marks : undefined).toEqual([{ type: 'color', value: '#FF0000' }])
    const yellow = runs.find((entry) => entry.type === 'text' && entry.text === '高亮')
    expect(yellow?.type === 'text' ? yellow.marks : undefined).toEqual([{ type: 'highlight', value: 'yellow' }])
    const link = runs.find((entry) => entry.type === 'text' && entry.text === '官网')
    // 超链接外观放在 Hyperlink 字符样式里，所以读回的 marks 只有 link，不会多出一个下划线
    expect(link?.type === 'text' ? link.marks : undefined).toEqual([{ type: 'link', href: 'https://pilot.example/docs' }])

    const table = blocks[2] as Extract<DocBlockNode, { type: 'table' }>
    expect(table.rows[0]?.header).toBe(true)
    // 纵向合并：合计跨两行，下一行的续格不单独成格
    expect(table.rows[1]?.cells[0]).toMatchObject({ rowSpan: 2, runs: [{ type: 'text', text: '合计' }] })
    expect(table.rows[1]?.cells[1]?.runs).toEqual([{ type: 'text', text: '100 元', marks: [{ type: 'bold' }] }])
    expect(table.rows[2]?.cells.map((cell) => cell.runs)).toEqual([[{ type: 'text', text: '300 元' }]])
    // 横向合并：跨两列
    expect(table.rows[3]?.cells[0]).toMatchObject({ colSpan: 2, runs: [{ type: 'text', text: '跨两列' }] })

    // 列表是真列表：起始编号与编号样式都从 numbering.xml 读回
    const ordered = blocks[3] as Extract<DocBlockNode, { type: 'list' }>
    expect(ordered).toMatchObject({ type: 'list', ordered: true, start: 3, format: 'lowerRoman' })
    expect(ordered.items[0]?.blocks[0]).toMatchObject({ type: 'paragraph', runs: [{ type: 'text', text: '第三项' }] })
    const bullet = blocks[4] as Extract<DocBlockNode, { type: 'list' }>
    expect(bullet).toMatchObject({ type: 'list', ordered: false })
    expect(bullet.items.map((item) => item.blocks[0])).toMatchObject([
      { type: 'paragraph', runs: [{ type: 'text', text: '要点一' }] },
      { type: 'paragraph', runs: [{ type: 'text', text: '要点二' }] },
    ])

    // 只该丢的东西才丢：这份文档导回来没有降级条目（run 上的字号能原样回来，不再冒噪声）
    const degraded = imported.report.entries.filter((entry) => entry.fidelity !== 'preserved')
    expect(degraded.map((entry) => entry.feature)).toEqual(['表格边框与样式'])

    // 再导一次、再读一次，正文与结构摘要完全一致（往返不动点）
    const againPath = join(dir, 'roundtrip-2.docx')
    await writeDocumentDocx(imported.document, againPath, { language: 'zh-CN' })
    const again = await importDocxFile(againPath)
    expect(documentText(again.document)).toBe(documentText(imported.document))
    expect(summarizeDocument(again.document)).toEqual(summarizeDocument(imported.document))
  })

  it('段落版式、表格列宽与单元格底纹往返不丢，再导一次也不变', async () => {
    const source: DocDocument = {
      version: DOC_MODEL_VERSION,
      title: '版式往返',
      provenance: { format: 'model' },
      blocks: [
        {
          type: 'paragraph',
          format: { lineHeight: 1.5, spaceBefore: 12, spaceAfter: 6, firstLineIndent: 2 },
          runs: [{ type: 'text', text: '首行缩进两字的正文' }],
        },
        {
          type: 'paragraph',
          format: { firstLineIndent: -1.5, leftIndent: 2 },
          runs: [{ type: 'text', text: '悬挂缩进的正文' }],
        },
        {
          type: 'heading',
          level: 2,
          format: { leftIndent: 1, spaceBefore: 18, spaceAfter: 9 },
          runs: [{ type: 'text', text: '带左缩进的标题' }],
        },
        {
          type: 'table',
          widths: [20, 50, 30],
          rows: [
            {
              header: true,
              cells: [
                { runs: [{ type: 'text', text: '列一' }] },
                { runs: [{ type: 'text', text: '列二' }] },
                { runs: [{ type: 'text', text: '列三' }] },
              ],
            },
            {
              cells: [
                { runs: [{ type: 'text', text: '底纹格' }], shade: '#FFF2CC' },
                { runs: [{ type: 'text', text: '1,280' }], align: 'right' },
                { runs: [{ type: 'text', text: '普通格二' }] },
              ],
            },
          ],
        },
      ],
    }
    const outPath = join(dir, 'layout.docx')
    const written = await writeDocumentDocx(source, outPath, { language: 'zh-CN' })
    const exported = new Map(written.report.entries.map((entry) => [entry.feature, entry]))
    expect(exported.get('表格列宽')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(exported.get('单元格底纹')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(exported.get('单元格对齐')).toMatchObject({ fidelity: 'preserved', count: 1 })

    const imported = await importDocxFile(outPath)
    const blocks = imported.document.blocks
    expect(blocks[0]).toMatchObject({ type: 'paragraph', format: { lineHeight: 1.5, spaceBefore: 12, spaceAfter: 6, firstLineIndent: 2 } })
    expect(blocks[1]).toMatchObject({ type: 'paragraph', format: { firstLineIndent: -1.5, leftIndent: 2 } })
    expect(blocks[2]).toMatchObject({ type: 'heading', level: 2, format: { leftIndent: 1, spaceBefore: 18, spaceAfter: 9 } })
    const table = blocks[3] as Extract<DocBlockNode, { type: 'table' }>
    expect(table.widths).toEqual([20, 50, 30])
    expect(table.rows[0]?.cells.map((cell) => cell.shade)).toEqual([undefined, undefined, undefined])
    expect(table.rows[1]?.cells.map((cell) => cell.shade)).toEqual(['#FFF2CC', undefined, undefined])
    expect(table.rows[1]?.cells.map((cell) => cell.align)).toEqual([undefined, 'right', undefined])
    const html = renderDocumentHtml(imported.document)
    expect(html).toContain('<colgroup><col style="width:20%"><col style="width:50%"><col style="width:30%"></colgroup>')
    expect(html).toContain('background-color:#FFF2CC')
    expect(html).toContain('text-align:right')
    expect(imported.report.entries.find((entry) => entry.feature === '表格列宽')).toMatchObject({ fidelity: 'preserved' })
    expect(imported.report.entries.find((entry) => entry.feature === '单元格底纹')).toBeUndefined()

    const againPath = join(dir, 'layout-2.docx')
    await writeDocumentDocx(imported.document, againPath, { language: 'zh-CN' })
    const again = await importDocxFile(againPath)
    expect(again.document.blocks).toEqual(imported.document.blocks)
  })

  it('列表项里的对齐、嵌套列表都能回来，相邻两张表不冒出被丢弃的空段落', async () => {
    const source: DocDocument = {
      version: DOC_MODEL_VERSION,
      title: '嵌套结构',
      provenance: { format: 'model' },
      blocks: [
        {
          type: 'list',
          ordered: true,
          format: 'upperRoman',
          start: 4,
          items: [
            {
              blocks: [
                { type: 'paragraph', align: 'center', runs: [{ type: 'text', text: '外层一项' }] },
                {
                  type: 'list',
                  ordered: false,
                  items: [
                    {
                      blocks: [
                        { type: 'paragraph', align: 'right', runs: [{ type: 'text', text: '嵌套一项' }] },
                      ],
                    },
                  ],
                },
              ],
            },
            { blocks: [{ type: 'paragraph', runs: [{ type: 'text', text: '外层二项' }] }] },
          ],
        },
        { type: 'table', rows: [{ cells: [{ runs: [{ type: 'text', text: '第一张' }] }] }] },
        { type: 'table', rows: [{ cells: [{ runs: [{ type: 'text', text: '第二张' }] }] }] },
      ],
    }
    // 相邻表格之间必须留一个空段落，否则 Word 会把两张表并成一张
    const { parts } = exportDocumentDocx(source)
    const body = parts.find((entry) => entry.name === 'word/document.xml')?.xml ?? ''
    expect(body.match(/<w:tbl>/g)?.length).toBe(2)
    expect(body).toMatch(/<\/w:tbl><w:p><\/w:p><w:tbl>/)

    const outPath = join(dir, 'nested.docx')
    await writeDocumentDocx(source, outPath, { language: 'zh-CN' })
    const { document, report } = await importDocxFile(outPath)
    const list = document.blocks[0] as Extract<DocBlockNode, { type: 'list' }>
    expect(list).toMatchObject({ ordered: true, start: 4, format: 'upperRoman' })
    expect(list.items[0]?.blocks[0]).toMatchObject({
      type: 'paragraph', align: 'center', runs: [{ type: 'text', text: '外层一项' }],
    })
    expect(list.items[0]?.blocks[1]).toMatchObject({
      type: 'list', ordered: false,
      items: [{ blocks: [{ type: 'paragraph', align: 'right', runs: [{ type: 'text', text: '嵌套一项' }] }] }],
    })
    expect(document.blocks[1]?.type).toBe('table')
    expect(document.blocks[2]?.type).toBe('table')
    // 结构性垫片不是内容：紧跟着表格的空段落不该被报成「空段落 dropped」
    expect(report.entries.some((entry) => entry.feature === '空段落')).toBe(false)
  })

  it('行距、段前后、首行与左缩进在 DOCX 与 HTML 两侧都能原样回来', async () => {
    const format = { firstLineIndent: 2, leftIndent: 1.5, lineHeight: 1.5, spaceBefore: 6, spaceAfter: 12 }
    const source: DocDocument = {
      version: DOC_MODEL_VERSION,
      title: '段落版式',
      provenance: { format: 'model' },
      blocks: [
        { type: 'heading', level: 2, runs: [{ type: 'text', text: '版式标题' }], format: { spaceBefore: 18, spaceAfter: 6 } },
        { type: 'paragraph', runs: [{ type: 'text', text: '首行缩进两字、行距一点五倍' }], format },
        // 悬挂缩进：负的首行缩进在 Word 里是 `w:hanging`
        { type: 'paragraph', runs: [{ type: 'text', text: '悬挂缩进' }], format: { firstLineIndent: -1.5 } },
      ],
    }
    const { parts, report } = exportDocumentDocx(source)
    const body = parts.find((entry) => entry.name === 'word/document.xml')?.xml ?? ''
    expect(body).toContain('<w:spacing w:before="120" w:after="240" w:line="360" w:lineRule="auto"/>')
    expect(body).toContain('<w:ind w:leftChars="150" w:left="330" w:firstLineChars="200" w:firstLine="440"/>')
    expect(body).toContain('<w:ind w:hangingChars="150" w:hanging="330"/>')
    expect(report.entries.find((entry) => entry.feature === '缩进、行距与段间距')).toMatchObject({ fidelity: 'preserved', count: 3 })

    // HTML 视图：同一份版式也要看得见（缩进单位是字，用 em 写）
    const html = renderDocumentHtml(source)
    expect(html).toContain(
      '<p style="line-height:1.5;margin-top:6pt;margin-bottom:12pt;text-indent:2em;margin-left:1.5em">',
    )
    expect(html).toContain('<h2 style="margin-top:18pt;margin-bottom:6pt">')
    expect(html).toContain('<p style="text-indent:-1.5em">')

    const dir = await mkdtemp(join(tmpdir(), 'pilot-doc-format-'))
    try {
      const outPath = join(dir, 'format.docx')
      await writeDocumentDocx(source, outPath, { language: 'zh-CN' })
      const imported = await importDocxFile(outPath)
      expect(imported.document.blocks[0]).toMatchObject({ type: 'heading', format: { spaceBefore: 18, spaceAfter: 6 } })
      expect(imported.document.blocks[1]).toMatchObject({ type: 'paragraph', format })
      expect(imported.document.blocks[2]).toMatchObject({ type: 'paragraph', format: { firstLineIndent: -1.5 } })
      expect(imported.report.entries.find((entry) => entry.feature === '缩进、行距与段间距')).toMatchObject({
        fidelity: 'preserved',
        count: 3,
      })
      // 版式不进模型以外的报告，不应冒出「段落版式」或旧的「段落格式」降级项（这份文档没有表格）
      const degraded = imported.report.entries.filter((entry) => entry.fidelity !== 'preserved')
      expect(degraded.map((entry) => entry.feature)).toEqual([])

      // 再导一次、再读一次：版式不漂移（往返不动点）
      const againPath = join(dir, 'format-2.docx')
      await writeDocumentDocx(imported.document, againPath, { language: 'zh-CN' })
      const again = await importDocxFile(againPath)
      expect(again.document.blocks).toEqual(imported.document.blocks)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('导入后再导出，模型内容不漂移；匿名模型标题缺省为「文档」', async () => {
    const { document } = importFixture()
    const first = exportDocumentDocx(document, { createdAt: new Date('2026-01-01T00:00:00Z') })
    const again = exportDocumentDocx(document, { createdAt: new Date('2026-01-01T00:00:00Z') })
    expect(again.parts).toEqual(first.parts)
    const core = first.parts.find((entry) => entry.name === 'docProps/core.xml')?.xml ?? ''
    expect(core).toContain('<dc:title>合同</dc:title>')
    const unnamed = exportDocumentDocx({ version: DOC_MODEL_VERSION, provenance: { format: 'model' }, blocks: [] })
    expect(unnamed.parts.find((entry) => entry.name === 'docProps/core.xml')?.xml).toContain('<dc:title>文档</dc:title>')
  })

  it('zip 里缺 word/document.xml 时给出明确错误，不抛底层异常', async () => {
    const zip = new JSZip()
    zip.file('hello.txt', 'not a docx')
    const data = await zip.generateAsync({ type: 'nodebuffer' })
    await expect(importDocxFile(join(dir, 'x.docx'))).rejects.toThrow('ENOENT')
    const { importDocxBytes } = await import('../src/main/document-model')
    await expect(importDocxBytes(new Uint8Array(data))).rejects.toThrow('不是有效的 .docx：包里没有 word/document.xml')
  })
})
