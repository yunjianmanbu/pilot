import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MODEL_IDLE_REMINDER_MS, startModelIdleWatch } from '../src/main/agent/model-idle'

describe('startModelIdleWatch', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-29T08:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('默认阈值是两分钟', () => {
    expect(MODEL_IDLE_REMINDER_MS).toBe(120_000)
  })

  it('满阈值才提醒一次，之后从上次提醒起每满一个阈值再提醒', () => {
    const onIdle = vi.fn()
    const watch = startModelIdleWatch({ intervalMs: 120_000, onIdle })
    vi.advanceTimersByTime(119_000)
    expect(onIdle).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1_000)
    expect(onIdle).toHaveBeenCalledTimes(1)
    expect(onIdle).toHaveBeenLastCalledWith({ waitedMs: 120_000, intervalMs: 120_000 })
    // 20 秒后用户没操作（自动继续等待），不会立刻再提醒
    vi.advanceTimersByTime(20_000)
    expect(onIdle).toHaveBeenCalledTimes(1)
    // 从上次提醒起再满 120 秒才提醒第二次
    vi.advanceTimersByTime(99_000)
    expect(onIdle).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1_000)
    expect(onIdle).toHaveBeenCalledTimes(2)
    expect(onIdle).toHaveBeenLastCalledWith({ waitedMs: 240_000, intervalMs: 120_000 })
    watch.stop()
  })

  it('有增量回来就重新计时', () => {
    const onIdle = vi.fn()
    const watch = startModelIdleWatch({ intervalMs: 60_000, onIdle })
    vi.advanceTimersByTime(50_000)
    watch.touch()
    vi.advanceTimersByTime(50_000)
    expect(onIdle).not.toHaveBeenCalled()
    vi.advanceTimersByTime(10_000)
    expect(onIdle).toHaveBeenCalledTimes(1)
    expect(onIdle).toHaveBeenLastCalledWith({ waitedMs: 60_000, intervalMs: 60_000 })
    watch.stop()
  })

  it('stop 之后不再提醒', () => {
    const onIdle = vi.fn()
    const watch = startModelIdleWatch({ intervalMs: 10_000, onIdle })
    watch.stop()
    vi.advanceTimersByTime(100_000)
    expect(onIdle).not.toHaveBeenCalled()
  })

  it('阈值非正数时不提醒', () => {
    const onIdle = vi.fn()
    const watch = startModelIdleWatch({ intervalMs: 0, onIdle })
    vi.advanceTimersByTime(600_000)
    expect(onIdle).not.toHaveBeenCalled()
    watch.stop()
  })
})
