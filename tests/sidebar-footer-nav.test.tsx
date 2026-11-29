import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { FooterNav, footerNavLayout, type FooterNavItem } from '../src/renderer/src/components/Sidebar'

// 断言用的是中文源码文案；CI 的 navigator.language 是 en-US，先钉死语言。
setLocale('zh-CN')

function items(count: number, activeKey?: string): FooterNavItem[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `k${index + 1}`,
    label: `入口${index + 1}`,
    title: `第 ${index + 1} 个入口`,
    active: `k${index + 1}` === activeKey,
    icon: null,
    onClick: () => undefined,
  }))
}

/** 渲染出的入口格子（含「更多 / 收起」那颗）。 */
function cells(html: string): number {
  return (html.match(/class="footer-nav-item/g) ?? []).length
}

describe('sidebar footer nav: three rows at most', () => {
  it('collapses anything past twelve entries into one "more" cell', () => {
    // 4 列 × 3 行 = 12 格，最后一格让给「更多」，所以收起态是 11 + 1。
    expect(footerNavLayout(13)).toEqual({ shown: 11, hidden: 2, toggle: true })
    expect(footerNavLayout(14)).toEqual({ shown: 11, hidden: 3, toggle: true })
  })

  it('needs no "more" cell while three rows still hold everything', () => {
    // 正好 12 个入口时三行刚好装满，把最后一格换成「更多」反而会藏起一个入口
    // 却没换来任何空间，所以不加那颗按钮。
    expect(footerNavLayout(12)).toEqual({ shown: 12, hidden: 0, toggle: false })
    expect(footerNavLayout(11)).toEqual({ shown: 11, hidden: 0, toggle: false })
    expect(footerNavLayout(5)).toEqual({ shown: 5, hidden: 0, toggle: false })
  })

  it('renders twelve cells collapsed and puts the overflow into a popover', () => {
    const collapsed = renderToStaticMarkup(<FooterNav items={items(13)} expanded={false} onToggle={() => undefined} />)
    expect(cells(collapsed)).toBe(12)
    expect(collapsed).toContain('>更多<')
    expect(collapsed).toContain('aria-expanded="false"')
    expect(collapsed).toContain('aria-haspopup="menu"')
    expect(collapsed).not.toContain('footer-nav-popover')
    // 第 12、13 个入口在收起态必须真的不渲染，否则网格会多长出一行。
    expect(collapsed).not.toContain('第 12 个入口')
    expect(collapsed).not.toContain('第 13 个入口')

    const expanded = renderToStaticMarkup(<FooterNav items={items(13)} expanded onToggle={() => undefined} />)
    expect(expanded).toContain('aria-expanded="true"')
    expect(expanded).toContain('footer-nav-popover')
    expect(expanded).toContain('第 13 个入口')
    // 底栏网格自身仍然是 12 格（11 入口 + 「更多」），没被就地撑高；
    // 溢出入口在 12 格之后独立成一个浮层。
    expect(expanded.indexOf('footer-nav-popover')).toBeGreaterThan(expanded.indexOf('footer-nav-toggle'))
  })

  it('keeps the grid at twelve cells whatever the popover holds', () => {
    // 展开前后底栏的格子数必须一致，否则底栏高度变化会把会话列表挤上去。
    const collapsed = renderToStaticMarkup(<FooterNav items={items(30)} expanded={false} onToggle={() => undefined} />)
    const expanded = renderToStaticMarkup(<FooterNav items={items(30)} expanded onToggle={() => undefined} />)
    expect(cells(collapsed)).toBe(12)
    // 12 格固定 + 浮层里 30-11=19 格。
    expect(cells(expanded)).toBe(12 + 19)
    const grid = expanded.slice(0, expanded.indexOf('footer-nav-popover'))
    expect(cells(grid)).toBe(12)
  })

  it('drops the toggle when every entry already fits', () => {
    const html = renderToStaticMarkup(<FooterNav items={items(11)} expanded={false} onToggle={() => undefined} />)
    expect(cells(html)).toBe(11)
    expect(html).not.toContain('footer-nav-toggle')
    expect(html).not.toContain('>更多<')
  })

  it('highlights the toggle while the open page sits inside it', () => {
    // 收到「更多」里的页面照样能被看见：那颗按钮顶替高亮，用户不至于以为页面没选中。
    const html = renderToStaticMarkup(
      <FooterNav items={items(13, 'k13')} expanded={false} onToggle={() => undefined} />,
    )
    expect(html).toContain('footer-nav-item footer-nav-toggle is-active')

    const open = renderToStaticMarkup(
      <FooterNav items={items(13, 'k3')} expanded={false} onToggle={() => undefined} />,
    )
    expect(open).toContain('class="footer-nav-item is-active"')
    expect(open).not.toContain('footer-nav-toggle is-active')
  })

  it('keeps the badge on a visible entry', () => {
    const withBadge = items(13)
    withBadge[0].badge = 4
    const html = renderToStaticMarkup(<FooterNav items={withBadge} expanded={false} onToggle={() => undefined} />)
    expect(html).toContain('class="footer-badge">4<')
  })
})
