import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import {
  FOOTER_NAV_OPEN_KEY,
  FooterNav,
  FooterNavFold,
  persistFooterNavOpen,
  readFooterNavOpen,
  type FooterNavItem,
} from '../src/renderer/src/components/Sidebar'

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

describe('sidebar footer nav: every entry sits in the grid', () => {
  it('renders one cell per entry and no "more" layer', () => {
    const html = renderToStaticMarkup(<FooterNav items={items(14)} />)
    expect(cells(html)).toBe(14)
    // 「更多 / 收起」这一层已去掉：收起整块底栏交给版本行的把手。
    expect(html).not.toContain('footer-nav-toggle')
    expect(html).not.toContain('>更多<')
    expect(html).not.toContain('footer-nav-popover')
    // 最后一个入口也真的渲染出来了，不能只算格数。
    expect(html).toContain('第 14 个入口')
  })

  it('grows with the entry count instead of hiding the overflow', () => {
    expect(cells(renderToStaticMarkup(<FooterNav items={items(30)} />))).toBe(30)
  })

  it('marks the active entry', () => {
    const html = renderToStaticMarkup(<FooterNav items={items(13, 'k13')} />)
    expect(html).toContain('class="footer-nav-item is-active"')
    expect(html).toContain('第 13 个入口')
  })

  it('keeps the badge on its entry', () => {
    const withBadge = items(13)
    withBadge[0].badge = 4
    const html = renderToStaticMarkup(<FooterNav items={withBadge} />)
    expect(html).toContain('class="footer-badge">4<')
  })
})

describe('sidebar footer nav: 方向键的 Tab 站', () => {
  /** 哪几格是 Tab 能停下的（按按钮切段，取里面的 title）。 */
  function tabStops(html: string): string[] {
    return html
      .split('<button')
      .slice(1)
      .filter((chunk) => chunk.includes('tabindex="0"'))
      .map((chunk) => /title="([^"]*)"/.exec(chunk)?.[1] ?? '')
  }

  it('整组只留一个 Tab 站，落在当前打开的入口上', () => {
    const html = renderToStaticMarkup(<FooterNav items={items(15, 'k5')} />)
    expect(tabStops(html)).toEqual(['第 5 个入口'])
    // 其余全是 -1：Tab 进出底栏只停一次，不会一格格穿过去。
    expect((html.match(/tabindex="-1"/g) ?? []).length).toBe(14)
  })

  it('一个都没选中时停在第一格', () => {
    expect(tabStops(renderToStaticMarkup(<FooterNav items={items(6)} />))).toEqual(['第 1 个入口'])
  })

  it('入口被隐藏后 Tab 站不会跟着消失', () => {
    // 从 15 项缩到 3 项、而选中项已不在里面：仍旧要有一格 tabindex=0，
    // 否则整组从 Tab 序列里消失，键盘就再也进不来。
    const html = renderToStaticMarkup(<FooterNav items={items(3)} />)
    expect(tabStops(html)).toEqual(['第 1 个入口'])
  })

  it('一个入口也没有时不崩', () => {
    expect(renderToStaticMarkup(<FooterNav items={[]} />)).toBe('')
  })
})

/** 只实现 getItem/setItem 的内存存储，与 read/persist 的最小依赖一致。 */
function memoryStorage(seed: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(seed))
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
  }
}

