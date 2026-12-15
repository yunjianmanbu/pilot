// 余量不足时排队、腾出槽位后补位。
//
// 专员不亲自执行，它只决定「这条指令还能不能现在就派出去」：
//   1. 没余量 → 不选工作区、不建会话，只登记一条 pending 台账，回执里说清数字；
//   2. 一条 run 收尾 → 宿主调一次补位，把排队最久的那条投出去；
//   3. 补位不能一次把队列投空，也不能把一条坏记录当成永久失败堵住整队。
//
// 这里用真 Store + 真宿主（createPilotAppHost），只有「消息发到哪」和「会话在不在跑」
// 是注入的：跑态用 store.setRunning 摆，发消息用数组记下来。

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
import { createPilotAppHost } from '../src/main/agent/app-bridge'
import { SPECIALIST_PARALLEL_LIMIT } from '../src/main/agent/specialist-capacity'

interface Fixture {
  store: Store
  root: string
  workspacePath: string
  specialistId: string
  desk: string
  /** 两个占位执行会话：把它们置成在跑就能把余量吃满。 */
  workers: [string, string]
  sent: Array<{ sessionId: string; content: string }>
  /** 发送行为开关：置 fail 就模拟落点会话已经不存在。 */
  behavior: { fail: boolean }
  /** 宿主交出来的补位入口（一条 run 收尾时调的那个）。 */
  drain: () => Promise<number>
  host: ReturnType<typeof createPilotAppHost>
}

async function setup(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-queue-'))
  cleanups.push(root)
  userDataDir = join(root, 'userData')
  await mkdir(userDataDir, { recursive: true })
  const workspacePath = join(root, 'workspace')
  await mkdir(workspacePath, { recursive: true })

  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const desk = await store.createSession(workspace.path)
  const first = await store.createSession(workspace.path, { title: '第一个执行会话' })
  const second = await store.createSession(workspace.path, { title: '第二个执行会话' })
  const specialist = await store.saveSpecialist({
    name: '调度专员',
    primaryRoot: workspace.path,
    keywords: ['调度'],
  })
  await store.bindSpecialist(specialist.id, desk.id)

  const sent: Array<{ sessionId: string; content: string }> = []
  const behavior = { fail: false }
  let drain: () => Promise<number> = async () => 0
  const host = createPilotAppHost({
    store,
    applyTheme: () => {},
    broadcast: () => {},
    checkpointRoot: root,
    sessionId: desk.id,
    // 故意不在发送时把会话置成在跑：真实宿主是异步起 run 的，补位那一步拿到的
    // 仍是旧跑态，正是靠这一点验证「一轮里投了几条」的计数没有漏。
    sendToSession: async (sessionId, content) => {
      if (behavior.fail) throw new Error('目标会话已经不存在了')
      sent.push({ sessionId, content })
    },
    registerDispatchDrainer: (entry) => {
      drain = entry
    },
  })

  return {
    store,
    root,
    workspacePath: workspace.path,
    specialistId: specialist.id,
    desk: desk.id,
    workers: [first.id, second.id],
    sent,
    behavior,
    drain: () => drain(),
    host,
  }
}

/** 记一条「已经派出去、落在某条会话上」的台账，用来占住槽位。 */
async function occupy(fixture: Fixture, sessionId: string, content: string): Promise<void> {
  await fixture.store.recordSpecialistDispatch({
    specialistId: fixture.specialistId,
    sessionId,
    workspacePath: fixture.workspacePath,
    targetName: '执行会话',
    content,
    source: 'agent',
  })
}

async function queue(fixture: Fixture, content: string): Promise<void> {
  await fixture.store.recordSpecialistDispatch({
    specialistId: fixture.specialistId,
    sessionId: '',
    targetName: '排队等待空闲槽位',
    content,
    source: 'agent',
    pending: true,
  })
}

const pendingIds = (fixture: Fixture): string[] =>
  fixture.store
    .specialistDispatches(fixture.specialistId)
    .filter((entry) => entry.pending === true)
    .map((entry) => entry.id)

