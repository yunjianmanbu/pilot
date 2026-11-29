import { describe, expect, it, vi } from 'vitest'

import { applySettingsUpdate } from '../src/main/settings-update'
import { defaults, sanitize } from '../src/main/store-schema'

const hooks = {
  setTestCaptcha: () => undefined,
  setApiKey: () => undefined,
  setSmtpPassword: () => undefined,
}

/**
 * 开机自启是一个「设置 → 系统注册」的开关：
 * - 出厂必须关闭，不能替用户往系统自启列表里塞一项；
 * - 保存过一次 true 之后，重启应用仍要记得（否则每次开机都要重新勾）；
 * - 手改 settings.json 写进非布尔值时按关闭处理，不能把字符串当真值。
 */
describe('openAtLogin setting', () => {
  it('is off by default', () => {
    const state = sanitize({ version: 1, settings: {} })

    expect(state.settings.openAtLogin).toBe(false)
    expect(defaults().settings.openAtLogin).toBe(false)
  })

  it('keeps an explicit true across sanitize', () => {
    const state = sanitize({ settings: { openAtLogin: true } })

    expect(state.settings.openAtLogin).toBe(true)
  })

  it('treats a truthy non-boolean as off', () => {
    // 手改配置写进 "yes"/1 时不能当成开启：setLoginItemSettings 只认布尔语义。
    expect(sanitize({ settings: { openAtLogin: 'yes' } }).settings.openAtLogin).toBe(false)
    expect(sanitize({ settings: { openAtLogin: 1 } }).settings.openAtLogin).toBe(false)
  })

  it('writes through applySettingsUpdate only when the field is present', () => {
    const state = sanitize({ settings: {} })

    applySettingsUpdate(state.settings, { openAtLogin: true }, hooks)
    expect(state.settings.openAtLogin).toBe(true)

    applySettingsUpdate(state.settings, { notifyDesktop: true }, hooks)
    expect(state.settings.openAtLogin).toBe(true)

    applySettingsUpdate(state.settings, { openAtLogin: false }, hooks)
    expect(state.settings.openAtLogin).toBe(false)
  })
})

describe('login item bridge', () => {
  it('does not touch the OS when the host cannot manage it', async () => {
    const setLoginItemSettings = vi.fn()
    const getLoginItemSettings = vi.fn(() => ({ openAtLogin: false }))
    vi.resetModules()
    vi.doMock('electron', () => ({ app: { isPackaged: false, setLoginItemSettings } }))
    const module = await import('../src/main/login-item')

    expect(module.applyLoginItemEnabled(true)).toBe(false)
    expect(setLoginItemSettings).not.toHaveBeenCalled()
    vi.doUnmock('electron')
  })

  it('registers and reads the login item on a packaged build', async () => {
    const setLoginItemSettings = vi.fn()
    const getLoginItemSettings = vi.fn(() => ({ openAtLogin: true }))
    vi.resetModules()
    vi.doMock('electron', () => ({
      app: { isPackaged: true, setLoginItemSettings, getLoginItemSettings },
    }))
    const module = await import('../src/main/login-item')

    expect(module.applyLoginItemEnabled(true)).toBe(true)
    expect(setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true })
    // 系统里真实值优先于保存的期望值：用户可能在任务管理器里手动禁用过。
    expect(module.loginItemEnabled(false)).toBe(true)
    vi.doUnmock('electron')
  })

  it('falls back to the saved value when reading throws', async () => {
    vi.resetModules()
    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        setLoginItemSettings: () => {
          throw new Error('denied')
        },
        getLoginItemSettings: () => {
          throw new Error('denied')
        },
      },
    }))
    const module = await import('../src/main/login-item')

    expect(module.applyLoginItemEnabled(true)).toBe(false)
    expect(module.loginItemEnabled(true)).toBe(true)
    vi.doUnmock('electron')
  })
})
