// 派单：用户下达任务时先找匹配的专员，没有就留在当前会话自己干。
//
// 这里测的是三件事：
// 1. 匹配规则本身（纯函数）：关键词、名字、平分不派、没会话的专员不接活；
// 2. schedule_task 的 dispatch 动作：显式指定 / 自动匹配 / 无匹配时自己干；
// 3. 定时任务落到哪条会话：add 与 update 都要落盘且重启后仍然指对。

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
import {
  matchSpecialistForTask,
  normalizeDispatchText,
  type DispatchCandidate,
} from '../src/main/agent/dispatch'
import { createScheduleTaskBridge } from '../src/main/agent/schedule-bridge'

interface Fixture {
  store: Store
  /** 用户自己下的那条会话。 */
  owner: string
  /** 专员的常驻会话。 */
  desk: string
  specialistId: string
}

async function setup(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-dispatch-'))
  cleanups.push(root)
  userDataDir = join(root, 'userData')
  await mkdir(userDataDir, { recursive: true })
  const workspacePath = join(root, 'workspace')
  await mkdir(workspacePath, { recursive: true })

  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const owner = await store.createSession(workspace.path)
  const desk = await store.createSession(workspace.path)
  const specialist = await store.saveSpecialist({
    name: '支付专员',
    primaryRoot: workspacePath,
    keywords: ['支付', '发票', '对账'],
  })
  await store.bindSpecialist(specialist.id, desk.id)
  return { store, owner: owner.id, desk: desk.id, specialistId: specialist.id }
}

const candidates = (rows: Array<Partial<DispatchCandidate> & { id: string }>): DispatchCandidate[] =>
  rows.map((row) => ({
    name: row.name ?? row.id,
    sessionId: 'sessionId' in row ? (row.sessionId ?? '') : 'sess-1',
    ...(row.keywords ? { keywords: row.keywords } : {}),
    id: row.id,
  }))

