/**
 * `.docx` → a self-contained HTML body, rendered inside a locked-down iframe.
 *
 * 默认路径走 Canonical 文档模型：解包 `word/*.xml` → `importDocxXml` →
 * `renderDocumentHtml`。可见层与「导出 DOCX / 后续编辑」读的是同一棵模型树，
 * 所以合并单元格、对齐、颜色高亮、上下标、Word 自动编号都按模型原样呈现，而不是
 * 另一套转换器重新猜一遍；导入时的降级/丢失项来自转换报告，变成页面下方的提示。
 *
 * 含图片的文档也走模型：包里的 `word/media/*` 位图读成 data URL 交给导入器内嵌，
 * 表格、边框、对齐等结构照模型渲染。只有「正文引用了图片却一张都没带进模型」
 * （SVG/EMF、过大、关系表断裂）且模型里没有任何内嵌图时才退回 mammoth，争取把图显示出来。
 * 两条路产出的 HTML 都来自用户文件、都不可信，所以
 * 只会进 `sandbox=""` 的 iframe：脚本、表单、导航与同源访问全部禁用。
 */

import JSZip from 'jszip'
import mammoth from 'mammoth'
import { collectDocxMedia, importDocxXml, type DocxParts } from '../../../shared/doc-import-docx'
import { renderDocumentHtml } from '../../../shared/doc-render-html'
import type { DocDocument } from '../../../shared/doc-model'
import type { ConversionReport } from '../../../shared/doc-report'

export interface DocxResult {
  /** HTML body fragment shown in the frame. */
  html: string
  /** Conversion warnings worth surfacing (unsupported styles, dropped pictures). */
  messages: string[]
  /** 产出来源的标识：文档模型，或是含图片时退回的 mammoth。 */
  engine: 'model' | 'mammoth'
  /** 走模型路径时的导入转换报告，供界面展示「哪些降级、哪些没带入」。 */
  report?: ConversionReport
}

/** A paragraph-heavy contract is still small; past this the preview stops growing. */
const MAX_HTML_CHARS = 2_000_000

/** 包里的 `word/document.xml`、关系表与编号表；没有正文部件返回 null（交给 mammoth 报错）。 */
async function readDocxParts(data: ArrayBuffer): Promise<DocxParts | null> {
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(data)
  } catch {
    return null
  }
  const names = Object.keys(zip.files).filter((name) => !zip.files[name]?.dir)
  const read = async (name: string): Promise<string | undefined> => {
    const file = zip.file(name)
    return file ? file.async('string') : undefined
  }
  const document = await read('word/document.xml')
  if (document === undefined) return null
  const rels = await read('word/_rels/document.xml.rels')
  const numbering = await read('word/numbering.xml')
  const styles = await read('word/styles.xml')
  // 主题配色（`word/theme/theme1.xml`，个别工具写的包叫 theme2.xml…）：拿它把「主题色」算成绝对颜色
  const themeName = names.find((name) => /^word\/theme\/theme\d+\.xml$/i.test(name))
  const theme = themeName ? await read(themeName) : undefined
  const media = await collectDocxMedia(names, async (name) => {
    const file = zip.file(name)
    return file ? file.async('base64') : undefined
  })
  return {
    document,
    ...(rels !== undefined ? { rels } : {}),
    ...(numbering !== undefined ? { numbering } : {}),
    ...(styles !== undefined ? { styles } : {}),
    ...(theme !== undefined ? { theme } : {}),
    extraParts: names,
    ...(Object.keys(media).length > 0 ? { media } : {}),
  }
}

/** 报告里非「无损」的条目 → 一行提示（给页面下方那行小字用，详情留在报告里）。 */
export function reportMessages(report: ConversionReport): string[] {
  return report.entries
    .filter((entry) => entry.fidelity !== 'preserved')
    .map((entry) => {
      const fate = entry.fidelity === 'degraded' ? '降级' : '未带入'
      return `${entry.feature}（${entry.count}，${fate}）`
    })
}

function capHtml(html: string): { html: string; truncated: boolean } {
  if (html.length <= MAX_HTML_CHARS) return { html, truncated: false }
  // 只在标签边界截断：从上限往回找最后一个 `>`，保证不留下半个标签。
  const cut = html.lastIndexOf('>', MAX_HTML_CHARS)
  const end = cut > 0 ? cut + 1 : MAX_HTML_CHARS
  return { html: `${html.slice(0, end)}<p class="truncated">…</p>`, truncated: true }
}

function fromModel(document: DocDocument, report: ConversionReport): DocxResult {
  const { html, truncated } = capHtml(renderDocumentHtml(document))
  const messages = reportMessages(report)
  if (truncated) messages.push('文档过长，预览只显示前面一部分')
  return { html, messages: messages.slice(0, 12), engine: 'model', report }
}

