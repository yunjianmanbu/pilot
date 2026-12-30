/**
 * Word 文档模型 → 整页 HTML（「模型映射」的 Word 分路）。
 *
 * 和 `doc-render-html.ts` 的语义片段不同，这里给它套上原生导出的版式：A4 白纸、
 * 上下 51pt / 左右 45pt 页边距、正文 11pt 1.3 倍行距段后 6pt、六级标题各自的字号
 * 与段前后、表格 0.5pt 灰框与表头浅灰底。所有数字取自 `doc-word-geometry.ts`，与
 * `docx.ts` 写进 styles.xml / sectPr 的是同一组——模型是真相源，HTML 与 OOXML 是
 * 它投向的两个方向。
 *
 * 安全：文字一律经 `renderDocumentHtml` 的转义（`escapeHtml` / `safeHref`）；产物只进
 * `sandbox=""` 的 iframe，不含脚本、不联网。
 */

import type { DocDocument } from './doc-model'
import { escapeHtml, renderDocumentHtml } from './doc-render-html'
import { WORD_PAGE_GEOMETRY as W, twipsToPt } from './doc-word-geometry'

export interface WordPageOptions {
  /** 写进 `<title>` 的标题，不上屏。 */
  title?: string
}

/** A4 页宽 11906 twip = 210.0mm；页高 16838 twip = 297.0mm。 */
const PAGE_WIDTH = '210mm'
const PAGE_HEIGHT = '297mm'

function headingRules(): string {
  return W.headings
    .map(
      (heading) =>
        `  .paper h${heading.level} { font-size: ${heading.pt}pt; ` +
        `margin: ${twipsToPt(heading.beforeTwips)}pt 0 ${twipsToPt(heading.afterTwips)}pt;` +
        `${heading.italic ? ' font-style: italic;' : ''} }`,
    )
    .join('\n')
}

function wordPageCss(): string {
  const margin = W.marginTwips
  const after = twipsToPt(W.paragraphAfterTwips)
  const listAfter = twipsToPt(W.listAfterTwips)
  const listStep = twipsToPt(W.listStepTwips)
  const cellPad = twipsToPt(W.cellPaddingTwips)
  const borderPt = W.tableBorderEighthsPt / 8
  return `
  * { box-sizing: border-box; }
  :root { color-scheme: light; }
  html, body { margin: 0; padding: 0; }
  body.word {
    background: #e9ebee;
    color: #000000;
    padding: 24px 16px 40px;
    overflow-x: auto;
    font-family: "${W.fontLatin}", "${W.fontCjk}", "PingFang SC", "Noto Sans CJK SC", sans-serif;
    font-size: ${W.bodyPt}pt;
    line-height: ${W.lineHeight};
  }
  .paper {
    width: ${PAGE_WIDTH};
    min-height: ${PAGE_HEIGHT};
    margin: 0 auto;
    padding: ${twipsToPt(margin.top)}pt ${twipsToPt(margin.right)}pt ${twipsToPt(margin.bottom)}pt ${twipsToPt(margin.left)}pt;
    background: #ffffff;
    box-shadow: 0 2px 14px rgba(0, 0, 0, 0.28);
    font-size: ${W.bodyPt}pt;
    line-height: ${W.lineHeight};
    overflow-wrap: break-word;
  }
  .paper p { margin: 0 0 ${after}pt; }
  .paper h1, .paper h2, .paper h3, .paper h4, .paper h5, .paper h6 { font-weight: 700; line-height: ${W.lineHeight}; }
${headingRules()}
  .paper strong { font-weight: 700; }
  .paper ul, .paper ol { margin: 0 0 ${after}pt; padding-left: ${listStep}pt; }
  .paper li { margin: 0 0 ${listAfter}pt; }
  .paper li p { margin: 0 0 ${listAfter}pt; }
  .paper li > ul, .paper li > ol { margin: ${listAfter}pt 0 0; }
  .paper table { border-collapse: collapse; width: 100%; margin: 0 0 ${after}pt; }
  .paper table.fixed { table-layout: fixed; }
  .paper th, .paper td {
    border: ${borderPt}pt solid ${W.tableBorderColor};
    padding: 0 ${cellPad}pt;
    font-weight: 400;
    text-align: left;
    vertical-align: top;
  }
  .paper thead th { background: ${W.tableHeaderFill}; }
  .paper th p, .paper td p { margin: 0; }
  .paper img { max-width: 100%; height: auto; }
  .paper a { color: ${W.linkColor}; text-decoration: underline; }
  .paper code { font-family: ${W.fontMono}, "SFMono-Regular", Menlo, monospace; background: ${W.inlineCodeFill}; }
  .paper s { text-decoration: line-through; }
  .paper sup, .paper sub { font-size: 0.75em; line-height: 0; }
  .paper sup { vertical-align: super; }
  .paper sub { vertical-align: sub; }
  .paper mark { padding: 0; color: inherit; }
  .paper .tab { white-space: pre; tab-size: 4; }
  .paper .image-missing { color: #8a8f98; }
`
}

const WORD_PAGE_CSS = wordPageCss()

/** Word 模型的整页 HTML：一张按导出页面尺寸与边距画的 A4 白纸。 */
export function renderWordPageHtml(doc: DocDocument, options: WordPageOptions = {}): string {
  const title = options.title ?? doc.title ?? '文档预览'
  return (
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(title)}</title><style>${WORD_PAGE_CSS}</style></head>` +
    `<body class="word"><article class="paper">${renderDocumentHtml(doc)}</article></body></html>`
  )
}
