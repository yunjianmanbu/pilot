import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 设置左侧三行分组标题（基础 / 运行与权限 / 服务与记录）必须在视觉上就能认出
 * 是「分节标签」，不能和下面那些能点开的选项长得一样。
 *
 * 报障原话是「我以为是选项呢，但是从页面效果上区分不出来」。当时的实现只有字号
 * 差 2px、颜色差几个色阶，扫一眼分不出层级。现在靠三件事拉开：段名顶格、条目
 * 缩进 12px、段名右侧一段封口细线。
 *
 * 同时保留一个兜底：段名仍可点，点到落到该组第一项。它是按钮这件事不该由外观
 * 去暗示（否则又像选项），所以不能靠 cursor: pointer 单独承担区分。
 */
const root = path.join(__dirname, '..')
const read = (...parts: string[]) => readFileSync(path.join(root, ...parts), 'utf8')

const dialog = read('src', 'renderer', 'src', 'components', 'SettingsDialog.tsx')
const css = read('src', 'renderer', 'src', 'styles', '04-plan-queue-approval.css')

/** 取一条规则块（从选择器到下一个空行后的同级选择器止）。 */
function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`)
  if (start < 0) return ''
  const end = css.indexOf('\n}', start)
  return end > start ? css.slice(start, end) : ''
}

describe('设置左侧：分节标题与选项在视觉上分层', () => {
  it('段名是按钮，点到就跳到该组第一项（兜底，不让它「点了没反应」）', () => {
    expect(dialog).toContain('className="settings-nav-group-title"')
    expect(dialog).toMatch(
      /<button[\s\S]{0,200}?className="settings-nav-group-title"[\s\S]{0,400}?jumpTo\(first\.id\)/,
    )
    // 退回不可点的纯文字，就等于把这个 bug 又装回去。
    expect(dialog).not.toContain('<div className="settings-nav-group-title">')
  })

  it('段名顶格、条目缩进：起始位置就是层级', () => {
    const title = rule('.settings-nav-group-title')
    const item = rule('.settings-nav-item')
    expect(title).not.toMatch(/margin-left/)
    expect(item).toContain('margin-left: 12px')
    // 按钮默认样式会把段名变回正文大小，必须显式覆盖回小字。
    expect(title).toContain('font-size: calc(10px * var(--font-scale))')
    expect(title).toContain('letter-spacing')
    expect(item).toContain('font-size: calc(12px * var(--font-scale))')
  })

  it('段名右侧有一段封口细线，扫一眼就知道是分节标签', () => {
    const after = rule('.settings-nav-group-title::after')
    expect(after).toContain('flex: 1 1 auto')
    expect(after).toContain('height: 1px')
    // 线必须跟着文字色走，深浅两套主题都不用另配颜色。
    expect(after).toContain('background: currentColor')
  })

  it('段名仍然可点，但外观不靠手型单独承担区分', () => {
    const title = rule('.settings-nav-group-title')
    expect(title).toContain('cursor: pointer')
    expect(css).toContain('.settings-nav-group-title:hover')
    expect(css).toContain('.settings-nav-group-title:focus-visible')
  })
})
