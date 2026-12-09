import { describe, expect, it } from 'vitest'
import { readStylesSource } from './helpers/styles-source'

/**
 * 会话里最终回复的「读得下去」这几条只有 CSS 能保证，模型写得好不好是另一件
 * 事。这里只钉住「即使模型写得潦草，渲染层也别加重」的三条：
 *   1. 清单条目之间要有间隔（一条 bullet 常占两三行）；
 *   2. 段落末行不留孤字（text-wrap: pretty）；
 *   3. 目录跳转后的标题不贴滚动容器上边界（scroll-margin-top）。
 *
 * 断言读的是展开后的全量 CSS（`styles.css` 只有 @import），否则全部落空。
 */
const css = readStylesSource()

/**
 * 取某条选择器的声明体。
 *
 * 不能只按「选择器独占一行」去匹配：仓库里成组的选择器是逗号分行写的
 * （`.x li > ul,\n.x li > ol {`），那种写法一条都命中不了。这里按 `}` 切出每个
 * 规则块，再把选择器部分按逗号拆开逐条精确比较。
 */
function rule(selector: string): string {
  for (const block of css.split('}')) {
    const at = block.indexOf('{')
    if (at < 0) continue
    const selectors = block
      .slice(0, at)
      .split(',')
      .map((one) => one.replace(/\/\*[\s\S]*?\*\//g, '').trim())
    // 只认块首那段：`@media` 的花括号会切出半个块，选择器里带 `@` 的直接跳过。
    if (selectors.length === 0 || selectors[0]!.includes('@')) continue
    if (selectors.includes(selector)) return block.slice(at + 1)
  }
  throw new Error(`规则没有找到：${selector}`)
}

/** 同一个选择器可能在多处出现（列表间隔与 text-wrap 就是两块），任一命中即可。 */
function declares(selector: string, declaration: string): boolean {
  for (const block of css.split('}')) {
    const at = block.indexOf('{')
    if (at < 0) continue
    const selectors = block
      .slice(0, at)
      .split(',')
      .map((one) => one.replace(/\/\*[\s\S]*?\*\//g, '').trim())
    if (selectors.length === 0 || selectors[0]!.includes('@')) continue
    if (!selectors.includes(selector)) continue
    if (block.slice(at + 1).includes(declaration)) return true
  }
  return false
}

describe('会话回复的排版余量', () => {
  it('清单条目之间留出可分辨的间隔', () => {
    const li = rule('.assistant-content .markdown li')
    // 0.24em 是全局列表的紧凑值，会话回复里会让多行 bullet 连成一片。
    const margin = /margin\s*:\s*([^;]+)/.exec(li)?.[1]?.trim()
    expect(margin).toBe('0.4em 0')
  })

  it('嵌套列表不跟着放大，否则子项会散开', () => {
    // 两个选择器共用同一个声明块：组里任一条能取到它，另一条也就在里面。
    const nested = rule('.assistant-content .markdown li > ol')
    expect(/margin\s*:\s*0\.24em 0/.test(nested)).toBe(true)
  })

  it('段落与条目启用 text-wrap: pretty，避免末行只剩标点', () => {
    expect(declares('.assistant-content .markdown p', 'text-wrap: pretty')).toBe(true)
    expect(declares('.assistant-content .markdown li', 'text-wrap: pretty')).toBe(true)
  })

  it('目录跳转后标题不贴顶', () => {
    const h2 = rule('.assistant-content .markdown h2')
    expect(h2).toContain('scroll-margin-top')
    // 同一块里必须仍然保留分区细线，不能为了加跳转余量把这层分界删掉。
    expect(h2).toContain('border-top')
  })
})
