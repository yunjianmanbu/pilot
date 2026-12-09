import { describe, expect, it, vi } from 'vitest'
import {
  DEV_EXIT_MINUTES_ENV,
  MAX_DEV_EXIT_MINUTES,
  registerDevExitGuard,
} from '../src/main/dev-instance-guard'

function harness(overrides: Partial<Parameters<typeof registerDevExitGuard>[0]> = {}) {
  let fire: (() => void) | undefined
  const quit = vi.fn()
  const clearTimeoutFn = vi.fn()
  const setTimeoutFn = vi.fn((callback: () => void, _ms: number) => {
    fire = callback
    return 1 as unknown as ReturnType<typeof setTimeout>
  })
  const guard = registerDevExitGuard({
    isPackaged: false,
    env: { [DEV_EXIT_MINUTES_ENV]: '10' },
    quit,
    setTimeoutFn,
    clearTimeoutFn,
    ...overrides,
  })
  return { guard, quit, setTimeoutFn, clearTimeoutFn, fire: () => fire?.() }
}

describe('dev 实例自退守卫', () => {
  it('设置分钟数后按分钟排程，到点退出', () => {
    const { guard, quit, setTimeoutFn, fire } = harness()
    expect(guard?.minutes).toBe(10)
    expect(setTimeoutFn).toHaveBeenCalledWith(expect.any(Function), 600_000)
    expect(quit).not.toHaveBeenCalled()
    fire()
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('没设置环境变量时什么都不做（默认行为不变）', () => {
    const { guard, setTimeoutFn } = harness({ env: {} })
    expect(guard).toBeNull()
    expect(setTimeoutFn).not.toHaveBeenCalled()
  })

  it('打包版永远忽略这个开关', () => {
    const { guard, setTimeoutFn } = harness({ isPackaged: true })
    expect(guard).toBeNull()
    expect(setTimeoutFn).not.toHaveBeenCalled()
  })

  it.each(['', '  ', 'abc', '0', '-5', 'NaN'])('非法值 %j 不排程', (value) => {
    const { guard, setTimeoutFn } = harness({ env: { [DEV_EXIT_MINUTES_ENV]: value } })
    expect(guard).toBeNull()
    expect(setTimeoutFn).not.toHaveBeenCalled()
  })

  it('超过上限按一天封顶，避免手误写成超大值', () => {
    const { guard, setTimeoutFn } = harness({ env: { [DEV_EXIT_MINUTES_ENV]: '999999' } })
    expect(guard?.minutes).toBe(MAX_DEV_EXIT_MINUTES)
    expect(setTimeoutFn).toHaveBeenCalledWith(expect.any(Function), MAX_DEV_EXIT_MINUTES * 60_000)
  })

  it('cancel 之后计时器被清掉', () => {
    const { guard, clearTimeoutFn } = harness()
    guard?.cancel()
    expect(clearTimeoutFn).toHaveBeenCalledTimes(1)
  })
})
