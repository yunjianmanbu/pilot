/**
 * 选中会话卡片上计划进度点的可读性守护。
 *
 * 选中卡片的底是实心强调色（--sidebar-accent）：
 * - 计划点里的数字原来写的是 `color: var(--sidebar-accent)`，跟卡片底色是同一个
 *   值，数字从圆里「抠」不出来；现在压成 --sidebar-bg 深底 + --sidebar-text 亮字。
 * - 进行中的点（.is-active）原本靠 pulse 的 opacity 呼吸，半透明帧里圆底和数字
 *   一起往卡片底色混，对比从 12:1 掉到 ~2.5:1，序号看不清；选中态停掉这条动画，
 *   改用内描边标当前步。
 */
import { describe, expect, it } from 'vitest'
import { readStylesSource } from './helpers/styles-source'

const css = readStylesSource().replace(/\/\*[\s\S]*?\*\//g, '')

interface Rule {
  selectors: string[]
  body: string
}

/** 极简规则扫描：够取选中态几条顶层规则用（不处理嵌套 @media 的归属）。 */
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

function bodiesOf(selector: string): string[] {
  return rules.filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.body)
}

describe('选中会话卡片上的计划点可读性', () => {
  it('已达成 / 进行中的点：数字不再用卡片底色，换成与圆底成对的主题深/浅色', () => {
    const body = bodiesOf('.session-item.is-active .session-plan-dot.is-done').join('\n')
    expect(body).not.toBe('')
    expect(body).toContain('background: var(--sidebar-bg)')
    expect(body).toContain('color: var(--sidebar-text)')
    expect(body).not.toContain('color: var(--sidebar-accent)')
  })

  it('进行中的点在选中卡片上停掉 pulse 呼吸，改用内描边标当前步', () => {
    const rule = rules.find(
      (item) =>
        item.selectors.includes('.session-item.is-active .session-plan-dot.is-active') &&
        item.body.includes('animation'),
    )
    expect(rule).toBeTruthy()
    expect(rule?.body).toContain('animation: none')
    expect(rule?.body).toContain('box-shadow: inset 0 0 0')
  })
})
