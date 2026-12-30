/**
 * Word（.docx）导出版面的规格：页面、页边距、字号、行距、表格线。
 *
 * 数字的来源是 `docx.ts` 的 `STYLES` 与 `sectPr`（OOWord 里原本写的是 twip 与半磅）。
 * `doc-word-page.ts` 用同一组数字画「模型映射」的 Word 预览页，导出器把同一棵树写进
 * OOXML——所以「预览里看到的」就是「按模型导出会得到的样子」。
 *
 * 两边不能各写一份数字：`tests/doc-model.test.ts` 的「Word 预览与导出同口径」用例会
 * 从导出的 word/document.xml 与 word/styles.xml 里读回这些数值逐项比对，谁改漏谁红。
 */

/** 一级到六级的标题规格：`pt` 是字号，`beforeTwips` / `afterTwips` 是段前段后。 */
export interface WordHeadingSpec {
  level: number
  pt: number
  beforeTwips: number
  afterTwips: number
  /** 只有六级标题斜体（`w:i`）。 */
  italic?: boolean
}

export const WORD_PAGE_GEOMETRY = {
  /** A4 纵向：w:pgSz 的 w / h。 */
  pageWidthTwips: 11906,
  pageHeightTwips: 16838,
  /** w:pgMar：上下 1020（1.8cm）、左右 900（1.5875cm）。 */
  marginTwips: { top: 1020, bottom: 1020, left: 900, right: 900 },
  /** docDefaults 的 rFonts：拉丁与东亚字体各一个字面名。 */
  fontLatin: 'Segoe UI',
  fontCjk: 'Microsoft YaHei',
  fontMono: 'Consolas',
  /** 正文字号 11pt（w:sz=22，单位是半磅）。 */
  bodyPt: 11,
  /** docDefaults 的段落：w:line=312 auto → 312/240 = 1.3 倍行距；w:after=120 → 段后 6pt。 */
  lineHeight: 1.3,
  paragraphAfterTwips: 120,
  headings: [
    { level: 1, pt: 21, beforeTwips: 360, afterTwips: 160 },
    { level: 2, pt: 16.5, beforeTwips: 300, afterTwips: 120 },
    { level: 3, pt: 14, beforeTwips: 240, afterTwips: 100 },
    { level: 4, pt: 12.5, beforeTwips: 200, afterTwips: 80 },
    { level: 5, pt: 11, beforeTwips: 180, afterTwips: 60 },
    { level: 6, pt: 11, beforeTwips: 160, afterTwips: 60, italic: true },
  ] as readonly WordHeadingSpec[],
  /** ListParagraph 样式的 w:after=40（2pt）。 */
  listAfterTwips: 40,
  /** 列表每深一级缩进 360 twip（文本 18pt；符号悬挂在文本左侧同级距离处）。 */
  listStepTwips: 360,
  /** 表格默认灰框：w:tblBorders 的 w:sz=4（八分之一磅 → 0.5pt）、颜色 D7DDE4。 */
  tableBorderEighthsPt: 4,
  tableBorderColor: '#D7DDE4',
  /** 表头行的底纹 w:shd fill=F2F4F7（表头文字不加粗，粗体只在模型的 run 上）。 */
  tableHeaderFill: '#F2F4F7',
  /** Word 默认单元格边距：左右 108 twip（5.4pt），上下 0。 */
  cellPaddingTwips: 108,
  /** Hyperlink 字符样式：颜色 1A5FD0 + 单下划线。 */
  linkColor: '#1A5FD0',
  /** 行内代码的底纹（run 的 w:shd fill）。 */
  inlineCodeFill: '#F2F4F7',
} as const

/** 1pt = 20 twip。 */
export const twipsToPt = (twips: number): number => Math.round((twips / 20) * 1000) / 1000

/** 1pt = 1/72 in，1px = 1/96 in → 1pt = 4/3 px。 */
export const twipsToPx = (twips: number): number => Math.round((twips / 20) * (4 / 3) * 1000) / 1000
