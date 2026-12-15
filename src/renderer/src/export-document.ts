/**
 * 把屏幕上渲染好的文档导出成文件（PDF / Word）。
 *
 * 导出的输入不是原始 markdown，而是 react-markdown 已经画出来的 DOM：用户在
 * 预览里看到的表格、代码块、图片，导出的就是同一份，不需要在主进程再实现一遍
 * GFM 排版。这里只负责三件事：取 DOM、去掉纯界面控件、把参数交给主进程。
 */
import type { DocExportFormat } from '../../shared/doc-export'
import { getLocale } from './i18n'

/** 只属于界面、不属于文档内容的节点。 */
const UI_ONLY = '.code-copy, [data-export-skip]'

/**
 * 取一块已渲染 DOM 的 innerHTML。
 *
 * 克隆一份再改，是因为 `loading="lazy"` 与代码块的复制按钮是界面需要、导出
 * 不需要的：PDF 里若留着 lazy 标记，Chromium 可能把屏幕外的图当没加载；复制
 * 按钮在 Word 里则会变成一段无意义的形状。
 */
export function documentHtmlFrom(node: HTMLElement | null): string {
  if (!node) return ''
  const clone = node.cloneNode(true) as HTMLElement
  for (const extra of Array.from(clone.querySelectorAll(UI_ONLY))) extra.remove()
  /*
   * 还没加载完的图停在占位上（见 Markdown.tsx 的 MediaImage）：屏幕上不该为此
   * 提前下载整篇的图，但导出里缺一张图是实打实的丢内容。占位记着原始 src，
   * 在这里还原成 `<img>`，主进程再把它内联成 data URL。
   */
  for (const placeholder of Array.from(clone.querySelectorAll('[data-md-src]'))) {
    const src = placeholder.getAttribute('data-md-src')
    if (!src) continue
    const image = document.createElement('img')
    image.setAttribute('src', src)
    const alt = placeholder.getAttribute('data-md-alt')
    if (alt) image.setAttribute('alt', alt)
    placeholder.replaceWith(image)
  }
  for (const image of Array.from(clone.querySelectorAll('img'))) {
    image.removeAttribute('loading')
    image.removeAttribute('decoding')
  }
  return clone.innerHTML
}

/** 导出时的默认文件名：预览里的文件名去掉 markdown 扩展名。 */
export function exportBaseName(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path
  return name.replace(/\.(md|markdown|mdx)$/i, '').trim() || 'document'
}

/**
 * 交给主进程落地。返回保存路径，用户取消时返回 `null` —— 取消不是错误，
 * 调用方不要弹提示。
 */
export function exportHtmlDocument(input: {
  html: string
  format: DocExportFormat
  title?: string
  baseName?: string
  /** 文件所属工作区：保存对话框的起始目录，也是相对图片的解析根。 */
  workspace?: string
}): Promise<string | null> {
  return window.pilot.exportDocument({
    html: input.html,
    format: input.format,
    ...(input.title ? { title: input.title } : {}),
    ...(input.baseName ? { baseName: input.baseName } : {}),
    ...(input.workspace ? { workspace: input.workspace } : {}),
    language: getLocale(),
  })
}
