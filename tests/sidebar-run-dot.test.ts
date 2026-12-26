/**
 * 侧栏三枚指示圆点（顶部「执行中」、工作区名后的「当前工作区」、会话行
 * 「运行中」）的形状与配色守护。
 *
 * 来由：这些点原来是 6/7px + 半透明 box-shadow 光晕，在 125%/150% 系统缩放
 * 下落到半个设备像素上，加上 pulse 的 scale() 每帧重采样，看着不圆。现在统一
 * 8px 实心圆：无描边、无光晕、无涟漪，呼吸用 pulse：透明度 1 → 0.45 并叠
 * scale(0.82)，点会变小再变大。曾试过只变透明度，那样只剩颜色在动，
 * 呼吸感就没了。
 * 选中卡片是实心强调色（深色主题亮青、浅色主题深青），绿点叠青底读不出来，
 * 所以选中态只换颜色：--run-dot-ink（深色主题纯黑、浅色主题白）。
 */
import { describe, expect, it } from 'vitest'
import { readStylesSource } from './helpers/styles-source'

const css = readStylesSource().replace(/\/\*[\s\S]*?\*\//g, '')

interface Rule {
  selectors: string[]
  body: string
}

function parse(source: string): Rule[] {
  const out: Rule[] = []
  const re = /([^{}]+)\{([^{}]*)\}/g
  let match: RegExpExecArray | null
  while ((match = re.exec(source))) {
    out.push({
      selectors: (match[1] ?? '')
        .split(',')
        .map((part) => part.replace(/\s+/g, ' ').trim())
        .filter(Boolean),
      body: (match[2] ?? '').trim(),
    })
  }
  return out
}

const rules = parse(css)

function bodyOf(selector: string): string {
  return rules
    .filter((rule) => rule.selectors.includes(selector))
    .map((rule) => rule.body)
    .join('\n')
}

describe('侧栏指示圆点', () => {
  it('三枚点都是 8px 实心圆：无描边、无光晕', () => {
    for (const selector of ['.run-dot', '.session-group-active', '.filter-running-dot']) {
      const body = bodyOf(selector)
      expect(body, selector).toContain('width: 8px')
      expect(body, selector).toContain('height: 8px')
      expect(body, selector).toContain('border-radius: 50%')
      expect(body, selector).not.toMatch(/\bborder\s*:/)
      expect(body, selector).not.toContain('box-shadow')
    }
  })

  it('运行中的绿点用 pulse 呼吸（透明度 + 缩小放大各一半节拍）', () => {
    expect(bodyOf('.run-dot')).toContain('background: var(--green)')
    expect(bodyOf('.run-dot')).toContain('animation: pulse 1.6s ease-in-out infinite')
    expect(bodyOf('.filter-running-dot.live')).toContain('background: var(--green)')
    expect(bodyOf('.filter-running-dot.live')).toContain('animation: pulse 1.6s ease-in-out infinite')
  })

  it('pulse 的 50% 帧既有半透明也有 scale 缩小，且不再有只变透明度的 dot-breathe', () => {
    const start = css.indexOf('@keyframes pulse')
    expect(start).toBeGreaterThan(-1)
    const frames = css.slice(start, css.indexOf('}', css.indexOf('50%', start)))
    expect(frames).toContain('opacity: 0.45')
    expect(frames).toContain('transform: scale(0.82)')
    expect(css).not.toContain('@keyframes dot-breathe')
  })

  it('选中态只换颜色：不覆盖尺寸、动画，也没有涟漪伪元素', () => {
    const body = bodyOf('.session-item.is-active .run-dot')
    expect(body).toBe('background: var(--run-dot-ink);')
    expect(bodyOf('.session-item.is-active .run-dot::after')).toBe('')
    expect(css).not.toContain('@keyframes run-dot-ripple')
    expect(css).not.toContain('@keyframes run-dot-breathe')
  })

  it('圆点在深色主题是纯黑、浅色深青底上取白', () => {
    const dark = css.slice(0, css.indexOf('@media'))
    expect(dark).toContain('--run-dot-ink: #000000;')
    expect(css.match(/--run-dot-ink:\s*#[0-9a-f]{6};/gi)).toHaveLength(2)
  })
})
