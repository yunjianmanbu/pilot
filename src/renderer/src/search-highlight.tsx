/**
 * 搜索命中高亮的 React 部分：`<Highlighted>` 组件。
 *
 * 切段与取窗口的纯逻辑在 `search-highlight-core.ts`（那里没有 JSX，主进程侧的
 * `skill-mentions.ts` 与单测可以直接 import，不会撞上 `tsconfig.node.json`
 * 缺 `jsx` 的 TS6142）。这里把它的导出原样再导出一次，组件侧继续从
 * `search-highlight` 一条路径取全部能力。
 */

import type { ReactNode } from 'react'
import { splitHighlights } from './search-highlight-core'

export * from './search-highlight-core'

/**
 * 渲染高亮文本。没有查询词或没有命中时原样返回，DOM 结构与改动前一致。
 */
export function Highlighted({
  text,
  query,
  tokens = false,
  className = 'search-mark',
}: {
  text: string
  query: string
  tokens?: boolean
  className?: string
}): ReactNode {
  const segments = splitHighlights(text, query, { tokens })
  if (segments.length <= 1 && !segments[0]?.hit) return text
  return (
    <>
      {segments.map((segment, index) =>
        segment.hit ? (
          <mark key={index} className={className}>
            {segment.text}
          </mark>
        ) : (
          segment.text
        ),
      )}
    </>
  )
}
