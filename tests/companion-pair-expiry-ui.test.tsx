import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import {
  CompanionExpiredDevices,
  idleWarning,
} from '../src/renderer/src/components/CompanionDialog'
import type { CompanionExpiredPhone } from '../src/shared/types'

// 断言钉的是中文原文，先把语言固定住。
setLocale('zh-CN')

const DAY_MS = 24 * 60 * 60 * 1000
const iso = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString()

function record(overrides: Partial<CompanionExpiredPhone> = {}): CompanionExpiredPhone {
  return {
    phoneId: 'phone-0001',
    name: 'dev',
    lastSeen: iso(-40 * DAY_MS),
    expiredAt: iso(-1 * DAY_MS),
    reason: 'idle',
    ...overrides,
  }
}

describe('the removed-pairing list', () => {
  it('renders nothing when no record has been removed', () => {
    expect(renderToStaticMarkup(<CompanionExpiredDevices records={[]} />)).toBe('')
  })

  it('names the device, the reason and the day it was removed', () => {
    const day = new Date(Date.now() - DAY_MS)
    const label = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(
      day.getDate(),
    ).padStart(2, '0')}`

    const html = renderToStaticMarkup(<CompanionExpiredDevices records={[record()]} />)

    expect(html).toContain('已自动移除')
    // 用户看到的第一件事是「为什么」：7 天没连，记录被清了。
    expect(html).toContain('连续 7 天没有连接')
    expect(html).toContain('dev')
    expect(html).toContain(`已于 ${label} 移除`)
    expect(html).toContain('最后一次连接 40 天前')
    // 已经删掉的记录不该再给一个「解除配对」按钮。
    expect(html).not.toContain('解除配对')
  })
})

describe('the expiry warning on a live device', () => {
  it('stays quiet while there is plenty of time left', () => {
    expect(idleWarning(iso(5 * DAY_MS))).toBeNull()
    expect(idleWarning(iso(3 * DAY_MS))).toBeNull()
  })

  it('counts down once the deadline is within two days', () => {
    expect(idleWarning(iso(1.2 * DAY_MS))).toContain('2 天后将自动移除')
    expect(idleWarning(iso(0.4 * DAY_MS))).toContain('1 天后将自动移除')
  })

  it('says the record will go on the next connection once the deadline passed', () => {
    expect(idleWarning(iso(-1 * DAY_MS))).toContain('已过 7 天未连接')
  })

  it('ignores devices whose deadline is unknown', () => {
    expect(idleWarning(undefined)).toBeNull()
    expect(idleWarning('not-a-date')).toBeNull()
  })
})
