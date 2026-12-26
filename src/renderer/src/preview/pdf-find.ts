/**
 * 在 PDF 文字层里查找：把「搜索」拆成可在 Node 里测的纯函数 + 一层很薄的 DOM 高亮。
 *
 * 为什么放在这一层：PDF、以及走 LibreOffice / 本机 Office 转成 PDF 的 Word / Excel /
 * PPT 高保真预览，最终都落在 `PdfScroll` 的同一份文字层上。一个查找条同时覆盖四类
 * 文档，是原生查看器里用户最常用的动作（Ctrl+F）。
 *
 * 匹配规则与原生一致：不分大小写、连续空白视作一个空格、不重叠。页码级计数用
 * 归一化后的整页文字，DOM 高亮只在单个文本节点内切分（PDF.js 的文字层里一段话可能
 * 跨多个 span，跨节点的那一处不画底色，但计数与翻页仍然准确）。
 */

/** `<mark>` 上标记「这一处是查找命中」。 */
export const FIND_HIT_CLASS = 'doc-pdf-hit'
/** 当前选中的那一处。 */
export const FIND_ACTIVE_CLASS = 'doc-pdf-hit-active'

/** 段落切分后的结果：`match` 为这一段的全局序号，-1 表示普通文字。 */
export interface FindSegment {
  text: string
  match: number
}

/** 把一段文字归一化为可比较的形式：折叠空白、转小写、去掉首尾空白。 */
export function normalizeFindText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** 用户输入 → 比较用的关键字；只有空白时视为没有查找。 */
export function normalizeFindQuery(query: string): string {
  return normalizeFindText(query)
}

function countInNormalizedText(normalized: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let from = 0
  for (;;) {
    const at = normalized.indexOf(needle, from)
    if (at < 0) break
    count += 1
    from = at + needle.length
  }
  return count
}

/** 每一页各有多少处命中；空的查询返回全 0。 */
export function pageHitCounts(pageTexts: readonly string[], query: string): number[] {
  const needle = normalizeFindQuery(query)
  if (!needle) return pageTexts.map(() => 0)
  return pageTexts.map((text) => countInNormalizedText(normalizeFindText(text), needle))
}

/** 整份文档一共多少处命中。 */
export function totalHits(counts: readonly number[]): number {
  let total = 0
  for (const count of counts) total += count
  return total
}

/** 第 `page` 页（0 起）之前所有页的命中数，也就是这一页第一处的全局序号。 */
export function hitsBefore(counts: readonly number[], page: number): number {
  let total = 0
  for (let index = 0; index < page && index < counts.length; index += 1) total += counts[index] ?? 0
  return total
}

/** 全局第 `ordinal` 处命中落在哪一页（0 起）；越界返回 -1。 */
export function hitPage(counts: readonly number[], ordinal: number): number {
  if (ordinal < 0) return -1
  let remaining = ordinal
  for (let index = 0; index < counts.length; index += 1) {
    const count = counts[index] ?? 0
    if (remaining < count) return index
    remaining -= count
  }
  return -1
}

/**
 * 从当前这一处往前走 `delta` 处，首尾循环。
 *
 * `current` 为 -1 表示「还没有选中的」：往后走落到第一处，往前走落到最后一处。
 */
export function stepHit(counts: readonly number[], current: number, delta: 1 | -1): number {
  const total = totalHits(counts)
  if (total === 0) return -1
  if (current < 0) {
    if (delta > 0) return 0
    return total - 1
  }
  const next = current + delta
  if (next < 0) return total - 1
  if (next >= total) return 0
  return next
}

/**
 * 把一个文本节点的原文切成普通文字与命中片段；片段拼起来等于原文。
 *
 * 匹配不分大小写但保留原文的大小写；`startOrdinal` 是这段文字第一处命中在整页里的
 * 序号。空查询或没有命中时返回整段普通文字。
 */
export function splitMatches(text: string, query: string, startOrdinal = 0): FindSegment[] {
  const needle = query.trim().toLowerCase()
  if (!needle || !text) return text ? [{ text, match: -1 }] : []
  const lowered = text.toLowerCase()
  const segments: FindSegment[] = []
  let from = 0
  let ordinal = startOrdinal
  for (;;) {
    const at = lowered.indexOf(needle, from)
    if (at < 0) break
    if (at > from) segments.push({ text: text.slice(from, at), match: -1 })
    segments.push({ text: text.slice(at, at + needle.length), match: ordinal })
    ordinal += 1
    from = at + needle.length
  }
  if (from < text.length) segments.push({ text: text.slice(from), match: -1 })
  return segments.length > 0 ? segments : [{ text, match: -1 }]
}

/** 去掉文字层里上一轮查找包出来的 `<mark>`，把文字原样还回去。 */
export function clearHighlights(host: HTMLElement): void {
  const marks = Array.from(host.querySelectorAll(`mark.${FIND_HIT_CLASS}`))
  if (marks.length === 0) return
  for (const mark of marks) mark.replaceWith(...Array.from(mark.childNodes))
  host.normalize()
}

/**
 * 在文字层（PDF.js 生成的 span 树）里把命中片段包成 `<mark>`。
 *
 * `activeIndex` 为这一页内的命中序号（0 起），那一处多带一个 active 类，好让调用方
 * 滚到它。返回值是这一页实际标出来的命中数。
 */
export function highlightTextLayer(host: HTMLElement, query: string, activeIndex = -1): number {
  const needle = query.trim()
  if (!needle) return 0
  const doc = host.ownerDocument
  const nodes: Text[] = []
  const collect = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) nodes.push(child as Text)
      else if (child.nodeType === 1) collect(child)
    }
  }
  collect(host)

  let ordinal = 0
  for (const node of nodes) {
    const segments = splitMatches(node.data, needle, ordinal)
    const matched = segments.some((segment) => segment.match >= 0)
    if (!matched) continue
    const fragment = doc.createDocumentFragment()
    for (const segment of segments) {
      if (segment.match < 0) {
        fragment.append(doc.createTextNode(segment.text))
        continue
      }
      const mark = doc.createElement('mark')
      mark.className =
        segment.match === activeIndex ? `${FIND_HIT_CLASS} ${FIND_ACTIVE_CLASS}` : FIND_HIT_CLASS
      mark.textContent = segment.text
      fragment.append(mark)
      ordinal += 1
    }
    node.replaceWith(fragment)
  }
  return ordinal
}
