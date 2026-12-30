import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { exportDocumentPptx, type ExportedPptx } from '../src/shared/doc-export-pptx'
import { importPptxBytes } from '../src/shared/doc-import-pptx'
import {
  DOC_MODEL_VERSION,
  type DocBlockNode,
  type DocDocument,
  type DocInline,
  type DocSlideNode,
  type DocTableNode,
} from '../src/shared/doc-model'

/** 把导出器的部件压成 .pptx 字节（二进制部件带 base64）。 */
async function packExported(exported: ExportedPptx): Promise<Uint8Array> {
  const zip = new JSZip()
  for (const part of exported.parts) {
    if (part.base64 !== undefined) zip.file(part.name, part.base64, { base64: true })
    else zip.file(part.name, part.xml ?? '')
  }
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'

function para(text: string, pPr = ''): string {
  return `<a:p>${pPr}<a:r><a:rPr lang="zh-CN"/><a:t>${text}</a:t></a:r></a:p>`
}

function textShape(id: number, ph: string, paragraphs: string): string {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="形状 ${id}"/><p:cNvSpPr/>` +
    `<p:nvPr><p:ph ${ph}/></p:nvPr></p:nvSpPr>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`
  )
}

function cell(text: string, attrs = ''): string {
  return `<a:tc${attrs}><a:txBody><a:bodyPr/><a:lstStyle/>${para(text)}</a:txBody></a:tc>`
}

function tableFrame(): string {
  return (
    '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="7" name="表格"/></p:nvGraphicFramePr>' +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>' +
    '<a:tblPr firstRow="1"/>' +
    `<a:tr h="370840">${cell('指标')}${cell('数值')}</a:tr>` +
    `<a:tr h="370840">${cell('营收')}${cell('120')}</a:tr>` +
    '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>'
  )
}

async function pack(files: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip()
  for (const [name, xml] of Object.entries(files)) zip.file(name, xml)
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

/** 手工拼的最小演示文稿：两页，第一页有标题、项目符号、正文段落、表格与一张图，第二页带备注。 */
async function sampleDeck(theme?: string): Promise<Uint8Array> {
  const slide1 =
    `<p:sld ${NS}><p:cSld><p:spTree>` +
    // 标题占位符：粗体 + 28pt + 显式字体名
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="标题"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>` +
    '<p:txBody><a:bodyPr/><a:lstStyle/>' +
    '<a:p><a:r><a:rPr lang="zh-CN" b="1" sz="2800"><a:latin typeface="微软雅黑"/></a:rPr><a:t>年度计划</a:t></a:r></a:p>' +
    '</p:txBody></p:sp>' +
    textShape(
      3,
      'idx="1"',
      para('第一点', '<a:pPr><a:buChar char="•"/></a:pPr>') +
        para('第二点', '<a:pPr><a:buChar char="•"/></a:pPr>') +
        para('普通一段'),
    ) +
    tableFrame() +
    '<p:pic><p:nvPicPr><p:cNvPr id="9" name="图片"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr></p:pic>' +
    '</p:spTree></p:cSld></p:sld>'
  const slide2 =
    `<p:sld ${NS}><p:cSld><p:spTree>` +
    textShape(4, 'type="title"', para('第二页')) +
    '</p:spTree></p:cSld></p:sld>'
  const notes =
    `<p:notes ${NS}><p:cSld><p:spTree>` +
    textShape(2, 'type="body"', para('讲的时候先说结论')) +
    '</p:spTree></p:cSld></p:notes>'
  return pack({
    'ppt/presentation.xml':
      `<p:presentation ${NS}><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst>` +
      '<p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/>' +
      '</p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels':
      `<Relationships xmlns="${PKG}">` +
      `<Relationship Id="rId2" Type="${REL}/slide" Target="slides/slide1.xml"/>` +
      `<Relationship Id="rId3" Type="${REL}/slide" Target="slides/slide2.xml"/>` +
      '</Relationships>',
    'ppt/slides/slide1.xml': slide1,
    'ppt/slides/slide2.xml': slide2,
    'ppt/slides/_rels/slide2.xml.rels':
      `<Relationships xmlns="${PKG}">` +
      `<Relationship Id="rId1" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide1.xml"/>` +
      '</Relationships>',
    'ppt/notesSlides/notesSlide1.xml': notes,
    ...(theme ? { 'ppt/theme/theme1.xml': theme } : {}),
  })
}

function textOf(inline: readonly DocInline[] | undefined): string {
  return (inline ?? []).map((node) => (node.type === 'text' ? node.text : '')).join('')
}

function slidesOf(blocks: readonly DocBlockNode[]): DocSlideNode[] {
  return blocks.filter((block): block is DocSlideNode => block.type === 'slide')
}

function tableOf(blocks: readonly DocBlockNode[]): DocTableNode | undefined {
  return blocks.find((block): block is DocTableNode => block.type === 'table')
}

function entryOf(
  report: { entries: Array<{ feature: string; fidelity: string; count: number }> },
  feature: string,
): { feature: string; fidelity: string; count: number } | undefined {
  return report.entries.find((entry) => entry.feature === feature)
}

describe('PPTX → 文档模型', () => {
  it('每页一个 slide 块：标题进 title，粗体进行内标记，项目符号合成列表，表格进真表格，备注进 notes', async () => {
    const imported = await importPptxBytes(await sampleDeck(), { path: '汇报.pptx', title: '汇报' })
    const slides = slidesOf(imported.document.blocks)
    expect(slides).toHaveLength(2)
    expect(imported.document.provenance?.format).toBe('pptx')
    // 画布尺寸进模型（EMU → 磅）：960 × 540 磅即 16:9 宽屏
    expect(imported.document.slideSize).toEqual({ width: 960, height: 540 })

    const [first, second] = slides
    expect(textOf(first!.title)).toBe('年度计划')
    // 标题里的粗体来自 `<a:rPr b="1"/>`、字号来自 `sz="2800"`，不是照抄一段纯文字
    const titleMarks = first!.title?.[0]?.type === 'text' ? first!.title[0].marks : undefined
    expect(titleMarks).toEqual(
      expect.arrayContaining([{ type: 'bold' }, { type: 'size', value: 28 }, { type: 'font', value: '微软雅黑' }]),
    )

    const list = first!.blocks.find((block) => block.type === 'list')
    expect(list && list.type === 'list' ? list.items.length : 0).toBe(2)
    const paragraph = first!.blocks.find((block) => block.type === 'paragraph')
    expect(paragraph && paragraph.type === 'paragraph' ? textOf(paragraph.runs) : '').toBe('普通一段')

    const table = tableOf(first!.blocks)
    expect(table?.rows).toHaveLength(2)
    expect(table?.rows[0]?.header).toBe(true)
    expect(textOf(table?.rows[0]?.cells[0]?.runs)).toBe('指标')
    expect(textOf(table?.rows[1]?.cells[1]?.runs)).toBe('120')

    expect(textOf(second!.title)).toBe('第二页')
    expect(second!.notes).toEqual(['讲的时候先说结论'])
    expect(first!.notes).toBeUndefined()
  })

  it('转换报告写明无损项与降级/丢弃项', async () => {
    const imported = await importPptxBytes(await sampleDeck())
    expect(entryOf(imported.report, '演讲稿备注') ?? entryOf(imported.report, '演讲者备注')).toMatchObject({
      fidelity: 'preserved',
      count: 1,
    })
    expect(entryOf(imported.report, '表格')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(entryOf(imported.report, '图片')).toMatchObject({ fidelity: 'dropped', count: 1 })
    expect(entryOf(imported.report, '母版与主题样式')).toMatchObject({ fidelity: 'degraded', detail: expect.any(String) })
    expect(entryOf(imported.report, '画布尺寸')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(imported.report.direction).toBe('import')
  })

  it('不是演示文稿时报错说清缺了哪个部件', async () => {
    const noPresentation = await pack({ 'docProps/app.xml': '<Properties/>' })
    await expect(importPptxBytes(noPresentation)).rejects.toThrow(/ppt\/presentation\.xml/)

    const emptyDeck = await pack({
      'ppt/presentation.xml': `<p:presentation ${NS}><p:sldIdLst/></p:presentation>`,
    })
    await expect(importPptxBytes(emptyDeck)).rejects.toThrow(/没有任何幻灯片/)
  })
})

/** 单页演示文稿的部件，可按需换画布尺寸、正文段落与额外的产物。 */
function miniDeck(options: { sldSz?: string; body?: string; extra?: Record<string, string> } = {}): Promise<Uint8Array> {
  const sldSz = options.sldSz ? `<p:sldSz ${options.sldSz}/>` : ''
  const body =
    options.body ??
    textShape(3, 'idx="1"', para('一级', '<a:pPr><a:buChar char="•"/></a:pPr>') + para('子项', '<a:pPr lvl="1"><a:buChar char="–"/></a:pPr>') + para('又一级', '<a:pPr><a:buChar char="•"/></a:pPr>'))
  return pack({
    'ppt/presentation.xml':
      `<p:presentation ${NS}>${sldSz}<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels':
      `<Relationships xmlns="${PKG}">` +
      `<Relationship Id="rId2" Type="${REL}/slide" Target="slides/slide1.xml"/>` +
      '</Relationships>',
    'ppt/slides/slide1.xml': `<p:sld ${NS}><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`,
    ...(options.extra ?? {}),
  })
}

describe('PPTX 多级要点、母版样式与画布尺寸', () => {
  it('lvl 大于本层级的段落嵌成上一项的子列表，不再展平', async () => {
    const imported = await importPptxBytes(await miniDeck())
    const slide = slidesOf(imported.document.blocks)[0]!
    const list = slide.blocks.find((block) => block.type === 'list')
    expect(list && list.type === 'list' ? list.items.length : 0).toBe(2)
    const firstItem = list && list.type === 'list' ? list.items[0] : undefined
    const nested = firstItem?.blocks.find((block) => block.type === 'list')
    expect(nested && nested.type === 'list' ? nested.items.length : 0).toBe(1)
    expect(nested && nested.type === 'list' ? textOf((nested.items[0]?.blocks[0] as { runs: DocInline[] }).runs) : '').toBe('子项')
    expect(entryOf(imported.report, '列表层级')).toMatchObject({ fidelity: 'preserved', count: 1 })
  })

  it('子列表导出回 PPTX 仍带 lvl 与项目符号，再导入不变', async () => {
    const imported = await importPptxBytes(await miniDeck())
    const exported = exportDocumentPptx(imported.document, { language: 'zh-CN' })
    const slideXml = exported.parts.find((part) => part.name === 'ppt/slides/slide1.xml')!.xml ?? ''
    expect(slideXml).toContain('lvl="1"')
    const again = await importPptxBytes(await packExported(exported))
    const slide = slidesOf(again.document.blocks)[0]!
    const list = slide.blocks.find((block) => block.type === 'list')
    const firstItem = list && list.type === 'list' ? list.items[0] : undefined
    expect(firstItem?.blocks.some((block) => block.type === 'list')).toBe(true)
  })

  it('占位符段落自己不写项目符号时按母版 bodyStyle 继承，普通文本框不继承', async () => {
    const master =
      `<p:sldMaster ${NS}><p:txStyles>` +
      '<p:titleStyle><a:lvl1pPr algn="ctr"/></p:titleStyle>' +
      '<p:bodyStyle><a:lvl1pPr marL="342900"><a:buChar char="•"/></a:lvl1pPr>' +
      '<a:lvl2pPr marL="742950"><a:buChar char="–"/></a:lvl2pPr></p:bodyStyle>' +
      '<p:otherStyle><a:lvl1pPr/></p:otherStyle></p:txStyles></p:sldMaster>'
    const body =
      textShape(2, 'type="title"', para('标题')) +
      textShape(3, 'idx="1"', para('第一点') + para('第二点') + para('不是列表', '<a:pPr><a:buNone/></a:pPr>')) +
      '<p:sp><p:nvSpPr><p:cNvPr id="4" name="文本框 4"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
      '<p:txBody><a:bodyPr/><a:lstStyle/>' +
      para('文本框里的一段') +
      '</p:txBody></p:sp>'
    const imported = await importPptxBytes(
      await miniDeck({ body, extra: { 'ppt/slideMasters/slideMaster1.xml': master } }),
    )
    const slide = slidesOf(imported.document.blocks)[0]!
    expect(textOf(slide.title)).toBe('标题')
    const lists = slide.blocks.filter((block) => block.type === 'list')
    // 只有占位符里继承到项目符号的两段合成列表；文本框那一段是普通段落
    expect(lists).toHaveLength(1)
    expect(lists[0] && lists[0].type === 'list' ? lists[0].items.length : 0).toBe(2)
    const paragraphs = slide.blocks.filter((block) => block.type === 'paragraph')
    expect(paragraphs.map((block) => (block.type === 'paragraph' ? textOf(block.runs) : ''))).toEqual([
      '不是列表',
      '文本框里的一段',
    ])
  })

  it('非 16:9 的画布尺寸导入后导出沿用，版式坐标按比例缩放', async () => {
    const imported = await importPptxBytes(await miniDeck({ sldSz: 'cx="9144000" cy="6858000"' }))
    expect(imported.document.slideSize).toEqual({ width: 720, height: 540 })
    const exported = exportDocumentPptx(imported.document, { language: 'zh-CN' })
    const presentation = exported.parts.find((part) => part.name === 'ppt/presentation.xml')!.xml ?? ''
    expect(presentation).toContain('<p:sldSz cx="9144000" cy="6858000"/>')
    expect(entryOf(exported.report, '画布尺寸')).toMatchObject({ fidelity: 'preserved', count: 1 })
    const slideXml = exported.parts.find((part) => part.name === 'ppt/slides/slide1.xml')!.xml ?? ''
    const widths = [...slideXml.matchAll(/<a:ext cx="(\d+)" cy="(\d+)"\/>/g)].map((matched) => Number(matched[1]))
    expect(widths.length).toBeGreaterThan(0)
    // 4:3 画布（宽是基准的 0.75 倍）：任何形状都不超出画布宽
    for (const cx of widths) expect(cx).toBeLessThanOrEqual(9144000)
    const offsets = [...slideXml.matchAll(/<a:off x="(-?\d+)"/g)].map((matched) => Number(matched[1]))
    for (const x of offsets) expect(x).toBeLessThan(9144000)
    const again = await importPptxBytes(await packExported(exported))
    expect(again.document.slideSize).toEqual({ width: 720, height: 540 })
  })

  it('没有 sldSz 的演示文稿不写画布尺寸，导出按 16:9 并在报告里写明', async () => {
    const imported = await importPptxBytes(await miniDeck())
    expect(imported.document.slideSize).toBeUndefined()
    expect(entryOf(imported.report, '画布尺寸')).toMatchObject({ fidelity: 'degraded', count: 1 })
    const exported = exportDocumentPptx(imported.document, { language: 'zh-CN' })
    const presentation = exported.parts.find((part) => part.name === 'ppt/presentation.xml')!.xml
    expect(presentation).toContain('<p:sldSz cx="12192000" cy="6858000"/>')
    expect(entryOf(exported.report, '画布尺寸')).toMatchObject({ fidelity: 'degraded', count: 1 })
  })
})

describe('模型 → PPTX 往返', () => {
  it('导出再导入回来，标题、列表、表格、备注都还在', async () => {
    const imported = await importPptxBytes(await sampleDeck(), { path: '汇报.pptx' })
    const exported = exportDocumentPptx(imported.document, { language: 'zh-CN' })
    expect(exported.parts.some((part) => part.name === 'ppt/presentation.xml')).toBe(true)
    expect(exported.parts.some((part) => part.name === 'ppt/slides/slide1.xml')).toBe(true)
    expect(exported.report.direction).toBe('export')

    const packed = await packExported(exported)
    expect(packed[0]).toBe(0x50)
    const again = await importPptxBytes(packed)
    const slides = slidesOf(again.document.blocks)
    expect(slides).toHaveLength(2)
    expect(textOf(slides[0]!.title)).toBe('年度计划')
    expect(slides[0]!.blocks.find((block) => block.type === 'list')).toBeDefined()
    expect(tableOf(slides[0]!.blocks)?.rows).toHaveLength(2)
    expect(textOf(tableOf(slides[0]!.blocks)?.rows[1]?.cells[0]?.runs)).toBe('营收')
    expect(slides[1]!.notes).toEqual(['讲的时候先说结论'])
    // 画布尺寸来回都在
    expect(again.document.slideSize).toEqual({ width: 960, height: 540 })
    const presentation = exported.parts.find((part) => part.name === 'ppt/presentation.xml')!.xml ?? ''
    expect(presentation).toContain('<p:sldSz cx="12192000" cy="6858000"/>')
    // 字体名写进 `<a:latin>`/`<a:ea>`，再导入回来还在标题的标记里
    const slideXml = exported.parts.find((part) => part.name === 'ppt/slides/slide1.xml')!.xml ?? ''
    expect(slideXml).toContain('<a:latin typeface="微软雅黑"/>')
    const againTitle = slides[0]!.title?.[0]?.type === 'text' ? slides[0]!.title[0].marks : undefined
    expect(againTitle).toEqual(expect.arrayContaining([{ type: 'font', value: '微软雅黑' }]))
  })

  it('主题里的标题 / 正文字体进模型，导出时写回 fontScheme', async () => {
    // 标题与正文自己没写字体时，真 PowerPoint 读到的字体名来自主题：跟着模型走才不会变
    const theme =
      '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office"><a:themeElements>' +
      '<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Georgia"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>' +
      '<a:minorFont><a:latin typeface="Verdana"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
      '<a:fmtScheme name="Office"/></a:themeElements></a:theme>'
    const imported = await importPptxBytes(await sampleDeck(theme))
    expect(imported.document.themeFonts).toEqual({ major: 'Georgia', minor: 'Verdana' })
    expect(entryOf(imported.report, '主题字体')).toMatchObject({ fidelity: 'preserved', count: 1 })

    const exported = exportDocumentPptx(imported.document, { language: 'zh-CN' })
    const outTheme = exported.parts.find((part) => part.name === 'ppt/theme/theme1.xml')!.xml
    expect(outTheme).toContain('<a:majorFont><a:latin typeface="Georgia"/>')
    expect(outTheme).toContain('<a:minorFont><a:latin typeface="Verdana"/>')
    expect(entryOf(exported.report, '主题字体')).toMatchObject({ fidelity: 'preserved', count: 1 })

    // 没有主题的源稿不写这个字段，导出回到默认字体
    const plain = await importPptxBytes(await sampleDeck())
    expect(plain.document.themeFonts).toBeUndefined()
    const plainOut = exportDocumentPptx(plain.document, { language: 'zh-CN' })
    expect(plainOut.parts.find((part) => part.name === 'ppt/theme/theme1.xml')!.xml).toContain(
      '<a:majorFont><a:latin typeface="Calibri Light"/>',
    )
  })

  it('没有 slide 块的文档按一级标题切页', () => {
    const exported = exportDocumentPptx({
      version: 1,
      title: '标题切页',
      provenance: { format: 'model' },
      blocks: [
        { id: 'h1', type: 'heading', level: 1, runs: [{ type: 'text', text: '第一页' }] },
        { id: 'p1', type: 'paragraph', runs: [{ type: 'text', text: '正文' }] },
        { id: 'h2', type: 'heading', level: 1, runs: [{ type: 'text', text: '第二页' }] },
      ],
    })
    const slideParts = exported.parts.filter((part) => /^ppt\/slides\/slide\d+\.xml$/.test(part.name))
    expect(slideParts).toHaveLength(2)
    expect(slideParts[0]!.xml).toContain('第一页')
    expect(slideParts[0]!.xml).toContain('正文')
    expect(slideParts[1]!.xml).toContain('第二页')
  })

  it('行内图片写成 ppt/media 部件 + p:pic 形状，同一张图只存一份，画布缩放不变形', async () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const src = `data:image/png;base64,${png}`
    const doc: DocDocument = {
      version: DOC_MODEL_VERSION,
      title: '带图的幻灯片',
      provenance: { format: 'model' },
      blocks: [
        {
          id: 's1',
          type: 'slide',
          title: [{ type: 'text', text: '趋势' }],
          blocks: [
            {
              id: 'p1',
              type: 'paragraph',
              runs: [
                { type: 'text', text: '见下图：' },
                { type: 'image', src, alt: '趋势示意', width: 120, height: 80 },
                { type: 'text', text: '图 1' },
              ],
            },
            {
              id: 'p2',
              type: 'paragraph',
              runs: [{ type: 'image', src, width: 60, height: 40 }],
            },
          ],
        },
      ],
    }
    const exported = exportDocumentPptx(doc, { language: 'zh-CN' })
    const slideXml = exported.parts.find((part) => part.name === 'ppt/slides/slide1.xml')!.xml ?? ''
    // 图片形状：独立 p:pic，blip 指向关系表里的 rId
    expect(slideXml.match(/<p:pic>/g)).toHaveLength(2)
    expect(slideXml).toContain('<a:blip r:embed="rId3"/>')
    expect(slideXml).toContain('descr="趋势示意"')
    // 120 × 80 像素 → 1143000 × 762000 EMU
    expect(slideXml).toContain('<a:ext cx="1143000" cy="762000"/>')
    // 文字仍在文本框里，排在图片之前
    expect(slideXml).toContain('<a:t xml:space="preserve">见下图：</a:t>')
    expect(slideXml).toContain('<a:t xml:space="preserve">图 1</a:t>')
    // 同一个包只存一份图片部件，但关系表可以指同一个部件
    const mediaParts = exported.parts.filter((part) => part.name.startsWith('ppt/media/'))
    expect(mediaParts).toHaveLength(1)
    expect(mediaParts[0]?.base64).toBe(png)
    const rels = exported.parts.find((part) => part.name === 'ppt/slides/_rels/slide1.xml.rels')!.xml ?? ''
    expect(rels).toContain('Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"')
    expect(rels).toContain('Target="../media/image1.png"')
    expect(exported.parts.find((part) => part.name === '[Content_Types].xml')!.xml).toContain(
      '<Default Extension="png" ContentType="image/png"/>',
    )
    expect(entryOf(exported.report, '行内图片（落成独立图片形状）')).toMatchObject({ fidelity: 'degraded', count: 2 })

    // 压成真包后能再导入（图片本身不进入模型，但包是完整的、不报损坏）
    const again = await importPptxBytes(await packExported(exported))
    const slide = slidesOf(again.document.blocks)[0]!
    // 图片前后的文字都在，阅读顺序不变（PPTX 没有行内图片，落成了独立的文本框与图片）
    const texts = slide.blocks
      .filter((block) => block.type === 'paragraph')
      .map((block) => (block.type === 'paragraph' ? textOf(block.runs) : ''))
    expect(texts.join('')).toBe('见下图：图 1')

    // 4:3 画布：图片按统一比例（0.75）缩放，不会被纵向拉伸
    const narrow = exportDocumentPptx({ ...doc, slideSize: { width: 720, height: 540 } }, { language: 'zh-CN' })
    const narrowXml = narrow.parts.find((part) => part.name === 'ppt/slides/slide1.xml')!.xml ?? ''
    expect(narrowXml).toContain('<a:ext cx="857250" cy="571500"/>')
  })

  it('超链接写进 a:hlinkClick 与幻灯片关系表，非外部地址只留文字并记降级', async () => {
    const doc: DocDocument = {
      version: DOC_MODEL_VERSION,
      title: '带链接的幻灯片',
      provenance: { format: 'model' },
      blocks: [
        {
          id: 's1',
          type: 'slide',
          blocks: [
            {
              id: 'p1',
              type: 'paragraph',
              runs: [
                { type: 'text', text: '详见' },
                { type: 'text', text: '官网', marks: [{ type: 'link', href: 'https://pilot.medpilot.cc' }] },
                { type: 'text', text: '（锚点）', marks: [{ type: 'link', href: '#section-2' }] },
              ],
            },
          ],
        },
      ],
    }
    const exported = exportDocumentPptx(doc, { language: 'zh-CN' })
    const slideXml = exported.parts.find((part) => part.name === 'ppt/slides/slide1.xml')!.xml ?? ''
    expect(slideXml).toContain('<a:hlinkClick r:id="rId3"/>')
    // 链接文字带主题超链接色与下划线（和 PowerPoint 自己插入的链接一致）
    expect(slideXml).toContain('<a:schemeClr val="hlink"/>')
    const rels = exported.parts.find((part) => part.name === 'ppt/slides/_rels/slide1.xml.rels')!.xml ?? ''
    expect(rels).toContain('Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"')
    expect(rels).toContain('Target="https://pilot.medpilot.cc" TargetMode="External"')
    expect(entryOf(exported.report, '超链接')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(entryOf(exported.report, '超链接（地址不是 http / mailto）')).toMatchObject({ fidelity: 'dropped', count: 1 })
    // 锚点链接只留文字，不产生第二条关系
    expect((rels.match(/relationships\/hyperlink/g) ?? []).length).toBe(1)
    expect(slideXml).toContain('<a:t xml:space="preserve">（锚点）</a:t>')
  })

  it('表格单元格里的图片写不进去：报告记 dropped，文字与表格照常写出', async () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const doc: DocDocument = {
      version: DOC_MODEL_VERSION,
      provenance: { format: 'model' },
      blocks: [
        {
          id: 's1',
          type: 'slide',
          blocks: [
            {
              id: 't1',
              type: 'table',
              rows: [
                {
                  cells: [
                    {
                      runs: [
                        { type: 'text', text: '指标' },
                      ],
                    },
                    {
                      runs: [
                        { type: 'image', src: `data:image/png;base64,${png}` },
                        { type: 'text', text: '120' },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }
    const exported = exportDocumentPptx(doc, { language: 'zh-CN' })
    expect(entryOf(exported.report, '表格单元格里的图片')).toMatchObject({ fidelity: 'dropped', count: 1 })
    const slideXml = exported.parts.find((part) => part.name === 'ppt/slides/slide1.xml')!.xml ?? ''
    expect(slideXml).not.toContain('<p:pic>')
    expect(slideXml).toContain('<a:t xml:space="preserve">120</a:t>')
  })
})
