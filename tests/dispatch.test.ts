// 交付一条任务：现在发，还是排到以后发。
//
// 两条路径的判据：
// 1. 没有 `at` → 立刻进会话（命中专员进专员的会话，没命中留在发起会话）；
// 2. 有 `at` → 只落一条 kind=once 的定时任务，这条 run 里不发任何消息。
//
// 时间格式、专员是否存在这类校验不在这里重写：deliverTask 把请求原样交给
// schedule_task 的桥，所以下面的用例同时断言「桥收到了什么参数」——桥收到什么，
// 说明校验就在谁那里做。

import { describe, expect, it } from 'vitest'

import { deliverTask, matchSpecialistForTask, type DeliverDeps, type DispatchCandidate } from '../src/main/agent/dispatch'
import { createScheduleTaskBridge, type ScheduleTaskStore } from '../src/main/agent/schedule-bridge'
import type { ScheduleTaskRequest, ScheduleTaskResult } from '../src/main/agent/tools'
import type { ScheduledTask, ScheduledTaskInput } from '../src/shared/types'

interface MemoryStore extends ScheduleTaskStore {
  /** 已经落盘的定时任务。 */
  tasks: ScheduledTask[]
  /** add 收到的原始入参，用来断言校验前的输入没有被改写过。 */
  added: ScheduledTaskInput[]
}

function memoryStore(specialists: DispatchCandidate[] = []): MemoryStore {
  const tasks: ScheduledTask[] = []
  const added: ScheduledTaskInput[] = []
  const store: MemoryStore = {
    tasks,
    added,
    specialists: () => specialists,
    scheduledTasks: () => tasks,
    addScheduledTask: async (sessionId: string, input: ScheduledTaskInput) => {
      added.push(input)
      // 真实 Store 在 add 里会把任务改派到专员的常驻会话（resolveScheduleTarget）；
      // 这个替身照同一个口径算落点，否则「排队后落在哪条会话」就测不出来。
      const matched = input.specialistId
        ? specialists.find((entry) => entry.id === input.specialistId || entry.name === input.specialistId)
        : matchSpecialistForTask(input.content, specialists)?.specialist
      const owner = input.autoAssignSpecialist === false ? undefined : matched
      const task: ScheduledTask = {
        id: `task-${tasks.length + 1}`,
        sessionId: owner?.sessionId ?? sessionId,
        content: input.content,
        kind: input.kind,
        nextRunAt: input.runAt ?? new Date(Date.now() + 600_000).toISOString(),
        enabled: true,
        createdAt: new Date().toISOString(),
        ...(owner ? { specialistId: owner.id } : {}),
      }
      tasks.push(task)
      return task
    },
    updateScheduledTask: async () => {
      throw new Error('update is not part of deliverTask')
    },
    removeScheduledTask: async () => undefined,
  }
  return store
}

/** 记录“真的把消息发进哪条会话”，这是「立即执行」的唯一证据。 */
function sentLog(): { sent: Array<[string, string]>; sendToSession: DeliverDeps['sendToSession'] } {
  const sent: Array<[string, string]> = []
  return {
    sent,
    sendToSession: async (sessionId, content) => {
      sent.push([sessionId, content])
    },
  }
}

/** 假桥：只记录收到的请求，并按用例给的结果返回，用来观察参数是否原样透传。 */
function fakeSchedule(result: ScheduleTaskResult): {
  calls: ScheduleTaskRequest[]
  scheduleTask: DeliverDeps['scheduleTask']
} {
  const calls: ScheduleTaskRequest[] = []
  return {
    calls,
    scheduleTask: async (request) => {
      calls.push(request)
      return result
    },
  }
}

const SPECIALIST: DispatchCandidate = {
  id: 'sp-marketing',
  name: '营销专员',
  keywords: ['营销', '公众号'],
  sessionId: 'sess-marketing',
}

const scheduledTask: ScheduledTask = {
  id: 'task-9',
  sessionId: 'sess-marketing',
  specialistId: 'sp-marketing',
  content: '排下周的公众号选题',
  kind: 'once',
  nextRunAt: '2030-01-01T09:00:00.000Z',
  enabled: true,
  createdAt: '2029-12-31T00:00:00.000Z',
}

