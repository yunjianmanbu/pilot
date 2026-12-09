import { describe, expect, it, vi } from 'vitest'
import type { Store } from '../src/main/store'
import type { RunEvent } from '../src/shared/types'
import { AgentRunner } from '../src/main/agent/runner'

/**
 * 会话结束回收进程的装配层：`store` 通知「这些会话没了」→ runner 决定回收还是放过。
 *
 * 这一层不能只靠读代码确认，因为它有两个容易写错的方向：
 * - 设置关掉（`reapSessionProcesses === false`）时**不能**去停进程，否则用户在
 *   「运行参数」里关掉这个开关等于没关；
 * - 设置开着并真的停掉了进程时，要广播 `process.changed`，否则进程条还挂着
 *   已经不存在的进程，界面与事实不一致。
 */
function fakeStore(reap: boolean): {
  store: Store
  fire: (ids: string[]) => void
} {
  const handlers: Array<(ids: string[]) => void> = []
  const store = {
    settings: () => ({ reapSessionProcesses: reap }),
    onSessionsDropped: (handler: (ids: string[]) => void) => {
      handlers.push(handler)
    },
  } as unknown as Store
  return { store, fire: (ids) => handlers.forEach((handler) => handler(ids)) }
}

function runnerWith(reap: boolean, stopped: number) {
  const { store, fire } = fakeStore(reap)
  const events: RunEvent[] = []
  const runner = new AgentRunner(store, (event) => events.push(event))
  const stopSession = vi.fn(async (_id: string) => stopped)
  // processes 是 runner 自己 new 出来的实际进程管理器；这里换成假实现，
  // 测的是「决定回收与否」的逻辑，不是杀进程本身（那条在 processes.test.ts）。
  ;(runner as unknown as { processes: unknown }).processes = {
    stopSession,
    summaries: () => [],
  }
  return { runner, stopSession, events, fire }
}

describe('AgentRunner.reapSessionProcesses', () => {
  it('stops the session processes and reports the change when the setting is on', async () => {
    const { runner, stopSession, events } = runnerWith(true, 2)

    expect(await runner.reapSessionProcesses('session-a')).toBe(2)
    expect(stopSession).toHaveBeenCalledWith('session-a')
    expect(events.map((event) => event.type)).toEqual(['process.changed'])
  })

  it('leaves the processes alone when the user turned the setting off', async () => {
    const { runner, stopSession, events } = runnerWith(false, 2)

    expect(await runner.reapSessionProcesses('session-a')).toBe(0)
    expect(stopSession).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })

  it('reaps nothing (and stays quiet) when there is no process to stop', async () => {
    const { runner, events } = runnerWith(true, 0)

    expect(await runner.reapSessionProcesses('session-a')).toBe(0)
    expect(events).toEqual([])
  })

  it('reaps through the store hook when sessions are dropped', async () => {
    const { stopSession, fire, events } = runnerWith(true, 1)

    fire(['session-a', 'session-b'])
    // 回调里是 fire-and-forget（`void`），等一轮微任务让两次回收跑完。
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(stopSession.mock.calls.map(([id]) => id)).toEqual(['session-a', 'session-b'])
    expect(events.map((event) => event.type)).toEqual(['process.changed', 'process.changed'])
  })

  it('does not touch processes when sessions drop while the setting is off', async () => {
    const { stopSession, fire } = runnerWith(false, 1)

    fire(['session-a'])
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(stopSession).not.toHaveBeenCalled()
  })

  it('keeps a failed stop from escaping the store callback', async () => {
    const { runner, events } = runnerWith(true, 0)
    ;(runner as unknown as { processes: unknown }).processes = {
      stopSession: async () => {
        throw new Error('kill failed')
      },
      summaries: () => [],
    }

    await expect(runner.reapSessionProcesses('session-a')).resolves.toBe(0)
    expect(events).toEqual([])
  })
})
