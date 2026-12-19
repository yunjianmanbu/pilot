import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

import { AgentScheduler, watchSignature, watchTarget } from '../src/main/scheduler'
import { Store } from '../src/main/store'
import type { RunEvent, ScheduledTask } from '../src/shared/types'

const cleanups: string[] = []

/** Windows 上刚写完的目录偶尔会 ENOTEMPTY（句柄还没释放），重试几次即可。 */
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

async function setup(): Promise<{ store: Store; sessionId: string; workspacePath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-watch-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  const workspacePath = join(root, 'workspace')
  await mkdir(join(workspacePath, 'src'), { recursive: true })
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  return { store, sessionId: session.id, workspacePath: workspace.path }
}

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
        return { queued: false }
      },
    },
  }
}

function taskOf(store: Store, sessionId: string, taskId: string): ScheduledTask | undefined {
  return store.scheduledTasks(sessionId).find((task) => task.id === taskId)
}

/** 只用来安放一个假的监听器，真正触发靠手动调用 queueWatchRun。 */
interface FakeEntryShape {
  signature: string
  watcher: { close: () => void }
  timer: NodeJS.Timeout | null
  debounce: number
  lastFireAt: number
  pending: Set<string>
  pendingDropped: number
}

interface FakeInternals {
  watchers: Map<string, FakeEntryShape>
  failures: Map<string, { signature: string; attempts: number; retryAt: number }>
  queueWatchRun: (taskId: string, eventType: string, filename: string | null) => void
  refreshWatchers: () => void
  closeWatchers: () => void
}

/** 私有方法没导出，测试通过这个方法拿到它们，避免每处各写一遍类型断言。 */
function internalsOf(scheduler: AgentScheduler): FakeInternals {
  return scheduler as unknown as FakeInternals
}

/**
 * 直接往 watchers 里放一个假的监听器，之后就靠 `queueWatchRun` 手动送事件，
 * 不用真的改文件——真改文件在 CI 上时序不稳。debounce 要和任务里的一致。
 */
function installFakeWatcher(
  scheduler: AgentScheduler,
  task: ScheduledTask,
  debounce: number,
): FakeInternals {
  const internal = internalsOf(scheduler)
  internal.watchers.set(task.id, {
    signature: watchSignature(task),
    watcher: { close: () => undefined },
    timer: null,
    debounce,
    lastFireAt: 0,
    pending: new Set<string>(),
    pendingDropped: 0,
  })
  return internal
}

describe('监听路径必须在工作区内', () => {
  it('相对路径解析到工作区内部', () => {
    const root = join(tmpdir(), 'ws')
    const { target, inside } = watchTarget(root, 'src/renderer')
    expect(inside).toBe(true)
    expect(target).toBe(join(root, 'src', 'renderer'))
  })

  it('`..` 与绝对路径都不在内部', () => {
    const root = join(tmpdir(), 'ws')
    expect(watchTarget(root, '../other').inside).toBe(false)
    expect(watchTarget(root, 'src/../../other').inside).toBe(false)
    expect(watchTarget(root, join(tmpdir(), 'elsewhere')).inside).toBe(false)
    // 前缀相同但并列的目录（C:\ws 与 C:\ws2）不能算进工作区。
    expect(watchTarget(root, `..${sep}ws2`).inside).toBe(false)
  })
})

