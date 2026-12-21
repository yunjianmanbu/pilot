import { describe, expect, it } from 'vitest'
import {
  HEAVY_FRAME_CHARS,
  HEAVY_POLL_FACTOR,
  IDLE_POLL_MAX_MS,
  MAX_CAPTURE_WIDTH,
  MAX_QUALITY,
  MIN_BUDGET_QUALITY,
  MIN_CAPTURE_WIDTH,
  MIN_QUALITY,
  frameFingerprint,
  nextEncodeStep,
  nextPollDelay,
  planCapture,
} from '../src/main/plugins/host-desktop-frame'

// 2026-12-19 现场：远程桌面在 2x 高分屏上只抓到逻辑像素（1920 而不是 3840），
// 字边缘发糊；画面超过中继 1MB 上限时直接报错而不是降级。这里钉住换算与降级规则。
describe('planCapture: 物理像素', () => {
  it('2x 屏按物理像素抓取，不再只抓逻辑像素', () => {
    const plan = planCapture({ displayWidth: 1920, displayHeight: 1080, scaleFactor: 2, maxWidth: 2560 })
    expect(plan.pixelWidth).toBe(3840)
    expect(plan.pixelHeight).toBe(2160)
    expect(plan.targetWidth).toBe(2560)
    expect(plan.targetHeight).toBe(1440)
  })

  it('maxWidth 大于物理像素时不放大', () => {
    const plan = planCapture({ displayWidth: 1280, displayHeight: 720, scaleFactor: 1, maxWidth: 2560 })
    expect(plan.targetWidth).toBe(1280)
    expect(plan.targetHeight).toBe(720)
  })

  it('maxWidth / quality 越界时夹到允许范围，缺省值不变', () => {
    const plan = planCapture({ displayWidth: 1280, displayHeight: 720, maxWidth: 99999, quality: 500 })
    expect(plan.targetWidth).toBe(1280)
    expect(plan.quality).toBe(MAX_QUALITY)
    const small = planCapture({ displayWidth: 4000, displayHeight: 2000, maxWidth: 10, quality: 1 })
    expect(small.targetWidth).toBe(MIN_CAPTURE_WIDTH)
    expect(small.quality).toBe(MIN_QUALITY)
    const fallback = planCapture({ displayWidth: 1280, displayHeight: 720 })
    expect(fallback.targetWidth).toBe(1280)
    expect(fallback.quality).toBe(55)
  })

  it('scaleFactor 非法时按 1 处理，且永不超出 MAX_CAPTURE_WIDTH', () => {
    const plan = planCapture({ displayWidth: 1280, displayHeight: 720, scaleFactor: 0, maxWidth: 99999 })
    expect(plan.targetWidth).toBe(1280)
    expect(planCapture({ displayWidth: 9999, displayHeight: 9999, maxWidth: 99999 }).targetWidth).toBe(
      MAX_CAPTURE_WIDTH,
    )
  })
})

describe('nextEncodeStep: 预算降级', () => {
  it('先逐级降质量，到下限后才缩尺寸并回补质量', () => {
    let step = { width: 1600, height: 900, quality: 65 }
    const seen: string[] = []
    for (let i = 0; i < 20; i += 1) {
      const next = nextEncodeStep(step, 65)
      if (!next) break
      if (next.width === step.width) {
        // 同一尺寸内只降质量
        expect(next.quality).toBeLessThan(step.quality)
      } else {
        // 尺寸只在质量降到下限之后才变
        expect(step.quality).toBe(MIN_BUDGET_QUALITY)
      }
      step = next
      seen.push(`${step.width}x${step.height}@${step.quality}`)
    }
    expect(seen[0]).toBe('1600x900@55')
    expect(seen).toContain('1600x900@25')
    expect(seen).toContain('1280x720@55')
    expect(step.width).toBeLessThan(1600)
  })

  it('缩到宽度不足下限时返回 null，不会无限降级', () => {
    expect(nextEncodeStep({ width: MIN_CAPTURE_WIDTH, height: 200, quality: MIN_BUDGET_QUALITY }, 40)).toBeNull()
    expect(nextEncodeStep({ width: 350, height: 200, quality: MIN_BUDGET_QUALITY }, 40)).toBeNull()
  })

  it('缩尺寸时高度按原比例缩放', () => {
    const next = nextEncodeStep({ width: 1000, height: 500, quality: MIN_BUDGET_QUALITY }, 65)
    expect(next).toEqual({ width: 800, height: 400, quality: 55 })
  })
})

describe('frameFingerprint: 内容去重', () => {
  it('同一份像素与参数得到同一个 id', () => {
    const pixels = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
    expect(frameFingerprint(pixels, '1600x900@65')).toBe(frameFingerprint(pixels, '1600x900@65'))
  })

  it('像素变化或参数变化都会得到新的 id', () => {
    const a = new Uint8Array([1, 2, 3, 4])
    const b = new Uint8Array([1, 2, 3, 5])
    expect(frameFingerprint(a, '1600x900@65')).not.toBe(frameFingerprint(b, '1600x900@65'))
    expect(frameFingerprint(a, '1600x900@65')).not.toBe(frameFingerprint(a, '1024x576@45'))
  })
})

describe('nextPollDelay: 自适应拉帧节拍', () => {
  const idle = { baseMs: 60, unchanged: true, elapsedMs: 20, frameChars: 0 }

  it('画面静止时逐轮放大间隔并封顶在 IDLE_POLL_MAX_MS', () => {
    let current = 60
    const seen: number[] = []
    for (let i = 0; i < 8; i += 1) {
      current = nextPollDelay({ ...idle, currentMs: current })
      seen.push(current)
    }
    expect(seen[0]).toBe(96)
    expect(seen.every((value) => value >= 60 && value <= IDLE_POLL_MAX_MS)).toBe(true)
    expect(seen[seen.length - 1]).toBe(IDLE_POLL_MAX_MS)
  })

  it('画面一变立刻回到档位的基础间隔，不拖着固定 60ms 以上的延迟', () => {
    expect(nextPollDelay({ baseMs: 60, unchanged: false, elapsedMs: 30, frameChars: 80_000, currentMs: 350 })).toBe(60)
  })

  it('大帧或慢往返时放慢，但不超过基础间隔的 1.35 倍', () => {
    const heavy = { baseMs: 60, unchanged: false, elapsedMs: 40, frameChars: HEAVY_FRAME_CHARS + 1 }
    const first = nextPollDelay({ ...heavy, currentMs: 60 })
    const second = nextPollDelay({ ...heavy, currentMs: first })
    const third = nextPollDelay({ ...heavy, currentMs: second })
    expect(first).toBe(75)
    expect(second).toBe(Math.round(60 * HEAVY_POLL_FACTOR))
    expect(third).toBe(second)
    expect(nextPollDelay({ baseMs: 60, unchanged: false, elapsedMs: 200, frameChars: 80_000, currentMs: 60 })).toBe(75)
  })

  it('currentMs 低于基础间隔或非法时按基础间隔算', () => {
    expect(nextPollDelay({ baseMs: 30, unchanged: false, elapsedMs: 10, frameChars: 1000, currentMs: 5 })).toBe(30)
    expect(nextPollDelay({ baseMs: 30, unchanged: true, elapsedMs: 10, frameChars: 0, currentMs: Number.NaN })).toBe(48)
  })
})
