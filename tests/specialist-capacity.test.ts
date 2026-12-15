// 专员的资源余量：它手上还剩几个能派活的槽位。
//
// 专员是控制面，不亲自执行任务，它唯一要盯的数字就是余量。所以这里的断言都
// 围绕一件事：余量为 0 时不能继续硬塞，但也不能把任务当成失败丢掉。
//
// 纯函数，不需要 electron 也不需要盘：会话跑没跑由测试用集合注入。

import { describe, expect, it } from 'vitest'
import {
  SPECIALIST_PARALLEL_LIMIT,
  describeSpecialistCapacity,
  specialistCapacity,
  specialistParallelLimit,
} from '../src/main/agent/specialist-capacity'
import type { SpecialistDispatch } from '../src/shared/types'

function dispatch(
  partial: Partial<SpecialistDispatch> & { sessionId: string },
): SpecialistDispatch {
  return {
    id: partial.id ?? `d-${partial.sessionId}-${Math.random().toString(16).slice(2)}`,
    specialistId: partial.specialistId ?? 'spec-1',
    sessionId: partial.sessionId,
    workspacePath: partial.workspacePath ?? 'E:/repo',
    hostId: partial.hostId ?? '',
    targetName: partial.targetName ?? 'worker',
    content: partial.content ?? 'do the thing',
    source: partial.source ?? 'agent',
    createdAt: partial.createdAt ?? new Date(0).toISOString(),
    ...(partial.pending ? { pending: true } : {}),
  }
}

describe('specialistParallelLimit', () => {
  it('缺省两个槽位', () => {
    expect(specialistParallelLimit({})).toBe(SPECIALIST_PARALLEL_LIMIT)
    expect(SPECIALIST_PARALLEL_LIMIT).toBe(2)
  })

  it('记录里的值优先', () => {
    expect(specialistParallelLimit({ maxParallel: 4 })).toBe(4)
  })

  it('非法值与越界都落回可用档位', () => {
    expect(specialistParallelLimit({ maxParallel: 0 })).toBe(SPECIALIST_PARALLEL_LIMIT)
    expect(specialistParallelLimit({ maxParallel: -3 })).toBe(SPECIALIST_PARALLEL_LIMIT)
    expect(specialistParallelLimit({ maxParallel: Number.NaN })).toBe(SPECIALIST_PARALLEL_LIMIT)
    // 上限截断靠 store-schema 的 MAX_SPECIALIST_PARALLEL，这里只要不抛错、不放大。
    expect(specialistParallelLimit({ maxParallel: 999 })).toBeLessThanOrEqual(999)
  })
})

describe('specialistCapacity', () => {
  it('空专员：满额可用', () => {
    const capacity = specialistCapacity({
      specialist: {},
      dispatches: [],
      isRunning: () => false,
    })
    expect(capacity).toEqual({ limit: 2, running: 0, queued: 0, free: 2 })
  })

  it('在跑的派单按会话去重：同一会话两条只占一个槽', () => {
    const capacity = specialistCapacity({
      specialist: {},
      dispatches: [
        dispatch({ sessionId: 's1' }),
        dispatch({ sessionId: 's1' }),
        dispatch({ sessionId: 's2' }),
        dispatch({ sessionId: 's3' }), // 没在跑，不算占用
      ],
      isRunning: (id) => id === 's1' || id === 's2',
    })
    expect(capacity.running).toBe(2)
    expect(capacity.free).toBe(0)
  })

  it('排队中的派单计入 queued，并且同样吃掉余量', () => {
    const capacity = specialistCapacity({
      specialist: { maxParallel: 3 },
      dispatches: [
        dispatch({ sessionId: 's1' }),
        dispatch({ sessionId: '' , pending: true }),
      ],
      isRunning: (id) => id === 's1',
    })
    expect(capacity).toMatchObject({ limit: 3, running: 1, queued: 1, free: 1 })
  })

  it('排队超过上限时余量取 0，不出现负数', () => {
    const capacity = specialistCapacity({
      specialist: {},
      dispatches: [
        dispatch({ sessionId: 's1' }),
        dispatch({ sessionId: 's2' }),
        dispatch({ sessionId: '', pending: true }),
      ],
      isRunning: () => true,
    })
    expect(capacity.running).toBe(2)
    expect(capacity.queued).toBe(1)
    expect(capacity.free).toBe(0)
  })

  it('机器整体在忙只作为说明字段，不参与可用性判定', () => {
    const capacity = specialistCapacity({
      specialist: {},
      dispatches: [],
      isRunning: () => false,
      machineActiveRuns: 7,
    })
    expect(capacity.free).toBe(2)
    expect(capacity.machineActiveRuns).toBe(7)
  })
})

describe('describeSpecialistCapacity', () => {
  it('有余量时先说余量', () => {
    const text = describeSpecialistCapacity({ limit: 3, running: 1, queued: 0, free: 2 })
    expect(text).toBe('余量 2/3（在跑 1，排队 0）')
  })

  it('满额时明说没有余量并给出三个数字', () => {
    const text = describeSpecialistCapacity({
      limit: 2,
      running: 2,
      queued: 1,
      free: 0,
      machineActiveRuns: 4,
    })
    expect(text).toContain('没有余量')
    expect(text).toContain('上限 2')
    expect(text).toContain('排队 1')
    expect(text).toContain('本机此刻跑着 4 条会话')
  })
})
