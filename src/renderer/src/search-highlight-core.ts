/**
 * 搜索命中的高亮：把一段文本按查询词切成「命中 / 未命中」若干段。
 *
 * 渲染层有七八个搜索入口（侧栏会话、Ctrl+K 命令面板、全局会话、全局链接与
 * 文档、提示词库、运行日志、任务资源抽屉、模型下拉、@ 技能提及），它们的
 * 匹配规则各不相同，但「结果里命中处要看得出来」是同一件事。这里只做这一件
 * 事：给定文本和查询词，返回段落；匹配逻辑留在各自组件里，不改任何现有
 * 过滤行为。
 *
 * 三条约束：
 * - 不用正则拼查询词：`(`、`.`、`*` 这类字符在搜索框里就是普通字符，正则会把
 *   它们当语法，甚至让整个面板抛异常。
 * - 大小写折叠可能改变长度（`İ`、`ß`），一旦两个串长度不同，按下标切就会切错，
 *   此时退回原串的大小写敏感查找，宁可漏掉一次命中，也不切出乱码。
 * - 段数上限：查询词只有一两个字符时，长文本能切出上千段，React 列表会卡；
 *   超出上限时把剩下的译文整块当未命中返回。
 *
 * 为什么纯逻辑单独一个文件：这里是零 JSX 的字符串处理，但要被主进程侧与测试
 * 直接 import（`tests/search-highlight.test.ts`、`components/chat/skill-mentions.ts`）。
 * 放在 `.tsx` 里时 `tsconfig.node.json` 没有 `jsx` 与 DOM lib，编译会以
 * TS6142「'--jsx' is not set」告败，进而让 `pnpm typecheck` 整条红。
 * 组件部分在 `search-highlight.tsx`，它把这个文件原样再导出，调用方不必改路径。
 */

export interface HighlightSegment {
  text: string
  /** 这一段是命中片段。 */
  hit: boolean
}

/** 单次渲染最多切出多少段命中，超出后剩余文本整体输出。 */
const MAX_MATCHES = 120

/**
 * 找到 `needle` 在 `text` 中的所有出现位置（大小写不敏感）。
 *
 * 返回 `[start, end)` 区间数组；长度不一致时退回大小写敏感匹配。
 */
export function matchRanges(text: string, needle: string, limit = MAX_MATCHES): Array<[number, number]> {
  if (!text || !needle) return []
  const lower = text.toLowerCase()
  const fold = lower.length === text.length
  const haystack = fold ? lower : text
  const target = fold ? needle.toLowerCase() : needle
  if (!target) return []
  const ranges: Array<[number, number]> = []
  let cursor = 0
  while (ranges.length < limit) {
    const at = haystack.indexOf(target, cursor)
    if (at < 0) break
    ranges.push([at, at + target.length])
    cursor = at + target.length
  }
  return ranges
}

/** 把重叠或首尾相接的区间合成一段，避免嵌套 `<mark>`。 */
function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((left, right) => left[0] - right[0])
  const merged: Array<[number, number]> = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1])
      continue
    }
    merged.push([range[0], range[1]])
  }
  return merged
}

/**
 * 把文本切成命中 / 未命中段。
 *
 * `tokens: true` 按空白分词（命令面板那种「每个词都要命中」的规则），每个词
 * 都参与高亮；默认整串匹配，与各面板的 `includes(needle)` 判定一致。
 */
export function splitHighlights(
  text: string,
  query: string,
  options: { tokens?: boolean; limit?: number } = {},
): HighlightSegment[] {
  if (!text) return []
  const needle = query.trim()
  if (!needle) return [{ text, hit: false }]
  // 与各面板的过滤判定保持一致：默认整串匹配（`includes`），分词模式下每个词
  // 都要命中。两者都直接对着原文找，不折叠空白，否则切出来的下标会错位。
  const needles = options.tokens
    ? needle.split(/\s+/).filter(Boolean)
    : [needle.replace(/\s+/g, ' ')]
  const limit = options.limit ?? MAX_MATCHES
  const ranges: Array<[number, number]> = []
  for (const item of needles) {
    ranges.push(...matchRanges(text, item, limit - ranges.length + 1))
    if (ranges.length >= limit) break
  }
  if (ranges.length === 0) return [{ text, hit: false }]
  const merged = mergeRanges(ranges).slice(0, limit)
  const segments: HighlightSegment[] = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) segments.push({ text: text.slice(cursor, start), hit: false })
    segments.push({ text: text.slice(start, end), hit: true })
    cursor = end
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), hit: false })
  return segments
}

/**
 * 把以命中为中心的一段摘要截出来。
 *
 * 任务资源抽屉里的行只显示前 N 个字，命中的字落在后面时高亮就看不见了；
 * 搜索时改为围绕第一个命中位置取窗口，前后补省略号。
 */
export function excerptAround(text: string, query: string, limit = 90): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  const needle = query.trim()
  if (!needle) return `${flat.slice(0, limit)}…`
  const [range] = matchRanges(flat, needle.split(/\s+/).filter(Boolean)[0] ?? needle, 1)
  if (!range) return `${flat.slice(0, limit)}…`
  // 命中前留四分之一窗口，让关键词不是贴在最左边。
  const lead = Math.floor(limit / 4)
  const start = Math.max(0, Math.min(range[0] - lead, flat.length - limit))
  const piece = flat.slice(start, start + limit)
  return `${start > 0 ? '…' : ''}${piece}${start + limit < flat.length ? '…' : ''}`
}
