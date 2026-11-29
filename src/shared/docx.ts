/**
 * 文档块 → Word（`.docx`，OOXML）部件。
 *
 * 为什么不用「HTML 改名 .doc」：那种文件在 Word 里能开，但拿到 WPS、Pages、
 * Google Docs 就成了一坨原文，用户会以为是导出坏了。`.docx` 是 zip 里的几个
 * XML，自己拼出来既可控也不引新依赖——`jszip` 已经是主进程的运行时依赖。
 *
 * 两个刻意的取舍：
 *   - **列表用文字前缀 + 缩进**，不走 `numbering.xml`。编号定义要在 4 个部件里
 *     互相对齐，写错一处 Word 会把整篇列表变成普通段落；而 `1.` / `•` 加悬挂
 *     缩进在 Word / WPS / Pages 里都稳定，用户看到的就是他在界面上看到的。
 *   - **图片降级为 alt 文本**。内联图片要读字节进 `word/media/` 并换算 EMU，
 *     而预览里的 `pilot-media:` 地址在主进程之外不可解析；与其导出一张裂图，
 *     不如保留图注，并在文档末尾说明。PDF 那条路是有图的。
 */

import type { DocBlock, DocCell, DocRun, DocTable } from './doc-export'

/** 一个 zip 条目：条目名 + 文本内容。二进制（图片）不走这里。 */
export interface DocxPart {
  name: string
  xml: string
}

export interface DocxOptions {
  /** 文档语言，写进 `w:lang`，影响中文断行与拼写检查。 */
  language?: string
  createdAt?: Date
}

