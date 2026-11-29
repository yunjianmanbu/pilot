import { describe, expect, it } from 'vitest'
import { supportsFieldSizing } from '../src/renderer/src/components/chat/field-sizing'

/**
 * `field-sizing: content` 支持的判定决定了输入框走哪条路：支持时由 CSS 算高度，
 * 不支持时回到每键量 `scrollHeight`。这条判定一旦误判成 true，老浏览器上输入框
 * 就不会长高（高度卡在一行），所以这里把四条分支都钉住。
 */
describe('supportsFieldSizing', () => {
  it('支持时返回 true，并且只问一次 field-sizing: content', () => {
    const asked: string[] = []
    const css = {
      supports: (property: string, value: string): boolean => {
        asked.push(`${property}: ${value}`)
        return true
      },
    }
    expect(supportsFieldSizing(css)).toBe(true)
    expect(asked).toEqual(['field-sizing: content'])
  })

  it('不支持时返回 false，调用方回落到手动测量', () => {
    expect(supportsFieldSizing({ supports: () => false })).toBe(false)
  })

  it('拿不到 CSS.supports 时返回 false 而不是抛错', () => {
    expect(supportsFieldSizing(undefined)).toBe(false)
  })

  it('supports 自己抛错也降级成 false，不能让输入框挂掉', () => {
    const css = {
      supports: (): boolean => {
        throw new Error('boom')
      },
    }
    expect(supportsFieldSizing(css)).toBe(false)
  })
})
