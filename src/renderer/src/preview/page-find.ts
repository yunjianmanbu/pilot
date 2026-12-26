/**
 * 页内查找：给没有 PDF 文字层的预览（Markdown、纯文本）用。
 *
 * 与 `pdf-find` 的分工：那一份往 PDF.js 的文字层里插 `<mark>`，因为那层 DOM 由
 * PDF.js 每次自己重建；这里的内容归 React 管，插节点会被下一次重渲染拔掉，所以
 * 命中只交给 Range + CSS Custom Highlight API 上色，DOM 一个节点都不动。
 *
 * 匹配规则与 `pdf-find` 相同：不分大小写、按单个文本节点切（跨节点的命中不标色，
 * 也不计数，保证「第几处」与屏幕上标出来的一一对应）。
 */

import { splitMatches } from './pdf-find'

/** 所有命中用的高亮名，对应 CSS 里的 `::highlight(doc-find)`。 */
export const PAGE_FIND_HIGHLIGHT = 'doc-find'
/** 当前选中那一处的高亮名。 */
export const PAGE_FIND_ACTIVE_HIGHLIGHT = 'doc-find-active'

/** 一处命中：在第几段文字里、起止偏移各是多少。 */
export interface FindOffset {
  node: number
  start: number
  end: number
}

/** 在若干段文字里找出所有不重叠的命中（每个节点按原文偏移，可直接建 Range）。 */
export function matchOffsets(texts: readonly string[], query: string): FindOffset[] {
  const needle = query.trim()
  if (!needle) return []
  const found: FindOffset[] = []
  texts.forEach((text, node) => {
    if (!text) return
    let offset = 0
    for (const segment of splitMatches(text, needle)) {
      if (segment.match >= 0) {
        found.push({ node, start: offset, end: offset + segment.text.length })
      }
      offset += segment.text.length
    }
  })
  return found
}

/** 预览里参与查找的文本节点：跳过脚本、样式和复制按钮这类界面控件。 */
export function textNodesIn(root: Node): Text[] {
  const nodes: Text[] = []
  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        if ((child as Text).data.length > 0) nodes.push(child as Text)
        continue
      }
      if (child.nodeType !== 1) continue
      const element = child as Element
      if (element.matches('script, style, noscript, .code-copy, [data-export-skip]')) continue
      walk(element)
    }
  }
  walk(root)
  return nodes
}

/** 建出所有命中的 Range；序号就是「第几处」。 */
export function findRanges(root: Node, query: string): Range[] {
  const nodes = textNodesIn(root)
  const doc = root.ownerDocument ?? document
  return matchOffsets(
    nodes.map((node) => node.data),
    query,
  ).map((hit) => {
    const text = nodes[hit.node]
    const range = doc.createRange()
    if (!text) return range
    range.setStart(text, hit.start)
    range.setEnd(text, hit.end)
    return range
  })
}

/** 只要 set/delete 两个口子：node 侧的类型定义里 HighlightRegistry 没声明这两个方法，而 web 侧有。 */
interface HighlightRegistryLike {
  set(name: string, highlight: unknown): void
  delete(name: string): void
}

function highlightRegistry(): HighlightRegistryLike | undefined {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return undefined
  return (CSS as unknown as { highlights: HighlightRegistryLike }).highlights
}

/** 这个内核认不认 CSS Custom Highlight API；不认时只是不上色，翻页照常。 */
export function highlightsSupported(): boolean {
  return highlightRegistry() !== undefined
}

/** 把整组命中交给 CSS 上色；空列表等于清掉这组高亮。 */
export function paintHighlights(ranges: readonly Range[]): void {
  const registry = highlightRegistry()
  if (!registry) return
  if (ranges.length === 0) {
    registry.delete(PAGE_FIND_HIGHLIGHT)
    return
  }
  registry.set(PAGE_FIND_HIGHLIGHT, new Highlight(...ranges))
}

/** 单独把「当前这一处」描深一点，并把它滚进视野。 */
export function paintActiveHighlight(range: Range | undefined): void {
  const registry = highlightRegistry()
  if (!registry) return
  if (!range) {
    registry.delete(PAGE_FIND_ACTIVE_HIGHLIGHT)
    return
  }
  registry.set(PAGE_FIND_ACTIVE_HIGHLIGHT, new Highlight(range))
  const host = range.startContainer.parentElement
  host?.scrollIntoView({ block: 'center', inline: 'nearest' })
}

/** 关掉查找时把两组高亮一起摘掉。 */
export function clearPageHighlights(): void {
  const registry = highlightRegistry()
  if (!registry) return
  registry.delete(PAGE_FIND_HIGHLIGHT)
  registry.delete(PAGE_FIND_ACTIVE_HIGHLIGHT)
}
