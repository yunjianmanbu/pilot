/**
 * 验证页面时是否显示浏览器窗口：默认无窗口（不占用用户屏幕），设置里打开后
 * 提示词改为启动可见浏览器窗口，让用户能观看验证过程；真实桌面应用窗口始终可见。
 */
import { describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../src/main/agent/prompt'

const base = {
  root: 'E:\\work\\acme',
  topLevel: 'src',
  memory: [],
  profile: null,
  plan: null,
  selfUpdate: false,
}

describe('verification window setting', () => {
  it('默认走无窗口验证，不占用屏幕', () => {
    const text = buildSystemPrompt(base)
    expect(text).toContain('default to headless Chromium/Edge')
    expect(text).toContain('with no window taking over the screen')
    expect(text).not.toContain('watch the verification')
  })

  it('打开后改为可见浏览器窗口，桌面应用窗口始终可见', () => {
    const text = buildSystemPrompt({ ...base, verificationWindow: true })
    expect(text).toContain('launch a visible browser window')
    expect(text).toContain('watch the verification')
    expect(text).not.toContain('headless Chromium/Edge')
    expect(text).toContain(
      'still starts as a visible window and is never activated or raised',
    )
  })
})
