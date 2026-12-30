import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  contentTypeFor,
  isDocumentKind,
  isParsedDocumentKind,
  isTextKind,
  mediaUrlFor,
  previewKindOf,
} from '../src/shared/media'
import { FilePreviewBody } from '../src/renderer/src/components/FilePreviewBody'
import { SlideDeck, tidyParserMessage } from '../src/renderer/src/components/DocumentPreview'
import { setLocale } from '../src/renderer/src/i18n'
import ExcelJS from 'exceljs'
import { formatCell, parseXlsx, XLSX_LIMITS } from '../src/renderer/src/preview/xlsx'
import {
  decodeXmlText,
  parseRelationships,
  slideAspect,
  slideParagraphs,
  slideSizeLabel,
} from '../src/renderer/src/preview/pptx'
import { docxFrameDocument, docxToHtml, safeColor } from '../src/renderer/src/preview/docx'
import { DOC_MODEL_VERSION, type DocDocument } from '../src/shared/doc-model'
import { exportDocumentDocx } from '../src/shared/doc-export-docx'
import JSZip from 'jszip'
import type { PreviewKind } from '../src/shared/media'
import type { FilePreview } from '../src/shared/types'

// The UI strings below are Chinese; the CI runner defaults to en-US, so pin the
// effective locale before rendering instead of asserting whatever the host uses.
setLocale('zh-CN')

function preview(partial: Partial<FilePreview>): FilePreview {
  return {
    path: 'docs/report.pdf',
    size: 1024,
    content: '',
    language: 'PDF',
    truncated: false,
    kind: 'pdf',
    url: mediaUrlFor('docs/report.pdf'),
    ...partial,
  }
}

describe('document kinds', () => {
  it('routes the four parsable formats to their own renderer', () => {
    expect(previewKindOf('report.pdf')).toBe('pdf')
    expect(previewKindOf('Report.PDF')).toBe('pdf')
    expect(previewKindOf('contract.docx')).toBe('docx')
    expect(previewKindOf('budget.xlsx')).toBe('xlsx')
    expect(previewKindOf('macro.xlsm')).toBe('xlsx')
    expect(previewKindOf('deck.pptx')).toBe('pptx')
    expect(previewKindOf('deck.pptm')).toBe('pptx')
  })

  it('never misreads a legacy office file as UTF-8 text', () => {
    for (const name of ['old.doc', 'old.xls', 'old.ppt', 'notes.rtf', 'a.odt', 'b.ods', 'c.odp']) {
      expect(previewKindOf(name)).toBe('document')
    }
  })

  it('keeps the two predicates in sync with the parser list', () => {
    const parsed: PreviewKind[] = ['pdf', 'docx', 'xlsx', 'pptx']
    for (const kind of parsed) {
      expect(isParsedDocumentKind(kind)).toBe(true)
      expect(isDocumentKind(kind)).toBe(true)
      expect(isTextKind(kind)).toBe(false)
    }
    expect(isDocumentKind('document')).toBe(true)
    expect(isParsedDocumentKind('document')).toBe(false)
    for (const kind of ['text', 'markdown', 'image', 'video', 'audio', 'html'] as PreviewKind[]) {
      expect(isDocumentKind(kind)).toBe(false)
    }
  })

  it('serves the office content types so a stream is labelled honestly', () => {
    expect(contentTypeFor('a.pdf')).toBe('application/pdf')
    expect(contentTypeFor('a.docx')).toContain('wordprocessingml.document')
    expect(contentTypeFor('a.xlsm')).toContain('macroEnabled')
    expect(contentTypeFor('a.pptx')).toContain('presentationml.presentation')
  })
})

describe('FilePreviewBody with a document', () => {
  it('draws the document renderer instead of a text body', () => {
    const html = renderToStaticMarkup(<FilePreviewBody preview={preview({})} />)
    expect(html).toContain('doc-state')
    expect(html).toContain('正在解析文档')
    expect(html).not.toContain('preview-code')
  })

  it('explains a legacy format it cannot lay out and offers the system app', () => {
    // 没有工作区就没有排版引擎可用：旧版 .doc 走「交给 LibreOffice 排版」的说明，
    // 而不是「这类文档不支持」那句笼统拒绝。
    const html = renderToStaticMarkup(
      <FilePreviewBody
        preview={preview({ path: 'docs/old.doc', kind: 'document', language: 'DOC' })}
        onOpenExternal={() => undefined}
      />,
    )
    expect(html).toContain('这份旧版 Office 文档要先由 LibreOffice 排版成 PDF 才能显示')
    expect(html).toContain('用系统应用打开')
  })

  it('still refuses the Apple documents no engine opens', () => {
    const html = renderToStaticMarkup(
      <FilePreviewBody
        preview={preview({ path: 'docs/cover.pages', kind: 'document' })}
        onOpenExternal={() => undefined}
      />,
    )
    expect(html).toContain('这类文档还不支持应用内预览')
  })

  it('hides the escape hatch when no workspace is open', () => {
    const html = renderToStaticMarkup(
      <FilePreviewBody preview={preview({ path: 'docs/old.doc', kind: 'document' })} />,
    )
    expect(html).not.toContain('用系统应用打开')
  })
})

