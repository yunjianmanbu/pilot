import { describe, expect, it } from 'vitest'
import { readStylesSource } from './helpers/styles-source'

/**
 * 执行过程框里「思考」行曾经紧贴上一项：`.process-reasoning` 写的是
 * `margin: 0 0 6px`，块布局把相邻 margin 折叠后，「工具组 → 思考」的
 * 上边距变成 0，而工具卡之间是 7px（`.tool-list` 的 gap）。
 *
 * 修法是让竖直间隔只有一个来源：`.process-stack` 用 flex column + gap，
 * 每个步骤自己不再留竖直 margin。这组断言钉住三条：
 *   1. 容器确实用 gap 排版；
 *   2. 容器 gap 与工具卡之间的 gap 是同一个值；
 *   3. 任何一步（思考 / 说明 / 未加载 / 失败）都不再声明非零竖直 margin，
 *      否则间距会与 gap 叠加或再次折叠成 0。
 */
const css = readStylesSource()

/** 取一条「独立成行」的规则体；`.process-error strong` 这类子选择器不会命中。 */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'm'))
  if (!match) throw new Error(`规则没有找到：${selector}`)
  return match[1] ?? ''
}

function gapOf(selector: string): string {
  const match = rule(selector).match(/(?:^|;)\s*gap\s*:\s*([^;]+)/)
  if (!match) throw new Error(`${selector} 没有声明 gap`)
  return (match[1] as string).trim()
}

function verticalMargins(selector: string): string[] {
  return [...rule(selector).matchAll(/margin(?:-(?:top|bottom))?\s*:\s*([^;]+)/g)].map((match) =>
    (match[1] as string).replace(/\/\*[\s\S]*?\*\//g, '').trim(),
  )
}

describe('执行过程框的步骤间隔', () => {
  it('步骤之间由容器 gap 统一排版', () => {
    const stack = rule('.process-stack')
    expect(stack).toMatch(/display:\s*flex/)
    expect(stack).toMatch(/flex-direction:\s*column/)
    expect(gapOf('.process-stack')).not.toBe('0')
  })

  it('思考行与工具卡之间是同一个间隔', () => {
    // 工具卡之间的间隔是这一列里既有的事实，步骤间距必须跟它一致。
    expect(gapOf('.process-stack')).toBe(gapOf('.tool-list'))
  })

  it('每一步都不再自带竖直 margin（否则会与 gap 叠加或折叠成 0）', () => {
    const steps = [
      '.process-reasoning',
      '.process-note-row',
      '.process-pending',
      '.process-error',
    ]
    for (const selector of steps) {
      const declared = verticalMargins(selector)
      expect(declared, `${selector} 竖直 margin 应为 0：${declared.join(' | ')}`).toEqual(
        declared.map(() => '0'),
      )
    }
  })
})
