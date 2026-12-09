import { describe, expect, it } from 'vitest'
import { readStylesSource } from './helpers/styles-source'

/**
 * 顶栏下拉（会话模型、执行模式、更多会话操作）在 z-index: 10 的 `.topbar`
 * 里写着 60，但那 60 只在顶栏这一层叠上下文内部有效，落到页面上等效 10。
 * 会话正文顶部的「运行中」进程条原来是 z-index: 20，于是它整个压在顶栏下方
 * 下拉的落点上：模型下拉一展开就被芯片行盖住。
 *
 * 这组断言钉住三条层级关系：
 *   1. 正文里的进程条低于顶栏 —— 否则会重新盖住顶栏内的任何弹层；
 *   2. 进程条不为 auto —— 它的展开预览面板还要盖住后面的正文；
 *   3. 顶栏低于弹框遮罩 —— 弹框必须能压住顶栏。
 */
const css = readStylesSource()

/** 取一条独立成行的规则体；`.topbar-menu` 这类子串选择器不会命中。 */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'm'))
  if (!match) throw new Error(`规则没有找到：${selector}`)
  return match[1] ?? ''
}

function zIndexOf(selector: string): number {
  // 注释里也会出现「z-index: 10」这种叙述，所以只认行首或分号后的真声明。
  const match = rule(selector).match(/(?:^|;)\s*z-index\s*:\s*(-?\d+(?:\.\d+)?)/m)
  if (!match) throw new Error(`${selector} 没有声明 z-index`)
  return Number(match[1])
}

describe('顶栏与正文浮层的层级', () => {
  it('正文顶部的进程条低于顶栏，不会盖住模型下拉', () => {
    const topbar = zIndexOf('.topbar')
    const processBar = zIndexOf('.running-process-bar')
    expect(processBar).toBeLessThan(topbar)
  })

  it('进程条的层级仍高于正文本身（展开面板要盖住正文）', () => {
    expect(zIndexOf('.running-process-bar')).toBeGreaterThan(0)
    expect(rule('.running-process-bar')).toMatch(/position:\s*relative/)
  })

  it('顶栏仍低于弹框遮罩，弹框能压住顶栏', () => {
    expect(zIndexOf('.topbar')).toBeLessThan(zIndexOf('.modal-backdrop'))
  })

  it('顶栏下拉的实际落点是顶栏内最高的那一层', () => {
    // 浮动到 body 上的下拉（弹框/抽屉里用）要高于弹框遮罩，否则展开后看不见。
    expect(zIndexOf('.select-list.is-floating')).toBeGreaterThan(zIndexOf('.modal-backdrop'))
  })
})
