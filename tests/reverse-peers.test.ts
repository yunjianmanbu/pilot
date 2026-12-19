import { describe, expect, it } from 'vitest'
import { reversePeerViews } from '../src/main/companion/reverse-peers'
import type { StoredPhone } from '../src/main/companion/types'

function phone(overrides: Partial<StoredPhone> = {}): StoredPhone {
  return {
    phoneId: 'phone-1',
    name: '我的 Mac',
    platform: 'desktop',
    tokenHash: 'hash',
    pcToPhone: 'a',
    phoneToPc: 'b',
    outSeq: 1,
    inSeq: 0,
    pairedAt: '2026-11-01T00:00:00.000Z',
    lastSeen: null,
    ...overrides,
  }
}

describe('reversePeerViews：已允许反控本机的 Pilot', () => {
  it('只列出 reverse === true 的配对记录', () => {
    const phones = {
      'phone-1': phone({ phoneId: 'phone-1', reverse: true }),
      'phone-2': phone({ phoneId: 'phone-2', name: '办公室电脑' }),
    }
    const list = reversePeerViews(phones, () => false)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ phoneId: 'phone-1', name: '我的 Mac', online: false })
  })

  it('在线状态按连接表给出，没名字时退回 phoneId', () => {
    const phones = {
      'phone-1': phone({ phoneId: 'phone-1', name: '', reverse: true }),
    }
    const list = reversePeerViews(phones, (id) => id === 'phone-1')
    expect(list[0]).toMatchObject({ phoneId: 'phone-1', name: 'phone-1', online: true })
  })

  it('接入时间越近排越前', () => {
    const phones = {
      a: phone({ phoneId: 'a', reverse: true, pairedAt: '2026-01-01T00:00:00.000Z' }),
      b: phone({ phoneId: 'b', reverse: true, pairedAt: '2026-12-01T00:00:00.000Z' }),
    }
    expect(reversePeerViews(phones, () => false).map((peer) => peer.phoneId)).toEqual(['b', 'a'])
  })

  it('没有任何配对记录时返回空数组', () => {
    expect(reversePeerViews({}, () => false)).toEqual([])
  })
})
