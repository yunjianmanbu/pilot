import { describe, expect, it } from 'vitest'
import {
  IDLE_POLL_MAX_MS,
  MAX_CAPTURE_WIDTH,
  MAX_QUALITY,
  MAX_SLOW_SCORE,
  MIN_BUDGET_QUALITY,
  MIN_CAPTURE_WIDTH,
  MIN_QUALITY,
  QUALITY_BY_SLOW_SCORE,
  frameFingerprint,
  nextEncodeStep,
  nextPollDelay,
  nextPollQuality,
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

  it('有变化的帧按目标周期补齐：往返不到周期就补差值', () => {
    expect(nextPollDelay({ baseMs: 60, unchanged: false, elapsedMs: 30, frameChars: 80_000, currentMs: 350 })).toBe(30)
    expect(nextPollDelay({ baseMs: 30, unchanged: false, elapsedMs: 10, frameChars: 1000, currentMs: 5 })).toBe(20)
  })

  it('往返已超过目标周期时回来立刻发下一帧，不再在往返之上再叠等待', () => {
    // 真机实测：1600 宽整帧往返 370–480ms，旧逻辑还要再等 base*1.25~1.35（约 65–70ms）。
    expect(nextPollDelay({ baseMs: 50, unchanged: false, elapsedMs: 420, frameChars: 220_000, currentMs: 50 })).toBe(0)
    expect(nextPollDelay({ baseMs: 60, unchanged: false, elapsedMs: 200, frameChars: 80_000, currentMs: 60 })).toBe(0)
  })

  it('currentMs 低于基础间隔或 elapsedMs 非法时按基础间隔算', () => {
    expect(nextPollDelay({ baseMs: 30, unchanged: false, elapsedMs: Number.NaN, frameChars: 1000, currentMs: 5 })).toBe(30)
    expect(nextPollDelay({ baseMs: 30, unchanged: true, elapsedMs: 10, frameChars: 0, currentMs: Number.NaN })).toBe(48)
  })
})

describe('nextPollQuality: 慢帧降质量、静止恢复', () => {
  it('连续慢帧逐级降质量并封顶在档位上限的最低系数', () => {
    let state = { quality: 78, slowScore: 0 }
    for (let i = 0; i < 6; i += 1) {
      state = nextPollQuality({ preset: 78, unchanged: false, elapsedMs: 400, frameChars: 150_000, slowScore: state.slowScore })
    }
    expect(state.slowScore).toBe(MAX_SLOW_SCORE)
    expect(state.quality).toBe(Math.round(78 * QUALITY_BY_SLOW_SCORE[MAX_SLOW_SCORE]))
    expect(state.quality).toBeLessThan(78)
  })

  it('快帧与静止逐轮恢复档位原画质', () => {
    let score = MAX_SLOW_SCORE
    for (let i = 0; i < MAX_SLOW_SCORE; i += 1) {
      score = nextPollQuality({ preset: 78, unchanged: false, elapsedMs: 100, frameChars: 4000, slowScore: score }).slowScore
    }
    expect(score).toBe(0)
    // 静止逐轮降一级慢度：降到 0 的那一轮才回到档位原画质。
    let idle = nextPollQuality({ preset: 78, unchanged: true, elapsedMs: 120, frameChars: 0, slowScore: MAX_SLOW_SCORE })
    expect(idle.slowScore).toBe(MAX_SLOW_SCORE - 1)
    expect(idle.quality).toBeLessThan(78)
    for (let i = 0; i < MAX_SLOW_SCORE; i += 1) {
      idle = nextPollQuality({ preset: 78, unchanged: true, elapsedMs: 120, frameChars: 0, slowScore: idle.slowScore })
    }
    expect(idle.slowScore).toBe(0)
    expect(idle.quality).toBe(78)
  })

  it('质量不低于 20、不高于档位上限，非法分数按 0 算', () => {
    const low = nextPollQuality({ preset: 20, unchanged: false, elapsedMs: 500, frameChars: 500_000, slowScore: MAX_SLOW_SCORE })
    expect(low.quality).toBe(20)
    const sharp = nextPollQuality({ preset: 88, unchanged: true, elapsedMs: 80, frameChars: 0, slowScore: Number.NaN })
    expect(sharp.quality).toBe(88)
    expect(sharp.slowScore).toBe(0)
  })
})