/**
 * Convert a `.docx` buffer to an HTML fragment.
 *
 * Both `arrayBuffer` and `buffer` are passed because mammoth picks the key by
 * its own build: the browser build reads `arrayBuffer`, the Node build reads
 * `buffer`. Passing both keeps the unit test (plain Node) and the renderer on
 * the same call site.
 */
export async function docxToHtml(data: ArrayBuffer): Promise<DocxResult> {
  const parts = await readDocxParts(data)
  if (parts) {
    try {
      const { document, report } = importDocxXml(parts)
      // 图片已经内嵌进模型（「图片（内嵌）」）就留在模型路径，结构比 mammoth 准；
      // 只有正文引用的图一张都没内嵌（全是形状/SVG/过大/断链）时才退回 mammoth 碰碰运气。
      const countOf = (feature: string): number =>
        report.entries.filter((entry) => entry.feature === feature).reduce((sum, entry) => sum + entry.count, 0)
      const embedded = countOf('图片（内嵌）')
      const unresolved = countOf('图片/图形/嵌入对象')
      if (embedded > 0 || unresolved === 0) return fromModel(document, report)
    } catch {
      // 模型读不了的畸形 XML 交给 mammoth 再试一次；它也失败时错误由它抛出。
    }
  }
  const result = await mammoth.convertToHtml({
    arrayBuffer: data,
    buffer: new Uint8Array(data),
  })
  const { html, truncated } = capHtml(String(result.value ?? ''))
  const messages = (result.messages ?? []).map((entry) => String(entry.message ?? ''))
  if (truncated) messages.push('文档过长，预览只显示前面一部分')
  return { html, messages: messages.filter(Boolean).slice(0, 12), engine: 'mammoth' }
}

/**
 * Wrap a converted fragment into a full document for the iframe.
 *
 * `srcdoc` documents inherit the parent CSP, so no script can run even before
 * the `sandbox` attribute does its job; the wrapper only adds typography that
 * approximates Word's page and switches to the surrounding theme via CSS
 * variables handed in as inline style values.
 */
export function docxFrameDocument(html: string, theme?: { fg?: string; bg?: string }): string {
  const fg = safeColor(theme?.fg) ?? '#1f2328'
  const bg = safeColor(theme?.bg) ?? '#ffffff'
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<style>
      :root { color-scheme: light; }
      html, body { margin: 0; padding: 0; background: transparent; }
      body {
        color: ${fg};
        background: ${bg};
        font: 15px/1.65 -apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
        padding: 28px 34px 60px;
        max-width: 860px;
        margin: 0 auto;
        overflow-wrap: break-word;
      }
      h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.2em 0 0.5em; }
      h1 { font-size: 1.7em; } h2 { font-size: 1.42em; } h3 { font-size: 1.2em; }
      p { margin: 0.65em 0; }
      ul, ol { margin: 0.65em 0; padding-left: 1.6em; }
      li > ul, li > ol { margin: 0.2em 0; }
      table { border-collapse: collapse; margin: 1em 0; max-width: 100%; }
      /* 带列宽的表格（模型里有 widths）用固定布局，<colgroup> 的百分比才生效；
         否则浏览器会按内容重新分配，Word 里窄的那列被拉宽。 */
      table.fixed { table-layout: fixed; width: 100%; }
      td, th { border: 1px solid rgba(128,128,128,0.35); padding: 6px 10px; vertical-align: top; text-align: left; }
      thead th { background: rgba(128,128,128,0.08); }
      code { font-family: Consolas, "SFMono-Regular", Menlo, monospace; font-size: 0.92em; background: rgba(128,128,128,0.14); padding: 0.1em 0.35em; border-radius: 4px; }
      sup, sub { font-size: 0.75em; line-height: 0; }
      sup { vertical-align: super; }
      sub { vertical-align: sub; }
      mark { padding: 0 0.15em; border-radius: 2px; color: inherit; }
      .tab { white-space: pre; tab-size: 4; }
      img { max-width: 100%; height: auto; }
      a { color: #2563eb; }
      blockquote { margin: 1em 0; padding-left: 14px; border-left: 3px solid rgba(128,128,128,0.4); color: inherit; opacity: 0.85; }
      pre { background: rgba(128,128,128,0.12); padding: 10px 12px; overflow: auto; }
      .truncated { opacity: 0.6; }
    </style>`,
    '</head><body>',
    html,
    '</body></html>',
  ].join('')
}

/** Only `#rgb`, `#rrggbb` and `rgb()/rgba()` pass; anything else falls back. */
export function safeColor(value: string | undefined): string | undefined {
  if (!value) return undefined
  const text = String(value).trim()
  if (/^#[0-9a-f]{3,8}$/i.test(text)) return text
  if (/^rgba?\([\d\s.,%]+\)$/i.test(text)) return text
  return undefined
}