describe('watch 任务的存储与调度', () => {
  it('存成相对路径、正斜杠，且不会被当成到期任务触发', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '改完就跑测试',
      kind: 'watch',
      watchPath: 'src\\main',
      watchDebounceMs: 1_500,
    })
    expect(task.watchPath).toBe('src/main')
    expect(task.watchDebounceMs).toBe(1_500)
    // 没有「下一次」：给一个远未来哨兵，且不参与到期轮询。
    expect(Date.parse(task.nextRunAt)).toBeGreaterThan(Date.now() + 300 * 24 * 3_600_000)
    expect(store.dueScheduledTasks()).toEqual([])
    expect(store.watchScheduledTasks().map((item) => item.id)).toEqual([task.id])
  })

  it('越界路径被拒绝，而不是存成一条永远不触发的任务', async () => {
    const { store, sessionId } = await setup()
    await expect(
      store.addScheduledTask(sessionId, {
        content: '不该建起来',
        kind: 'watch',
        watchPath: '../outside',
      }),
    ).rejects.toThrow(/相对路径/)
    await expect(
      store.addScheduledTask(sessionId, { content: '空路径', kind: 'watch' }),
    ).rejects.toThrow(/相对路径/)
    expect(store.scheduledTasks(sessionId)).toEqual([])
  })

  it('只给监听路径就自动切到 watch，并保留旧去抖时长', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '盯着构建产物',
      kind: 'interval',
      intervalMinutes: 30,
    })
    const updated = await store.updateScheduledTask(sessionId, task.id, { watchPath: 'dist' })
    expect(updated.kind).toBe('watch')
    expect(updated.watchPath).toBe('dist')
    expect(updated.watchDebounceMs).toBe(2_000)
    expect(updated.intervalMinutes).toBeUndefined()
  })

  it('重启读盘后 watch 字段仍在（只写不读等于重启即丢）', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '改完就跑测试',
      kind: 'watch',
      watchPath: 'src',
      watchDebounceMs: 5_000,
    })
    const reopened = new Store()
    await reopened.load()
    const loaded = reopened.scheduledTasks(sessionId).find((item) => item.id === task.id)
    expect(loaded?.kind).toBe('watch')
    expect(loaded?.watchPath).toBe('src')
    expect(loaded?.watchDebounceMs).toBe(5_000)
  })

  it('改时间被拒时任务保持原样，不留下半改的 kind', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '巡检部署状态',
      kind: 'interval',
      intervalMinutes: 30,
    })
    await expect(
      store.updateScheduledTask(sessionId, task.id, { kind: 'watch', watchPath: '../outside' }),
    ).rejects.toThrow(/相对路径/)
    const after = store.scheduledTasks(sessionId).find((item) => item.id === task.id)
    expect(after?.kind).toBe('interval')
    expect(after?.intervalMinutes).toBe(30)
    expect(after?.watchPath).toBeUndefined()
    // 半成品也不能被下一次落盘带走。
    const reopened = new Store()
    await reopened.load()
    const loaded = reopened.scheduledTasks(sessionId).find((item) => item.id === task.id)
    expect(loaded?.kind).toBe('interval')
    expect(loaded?.content).toBe('巡检部署状态')
  })

  it('无效 cron 被拒时内容也不该先改掉', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '巡检部署状态',
      kind: 'interval',
      intervalMinutes: 30,
    })
    await expect(
      store.updateScheduledTask(sessionId, task.id, { content: '改成新内容', cron: 'bad cron' }),
    ).rejects.toThrow()
    const after = store.scheduledTasks(sessionId).find((item) => item.id === task.id)
    expect(after?.content).toBe('巡检部署状态')
    expect(after?.kind).toBe('interval')
  })
})

describe('文件变化触发', () => {
  it('指纹含路径与去抖，改了就要重建监听', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '改完就跑测试',
      kind: 'watch',
      watchPath: 'src',
    })
    const before = watchSignature(task)
    expect(watchSignature({ ...task, watchPath: 'lib' })).not.toBe(before)
    expect(watchSignature({ ...task, watchDebounceMs: 9_000 })).not.toBe(before)
    expect(watchSignature({ ...task })).toBe(before)
  })

  it('一次编辑连报多个事件时只跑一次（去抖）', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T08:00:00.000Z'))
    const { store, sessionId } = await setup()
    const { runner, sent } = fakeRunner()
    const events: RunEvent[] = []
    const task = await store.addScheduledTask(sessionId, {
      content: '改完就跑测试',
      kind: 'watch',
      watchPath: 'src',
      watchDebounceMs: 1_000,
    })

    const scheduler = new AgentScheduler(store, runner as never, (event) => events.push(event))
    const internal = installFakeWatcher(scheduler, task, 1_000)

    // 保存 + 格式化 + 改名：三条事件落在同一个去抖窗口里。
    internal.queueWatchRun(task.id, 'change', 'src/a.ts')
    await vi.advanceTimersByTimeAsync(400)
    internal.queueWatchRun(task.id, 'change', 'src/a.ts')
    await vi.advanceTimersByTimeAsync(400)
    internal.queueWatchRun(task.id, 'rename', 'src/a.ts')
    await vi.advanceTimersByTimeAsync(400)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(1_200)

    expect(sent).toEqual(['改完就跑测试'])
    internal.closeWatchers()
  })

  it('触发的这次和到点触发一样记 queued 并发出变更事件', async () => {
    vi.useFakeTimers()
    const { store, sessionId } = await setup()
    const { runner, sent } = fakeRunner()
    const events: RunEvent[] = []
    const task = await store.addScheduledTask(sessionId, {
      content: '改完就跑测试',
      kind: 'watch',
      watchPath: 'src',
      watchDebounceMs: 300,
    })
    const scheduler = new AgentScheduler(store, runner as never, (event) => events.push(event))
    const internal = installFakeWatcher(scheduler, task, 300)

    internal.queueWatchRun(task.id, 'change', 'src/a.ts')
    await vi.advanceTimersByTimeAsync(400)

    expect(sent.length).toBe(1)
    expect(taskOf(store, sessionId, task.id)?.lastStatus).toBe('queued')
    expect(taskOf(store, sessionId, task.id)?.runs?.[0]?.status).toBe('queued')
    // 落盘是真实 IO（存盘 + 发事件），fake timer 推进完要再等一次微任务。
    await vi.waitFor(() =>
      expect(events.map((event) => event.type)).toContain('scheduled.changed'),
    )
    // 触发之后任务仍在监听，不会因为跑过一次就停用。
    expect(taskOf(store, sessionId, task.id)?.enabled).toBe(true)
    internal.closeWatchers()
  })
})

