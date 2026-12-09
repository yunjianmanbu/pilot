/**
 * 「没密钥，却点了发送」时说哪句话。
 *
 * 用户报的现象是：选好文件、写好指令、点发送 → 弹出一个设置框。真正的原因是
 * 发送被 `!hasKey` 拦下（`composer.tsx` 的 `submit`），而拦下后打开的是统一设置
 * 弹框——密钥输入框根本不在那里面（它在「模型」页）。人看到的就只是「莫名其妙
 * 弹出设置框」，看不出自己缺的是密钥。
 *
 * 这里钉住两句关键行为：
 * 1. 文案必须说清「去哪儿填」（模型页），而不是让人回到设置框里找；
 * 2. 「从没配过」与「配过但本机解不开」不能说同一句——后者在换电脑、重装、
 *    macOS 未签名构建丢 Keychain 条目时都会发生，用户会以为软件弄丢了他填的 Key。
 */
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { missingKeyNotice } from '../src/renderer/src/components/chat/composer-state'

setLocale('zh-CN')

describe('missingKeyNotice', () => {
  it('points at the model page instead of the settings dialog', () => {
    const text = missingKeyNotice('none')
    // 密钥输入框在「模型」页；说「设置」会把人再带回那个空面板。
    expect(text).toContain('模型')
    expect(text).not.toContain('设置')
  })

  it('tells a never-configured machine that no key is available yet', () => {
    expect(missingKeyNotice('none')).toContain('还没有可用的 API Key')
    // 缺省（老版本没传 keyState）按「没配过」处理，不能凭空说解不开。
    expect(missingKeyNotice(undefined)).toBe(missingKeyNotice('none'))
  })

  it('distinguishes a saved-but-unreadable key from a missing one', () => {
    const unreadable = missingKeyNotice('unreadable')
    expect(unreadable).not.toBe(missingKeyNotice('none'))
    // 已保存过密钥的人才需要知道「重填一次就好」，以及为什么突然读不出。
    expect(unreadable).toContain('重新填')
    expect(unreadable).toContain('解不开')
  })

  it('never leaks any key material into the notice', () => {
    for (const state of ['none', 'ok', 'unreadable', undefined] as const) {
      expect(missingKeyNotice(state)).not.toMatch(/sk-|[A-Za-z0-9]{20,}/)
    }
  })
})
