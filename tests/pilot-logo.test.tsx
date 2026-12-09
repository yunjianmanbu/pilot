import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PilotLogo } from '../src/renderer/src/icons'

/**
 * 品牌标右下角圆点是两个构建通道唯一的一眼差别：产品版白点、开发版绿点。
 *
 * 桌面图标（`scripts/gen-brand-icons.mjs` 生成 `icon.png` / `icon-dev.png`）、
 * 窗口与托盘图标（`src/main/app-icon.ts` 按通道选文件）、界面里的 `PilotLogo`
 * 以及官网与控制台图标必须是同一个决定，否则同一台机器上的两套装会出现
 * 「任务栏是绿点、窗口里是白点」这种自相矛盾的标记。这个文件把渲染层那一半
 * 锁住：通道换了颜色必须跟着换，默认（还没拿到 bootstrap 时）必须是产品版。
 */

const PRODUCT_DOT = '#ffffff'
const DEV_DOT = '#4ade80'

/** 取出 `<circle>` 的 fill，圆点是这张图里唯一的圆。 */
function dotFill(html: string): string {
  const match = /<circle[^>]*fill="([^"]+)"/.exec(html)
  expect(match, '品牌标里应当有一个右下角圆点').not.toBeNull()
  return match![1]
}

describe('PilotLogo 通道配色', () => {
  it('产品版用白点，与 P 同色', () => {
    const html = renderToStaticMarkup(<PilotLogo channel="production" />)
    expect(dotFill(html)).toBe(PRODUCT_DOT)
    // P 本身两版都是白的，变的是圆点。
    expect(html).toContain('fill="#ffffff"')
  })

  it('开发版用绿点', () => {
    const html = renderToStaticMarkup(<PilotLogo channel="dev" />)
    expect(dotFill(html)).toBe(DEV_DOT)
  })

  it('没传通道时按产品版画，首帧不会闪成开发版', () => {
    expect(dotFill(renderToStaticMarkup(<PilotLogo />))).toBe(PRODUCT_DOT)
  })

  it('两版底色与字形相同，只差圆点', () => {
    const strip = (html: string) => html.replace(/<circle[^>]*\/>|<circle[^>]*><\/circle>/, '')
    expect(strip(renderToStaticMarkup(<PilotLogo channel="dev" />))).toBe(
      strip(renderToStaticMarkup(<PilotLogo channel="production" />)),
    )
  })
})

describe('生成器与渲染层同源', () => {
  const script = readFileSync(join(__dirname, '../scripts/brand-icon.mjs'), 'utf8')

  it('生成器的默认圆点是白色，开发版显式用 GREEN', () => {
    // 默认值决定 `icon.png`（产品版）的颜色：写成 GREEN 就等于产品版带绿点。
    expect(script).toMatch(/const dot = palette\.dot \?\? WHITE/)
    expect(script).toMatch(/export const GREEN = \[74, 222, 128\]/)
  })

  it('渲染层用的开发版圆点与生成器是同一个值', () => {
    const green = /export const GREEN = \[(\d+), (\d+), (\d+)\]/.exec(script)!
    const hex = `#${green
      .slice(1, 4)
      .map((n) => Number(n).toString(16).padStart(2, '0'))
      .join('')}`
    expect(hex).toBe(DEV_DOT)
  })
})