describe('监听建不起来时只告警一次并自动重试', () => {
  function warningsOf(events: RunEvent[]): string[] {
    return events.flatMap((event) => (event.type === 'notice' ? [event.message] : []))
  }

  it('路径还不存在：连跑几轮只报一条，之后静默等待重试', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T08:00:00.000Z'))
    const { store, sessionId } = await setup()
    const { runner } = fakeRunner()
    const events: RunEvent[] = []
    const task = await store.addScheduledTask(sessionId, {
      content: '生成后跑测试',
      kind: 'watch',
      // 目录还没创建：这是 watch 最常见的开局方式，也是建监听失败的主因。
      watchPath: 'generated',
    })
    const scheduler = new AgentScheduler(store, runner as never, (event) => events.push(event))
    const internal = internalsOf(scheduler)

    internal.refreshWatchers()
    await vi.advanceTimersByTimeAsync(15_000)
    internal.refreshWatchers()
    await vi.advanceTimersByTimeAsync(15_000)
    internal.refreshWatchers()

    const warnings = warningsOf(events)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('无法监听')
    expect(warnings[0]).toContain('自动重试')
    // 失败的任务不进 watchers，否则下一跳会被当成「已建好」而永远摇不到重试。
    expect(internal.watchers.size).toBe(0)
    internal.closeWatchers()
  })

  it('路径稍后创建出来，退避到点就自己接上', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T08:00:00.000Z'))
    const { store, sessionId, workspacePath } = await setup()
    const { runner } = fakeRunner()
    const events: RunEvent[] = []
    const task = await store.addScheduledTask(sessionId, {
      content: '生成后跑测试',
      kind: 'watch',
      watchPath: 'generated',
    })
    const scheduler = new AgentScheduler(store, runner as never, (event) => events.push(event))
    const internal = internalsOf(scheduler)

    internal.refreshWatchers()
    expect(internal.watchers.size).toBe(0)

    // 智能体把文件生成出来了，但这一跳还在退避期里，不该抢着重试。
    await mkdir(join(workspacePath, 'generated'), { recursive: true })
    internal.refreshWatchers()
    expect(internal.watchers.size).toBe(0)

    // 退避到点（最小 1 分钟）后自动接上，不需要用户去面板上点一下。
    await vi.advanceTimersByTimeAsync(60_000)
    internal.refreshWatchers()
    expect(internal.watchers.has(task.id)).toBe(true)
    // 接上之后不应该再多一条告警：用户没做错什么，只是文件晚到了。
    expect(warningsOf(events)).toHaveLength(1)
    internal.closeWatchers()
  })

  it('用户改了监听路径就作废退避，立刻按新路径重建', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T08:00:00.000Z'))
    const { store, sessionId } = await setup()
    const { runner } = fakeRunner()
    const events: RunEvent[] = []
    const task = await store.addScheduledTask(sessionId, {
      content: '生成后跑测试',
      kind: 'watch',
      watchPath: 'generated',
    })
    const scheduler = new AgentScheduler(store, runner as never, (event) => events.push(event))
    const internal = internalsOf(scheduler)

    internal.refreshWatchers()
    expect(warningsOf(events)).toHaveLength(1)

    // 改成一个已存在的目录：参数变了，退避记录作废，这一跳就该建起来。
    await store.updateScheduledTask(sessionId, task.id, { watchPath: 'src' })
    internal.refreshWatchers()
    expect(internal.watchers.has(task.id)).toBe(true)
    expect(warningsOf(events)).toHaveLength(1)
    internal.closeWatchers()
  })
})

