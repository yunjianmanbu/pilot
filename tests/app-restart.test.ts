import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppRestartScheduler } from '../src/main/app-restart'

// 「无任务时重启」的排定器：直接测纯逻辑，不碰 electron。
describe('AppRestartScheduler', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('空闲时立即重启，回复里就带排定状态', () => {
    vi.useFakeTimers()
    let relaunched = 0
    const scheduler = new AppRestartScheduler({
      busyCount: () => 0,
      relaunch: () => {
        relaunched += 1
      },
    })
    const reply = scheduler.restartWhenIdle()
    expect(reply.ok).toBe(true)
    expect(reply.state.restartWhenIdle).toBe(true)
    expect(reply.state.activeRuns).toBe(0)
    vi.advanceTimersByTime(650)
    expect(relaunched).toBe(1)
    scheduler.dispose()
  })

  it('有任务时排队，忙数归零后重启', () => {
    vi.useFakeTimers()
    let busy = 2
    let relaunched = 0
    const scheduler = new AppRestartScheduler({
      busyCount: () => busy,
      relaunch: () => {
        relaunched += 1
      },
    })
    const reply = scheduler.restartWhenIdle()
    expect(reply.ok).toBe(false)
    expect(reply.state.restartWhenIdle).toBe(true)
    expect(reply.state.activeRuns).toBe(2)
    vi.advanceTimersByTime(5000)
    expect(relaunched).toBe(0)
    busy = 0
    vi.advanceTimersByTime(2100)
    vi.advanceTimersByTime(650)
    expect(relaunched).toBe(1)
    scheduler.dispose()
  })

  it('取消排定后不再重启，状态回到未排定', () => {
    vi.useFakeTimers()
    let busy = 1
    let relaunched = 0
    const scheduler = new AppRestartScheduler({
      busyCount: () => busy,
      relaunch: () => {
        relaunched += 1
      },
    })
    scheduler.restartWhenIdle()
    const cancelled = scheduler.cancelRestartWhenIdle()
    expect(cancelled.state.restartWhenIdle).toBe(false)
    busy = 0
    vi.advanceTimersByTime(10_000)
    expect(relaunched).toBe(0)
    scheduler.dispose()
  })

  it('重复排定只有一个轮询器，重启失败后可以再排一次', () => {
    vi.useFakeTimers()
    let busy = 1
    let attempts = 0
    const scheduler = new AppRestartScheduler({
      busyCount: () => busy,
      relaunch: () => {
        attempts += 1
        if (attempts === 1) throw new Error('relaunch failed')
      },
    })
    scheduler.restartWhenIdle()
    scheduler.restartWhenIdle()
    busy = 0
    vi.advanceTimersByTime(2100)
    vi.advanceTimersByTime(650)
    expect(attempts).toBe(1)
    expect(scheduler.state().restartWhenIdle).toBe(false)
    const second = scheduler.restartWhenIdle()
    expect(second.ok).toBe(true)
    vi.advanceTimersByTime(650)
    expect(attempts).toBe(2)
    scheduler.dispose()
  })
})
