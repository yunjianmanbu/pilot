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

import { Store } from '../src/main/store'
import { MAX_SCHEDULED_RUNS } from '../src/main/store-schema'

const cleanups: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function setup(): Promise<{ store: Store; sessionId: string }> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-schedule-'))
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

describe('Store scheduled tasks', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T08:00:00.000Z'))
  })

  it('schedules once, interval and daily tasks', async () => {
    const { store, sessionId } = await setup()

    const once = await store.addScheduledTask(sessionId, {
      content: '  检查  构建  ',
      kind: 'once',
      delayMinutes: 15,
    })
    expect(once.content).toBe('检查 构建')
    expect(once.enabled).toBe(true)
    expect(Date.parse(once.nextRunAt) - Date.now()).toBe(15 * 60_000)

    const interval = await store.addScheduledTask(sessionId, {
      content: '轮询部署状态',
      kind: 'interval',
      intervalMinutes: 45,
    })
    expect(interval.intervalMinutes).toBe(45)
    expect(Date.parse(interval.nextRunAt) - Date.now()).toBe(45 * 60_000)

    const daily = await store.addScheduledTask(sessionId, {
      content: '生成日报',
      kind: 'daily',
      timeOfDay: '09:30',
    })
    expect(daily.timeOfDay).toBe('09:30')
    const nextDaily = new Date(daily.nextRunAt)
    expect(nextDaily.getHours()).toBe(9)
    expect(nextDaily.getMinutes()).toBe(30)
    expect(nextDaily.getTime()).toBeGreaterThan(Date.now())

    expect(store.scheduledTasks(sessionId).map((task) => task.id)).toEqual([
      once.id,
      interval.id,
      daily.id,
    ])
  })

  it('honors a daily start date so a future task does not fire today', async () => {
    const { store, sessionId } = await setup()
    // 系统时间固定为 2026-03-01 08:00 UTC；本地时区在两个用例里保持一致，
    // 因此只用「同一天 vs 次日」这种时区无关的比较。
    const today = new Date()
    const localDay = (date: Date): string =>
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
        date.getDate(),
      ).padStart(2, '0')}`
    const tomorrowDate = new Date(today)
    tomorrowDate.setDate(tomorrowDate.getDate() + 1)
    const tomorrow = localDay(tomorrowDate)

    const fromTomorrow = await store.addScheduledTask(sessionId, {
      content: '每天 20:00 发布小红书',
      kind: 'daily',
      timeOfDay: '20:00',
      startDate: tomorrow,
    })
    expect(fromTomorrow.startDate).toBe(tomorrow)
    const next = new Date(fromTomorrow.nextRunAt)
    expect(localDay(next)).toBe(tomorrow)
    expect(next.getHours()).toBe(20)
    expect(next.getMinutes()).toBe(0)

    // 起始日就是今天且时刻已过：该推到明天，而不是等到明天的起始日又重新算。
    const startedToday = await store.addScheduledTask(sessionId, {
      content: '今天开始每天 00:05',
      kind: 'daily',
      timeOfDay: '00:05',
      startDate: localDay(today),
    })
    expect(Date.parse(startedToday.nextRunAt)).toBeGreaterThan(Date.now())

    // 起始日在过去：不拖累排期，按常规下一次触发。
    const pastStart = await store.addScheduledTask(sessionId, {
      content: '从过去某天起每天 12:30',
      kind: 'daily',
      timeOfDay: '12:30',
      startDate: '2020-01-01',
    })
    expect(Date.parse(pastStart.nextRunAt)).toBeGreaterThan(Date.now())
  })

  it('rejects a malformed daily start date', async () => {
    const { store, sessionId } = await setup()
    await expect(
      store.addScheduledTask(sessionId, {
        content: '每天 20:00',
        kind: 'daily',
        timeOfDay: '20:00',
        startDate: '2026/11/25',
      }),
    ).rejects.toThrow('起始日期')
    // 2 月 31 日这种不存在的日期也要拒掉，否则会静默滚到 3 月 3 日。
    await expect(
      store.addScheduledTask(sessionId, {
        content: '每天 20:00',
        kind: 'daily',
        timeOfDay: '20:00',
        startDate: '2026-02-31',
      }),
    ).rejects.toThrow('起始日期')
  })

  it('keeps the start date when only the content is edited', async () => {
    const { store, sessionId } = await setup()
    const created = await store.addScheduledTask(sessionId, {
      content: '每天 20:00 发布小红书',
      kind: 'daily',
      timeOfDay: '20:00',
      startDate: '2026-03-05',
    })
    const edited = await store.updateScheduledTask(sessionId, created.id, {
      content: '每天 20:00 发布小红书（图文）',
    })
    expect(edited.startDate).toBe('2026-03-05')
    // 只改时刻时，起始日仍然生效，否则会把任务拉回今天。
    const retimed = await store.updateScheduledTask(sessionId, created.id, { timeOfDay: '21:15' })
    expect(retimed.startDate).toBe('2026-03-05')
    expect(retimed.timeOfDay).toBe('21:15')
    expect(new Date(retimed.nextRunAt).getHours()).toBe(21)
  })

  it('moves a finished one-off task to a new time and re-arms it', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '一次性巡检',
      kind: 'once',
      delayMinutes: 5,
    })
    vi.setSystemTime(new Date('2026-03-01T08:06:00.000Z'))
    const done = await store.completeScheduledRun(task.id, 'queued')
    expect(done?.enabled).toBe(false)
    expect(done?.runs).toHaveLength(1)

    // 改时间 = 改这一条任务本身：id、运行历史、列表位置都不变。
    const moved = await store.updateScheduledTask(sessionId, task.id, { runAt: '2026-03-02 09:00' })
    expect(moved.id).toBe(task.id)
    expect(moved.runs).toHaveLength(1)
    expect(moved.lastStatus).toBe('queued')
    expect(moved.nextRunAt && new Date(moved.nextRunAt).getDate()).toBe(2)
    expect(new Date(moved.nextRunAt).getHours()).toBe(9)
    // 跑完停用的一次性任务改时间后必须重新生效，否则「改了但不会触发」。
    expect(moved.enabled).toBe(true)

    // 同一请求里显式说「保持暂停」时不能替用户打开。
    vi.setSystemTime(new Date('2026-03-02T10:00:00.000Z'))
    const paused = await store.updateScheduledTask(sessionId, task.id, {
      runAt: '2026-03-03 09:00',
      enabled: false,
    })
    expect(paused.enabled).toBe(false)
  })

  it('keeps the weekday field when only the time of day changes', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '工作日 9 点写晨报',
      kind: 'cron',
      cron: '0 9 * * 1-5',
    })
    // 改时间时往往只说「改成 10:30」、不给完整表达式：这时改的是分/时两段，
    // 日/月/周必须原样保留，否则会从「工作日」静默变成「每天」。
    const retimed = await store.updateScheduledTask(sessionId, task.id, { timeOfDay: '10:30' })
    expect(retimed.id).toBe(task.id)
    expect(retimed.kind).toBe('cron')
    expect(retimed.cron).toBe('30 10 * * 1-5')
    const next = new Date(retimed.nextRunAt)
    expect(next.getHours()).toBe(10)
    expect(next.getMinutes()).toBe(30)
    expect(next.getDay()).toBeGreaterThanOrEqual(1)
    expect(next.getDay()).toBeLessThanOrEqual(5)
  })

  it('runs a cron task by its expression and advances to the next match', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '每天 9 点写晨报',
      kind: 'cron',
      cron: '0 9 * * *',
    })
    expect(task.cron).toBe('0 9 * * *')
    const first = new Date(task.nextRunAt)
    // 系统时间固定为 08:00 之后不一定：只断言落在表达式给定的时刻且在未来。
    expect(first.getHours()).toBe(9)
    expect(first.getMinutes()).toBe(0)
    expect(first.getTime()).toBeGreaterThan(Date.now())

    // 到点触发后按表达式重算下一次，而不是「上次 + 固定间隔」。
    vi.setSystemTime(new Date(first.getTime() + 60_000))
    const after = await store.completeScheduledRun(task.id, 'queued')
    expect(after?.kind).toBe('cron')
    expect(after?.cron).toBe('0 9 * * *')
    const next = new Date(after!.nextRunAt)
    expect(next.getHours()).toBe(9)
    expect(next.getMinutes()).toBe(0)
    expect(next.getTime()).toBeGreaterThan(first.getTime())
    expect(next.getDate()).not.toBe(first.getDate())

    // 只改表达式时也要按新节奏重算下一次。
    const retimed = await store.updateScheduledTask(sessionId, task.id, { cron: '30 7 * * *' })
    expect(retimed.cron).toBe('30 7 * * *')
    const atSeven = new Date(retimed.nextRunAt)
    expect(atSeven.getHours()).toBe(7)
    expect(atSeven.getMinutes()).toBe(30)

    // 从旧形态（daily）改成 cron 时只给表达式，也要真的换成 cron 节奏。
    const legacy = await store.addScheduledTask(sessionId, {
      content: '旧形态日报',
      kind: 'daily',
      timeOfDay: '18:00',
    })
    const converted = await store.updateScheduledTask(sessionId, legacy.id, { cron: '0 6 * * 1' })
    expect(converted.kind).toBe('cron')
    expect(converted.cron).toBe('0 6 * * 1')
    expect(converted.timeOfDay).toBeUndefined()
    expect(new Date(converted.nextRunAt).getDay()).toBe(1)

    // 读回后表达式仍然在，否则重启就丢掉调度节奏。
    const reloaded = new Store()
    await reloaded.load()
    const persisted = reloaded.allScheduledTasks()
    expect(persisted.map((entry) => entry.cron).sort()).toEqual(['0 6 * * 1', '30 7 * * *'])
  })

  it('rejects a cron task with a missing or malformed expression', async () => {
    const { store, sessionId } = await setup()
    await expect(
      store.addScheduledTask(sessionId, { content: '缺表达式', kind: 'cron' }),
    ).rejects.toThrow('请填写 cron 表达式')
    await expect(
      store.addScheduledTask(sessionId, { content: '乱写', kind: 'cron', cron: '每天9点' }),
    ).rejects.toThrow('cron 要 5 段')
    expect(store.allScheduledTasks()).toHaveLength(0)
  })

  it('rejects invalid content and daily times', async () => {
    const { store, sessionId } = await setup()

    await expect(
      store.addScheduledTask(sessionId, {
        content: '   ',
        kind: 'once',
        delayMinutes: 10,
      }),
    ).rejects.toThrow('不能为空')

    await expect(
      store.addScheduledTask(sessionId, {
        content: '日报',
        kind: 'daily',
        timeOfDay: '9:30',
      }),
    ).rejects.toThrow('每天执行的时间')
  })

  it('marks due tasks, disables once tasks and advances recurring tasks', async () => {
    const { store, sessionId } = await setup()
    const once = await store.addScheduledTask(sessionId, {
      content: '一次性检查',
      kind: 'once',
      delayMinutes: 5,
    })
    const interval = await store.addScheduledTask(sessionId, {
      content: '周期检查',
      kind: 'interval',
      intervalMinutes: 30,
    })

    expect(store.dueScheduledTasks()).toHaveLength(0)
    const later = Date.now() + 31 * 60_000
    expect(store.dueScheduledTasks(later).map((task) => task.id).sort()).toEqual(
      [once.id, interval.id].sort(),
    )

    const completedOnce = await store.completeScheduledRun(once.id, 'queued')
    expect(completedOnce?.enabled).toBe(false)
    expect(completedOnce?.lastStatus).toBe('queued')
    expect(store.dueScheduledTasks(later).map((task) => task.id)).toEqual([interval.id])

    const completedInterval = await store.completeScheduledRun(interval.id, 'failed', '队列已满')
    expect(completedInterval?.enabled).toBe(true)
    expect(completedInterval?.lastStatus).toBe('failed')
    expect(completedInterval?.lastError).toBe('队列已满')
    expect(Date.parse(completedInterval!.nextRunAt)).toBe(Date.now() + 30 * 60_000)
  })

  it('keeps a bounded trigger history for each task', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '巡检部署状态',
      kind: 'interval',
      intervalMinutes: 30,
    })
    for (let index = 0; index < 12; index += 1) {
      vi.setSystemTime(new Date(`2026-03-01T09:${String(index).padStart(2, '0')}:00.000Z`))
      const failed = index === 3
      await store.completeScheduledRun(
        task.id,
        failed ? 'failed' : 'queued',
        failed ? '队列已满' : undefined,
      )
    }

    const stored = store.allScheduledTasks()[0]!
    // 只留最近 10 次，新的在前：任务不会跑一次就胀大一份状态文件。
    expect(stored.runs).toHaveLength(MAX_SCHEDULED_RUNS)
    expect(stored.runs![0]!.at).toBe('2026-03-01T09:11:00.000Z')
    expect(stored.runs![0]!.status).toBe('queued')
    expect(stored.runs![0]!.detail).toBeUndefined()
    expect(stored.runs!.some((run) => run.status === 'failed' && run.detail === '队列已满')).toBe(
      true,
    )
    // 最早那条已经被裁掉。
    expect(stored.runs!.some((run) => run.at === '2026-03-01T09:00:00.000Z')).toBe(false)

    // 历史要能过一遍落盘/读回：读回来时脏条目被丢掉，条数上限仍然成立。
    const reloaded = new Store()
    await reloaded.load()
    const after = reloaded.allScheduledTasks()[0]!
    expect(after.runs).toHaveLength(MAX_SCHEDULED_RUNS)
    expect(after.runs![0]!.at).toBe(stored.runs![0]!.at)
  })

  it('re-enabling an expired once task moves it into the future', async () => {
    const { store, sessionId } = await setup()
    const once = await store.addScheduledTask(sessionId, {
      content: '补跑检查',
      kind: 'once',
      delayMinutes: 5,
    })
    await store.updateScheduledTask(sessionId, once.id, { enabled: false })
    vi.setSystemTime(new Date('2026-03-01T09:00:00.000Z'))

    const enabled = await store.updateScheduledTask(sessionId, once.id, { enabled: true })
    expect(enabled.enabled).toBe(true)
    expect(Date.parse(enabled.nextRunAt)).toBe(Date.now() + 10 * 60_000)
  })

  it('converts a pending todo into a scheduled task and removes the todo', async () => {
    const { store, sessionId } = await setup()
    const todo = await store.addTodo(sessionId, '  每天早上检查构建  ', 'user')

    const task = await store.convertTodoToSchedule(sessionId, todo.id, {
      content: '',
      kind: 'daily',
      timeOfDay: '08:30',
    })
    expect(task.content).toBe('每天早上检查构建')
    expect(task.kind).toBe('daily')
    expect(store.todos(sessionId)).toHaveLength(0)

    const missing = await store
      .convertTodoToSchedule(sessionId, todo.id, { content: '', kind: 'once' })
      .catch((error: Error) => error)
    expect(missing).toBeInstanceOf(Error)
  })

  it('converts a scheduled task back into a pending todo', async () => {
    const { store, sessionId } = await setup()
    const task = await store.addScheduledTask(sessionId, {
      content: '巡检部署状态',
      kind: 'interval',
      intervalMinutes: 30,
    })

    const todo = await store.convertScheduledTaskToTodo(sessionId, task.id)
    expect(todo.text).toBe('巡检部署状态')
    expect(todo.status).toBe('pending')
    expect(store.scheduledTasks(sessionId)).toHaveLength(0)
    expect(store.todos(sessionId).map((item) => item.id)).toEqual([todo.id])
  })

  it('refuses to convert an already sent todo', async () => {
    const { store, sessionId } = await setup()
    const todo = await store.addTodo(sessionId, '已发送的待办', 'user')
    await store.markTodoSent(sessionId, todo.id)

    await expect(
      store.convertTodoToSchedule(sessionId, todo.id, { content: '', kind: 'once' }),
    ).rejects.toThrow('已发送的待办')
  })

  it('removes scheduled tasks together with their session', async () => {
    const { store, sessionId } = await setup()
    await store.addScheduledTask(sessionId, {
      content: '过期任务',
      kind: 'interval',
      intervalMinutes: 60,
    })
    expect(store.allScheduledTasks()).toHaveLength(1)

    await store.deleteSession(sessionId)
    expect(store.allScheduledTasks()).toHaveLength(0)
    expect(store.scheduledTasks(sessionId)).toHaveLength(0)
  })

  it('clamps auto-continue and approval timeout settings', async () => {
    const { store } = await setup()
    const view = await store.updateSettings({
      autoContinue: true,
      autoContinueLimit: 42,
      approvalTimeoutSec: -10,
      shellMode: true,
    })
    expect(view.autoContinue).toBe(true)
    expect(view.autoContinueLimit).toBe(10)
    expect(view.approvalTimeoutSec).toBe(0)
    expect(view.shellMode).toBe(true)

    const narrowed = await store.updateSettings({ approvalTimeoutSec: 9_999 })
    expect(narrowed.approvalTimeoutSec).toBe(3_600)
  })
})