afterEach(async () => {
  vi.useRealTimers()
  for (const dir of cleanups.splice(0)) {
    // Windows 上目录可能还被调度器在飞的写盘句柄占着，重试几次就好。
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('matchSpecialistForTask', () => {
  it('关键词命中就派给他，并说清命中了哪个词', () => {
    const match = matchSpecialistForTask(
      '帮我看一下支付回调的对账问题',
      candidates([{ id: 'sp-a', name: '支付专员', keywords: ['支付', '对账'] }]),
    )
    expect(match?.specialist.id).toBe('sp-a')
    expect(match?.hits).toEqual(expect.arrayContaining(['支付', '对账']))
  })

  it('直接叫名字是最强信号', () => {
    const match = matchSpecialistForTask(
      '这件事交给支付专员处理',
      candidates([
        { id: 'sp-a', name: '支付专员' },
        { id: 'sp-b', name: '结算专员', keywords: ['结算'] },
      ]),
    )
    expect(match?.specialist.id).toBe('sp-a')
  })

  it('一个都没命中就返回 undefined，调用方自己干', () => {
    expect(
      matchSpecialistForTask('把 README 错别字改掉', candidates([{ id: 'sp-a', keywords: ['支付'] }])),
    ).toBeUndefined()
  })

  it('平分不替用户选人', () => {
    expect(
      matchSpecialistForTask(
        '支付对账',
        candidates([
          { id: 'sp-a', name: '甲', keywords: ['支付'] },
          { id: 'sp-b', name: '乙', keywords: ['支付'] },
        ]),
      ),
    ).toBeUndefined()
  })

  it('没有常驻会话的专员接不了活', () => {
    expect(
      matchSpecialistForTask('支付对账', candidates([{ id: 'sp-a', keywords: ['支付'], sessionId: '' }])),
    ).toBeUndefined()
  })

  it('标点空白不影响匹配；单字关键词不参与', () => {
    expect(normalizeDispatchText('支付， 对账！')).toBe('支付对账')
    expect(
      matchSpecialistForTask('看下支付', candidates([{ id: 'sp-a', keywords: ['看'] }])),
    ).toBeUndefined()
  })
})

describe('schedule_task dispatch over a real store', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T08:00:00.000Z'))
  })

  it('显式指定专员时把任务发进他的会话', async () => {
    const { store, owner, desk, specialistId } = await setup()
    const sent: Array<{ sessionId: string; content: string }> = []
    const bridge = createScheduleTaskBridge(store, owner, undefined, {
      sendToSession: async (sessionId, content) => {
        sent.push({ sessionId, content })
      },
    })

    const result = await bridge({
      action: 'dispatch',
      content: '  处理支付回调失败  ',
      specialistId: '支付专员',
    })

    expect(sent).toEqual([{ sessionId: desk, content: '处理支付回调失败' }])
    expect(result.dispatched).toMatchObject({
      sessionId: desk,
      specialistId,
      specialistName: '支付专员',
      assigned: true,
    })
  })

  it('没命中任何专员时留在当前会话，且不往别处发消息', async () => {
    const { store, owner } = await setup()
    const sent: string[] = []
    const bridge = createScheduleTaskBridge(store, owner, undefined, {
      sendToSession: async (sessionId) => {
        sent.push(sessionId)
      },
    })

    const result = await bridge({ action: 'dispatch', content: '把 README 错别字改掉' })

    expect(sent).toEqual([])
    expect(result.dispatched).toEqual({ sessionId: owner, assigned: false })
  })

  it('add 按关键词自动匹配，任务落进专员会话并记下 specialistId', async () => {
    const { store, owner, desk, specialistId } = await setup()
    const bridge = createScheduleTaskBridge(store, owner)

    const result = await bridge({
      action: 'add',
      input: { content: '每天检查支付对账', kind: 'daily', timeOfDay: '09:00' },
    })

    expect(result.task?.sessionId).toBe(desk)
    expect(result.task?.specialistId).toBe(specialistId)
    expect(result.dispatched?.specialistName).toBe('支付专员')
    // 用户自己那条会话里不该凭空多出任务：它到点不会在这里执行。
    expect(store.scheduledTasks(owner)).toHaveLength(0)
    expect(store.scheduledTasks(desk)).toHaveLength(1)
  })

  it('autoAssign=false 时不改派，就留在当前会话', async () => {
    const { store, owner } = await setup()
    const bridge = createScheduleTaskBridge(store, owner)

    const result = await bridge({
      action: 'add',
      input: {
        content: '每天检查支付对账',
        kind: 'daily',
        timeOfDay: '09:00',
        autoAssignSpecialist: false,
      },
    })

    expect(result.task?.sessionId).toBe(owner)
    expect(result.task?.specialistId).toBeUndefined()
  })

  it('专员不存在时报错，不静默回退到当前会话', async () => {
    const { store, owner } = await setup()
    const bridge = createScheduleTaskBridge(store, owner)

    await expect(
      bridge({
        action: 'add',
        input: { content: '检查支付', kind: 'once', delayMinutes: 10, specialistId: '不存在的专员' },
      }),
    ).rejects.toThrow('专员不存在')
  })

  it('改派会换会话；收回时按落点判归属；重启后仍然指对', async () => {
    const { store, owner, desk, specialistId } = await setup()
    const task = await store.addScheduledTask(owner, {
      content: '检查支付',
      kind: 'once',
      delayMinutes: 10,
    })
    expect(task.sessionId).toBe(owner)

    const moved = await store.updateScheduledTask(owner, task.id, { specialistId })
    expect(moved.sessionId).toBe(desk)
    expect(moved.specialistId).toBe(specialistId)

    // 真的落盘：换一个 Store 实例重新 load，任务仍在专员会话里。
    const reopened = new Store()
    await reopened.load()
    expect(reopened.scheduledTasks(desk).map((entry) => entry.id)).toContain(task.id)
    expect(reopened.scheduledTasks(owner)).toHaveLength(0)

    // 从工位会话传空串：落点仍是它的常驻会话，这项活依然算它的，工作台就该看得见。
    const stayed = await store.updateScheduledTask(desk, task.id, { specialistId: '' })
    expect(stayed.sessionId).toBe(desk)
    expect(stayed.specialistId).toBe(specialistId)

    // 普通会话里的任务传空串：不会因此被算到某个专员名下。
    const plain = await store.addScheduledTask(owner, {
      content: '检查支付',
      kind: 'once',
      delayMinutes: 10,
    })
    const plainBack = await store.updateScheduledTask(owner, plain.id, { specialistId: '' })
    expect(plainBack.sessionId).toBe(owner)
    expect(plainBack.specialistId).toBeUndefined()
  })
})
