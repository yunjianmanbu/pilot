import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 设置弹框：整窗居中 + 背后盖满遮罩。
 *
 * 曾经的实现在 `.modal-backdrop.settings-backdrop` 里写 `left: 300px / 264px`，
 * 把遮罩从侧栏右边缘开始：弹框于是在「窗口减侧栏」的剩余区域里居中，屏幕上看是
 * 一块偏右的面板，左侧栏还亮着，和弹框争视线。这里守住三件事——遮罩铺满整窗、
 * 弹框按中央网格定位、关闭方式（Esc / 点遮罩）没有因为改定位而丢。
 */
const root = path.join(__dirname, '..')
const read = (...parts: string[]): string =>
  readFileSync(path.join(root, ...parts), 'utf8')

const modalCss = read(
  'src',
  'renderer',
  'src',
  'styles',
  '04-plan-queue-approval.css',
)
const dialog = read('src', 'renderer', 'src', 'components', 'SettingsDialog.tsx')

/** 取某个选择器那一整条规则体，找不到就空串。 */
function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${escaped}\\s*\\{`).exec(css)
  if (!match) return ''
  const open = match.index + match[0].length - 1
  const close = css.indexOf('}', open)
  return css.slice(open + 1, close)
}

describe('设置弹框居中', () => {
  it('遮罩铺满整窗，不再从侧栏右边缘开始', () => {
    const backdrop = rule(modalCss, '.modal-backdrop.settings-backdrop')
    expect(backdrop).toContain('inset: 0;')
    // 两档侧栏宽度都不能再出现在这条规则里（含媒体查询里的那档）。
    const settingsRules = [
      ...modalCss.matchAll(/\.modal-backdrop\.settings-backdrop\s*\{([^}]*)\}/g),
    ].map((match) => match[1] as string)
    expect(settingsRules.length).toBeGreaterThan(0)
    for (const body of settingsRules) {
      expect(body).not.toMatch(/\bleft:\s*(?:300|264)px/)
    }
  })

  it('居中由遮罩的网格给，弹框自己不写偏移', () => {
    const backdrop = rule(modalCss, '.modal-backdrop')
    expect(backdrop).toContain('position: fixed;')
    expect(backdrop).toContain('inset: 0;')
    expect(backdrop).toContain('place-items: center;')
    const modal = rule(modalCss, '.settings-modal')
    expect(modal).not.toMatch(/\b(?:left|right|top|bottom):/)
    // 高度上限仍扣掉上下留白，居中后不会顶到窗口边缘。
    expect(modal).toContain('height: min(calc(100vh - 70px), 820px);')
  })

  it('浅色主题把背景再压暗一档（白底大窗下 0.3 的遮罩看不出遮挡）', () => {
    const light = rule(modalCss, ":root[data-theme='light'] .modal-backdrop.settings-backdrop")
    expect(light).toContain('--scrim')
    expect(light).toContain('var(--backdrop)')
  })

  it('改定位之后 Esc 与点遮罩关闭都还在', () => {
    expect(dialog).toContain('useEscapeClose(onClose)')
    expect(dialog).toContain('className="modal-backdrop settings-backdrop" onMouseDown={onClose}')
    // 弹框内部点击不能冒泡回遮罩，否则在里面点一下就把设置关了。
    expect(dialog).toContain('onMouseDown={(event) => event.stopPropagation()}')
  })
})
