import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let userDataDir = ''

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

import { AgentScheduler, MISSED_AFTER_MS, missedLongAgo } from '../src/main/scheduler'
import { Store } from '../src/main/store'
import type { RunEvent, ScheduledTask } from '../src/shared/types'

const cleanups: string[] = []

/**
 * Windows 上刚写完的目录偶尔会 ENOTEMPTY（句柄还没释放），重试几次即可；
 * 清理失败不该把已经通过的断言变成失败。
 */
async function removeTree(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt === 4) {
        if ((error as { code?: string }).code === 'ENOTEMPTY') return
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
}

afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await removeTree(dir)
  }
})

async function setup(): Promise<{ store: Store; sessionId: string }> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-catchup-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  const workspacePath = join(root, 'workspace')
  await mkdir(workspacePath, { recursive: true })
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  return { store, sessionId: session.id }
}

/** 只记录「排进队列」的调用；scheduler 只用得到这几个成员。 */
function fakeRunner(): {
  runner: { sendMessage: (sessionId: string, content: string, mode: string) => Promise<unknown> }
  sent: string[]
} {
  const sent: string[] = []
  return {
    sent,
    runner: {
      sendMessage: async (_sessionId: string, content: string) => {
        sent.push(content)
        return { ok: true }
      },
    },
  }
}

/** 读回一条任务的最新状态（store.scheduledTask 是私有的）。 */
function taskOf(store: Store, sessionId: string, taskId: string): ScheduledTask | undefined {
  return store.scheduledTasks(sessionId).find((task) => task.id === taskId)
}

describe('错过的那次怎么处理', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T08:00:00.000Z'))
  })

  it('只把迟到超过 5 分钟算成错过', () => {
    const planned = new Date(Date.now() - MISSED_AFTER_MS - 1_000).toISOString()
    expect(missedLongAgo(planned)).toBe(true)
    // 15 秒一跳的正常抖动、以及晚两分钟，都还是「这次」。
    expect(missedLongAgo(new Date(Date.now() - 2 * 60_000).toISOString())).toBe(false)
    expect(missedLongAgo(new Date(Date.now() + 60_000).toISOString())).toBe(false)
    expect(missedLongAgo('not-a-date')).toBe(false)
  })

  it('默认（不跳过）时错过的一次照样补跑，记 queued', async () => {
    const { store, sessionId } = await setup()
    const { runner, sent } = fakeRunner()
    const events: RunEvent[] = []
    const task = await store.addScheduledTask(sessionId, {
      content: '每天发布一条',
      kind: 'interval',
      intervalMinutes: 60,
    })
    // 把系统时间拨到 3 小时后：此刻这条已经错过很久（模拟关机/睡眠）。
    vi.setSystemTime(new Date(Date.now() + 3 * 3600_000))

    const scheduler = new AgentScheduler(store, runner as never, (event) => events.push(event))
    scheduler.start()
    scheduler.stop()
    await vi.waitFor(() => expect(sent.length).toBe(1))
    expect(sent[0]).toBe('每天发布一条')
    expect(taskOf(store, sessionId, task.id)?.lastStatus).toBe('queued')
  })

  it('开了「不补跑」时跳过并推进到下一次，历史里记 skipped', async () => {
    const { store, sessionId } = await setup()
    await store.updateSettings({ scheduledSkipMissed: true })
    const { runner, sent } = fakeRunner()
    const events: RunEvent[] = []
    const task = await store.addScheduledTask(sessionId, {
      content: '每天发布一条',
      kind: 'interval',
      intervalMinutes: 60,
    })
    vi.setSystemTime(new Date(Date.now() + 3 * 3600_000))

    const scheduler = new AgentScheduler(store, runner as never, (event) => events.push(event))
    scheduler.start()
    scheduler.stop()
    await vi.waitFor(() => expect(taskOf(store, sessionId, task.id)?.lastStatus).toBe('skipped'))

    // 关键：没有排进队列（内容已过期，事后补发反而有害）。
    expect(sent).toEqual([])
    const after = taskOf(store, sessionId, task.id)
    expect(after?.enabled).toBe(true)
    expect(Date.parse(after?.nextRunAt ?? '')).toBeGreaterThan(Date.now())
    expect(after?.runs?.[0]?.status).toBe('skipped')
    // 跳过要告诉用户一声，否则「到点没执行」在界面上没有任何痕迹。
    await vi.waitFor(() =>
      expect(
        events.some(
          (event) => event.type === 'notice' && (event as { topic?: string }).topic === 'schedule',
        ),
      ).toBe(true),
    )
  })

  it('一次性任务被跳过之后停用，不会在下一次 tick 再被判定一次', async () => {
    const { store, sessionId } = await setup()
    await store.updateSettings({ scheduledSkipMissed: true })
    const { runner, sent } = fakeRunner()
    const task = await store.addScheduledTask(sessionId, {
      content: '提醒我提交周报',
      kind: 'once',
      delayMinutes: 30,
    })
    vi.setSystemTime(new Date(Date.now() + 2 * 3600_000))

    const scheduler = new AgentScheduler(store, runner as never, () => undefined)
    scheduler.start()
    scheduler.stop()
    await vi.waitFor(() => expect(taskOf(store, sessionId, task.id)?.lastStatus).toBe('skipped'))

    const after = taskOf(store, sessionId, task.id)
    expect(after?.enabled).toBe(false)
    expect(sent).toEqual([])
    expect(store.dueScheduledTasks()).toEqual([])
  })

  it('跳过不算失败：连续失败计数被打断', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '每小时同步一次',
      kind: 'interval',
      intervalMinutes: 60,
    })
    await store.completeScheduledRun(task.id, 'failed', '网络不通')
    await store.completeScheduledRun(task.id, 'failed', '网络不通')
    await store.skipScheduledRun(task.id, '错过太久')
    const runs = taskOf(store, sessionId, task.id)?.runs ?? []
    expect(runs.map((run) => run.status)).toEqual(['skipped', 'failed', 'failed'])
    // 面板的 streak 只看开头连续的 failed，遇到 skipped 就停。
    expect(runs[0]?.status).not.toBe('failed')
  })
})
