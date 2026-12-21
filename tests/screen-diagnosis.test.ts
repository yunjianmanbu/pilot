import { describe, expect, it } from 'vitest'
import { describeScreenCaptureFailure, parseIoregScreenLocked } from '../src/main/plugins/screen-diagnosis'

// 2026-12-18 现场：mac-mini 上 TCC 已给 ScreenCapture 授权，但 ToDesk 发了
// SACLockScreenImmediate 把屏幕锁住，desktopCapturer.getSources 只抛
// `Failed to get sources.`。这里钉住「锁屏」与「休眠/权限」两种提示要分得开。
describe('parseIoregScreenLocked', () => {
  it(' recognises the text form printed by ioreg -n Root -d1', () => {
    const locked = [
      '+-o Root  <class IORegistryEntry, id 0x100000100>',
      '    {',
      '      "IOConsoleUsers" = ({...})',
      '      "CGSSessionScreenIsLocked" = Yes',
      '    }',
    ].join('\n')
    expect(parseIoregScreenLocked(locked)).toBe(true)
  })

  it('treats No, true-form and missing key correctly', () => {
    expect(parseIoregScreenLocked('"CGSSessionScreenIsLocked" = No')).toBe(false)
    expect(parseIoregScreenLocked('"CGSSessionScreenIsLocked" = true')).toBe(true)
    expect(parseIoregScreenLocked('"IOConsoleUsers" = (...)')).toBe(false)
    expect(parseIoregScreenLocked('')).toBe(false)
  })
})

describe('describeScreenCaptureFailure', () => {
  it('tells a macOS user to unlock the locked screen first', () => {
    const text = describeScreenCaptureFailure({ locked: true, platform: 'darwin' })
    expect(text).toContain('屏幕已锁定')
    expect(text).toContain('解锁')
  })

  it('falls back to sleep/permission hints when the screen is not locked', () => {
    const text = describeScreenCaptureFailure({ locked: false, platform: 'darwin' })
    expect(text).toContain('屏幕录制权限')
    expect(text).not.toContain('屏幕已锁定')
  })

  it('ignores the locked flag outside macOS', () => {
    const text = describeScreenCaptureFailure({ locked: true, platform: 'win32' })
    expect(text).toContain('屏幕录制权限')
    expect(text).not.toContain('屏幕已锁定')
  })
})