describe('parser failure copy', () => {
  it('drops the library help link and keeps one line of evidence', () => {
    expect(
      tidyParserMessage(
        "Can't find end of central directory : is this a zip file ? If it is, see\nhttps://stuk.github.io/jszip/documentation/howto/read_zip.html",
      ),
    ).toBe("Can't find end of central directory : is this a zip file ? If it is, see")
  })

  it('caps a long message so it cannot fill the drawer', () => {
    const long = tidyParserMessage('x'.repeat(400))
    expect(long.length).toBe(158)
    expect(long.endsWith('…')).toBe(true)
  })
})

describe('spreadsheet preview', () => {
  it('formats a number the way Excel does and keeps its type', () => {
    expect(formatCell({ v: 1234.5 }, '#,##0.00')).toMatchObject({ m: '1,234.50', ht: 2 })
    expect(formatCell({ v: '文本' }, 'General')).toMatchObject({ m: '文本', ht: 1 })
    expect(formatCell({ v: true }, 'General')).toMatchObject({ m: 'true', ht: 0 })
  })

  it('turns a workbook into styled FortuneSheet sheets', async () => {
    const book = new ExcelJS.Workbook()
    const sheet = book.addWorksheet('明细')
    sheet.getCell('A1').value = '名称'
    sheet.getCell('A1').font = { bold: true, color: { argb: 'FF112233' } }
    sheet.getCell('B1').value = 1234.5
    sheet.getCell('B1').numFmt = '#,##0.00'
    sheet.mergeCells('A2:B2')
    sheet.getCell('A2').value = '合并'
    sheet.getColumn(1).width = 20
    book.addWorksheet('隐藏').state = 'hidden'

    const preview = await parseXlsx(new Uint8Array(await book.xlsx.writeBuffer()))
    expect(preview.sheets.map((entry) => entry.name)).toEqual(['明细', '隐藏'])
    expect(preview.sheets[1]).toMatchObject({ hide: 1 })
    const first = preview.sheets[0]
    const cell = (r: number, c: number) => first?.celldata?.find((entry) => entry.r === r && entry.c === c)?.v
    expect(cell(0, 0)).toMatchObject({ m: '名称', bl: 1, fc: '#112233' })
    expect(cell(0, 1)).toMatchObject({ m: '1,234.50', ht: 2 })
    expect(cell(1, 0)?.mc).toMatchObject({ r: 1, c: 0, rs: 1, cs: 2 })
    expect(first?.config?.merge?.['1_0']).toMatchObject({ rs: 1, cs: 2 })
    expect(first?.config?.columnlen?.[0]).toBeGreaterThan(100)
  })

  it('keeps a sheet tab colour and the saved view zoom for the grid', async () => {
    const book = new ExcelJS.Workbook()
    const sheet = book.addWorksheet('摘要')
    sheet.getCell('A1').value = '指标'
    sheet.properties.tabColor = { argb: 'FF1F4E79' }
    sheet.views = [{ state: 'frozen', ySplit: 1, zoomScale: 125, zoomScaleNormal: 125 }]

    const preview = await parseXlsx(new Uint8Array(await book.xlsx.writeBuffer()))
    expect(preview.sheets[0]).toMatchObject({ color: '#1F4E79', zoomRatio: 1.25 })
  })

  it('refuses a workbook that would freeze the pane', async () => {
    expect(XLSX_LIMITS.maxCells).toBeGreaterThan(0)
    expect(XLSX_LIMITS.maxBytes).toBeLessThanOrEqual(64 * 1024 * 1024)
    const book = new ExcelJS.Workbook()
    book.addWorksheet('表格').getCell('J20').value = '远'
    const bytes = new Uint8Array(await book.xlsx.writeBuffer())
    await expect(
      parseXlsx(bytes, { maxBytes: 48 * 1024 * 1024, maxCells: 10, timeoutMs: 20_000 }),
    ).rejects.toMatchObject({
      code: 'too-large',
    })
  })
})

