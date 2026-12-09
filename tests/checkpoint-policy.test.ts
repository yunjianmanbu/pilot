import { beforeEach, describe, expect, it } from 'vitest'
import {
  clampIntervalMinutes,
  clearAutoSnapshotThrottle,
  decideAutoSnapshot,
  lastAutoSnapshotAt,
  normalizeCheckpointGranularity,
  reserveAutoSnapshot,
  type AutoSnapshotPolicy,
} from '../src/main/checkpoint-policy'

/**
 * 自动快照策略的判定表。
 *
 * 这里守的是「大工程上开工前那次几十秒的扫描到底还会不会发生」：策略是纯函数，
 * 所以每一种配置组合都能在这里复现结论，不必靠真跑一次大工作区去观察耗时。
 */

const MINUTE = 60_000

function policy(over: Partial<AutoSnapshotPolicy> = {}): AutoSnapshotPolicy {
  return {
    enabled: true,
    granularity: 'every-write',
    intervalMinutes: 10,
    shellCheckpoint: true,
    ...over,
  }
}

describe('自动快照：总开关', () => {
  it('关掉后任何触发点都不拍', () => {
    const off = policy({ enabled: false })
    expect(decideAutoSnapshot(off, 'prompt', null, 0)).toEqual({
      take: false,
      reason: 'disabled',
    })
    expect(decideAutoSnapshot(off, 'shell', null, 0)).toEqual({
      take: false,
      reason: 'disabled',
    })
    // 关掉优先于粒度：即使配了 interval 且早就过了间隔，也不许拍。
    expect(
      decideAutoSnapshot(policy({ enabled: false, granularity: 'interval' }), 'shell', 0, 1e9),
    ).toEqual({ take: false, reason: 'disabled' })
  })
})

describe('自动快照：every-write 粒度（原行为）', () => {
  it('运行前与 shell 前都拍', () => {
    const everyWrite = policy()
    expect(decideAutoSnapshot(everyWrite, 'prompt', null, 0)).toEqual({ take: true })
    expect(decideAutoSnapshot(everyWrite, 'shell', 0, 1)).toEqual({ take: true })
  })

  it('关掉「Shell 前创建回退点」只停 shell 那一半，运行前仍拍', () => {
    const partial = policy({ shellCheckpoint: false })
    expect(decideAutoSnapshot(partial, 'shell', null, 0)).toEqual({
      take: false,
      reason: 'shell-off',
    })
    expect(decideAutoSnapshot(partial, 'prompt', null, 0)).toEqual({ take: true })
  })
})

describe('自动快照：per-run 粒度', () => {
  it('运行前拍一次，同一轮里的 shell 不再拍', () => {
    const perRun = policy({ granularity: 'per-run' })
    expect(decideAutoSnapshot(perRun, 'prompt', null, 0)).toEqual({ take: true })
    expect(decideAutoSnapshot(perRun, 'shell', 0, 1)).toEqual({
      take: false,
      reason: 'per-run',
    })
    // shellCheckpoint 在这里没有意义：per-run 的语义就是「一轮一次」。
    expect(
      decideAutoSnapshot(policy({ granularity: 'per-run', shellCheckpoint: true }), 'shell', null, 0),
    ).toEqual({ take: false, reason: 'per-run' })
  })

  it('上一轮留下的时间戳不节流下一轮，每轮开头都会拍到', () => {
    const perRun = policy({ granularity: 'per-run' })
    expect(decideAutoSnapshot(perRun, 'prompt', 0, MINUTE)).toEqual({ take: true })
  })
})

describe('自动快照：interval 粒度', () => {
  it('间隔内跳过并给出还要等多久', () => {
    const byInterval = policy({ granularity: 'interval', intervalMinutes: 10 })
    const verdict = decideAutoSnapshot(byInterval, 'prompt', 0, 4 * MINUTE)
    expect(verdict.take).toBe(false)
    expect(verdict.take === false && verdict.reason).toBe('throttled')
    expect(verdict.take === false && verdict.waitMs).toBe(6 * MINUTE)
  })

  it('到了间隔就拍（边界取等号）', () => {
    const byInterval = policy({ granularity: 'interval', intervalMinutes: 10 })
    expect(decideAutoSnapshot(byInterval, 'prompt', 0, 9 * MINUTE).take).toBe(false)
    expect(decideAutoSnapshot(byInterval, 'prompt', 0, 10 * MINUTE)).toEqual({ take: true })
  })

  it('从没拍过（lastAt 为 null）时立刻拍，不受间隔限制', () => {
    const byInterval = policy({ granularity: 'interval', intervalMinutes: 240 })
    expect(decideAutoSnapshot(byInterval, 'prompt', null, 0)).toEqual({ take: true })
  })

  it('间隔配置非法时按 1 分钟下限算，不会退化成「每次都拍」', () => {
    const bogus = policy({ granularity: 'interval', intervalMinutes: Number.NaN })
    expect(decideAutoSnapshot(bogus, 'prompt', 0, 1).take).toBe(false)
    expect(decideAutoSnapshot(bogus, 'prompt', 0, MINUTE)).toEqual({ take: true })
  })
})

describe('自动快照：配置归一化', () => {
  it('未知粒度回落到 every-write，未知值不会被当成 less-often', () => {
    expect(normalizeCheckpointGranularity('per-run')).toBe('per-run')
    expect(normalizeCheckpointGranularity('interval')).toBe('interval')
    expect(normalizeCheckpointGranularity('every-write')).toBe('every-write')
    expect(normalizeCheckpointGranularity('never')).toBe('every-write')
    expect(normalizeCheckpointGranularity(undefined)).toBe('every-write')
  })

  it('间隔夹到 1–240 分钟并取整', () => {
    expect(clampIntervalMinutes(0)).toBe(1)
    expect(clampIntervalMinutes(-5)).toBe(1)
    expect(clampIntervalMinutes(7.4)).toBe(7)
    expect(clampIntervalMinutes(999)).toBe(240)
    expect(clampIntervalMinutes(Number.NaN)).toBe(1)
  })
})

describe('自动快照：同一工作区的预约表', () => {
  beforeEach(() => clearAutoSnapshotThrottle())

  it('决定要拍时立刻记账，后续触发点看到的是这一刻', () => {
    expect(lastAutoSnapshotAt('E:/big-project')).toBeNull()
    reserveAutoSnapshot('E:/big-project', 1000)
    expect(lastAutoSnapshotAt('E:/big-project')).toBe(1000)
  })

  it('按工作区分开记账，一个大工程不能把别的工作区也节流掉', () => {
    reserveAutoSnapshot('E:/big-project', 1000)
    expect(lastAutoSnapshotAt('E:/small-project')).toBeNull()
  })

  it('清空后回到冷启动状态', () => {
    reserveAutoSnapshot('E:/big-project', 1000)
    clearAutoSnapshotThrottle()
    expect(lastAutoSnapshotAt('E:/big-project')).toBeNull()
  })
})