describe('deliverTask 立即执行', () => {
  it('没有 at 也没有匹配的专员：就在发起会话里自己干', async () => {
    const store = memoryStore()
    const { sent, sendToSession } = sentLog()
    const bridge = createScheduleTaskBridge(store, 'sess-main', undefined, { sendToSession })

    const result = await deliverTask(
      { sessionId: 'sess-main', content: '  把  对账  跑一下 ' },
      { scheduleTask: bridge, sendToSession },
    )

    expect(result).toEqual({
      mode: 'now',
      sessionId: 'sess-main',
      assigned: false,
      fallback: 'current-session',
    })
    // 内容按队列口径归一化：连续空白压成一个，首尾去掉。
    expect(sent).toEqual([['sess-main', '把 对账 跑一下']])
    // 立即执行不该顺手建一条定时任务。
    expect(store.added).toHaveLength(0)
  })

  it('命中专员时消息发进专员的会话，而不是发起会话', async () => {
    const store = memoryStore([SPECIALIST])
    const { sent, sendToSession } = sentLog()
    const bridge = createScheduleTaskBridge(store, 'sess-main', undefined, { sendToSession })

    const result = await deliverTask(
      { sessionId: 'sess-main', content: '排下周的公众号选题' },
      { scheduleTask: bridge, sendToSession },
    )

    expect(result.mode).toBe('now')
    expect(result.assigned).toBe(true)
    expect(result.sessionId).toBe('sess-marketing')
    expect(result.specialistId).toBe('sp-marketing')
    expect(sent).toEqual([['sess-marketing', '排下周的公众号选题']])
  })

  it('显式指定专员时也走同一条立即执行路径', async () => {
    const store = memoryStore([SPECIALIST])
    const { sent, sendToSession } = sentLog()
    const bridge = createScheduleTaskBridge(store, 'sess-main', undefined, { sendToSession })

    const result = await deliverTask(
      { sessionId: 'sess-main', specialistId: 'sp-marketing', content: '出一版海报文案' },
      { scheduleTask: bridge, sendToSession },
    )

    expect(result.assigned).toBe(true)
    expect(result.sessionId).toBe('sess-marketing')
    // 内容里没有关键词，命中的是显式 id —— 只按内容匹配会落到自己干。
    expect(sent).toHaveLength(1)
  })
})

describe('deliverTask 延迟执行', () => {
  it('有 at 就落一条 kind=once 定时任务，这条 run 里不发消息', async () => {
    const store = memoryStore([SPECIALIST])
    const { sent, sendToSession } = sentLog()
    const bridge = createScheduleTaskBridge(store, 'sess-main', undefined, { sendToSession })

    const result = await deliverTask(
      {
        sessionId: 'sess-main',
        content: '排下周的公众号选题',
        at: '2030-01-01T09:00',
      },
      { scheduleTask: bridge, sendToSession },
    )

    expect(result.mode).toBe('scheduled')
    expect(result.taskId).toBe('task-1')
    expect(result.sessionId).toBe('sess-marketing')
    expect(result.assigned).toBe(true)
    // 立即发送一次都不能发生：延迟执行的全部意义就在这条断言上。
    expect(sent).toHaveLength(0)
    expect(store.added).toHaveLength(1)
    expect(store.added[0]).toMatchObject({
      kind: 'once',
      content: '排下周的公众号选题',
      runAt: '2030-01-01T09:00',
    })
  })

  it('时间不合法时不自己兜底，原样交给桥去拒绝', async () => {
    const { calls, scheduleTask } = fakeSchedule({ tasks: [], task: scheduledTask })

    await deliverTask(
      { sessionId: 'sess-main', content: '过期任务', at: '不是时间' },
      { scheduleTask, sendToSession: async () => undefined },
    )

    // 参数没被 deliverTask 改写或吞掉：校验归桥（真实实现里由 store 抛“起始时间要像 …”）。
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ action: 'add', input: { kind: 'once', runAt: '不是时间' } })
  })
})

describe('deliverTask 参数守卫', () => {
  it('空内容直接拒绝', async () => {
    const { scheduleTask } = fakeSchedule({ tasks: [] })
    await expect(
      deliverTask({ sessionId: 'sess-main', content: '   ' }, { scheduleTask, sendToSession: async () => undefined }),
    ).rejects.toThrow('任务内容不能为空')
  })

  it('缺会话 id 直接拒绝，免得到点不知道往哪里发', async () => {
    const { scheduleTask } = fakeSchedule({ tasks: [] })
    await expect(
      deliverTask({ sessionId: '  ', content: '跑一下' }, { scheduleTask, sendToSession: async () => undefined }),
    ).rejects.toThrow('缺少会话 id')
  })
})
