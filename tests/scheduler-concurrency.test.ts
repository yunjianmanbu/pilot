// 多路并行：一次 tick 里到期的任务不再一条条排队等前一条跑完。
//
// 原来的写法是 `for (const task of due) await this.fireTask(task)`：前一条卡在
// 磁盘 IO 或某个会话的锁上时，后面已经到期的任务陪它一起等。现在由
// MAX_CONCURRENT_FIRES 个 worker 并行启动，并保留上限——开机补跑几十条时不至于
// 把 IO 与队列一次性打满。

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let userDataDir = ''
const cleanups: string[] = []

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getLocale: () => 'zh-CN',
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error('not available in tests')
    },
    decryptString: () => {
      throw new Error('not available in tests')
    },
  },
}))

import { Store } from '../src/main/store'
import { AgentScheduler, MAX_CONCURRENT_FIRES } from '../src/main/scheduler'

async function setup(sessionCount: number): Promise<{ store: Store; sessions: string[] }> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-sched-'))
  cleanups.push(root)
  userDataDir = join(root, 'userData')
  await mkdir(userDataDir, { recursive: true })
  const workspacePath = join(root, 'workspace')
  await mkdir(workspacePath, { recursive: true })

  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const sessions: string[] = []
  for (let index = 0; index < sessionCount; index += 1) {
    const session = await store.createSession(workspace.path)
    sessions.push(session.id)
  }
  return { store, sessions }
}

/** 每次 sendMessage 都挂住，直到测试手动放行——这样才能观察到「同时开始」。 */
function gatedRunner(): {
  runner: { sendMessage: (sessionId: string, content: string) => Promise<{ queued: boolean }> }
  started: string[]
  releaseOne: () => boolean
  releaseAll: () => void
} {
  const started: string[] = []
  const gates: Array<() => void> = []
  const runner = {
    sendMessage: (_sessionId: string, content: string) => {
      started.push(content)
      return new Promise<{ queued: boolean }>((resolve) => {
        gates.push(() => resolve({ queued: false }))
      })
    },
  }
  return {
    runner,
    started,
    releaseOne: () => {
      const gate = gates.shift()
      if (!gate) return false
      gate()
      return true
    },
    releaseAll: () => {
      while (gates.length > 0) gates.shift()?.()
    },
  }
}

afterEach(async () => {
  vi.useRealTimers()
  for (const dir of cleanups.splice(0)) {
    // 在飞的 fireTask 仍可能在写盘，Windows 下会报 ENOTEMPTY，重试几次。
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('AgentScheduler 并行启动到期任务', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T08:00:00.000Z'))
  })

  it('不同会话的多条任务同时开始，且一次不会超过并发上限', async () => {
    const total = MAX_CONCURRENT_FIRES + 2
    const { store, sessions } = await setup(total)
    for (const [index, sessionId] of sessions.entries()) {
      await store.addScheduledTask(sessionId, {
        content: `任务${index}`,
        kind: 'once',
        delayMinutes: 15,
      })
    }
    // 拨到全部到期之后，模拟「到点了」。
    vi.setSystemTime(new Date(Date.now() + 60 * 60_000))

    const { runner, started, releaseOne, releaseAll } = gatedRunner()
    const scheduler = new AgentScheduler(store, runner as never, () => undefined)
    scheduler.start()
    scheduler.stop()

    await vi.waitFor(() => expect(started.length).toBe(MAX_CONCURRENT_FIRES))
    // 上限生效：没人放行，就不该有第 MAX+1 条进来。
    expect(started.length).toBe(MAX_CONCURRENT_FIRES)

    // 放行一条，空出的 worker 立刻接手下一条。
    releaseOne()
    await vi.waitFor(() => expect(started.length).toBe(MAX_CONCURRENT_FIRES + 1))

    releaseAll()
    // 被放行的一条跑完后 worker 会接最后一批，所以第二次放行后才能全部收尾。
    await vi.waitFor(() => expect(started.length).toBe(total))
    releaseAll()
    await vi.waitFor(() => {
      const queued = sessions.flatMap((sessionId) =>
        store.scheduledTasks(sessionId).filter((task) => task.runs?.at(-1)?.status === 'queued'),
      )
      expect(queued).toHaveLength(total)
    })
  })

  it('一条任务失败不会拖住其余任务', async () => {
    const { store, sessions } = await setup(3)
    for (const [index, sessionId] of sessions.entries()) {
      await store.addScheduledTask(sessionId, {
        content: `任务${index}`,
        kind: 'once',
        delayMinutes: 15,
      })
    }
    vi.setSystemTime(new Date(Date.now() + 60 * 60_000))

    const calls: string[] = []
    const runner = {
      sendMessage: async (_sessionId: string, content: string) => {
        calls.push(content)
        if (content === '任务0') throw new Error('这个会话没工作区')
        return { queued: false }
      },
    }
    const scheduler = new AgentScheduler(store, runner as never, () => undefined)
    scheduler.start()
    scheduler.stop()

    await vi.waitFor(() => expect(calls).toHaveLength(3))
    // 等失败状态落盘，否则断言时 fireTask 可能还没写完。
    await vi.waitFor(() => {
      const failed = sessions.flatMap((sessionId) =>
        store.scheduledTasks(sessionId).filter((task) => task.runs?.at(-1)?.status === 'failed'),
      )
      expect(failed).toHaveLength(1)
    })
    const failed = sessions.flatMap((sessionId) =>
      store.scheduledTasks(sessionId).filter((task) => task.runs?.at(-1)?.status === 'failed'),
    )
    expect(failed[0]?.runs?.at(-1)?.detail).toContain('没工作区')
    // 其余两条照旧排队成功，不被这一条拖住。
    const queued = sessions.flatMap((sessionId) =>
      store.scheduledTasks(sessionId).filter((task) => task.runs?.at(-1)?.status === 'queued'),
    )
    expect(queued).toHaveLength(2)
  })
})