describe('presentation outline', () => {
  it('reads paragraphs in document order', () => {
    const xml = '<a:p><a:r><a:t>标题</a:t></a:r></a:p><a:p><a:r><a:t>第一点</a:t></a:r></a:p>'
    expect(slideParagraphs(xml)).toEqual(['标题', '第一点'])
  })

  it('decodes the entities the XML writer escapes', () => {
    expect(decodeXmlText('a &amp; b &lt;c&gt; &quot;d&quot;')).toBe('a & b <c> "d"')
  })

  it('maps a relationship id to its target', () => {
    const xml =
      '<Relationships><Relationship Id="rId2" Type="image" Target="../media/image1.png"/></Relationships>'
    expect(parseRelationships(xml).get('rId2')?.target).toBe('../media/image1.png')
  })

  it('clamps a corrupt slide size instead of producing a zero-height page', () => {
    expect(slideAspect(0, 0)).toBeCloseTo(16 / 9, 2)
    expect(slideAspect(12192000, 6858000)).toBeCloseTo(16 / 9, 2)
    expect(slideAspect(100, 10000)).toBe(0.5)
    expect(slideSizeLabel(914400, 914400)).toBe('1.0 × 1.0 in')
  })

  it('draws a slide that carries shape geometry as a layout and says so in the toolbar', () => {
    const deck = {
      width: 12192000,
      height: 6858000,
      truncated: false,
      slides: [
        {
          number: 1,
          paragraphs: ['版式文字'],
          images: [],
          notes: [],
          shapes: [
            {
              id: '2',
              box: { x: 0, y: 0, w: 6096000, h: 6858000 },
              fill: '#14395C',
              paragraphs: [{ align: 'center' as const, runs: [{ text: '版式文字', size: 24 }] }],
            },
          ],
        },
      ],
    }
    const html = renderToStaticMarkup(<SlideDeck deck={deck} />)
    expect(html).toContain('doc-slide doc-slide-layout')
    expect(html).toContain('doc-slide-canvas')
    expect(html).toContain('版式预览')
    expect(html).not.toContain('doc-slide-body')
  })

  it('falls back to the outline, and says so, when a slide has no positioned shapes', () => {
    const deck = {
      width: 12192000,
      height: 6858000,
      truncated: false,
      slides: [{ number: 1, paragraphs: ['大纲文字'], images: [], notes: [], shapes: [] }],
    }
    const html = renderToStaticMarkup(<SlideDeck deck={deck} />)
    expect(html).toContain('class="doc-slide"')
    expect(html).toContain('doc-slide-body')
    expect(html).toContain('大纲文字')
    expect(html).toContain('大纲预览')
    expect(html).not.toContain('doc-slide-canvas')
  })
})

describe('word conversion wrapper', () => {
  it('accepts only colours that cannot break out of the style block', () => {
    expect(safeColor('#fff')).toBe('#fff')
    expect(safeColor('rgba(1, 2, 3, 0.5)')).toBe('rgba(1, 2, 3, 0.5)')
    expect(safeColor('red; } body { display:none')).toBeUndefined()
    expect(safeColor('url(javascript:alert(1))')).toBeUndefined()
    expect(safeColor(undefined)).toBeUndefined()
  })

  it('wraps the fragment into a full document with the theme colours', () => {
    const doc = docxFrameDocument('<p>正文</p>', { fg: '#111111', bg: '#ffffff' })
    expect(doc.startsWith('<!doctype html>')).toBe(true)
    expect(doc).toContain('<p>正文</p>')
    expect(doc).toContain('color: #111111')
  })

  it('含图片的 .docx 走模型路径预览：图片内嵌进 HTML，不再退回 mammoth', async () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const model: DocDocument = {
      version: DOC_MODEL_VERSION,
      title: '带图预览',
      provenance: { format: 'model' },
      blocks: [
        {
          type: 'paragraph',
          runs: [{ type: 'image', src: `data:image/png;base64,${png}`, alt: '示意图', width: 120, height: 80 }],
        },
      ],
    }
    const zip = new JSZip()
    for (const part of exportDocumentDocx(model).parts) {
      if (part.base64 !== undefined) zip.file(part.name, part.base64, { base64: true })
      else zip.file(part.name, part.xml ?? '')
    }
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    const result = await docxToHtml(data)
    expect(result.engine).toBe('model')
    expect(result.html).toContain(`<img src="data:image/png;base64,${png}" alt="示意图" width="120" height="80">`)
    expect(result.messages).toEqual([])
  })
})
