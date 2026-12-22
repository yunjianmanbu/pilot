import { describe, expect, it } from 'vitest'
import {
  decodeRemoteDesktopDataUrl,
  EMPTY_REMOTE_DESKTOP_BUFFER,
  pushRemoteDesktopFrame,
  type RemoteDesktopBuffer,
} from '../src/renderer/src/remote-desktop-buffer'
import type { RemoteDesktopFrame } from '../src/shared/types'

// 2026-12-21 实测：控制端远程桌面窗口在换帧瞬间会闪黑（每 90 秒约 7 帧、每帧 <50ms、
// 画面中下部 44% 是纯黑 #000000）。源端抓帧与链路正常，问题在「直接换 <img src>」：
// 新位图解码完之前露出舞台黑底。这里钉住双缓冲的换层规则与离屏解码的容错。

function frame(id: string, overrides: Partial<RemoteDesktopFrame> = {}): RemoteDesktopFrame {
  return {
    dataUrl: `data:image/jpeg;base64,${id}`,
    width: 100,
    height: 60,
    screenWidth: 100,
    screenHeight: 60,
    scaleFactor: 1,
    frameId: id,
    ...overrides,
  }
}

describe('pushRemoteDesktopFrame', () => {
  it('首帧上屏，没有上一帧可垫', () => {
    const next = frame('a')
    const out = pushRemoteDesktopFrame(EMPTY_REMOTE_DESKTOP_BUFFER, next)
    expect(out.current).toBe(next)
    expect(out.previous).toBeNull()
  })

  it('第二帧上屏时把旧帧退到底层', () => {
    const a = frame('a')
    const b = frame('b')
    const first = pushRemoteDesktopFrame(EMPTY_REMOTE_DESKTOP_BUFFER, a)
    const second = pushRemoteDesktopFrame(first, b)
    expect(second.current).toBe(b)
    expect(second.previous).toBe(a)
  })

  it('只保留上一帧，更早的帧被丢弃', () => {
    const a = frame('a')
    const b = frame('b')
    const c = frame('c')
    let buffer: RemoteDesktopBuffer = EMPTY_REMOTE_DESKTOP_BUFFER
    buffer = pushRemoteDesktopFrame(buffer, a)
    buffer = pushRemoteDesktopFrame(buffer, b)
    buffer = pushRemoteDesktopFrame(buffer, c)
    expect(buffer.current).toBe(c)
    expect(buffer.previous).toBe(b)
  })

  it('unchanged 帧不换层（dataUrl 为空，保留现有画面）', () => {
    const a = frame('a')
    const first = pushRemoteDesktopFrame(EMPTY_REMOTE_DESKTOP_BUFFER, a)
    const unchanged = frame('a', { dataUrl: '', unchanged: true })
    const out = pushRemoteDesktopFrame(first, unchanged)
    expect(out).toBe(first)
    expect(out.current).toBe(a)
    expect(out.previous).toBeNull()
  })

  it('空 dataUrl / null 帧不换层', () => {
    const first = pushRemoteDesktopFrame(EMPTY_REMOTE_DESKTOP_BUFFER, frame('a'))
    expect(pushRemoteDesktopFrame(first, frame('b', { dataUrl: '' }))).toBe(first)
    expect(pushRemoteDesktopFrame(first, null)).toBe(first)
    expect(pushRemoteDesktopFrame(first, undefined)).toBe(first)
  })

  it('同一张图再次到达时不换底层，只更新元数据', () => {
    const a = frame('a')
    const b = frame('b')
    const first = pushRemoteDesktopFrame(pushRemoteDesktopFrame(EMPTY_REMOTE_DESKTOP_BUFFER, a), b)
    const sameB = frame('b', { width: 200 })
    const out = pushRemoteDesktopFrame(first, sameB)
    expect(out.previous).toBe(a)
    expect(out.current).toBe(sameB)
  })

  it('同一对象重复推送时原样返回', () => {
    const a = frame('a')
    const first = pushRemoteDesktopFrame(EMPTY_REMOTE_DESKTOP_BUFFER, a)
    expect(pushRemoteDesktopFrame(first, a)).toBe(first)
  })
})

describe('decodeRemoteDesktopDataUrl', () => {
  it('解码完成返回 true', async () => {
    let seen = ''
    const ok = await decodeRemoteDesktopDataUrl('data:image/jpeg;base64,abc', async (src) => {
      seen = src
    })
    expect(ok).toBe(true)
    expect(seen).toBe('data:image/jpeg;base64,abc')
  })

  it('解码失败返回 false 而不抛出（调用方照常上屏）', async () => {
    const ok = await decodeRemoteDesktopDataUrl('data:image/jpeg;base64,bad', async () => {
      throw new Error('decode failed')
    })
    expect(ok).toBe(false)
  })

  it('解码函数同步抛错也算失败而不抛出', async () => {
    const ok = await decodeRemoteDesktopDataUrl('data:image/jpeg;base64,bad', () => {
      throw new Error('boom')
    })
    expect(ok).toBe(false)
  })

  it('空 dataUrl 不调用解码，直接返回 false', async () => {
    let calls = 0
    const ok = await decodeRemoteDesktopDataUrl('', async () => {
      calls += 1
    })
    expect(ok).toBe(false)
    expect(calls).toBe(0)
  })
})