describe('连续构建不把会话队列挤爆', () => {
  it('冷却期内的改动合并成一次触发，文件名一起报出', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T08:00:00.000Z'))
    const { store, sessionId } = await setup()
    const { runner, sent } = fakeRunner()
    const events: RunEvent[] = []
    const task = await store.addScheduledTask(sessionId, {
      content: '改完就跑测试',
      kind: 'watch',
      watchPath: 'src',
      watchDebounceMs: 1_000,
    })
    const scheduler = new AgentScheduler(store, runner as never, (event) => events.push(event))
    const internal = installFakeWatcher(scheduler, task, 1_000)

    internal.queueWatchRun(task.id, 'change', 'src/a.ts')
    await vi.advanceTimersByTimeAsync(1_200)
    expect(sent).toHaveLength(1)

    // 构建还在写文件：一秒后再来一条、再过一秒又来一条，都不该立刻再起一轮。
    internal.queueWatchRun(task.id, 'change', 'src/b.ts')
    await vi.advanceTimersByTimeAsync(1_000)
    internal.queueWatchRun(task.id, 'change', 'src/c.ts')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toHaveLength(1)

    // 冷却（60 秒）结束时合成一次，两个文件名都在同一条通知里。
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent).toHaveLength(2)
    const messages = events.flatMap((event) => (event.type === 'notice' ? [event.message] : []))
    expect(messages.some((message) => message.includes('src/b.ts') && message.includes('src/c.ts'))).toBe(
      true,
    )
    internal.closeWatchers()
  })

  it('同一文件的 change 与 rename 不重复计数', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T08:00:00.000Z'))
    const { store, sessionId } = await setup()
    const { runner } = fakeRunner()
    const events: RunEvent[] = []
    const task = await store.addScheduledTask(sessionId, {
      content: '改完就跑测试',
      kind: 'watch',
      watchPath: 'src',
      watchDebounceMs: 1_000,
    })
    const scheduler = new AgentScheduler(store, runner as never, (event) => events.push(event))
    const internal = installFakeWatcher(scheduler, task, 1_000)

    // 编辑器保存是「写临时文件 + 改名」，同一路径会连报 change / rename。
    internal.queueWatchRun(task.id, 'change', 'src/a.ts')
    internal.queueWatchRun(task.id, 'rename', 'src/a.ts')
    await vi.advanceTimersByTimeAsync(1_200)

    const messages = events.flatMap((event) => (event.type === 'notice' ? [event.message] : []))
    // 1 条「文件变化触发」，没有「等 2 个变化」这种虚胖计数。
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('src/a.ts')
    expect(messages[0]).not.toContain('个变化')
    // 事件类型不进通知：带上前缀就成了同一文件的两条，用户会以为变了两个文件。
    expect(messages[0]).not.toContain('change:')
    expect(messages[0]).not.toContain('rename:')
    internal.closeWatchers()
  })

  it('文件多到记不下时，通知里的总数仍然真实', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T08:00:00.000Z'))
    const { store, sessionId } = await setup()
    const { runner } = fakeRunner()
    const events: RunEvent[] = []
    const task = await store.addScheduledTask(sessionId, {
      content: '改完就跑测试',
      kind: 'watch',
      watchPath: 'src',
      watchDebounceMs: 1_000,
    })
    const scheduler = new AgentScheduler(store, runner as never, (event) => events.push(event))
    const internal = installFakeWatcher(scheduler, task, 1_000)

    // `git checkout` 换分支就是这样：几百个文件同时变。记下的有上限，总数不能跟着截断。
    for (let index = 0; index < 250; index += 1) {
      internal.queueWatchRun(task.id, 'change', `src/f${index}.ts`)
    }
    await vi.advanceTimersByTimeAsync(1_200)

    const messages = events.flatMap((event) => (event.type === 'notice' ? [event.message] : []))
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('等 250 个变化')
    internal.closeWatchers()
  })
})