afterEach(async () => {
  for (const dir of cleanups.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('余量不足时派单', () => {
  let fixture: Fixture
  beforeEach(async () => {
    fixture = await setup()
  })

  it('槽位吃满时不选落点、不发消息，只登记排队并在回执里给出数字', async () => {
    const { store, workers } = fixture
    for (const id of workers) {
      store.setRunning(id, true)
      await occupy(fixture, id, `占用 ${id}`)
    }

    const dispatch = fixture.host.dispatchWorker
    if (!dispatch) throw new Error('宿主没有派单通道')
    const result = await dispatch({ text: '整理一下昨天的对账' })

    expect(result.queued).toBe(true)
    expect(result.created).toBe(false)
    expect(result.running).toBe(false)
    expect(result.sessionId).toBe('')
    // 回执必须带数字：用户问「还剩多少」时专员就是照这组字段回答的。
    expect(result.capacity).toMatchObject({
      limit: SPECIALIST_PARALLEL_LIMIT,
      running: 2,
      queued: 0,
      free: 0,
    })
    // 没余量就不该在磁盘上留下一条没有任务语境的空会话。
    expect(fixture.sent).toHaveLength(0)
    const queued = store
      .specialistDispatches(fixture.specialistId)
      .filter((entry) => entry.pending === true)
    expect(queued).toHaveLength(1)
    expect(queued[0]?.content).toBe('整理一下昨天的对账')
    expect(queued[0]?.sessionId).toBe('')
  })

  it('排队的那条也占余量：同一专员第二次派单继续排队而不是插队', async () => {
    const { store, workers } = fixture
    for (const id of workers) {
      store.setRunning(id, true)
      await occupy(fixture, id, `占用 ${id}`)
    }
    await queue(fixture, '第一条排队')

    const dispatch = fixture.host.dispatchWorker
    if (!dispatch) throw new Error('宿主没有派单通道')
    const result = await dispatch({ text: '第二条排队' })

    expect(result.queued).toBe(true)
    expect(result.capacity).toMatchObject({ queued: 1, free: 0 })
    expect(pendingIds(fixture)).toHaveLength(2)
    expect(fixture.sent).toHaveLength(0)
  })
})

describe('run 收尾后的补位', () => {
  let fixture: Fixture
  beforeEach(async () => {
    fixture = await setup()
  })

  it('腾出一个槽位就补一条，并把它标成已投递', async () => {
    const { store, workers } = fixture
    for (const id of workers) {
      store.setRunning(id, true)
      await occupy(fixture, id, `占用 ${id}`)
    }
    await queue(fixture, '把发布清单更新一下')

    // 一条 run 收尾：占用消失，宿主调补位。
    store.setRunning(workers[1], false)
    const delivered = await fixture.drain()

    expect(delivered).toBe(1)
    expect(fixture.sent).toHaveLength(1)
    expect(fixture.sent[0]?.content).toBe('把发布清单更新一下')
    // 投出去之后台账要有真落点，并且不再算排队。
    const remaining = store.specialistDispatches(fixture.specialistId)
    expect(remaining.filter((entry) => entry.pending === true)).toHaveLength(0)
    const deliveredEntry = remaining.find((entry) => entry.content === '把发布清单更新一下')
    expect(deliveredEntry?.sessionId).not.toBe('')
    expect(deliveredEntry?.workspacePath).toBe(fixture.workspacePath)
  })

  it('一次补位最多补到并发上限，不会把队列一次投空', async () => {
    const { store } = fixture
    await queue(fixture, '任务一')
    await queue(fixture, '任务二')
    await queue(fixture, '任务三')

    const delivered = await fixture.drain()

    // 宿主发送时不会同步置跑态，所以这里只能靠「本轮已投几条」的计数停下；
    // 少了那个计数，三条会在同一轮里全被投出去，上限形同虚设。
    expect(delivered).toBe(SPECIALIST_PARALLEL_LIMIT)
    expect(fixture.sent).toHaveLength(SPECIALIST_PARALLEL_LIMIT)
    // 排队最久的那条先走（记录新的在前，队列的末尾是最早的）。
    expect(fixture.sent.map((entry) => entry.content)).toEqual(['任务一', '任务二'])
    expect(pendingIds(fixture)).toHaveLength(1)
  })

  it('没有多余余量时补位是空转，不发消息', async () => {
    const { store, workers } = fixture
    for (const id of workers) {
      store.setRunning(id, true)
      await occupy(fixture, id, `占用 ${id}`)
    }
    await queue(fixture, '还得等着')

    expect(await fixture.drain()).toBe(0)
    expect(fixture.sent).toHaveLength(0)
    expect(pendingIds(fixture)).toHaveLength(1)
  })

  it('投递失败时那条留在队里等下一轮，不删记录也不报成已投递', async () => {
    const { store } = fixture
    await queue(fixture, '任务一')
    await queue(fixture, '任务二')
    // 模拟落点工作区已被删除、会话已不存在：这一轮补位必须原样收手。
    fixture.behavior.fail = true

    const delivered = await fixture.drain()

    expect(delivered).toBe(0)
    expect(fixture.sent).toHaveLength(0)
    // 两条都还在队里，一条都没被标成已投递（否则任务会静默消失）。
    expect(pendingIds(fixture)).toHaveLength(2)
    expect(
      store
        .specialistDispatches(fixture.specialistId)
        .filter((entry) => entry.pending !== true),
    ).toHaveLength(0)

    // 故障消失后下一轮就能补上：排队的记录没有被写坏。
    fixture.behavior.fail = false
    expect(await fixture.drain()).toBe(SPECIALIST_PARALLEL_LIMIT)
    expect(pendingIds(fixture)).toHaveLength(0)
  })
})

describe('派单通道缺失', () => {
  it('没有 sendToSession 时补位直接空转，不动台账', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-queue-'))
    cleanups.push(root)
    userDataDir = join(root, 'userData')
    await mkdir(userDataDir, { recursive: true })
    const workspacePath = join(root, 'workspace')
    await mkdir(workspacePath, { recursive: true })

    const store = new Store()
    await store.load()
    const workspace = await store.addWorkspace(workspacePath)
    const desk = await store.createSession(workspace.path)
    const specialist = await store.saveSpecialist({ name: '调度专员', primaryRoot: workspace.path })
    await store.bindSpecialist(specialist.id, desk.id)
    await store.recordSpecialistDispatch({
      specialistId: specialist.id,
      sessionId: '',
      targetName: '排队等待空闲槽位',
      content: '等着投',
      source: 'agent',
      pending: true,
    })

    let drain: () => Promise<number> = async () => 0
    createPilotAppHost({
      store,
      applyTheme: () => {},
      broadcast: () => {},
      checkpointRoot: root,
      sessionId: desk.id,
      registerDispatchDrainer: (entry) => {
        drain = entry
      },
    })

    expect(await drain()).toBe(0)
    expect(
      store.specialistDispatches(specialist.id).filter((entry) => entry.pending === true),
    ).toHaveLength(1)
  })
})

describe('排队台账的落盘', () => {
  it('pending 写一次能重启回显，投递后落点也留得住', async () => {
    const fixture = await setup()
    await fixture.store.recordSpecialistDispatch({
      specialistId: fixture.specialistId,
      sessionId: '',
      targetName: '排队等待空闲槽位',
      content: '重启之后还在队里',
      source: 'agent',
      pending: true,
    })

    // 冷启动：全新 Store 实例从磁盘读回来，排队记录必须还在。
    const reloaded = new Store()
    await reloaded.load()
    const afterRestart = reloaded.specialistDispatches(fixture.specialistId)
    expect(afterRestart).toHaveLength(1)
    expect(afterRestart[0]?.pending).toBe(true)
    expect(afterRestart[0]?.content).toBe('重启之后还在队里')

    const id = afterRestart[0]?.id ?? ''
    await fixture.store.deliverSpecialistDispatch(id, {
      sessionId: fixture.workers[0],
      workspacePath: fixture.workspacePath,
      targetName: '第一个执行会话',
    })

    const delivered = new Store()
    await delivered.load()
    const row = delivered
      .specialistDispatches(fixture.specialistId)
      .find((entry) => entry.id === id)
    expect(row?.sessionId).toBe(fixture.workers[0])
    expect(row?.targetName).toBe('第一个执行会话')
    // 投出去就不再算排队：重启后不能被读回一条「已投递但仍在排队」的记录。
    expect(row?.pending).toBeUndefined()
  })
})