describe('sidebar footer nav: whole grid folds away', () => {
  it('starts expanded when nothing was ever stored', () => {
    expect(readFooterNavOpen(memoryStorage())).toBe(true)
  })

  it('honours a stored "closed" and ignores anything else', () => {
    expect(readFooterNavOpen(memoryStorage({ [FOOTER_NAV_OPEN_KEY]: 'closed' }))).toBe(false)
    // 空串、旧格式、乱写一律当展开：收起是不可恢复的空间损失，默认必须偏安全。
    expect(readFooterNavOpen(memoryStorage({ [FOOTER_NAV_OPEN_KEY]: '' }))).toBe(true)
    expect(readFooterNavOpen(memoryStorage({ [FOOTER_NAV_OPEN_KEY]: '{"open":false}' }))).toBe(true)
  })

  it('writes the raw string and reads it back on a cold start', () => {
    const storage = memoryStorage()
    persistFooterNavOpen(false, storage)
    // 先断言存储里的原始字符串，再用同一个存储重新读取（等价于重启后的首次渲染）。
    expect(storage.map.get(FOOTER_NAV_OPEN_KEY)).toBe('closed')
    expect(readFooterNavOpen(storage)).toBe(false)

    persistFooterNavOpen(true, storage)
    expect(storage.map.get(FOOTER_NAV_OPEN_KEY)).toBe('open')
    expect(readFooterNavOpen(storage)).toBe(true)
  })

  it('falls back to expanded when storage throws', () => {
    const denied = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    }
    expect(readFooterNavOpen(denied)).toBe(true)
    expect(() => persistFooterNavOpen(false, denied)).not.toThrow()
  })

  it('renders the fold handle with its state and guidance', () => {
    const open = renderToStaticMarkup(<FooterNavFold open onToggle={() => undefined} />)
    expect(open).toContain('aria-expanded="true"')
    expect(open).toContain('aria-controls="sidebar-footer-nav"')
    expect(open).toContain('title="收起底部菜单"')

    const closed = renderToStaticMarkup(<FooterNavFold open={false} onToggle={() => undefined} />)
    expect(closed).toContain('aria-expanded="false"')
    expect(closed).toContain('title="展开底部菜单"')
  })
})

describe('footer nav: 方向键直接选中，且选中只有一格', () => {
  // 仓库没有 jsdom，交互路径用源码守卫 + 纯函数单测表达。
  const SOURCE = readFileSync(
    fileURLToPath(new URL('../src/renderer/src/components/Sidebar.tsx', import.meta.url)),
    'utf8',
  )

  it('方向键移动后立即触发落点那一格的 onClick，而不是只挪焦点框', () => {
    const moveTo = SOURCE.slice(SOURCE.indexOf('const moveTo ='))
    const body = moveTo.slice(0, moveTo.indexOf('\n  }'))
    expect(body).toContain('target?.focus()')
    expect(body).toContain('items[next]?.onClick?.()')
  })

  it('切到带 autoFocus 搜索框的页面后，提交完成时把焦点拉回底栏落点', () => {
    // 文档 / 链接 / 会话三页的搜索框 autoFocus 会在挂载时抢走焦点，方向键此后
    // 挂在搜索框上、底栏不再接键。不能用 requestAnimationFrame（窗口被遮挡时帧
    // 回调会停），改由被动 effect 在含 autoFocus 的整轮提交之后把焦点还给落点。
    const moveTo = SOURCE.slice(SOURCE.indexOf('const moveTo ='))
    const body = moveTo.slice(0, moveTo.indexOf('\n  }'))
    expect(body).not.toContain('requestAnimationFrame')
    expect(body).toContain('keyboardMoveRef.current = true')
    expect(SOURCE).toContain('keyboardMoveRef')
    expect(SOURCE).toMatch(/if \(!keyboardMoveRef\.current\) return[\s\S]{0,200}el\.focus\(\)/)
  })

  it('底栏不再有反馈、链接、文档三个入口', () => {
    // 反馈已搬进设置；链接与文档两页彻底移除，底栏直接就是视图入口。
    expect(SOURCE).toContain('<FooterNav items={footerNav} />')
    expect(SOURCE).not.toContain("key: 'feedback'")
    expect(SOURCE).not.toContain("key: 'links'")
    expect(SOURCE).not.toContain("key: 'documents'")
  })

  it('底栏选中态不叠焦点环（实心高亮即焦点指示）', () => {
    const css = readFileSync(
      fileURLToPath(
        new URL('../src/renderer/src/styles/01-tokens-base-shell.css', import.meta.url),
      ),
      'utf8',
    )
    const rule = css.slice(css.indexOf('.footer-nav-item:focus-visible'))
    expect(css).toContain('.footer-nav-item:focus,')
    expect(rule.slice(0, rule.indexOf('}'))).toMatch(/outline:\s*none/)
  })
})
