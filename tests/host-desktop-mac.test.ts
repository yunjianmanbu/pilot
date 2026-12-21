import { describe, expect, it } from 'vitest'
import {
  MAC_FLAG_COMMAND,
  MAC_FLAG_SHIFT,
  MAC_INPUT_SCRIPT,
  planMacInput,
} from '../src/main/plugins/host-desktop-mac'

// 2026-12-18 现场（mac-mini，macOS 26.5）：Pilot Dev 有辅助功能与屏幕录制授权，但
// `osascript -e 'tell application "System Events" to keystroke …'` 返回 code -1、
// stderr 为空（没有「自动化」授权）。同一台机器上 JXA 的 CGEventPost 能送达，
// 所以 macOS 注入改成纯 CGEvent：这里钉住生成的键码、修饰键 flags 与剪贴板回退。
describe('planMacInput: keyboard', () => {
  it('maps a single letter to its virtual key code without flags', () => {
    expect(planMacInput({ action: 'key', key: 'a' })).toEqual({
      kind: 'keys',
      steps: [{ code: 0, flags: 0 }],
    })
  })

  it('adds Shift for uppercase letters and shifted symbols', () => {
    expect(planMacInput({ action: 'key', key: 'A' })).toEqual({
      kind: 'keys',
      steps: [{ code: 0, flags: MAC_FLAG_SHIFT }],
    })
    expect(planMacInput({ action: 'key', key: '?' })).toEqual({
      kind: 'keys',
      steps: [{ code: 44, flags: MAC_FLAG_SHIFT }],
    })
  })

  it('maps cmd+c and named keys including f12', () => {
    expect(planMacInput({ action: 'key', key: 'cmd+c' })).toEqual({
      kind: 'keys',
      steps: [{ code: 8, flags: MAC_FLAG_COMMAND }],
    })
    expect(planMacInput({ action: 'key', key: 'Enter' })).toEqual({
      kind: 'keys',
      steps: [{ code: 36, flags: 0 }],
    })
    expect(planMacInput({ action: 'key', key: 'f12' })).toEqual({
      kind: 'keys',
      steps: [{ code: 111, flags: 0 }],
    })
  })

  it('rejects unknown modifiers', () => {
    expect(() => planMacInput({ action: 'key', key: 'hyper+a' })).toThrow('不认识这个修饰键')
  })

  it('types ASCII text as one step per character and newline as Return', () => {
    expect(planMacInput({ action: 'type', text: 'hi\n' })).toEqual({
      kind: 'keys',
      steps: [
        { code: 4, flags: 0 },
        { code: 34, flags: 0 },
        { code: 36, flags: 0 },
      ],
    })
  })

  it('falls back to clipboard paste when a character has no key code (CJK)', () => {
    expect(planMacInput({ action: 'type', text: '你好' })).toEqual({ kind: 'paste', text: '你好' })
  })

  it('throws when type has no text', () => {
    expect(() => planMacInput({ action: 'type', text: '' })).toThrow('需要 text')
  })
})

describe('planMacInput: mouse', () => {
  it('turns move/click into mouse plans with rounded coordinates', () => {
    expect(planMacInput({ action: 'move', x: 10.4, y: 20.6 })).toEqual({
      kind: 'mouse',
      action: 'move',
      x: 10,
      y: 21,
    })
    expect(planMacInput({ action: 'click', x: 5, y: 6, button: 'right' })).toEqual({
      kind: 'mouse',
      action: 'click',
      x: 5,
      y: 6,
      button: 'right',
    })
  })
})

describe('planMacInput: wheel', () => {
  it('turns wheel deltas (pixels, 120 per notch) into scroll lines in the opposite direction', () => {
    expect(planMacInput({ action: 'wheel', x: 100.2, y: 200.8, deltaY: 120 })).toEqual({
      kind: 'scroll',
      x: 100,
      y: 201,
      linesX: 0,
      linesY: -3,
    })
    expect(planMacInput({ action: 'wheel', x: 0, y: 0, deltaY: -120, deltaX: 120 })).toEqual({
      kind: 'scroll',
      x: 0,
      y: 0,
      linesX: -3,
      linesY: 3,
    })
  })

  it('never drops a small non-zero scroll: rounds it to at least one line', () => {
    expect(planMacInput({ action: 'wheel', x: 0, y: 0, deltaY: 10 })).toMatchObject({ linesY: -1 })
    expect(planMacInput({ action: 'wheel', x: 0, y: 0, deltaY: -10 })).toMatchObject({ linesY: 1 })
    expect(planMacInput({ action: 'wheel', x: 0, y: 0 })).toMatchObject({ linesX: 0, linesY: 0 })
  })
})

describe('MAC_INPUT_SCRIPT', () => {
  it('uses numeric CG constants (JXA does not expose the C enums)', () => {
    expect(MAC_INPUT_SCRIPT).not.toContain('$.kCG')
    expect(MAC_INPUT_SCRIPT).toContain('CGEventPost(0,')
  })

  it('posts scroll wheel events for wheel plans', () => {
    expect(MAC_INPUT_SCRIPT).toContain("plan.kind === 'scroll'")
    expect(MAC_INPUT_SCRIPT).toContain('CGEventCreateScrollWheelEvent')
  })
})
