/**
 * 输入栏底部工具按钮的间距守护。
 *
 * 「图片 / 文件 / 参照」是三个自带 1px 边框的自绘按钮，并排放在 `.composer-left`
 * 里。这个容器一旦没有 `gap`，相邻两条边框就直接贴在一起，看上去是一排粘连的
 * 方块——只有打开客户端才看得出来，构建和类型检查都不会报。所以这里断言两件事：
 *
 * 1. `.composer-left` 声明了 `gap`，且数值不小于 6px；
 * 2. 它的 `gap` 与右组 `.composer-right` 相同，两侧间距不出现两套数字。
 *
 * 样式已拆到 `styles/*.css`，必须用 `readStylesSource()` 读展开后的全量 CSS，
 * 直接读 `styles.css` 只会拿到一串 `@import`。
 */
import { describe, expect, it } from 'vitest'
import { readStylesSource } from './helpers/styles-source'

const css = readStylesSource()

/** 取第一条匹配到的规则体；同选择器在媒体查询里重复出现时取顶层那条优先。 */
function bodyOf(selector: string): string {
  const pattern = new RegExp(`${selector.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`, 'g')
  const matches = [...css.matchAll(pattern)]
  expect(matches.length, `${selector} 规则应当存在`).toBeGreaterThan(0)
  return (matches[0] as RegExpMatchArray)[1] as string
}

/** 从规则体里读 `gap` 的首个像素值；`0`/缺少时返回 0。 */
function gapPx(body: string): number {
  const match = body.match(/(?:^|;|\s)gap\s*:\s*([^;]+)/)
  if (!match) return 0
  const value = (match[1] as string).trim()
  const px = value.match(/^(\d+(?:\.\d+)?)px$/)
  return px ? Number(px[1]) : Number.NaN
}

describe('输入栏底部按钮间距', () => {
  it('左组（图片 / 文件 / 参照）有 gap，按钮边框不粘连', () => {
    const gap = gapPx(bodyOf('.composer-left'))
    expect(Number.isNaN(gap), 'gap 应写成单一 px 值，便于与右组比对').toBe(false)
    expect(gap).toBeGreaterThanOrEqual(6)
  })

  it('左右两组的 gap 一致，不出现两套间距', () => {
    const left = gapPx(bodyOf('.composer-left'))
    const right = gapPx(bodyOf('.composer-right'))
    expect(right).toBeGreaterThan(0)
    expect(left).toBe(right)
  })
})