/** OOXML 只认这几个字符实体；控制字符必须去掉，否则 Word 直接报文件损坏。 */
function xml(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const FONT_LATIN = 'Segoe UI'
const FONT_CJK = 'Microsoft YaHei'
const FONT_MONO = 'Consolas'
/** 正文 11pt；`w:sz` 的单位是半磅。 */
const BODY_HALF_POINTS = 22

interface LinkSink {
  rels: { id: string; target: string }[]
}

/** 只登记真正的外部地址；`#anchor` 这类站内跳转在 Word 里没有落点。 */
function externalLink(href: string | undefined, sink: LinkSink): string | null {
  if (!href) return null
  if (!/^(https?:|mailto:)/i.test(href)) return null
  const existing = sink.rels.find((rel) => rel.target === href)
  if (existing) return existing.id
  const id = `rIdLink${sink.rels.length + 1}`
  sink.rels.push({ id, target: href })
  return id
}

function runXml(run: DocRun, sink: LinkSink, mono = false): string {
  const text = run.text
  if (!text) return ''
  const props: string[] = []
  const font = mono || run.code ? FONT_MONO : FONT_LATIN
  props.push(
    `<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${mono || run.code ? FONT_MONO : FONT_CJK}" w:cs="${font}"/>`,
  )
  if (run.bold) props.push('<w:b/><w:bCs/>')
  if (run.italic) props.push('<w:i/><w:iCs/>')
  if (run.strike) props.push('<w:strike/>')
  if (run.code) props.push('<w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/>')
  props.push(`<w:sz w:val="${BODY_HALF_POINTS}"/><w:szCs w:val="${BODY_HALF_POINTS}"/>`)

  const body = text
    .split('\n')
    .map((line, index) => `${index > 0 ? '<w:br/>' : ''}<w:t xml:space="preserve">${xml(line)}</w:t>`)
    .join('')
  const rPr = `<w:rPr>${props.join('')}</w:rPr>`

  const linkId = externalLink(run.href, sink)
  if (linkId) {
    return `<w:hyperlink r:id="${linkId}"><w:r>${rPr.replace('<w:rPr>', '<w:rPr><w:color w:val="1A5FD0"/><w:u w:val="single"/>')}${body}</w:r></w:hyperlink>`
  }
  return `<w:r>${rPr}${body}</w:r>`
}

function runsXml(runs: DocRun[], sink: LinkSink, mono = false): string {
  return runs.map((run) => runXml(run, sink, mono)).join('')
}

function paragraph(inner: string, options: { style?: string; extra?: string } = {}): string {
  const pPr: string[] = []
  if (options.style) pPr.push(`<w:pStyle w:val="${options.style}"/>`)
  if (options.extra) pPr.push(options.extra)
  const pPrXml = pPr.length > 0 ? `<w:pPr>${pPr.join('')}</w:pPr>` : ''
  return `<w:p>${pPrXml}${inner}</w:p>`
}

function cellParagraphs(cell: DocCell, sink: LinkSink): string {
  if (cell.length === 0) return paragraph('')
  return paragraph(runsXml(cell, sink))
}

function tableXml(table: DocTable, sink: LinkSink): string {
  const columns = Math.max(table.head.length, ...table.rows.map((row) => row.length), 1)
  const grid = Array.from({ length: columns }, () => '<w:gridCol w:w="2400"/>').join('')
  const rowXml = (cells: DocCell[], header: boolean): string => {
    const tcs = Array.from({ length: columns }, (_, index) => {
      const cell = cells[index] ?? []
      const shading = header
        ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/>'
        : ''
      const halign = header ? '<w:vAlign w:val="center"/>' : ''
      return `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>${shading}${halign}</w:tcPr>${cellParagraphs(cell, sink)}</w:tc>`
    }).join('')
    const trPr = header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''
    return `<w:tr>${trPr}${tcs}</w:tr>`
  }
  const head = table.head.length > 0 ? rowXml(table.head, true) : ''
  const body = table.rows.map((row) => rowXml(row, false)).join('')
  return `<w:tbl><w:tblPr><w:tblStyle w:val="DocTable"/><w:tblW w:w="5000" w:type="pct"/><w:tblLayout w:type="autofit"/><w:tblBorders><w:top w:val="single" w:sz="4" w:color="D7DDE4"/><w:left w:val="single" w:sz="4" w:color="D7DDE4"/><w:bottom w:val="single" w:sz="4" w:color="D7DDE4"/><w:right w:val="single" w:sz="4" w:color="D7DDE4"/><w:insideH w:val="single" w:sz="4" w:color="D7DDE4"/><w:insideV w:val="single" w:sz="4" w:color="D7DDE4"/></w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${head}${body}</w:tbl>`
}

/** 列表项的缩进：一级 0，逐级 +0.25 英寸（360 twips）。 */
function listIndent(depth: number): string {
  const left = Math.min(depth, 5) * 360
  return `<w:ind w:left="${left + 360}" w:hanging="360"/>`
}

function listItemXml(
  blocks: DocBlock[],
  marker: string,
  depth: number,
  sink: LinkSink,
): string {
  let out = ''
  let first = true
  for (const block of blocks) {
    if (block.type === 'list') {
      out += blocksXml([block], sink, depth + 1)
      continue
    }
    const inner = inlineOf(block, sink)
    const leading = first ? `<w:t xml:space="preserve">${xml(marker)}</w:t>` : ''
    const pPr = `<w:pPr><w:pStyle w:val="ListParagraph"/>${listIndent(depth)}</w:pPr>`
    out += `<w:p>${pPr}${leading}${inner}</w:p>`
    first = false
  }
  if (!out) {
    out = `<w:p><w:pPr>${listIndent(depth)}</w:pPr><w:r><w:t xml:space="preserve">${xml(marker)}</w:t></w:r></w:p>`
  }
  return out
}

/** 非列表块压成一段行内内容（段落、标题都以行内 run 的形式复用）。 */
function inlineOf(block: DocBlock, sink: LinkSink): string {
  switch (block.type) {
    case 'heading':
    case 'paragraph':
      return runsXml(block.runs, sink)
    case 'code':
      return runsXml([{ text: block.text, code: true }], sink)
    case 'hr':
      return ''
    case 'image':
      return runsXml([{ text: block.alt || '（图片）', italic: true }], sink)
    case 'quote':
      return runsXml(
        block.blocks.flatMap((sub) => (sub.type === 'paragraph' ? sub.runs : [])),
        sink,
      )
    case 'table':
      return runsXml(
        block.table.rows.flat().flatMap((cell) => cell),
        sink,
      )
    case 'list':
      return ''
  }
}

function blocksXml(blocks: DocBlock[], sink: LinkSink, depth = 0): string {
  let out = ''
  for (const block of blocks) {
    switch (block.type) {
      case 'heading': {
        const level = Math.min(Math.max(block.level, 1), 6)
        out += paragraph(runsXml(block.runs, sink), { style: `Heading${level}` })
        break
      }
      case 'paragraph':
        out += paragraph(runsXml(block.runs, sink))
        break
      case 'list': {
        let index = 0
        for (const item of block.items) {
          index += 1
          const marker = block.ordered ? `${index}. ` : '• '
          out += listItemXml(item, marker, depth, sink)
        }
        break
      }
      case 'code': {
        const lines = block.text.split('\n')
        for (const line of lines) {
          out += `<w:p><w:pPr><w:pStyle w:val="CodeBlock"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="${FONT_MONO}" w:hAnsi="${FONT_MONO}" w:eastAsia="${FONT_MONO}" w:cs="${FONT_MONO}"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr><w:t xml:space="preserve">${xml(line) || ' '}</w:t></w:r></w:p>`
        }
        break
      }
      case 'quote':
        for (const sub of block.blocks) {
          if (sub.type === 'paragraph' || sub.type === 'heading') {
            out += paragraph(runsXml(sub.runs, sink), { style: 'Quote' })
            continue
          }
          out += blocksXml([sub], sink, depth)
        }
        break
      case 'table':
        out += tableXml(block.table, sink)
        // 表格后面紧跟空段，否则两个相邻表格在 Word 里会被并成一张
        out += paragraph('')
        break
      case 'hr':
        out += paragraph('', {
          extra:
            '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="DFE4EA"/></w:pBdr>',
        })
        break
      case 'image':
        out += paragraph(
          runsXml([{ text: block.alt || '（图片）', italic: true }], sink),
          { style: 'Caption' },
        )
        break
    }
  }
  return out
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults>
<w:rPrDefault><w:rPr><w:rFonts w:ascii="${FONT_LATIN}" w:hAnsi="${FONT_LATIN}" w:eastAsia="${FONT_CJK}" w:cs="${FONT_LATIN}"/><w:sz w:val="${BODY_HALF_POINTS}"/><w:szCs w:val="${BODY_HALF_POINTS}"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="312" w:lineRule="auto"/></w:pPr></w:pPrDefault>
</w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="160"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="42"/><w:szCs w:val="42"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="300" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="33"/><w:szCs w:val="33"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="100"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="80"/><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:sz w:val="25"/><w:szCs w:val="25"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading5"><w:name w:val="heading 5"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="180" w:after="60"/><w:outlineLvl w:val="4"/></w:pPr><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading6"><w:name w:val="heading 6"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="160" w:after="60"/><w:outlineLvl w:val="5"/></w:pPr><w:rPr><w:b/><w:i/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="40"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F6F8FA"/><w:spacing w:before="0" w:after="0" w:line="264" w:lineRule="auto"/><w:ind w:left="120" w:right="120"/></w:pPr><w:rPr><w:rFonts w:ascii="${FONT_MONO}" w:hAnsi="${FONT_MONO}" w:eastAsia="${FONT_MONO}" w:cs="${FONT_MONO}"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="CFD6DE"/></w:pBdr><w:ind w:left="240" w:right="120"/><w:spacing w:before="80" w:after="80"/></w:pPr><w:rPr><w:color w:val="4A525C"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="Caption"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="40" w:after="160"/></w:pPr><w:rPr><w:color w:val="6B7480"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:style>
<w:style w:type="table" w:styleId="DocTable"><w:name w:val="Doc Table"/><w:basedOn w:val="TableNormal"/><w:uiPriority w:val="59"/><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr></w:style>
</w:styles>`

function coreXml(title: string, createdAt: Date): string {
  const iso = createdAt.toISOString().replace(/\.\d{3}Z$/, 'Z')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${xml(title)}</dc:title>
<dc:creator>Pilot</dc:creator>
<cp:lastModifiedBy>Pilot</cp:lastModifiedBy>
<dcterms:created xsi:type="dcterms:W3CDTF">${iso}</dcterms:created>
<dcterms:modified xsi:type="dcterms:W3CDTF">${iso}</dcterms:modified>
</cp:coreProperties>`
}

const APP_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Pilot</Application></Properties>`

/** 生成 `.docx` 的全部文本部件，顺序无关；打包交给调用方。 */
export function docxParts(title: string, blocks: DocBlock[], options: DocxOptions = {}): DocxPart[] {
  const sink: LinkSink = { rels: [] }
  const language = options.language ?? 'zh-CN'
  const body = blocksXml(blocks, sink)

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1020" w:right="900" w:bottom="1020" w:left="900" w:header="720" w:footer="720" w:gutter="0"/><w:lang w:val="${xml(language)}" w:eastAsia="${xml(language)}"/></w:sectPr></w:body>
</w:document>`

  const rels = [
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    ...sink.rels.map(
      (rel) =>
        `<Relationship Id="${rel.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${xml(rel.target)}" TargetMode="External"/>`,
    ),
  ].join('')

  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`

  return [
    { name: '[Content_Types].xml', xml: CONTENT_TYPES },
    { name: '_rels/.rels', xml: ROOT_RELS },
    { name: 'word/document.xml', xml: document },
    { name: 'word/styles.xml', xml: STYLES },
    { name: 'word/_rels/document.xml.rels', xml: documentRels },
    { name: 'docProps/core.xml', xml: coreXml(title, options.createdAt ?? new Date()) },
    { name: 'docProps/app.xml', xml: APP_XML },
  ]
}
