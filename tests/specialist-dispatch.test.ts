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

import { resolveDispatchView } from '../src/main/ipc/specialists'
import { Store } from '../src/main/store'
import {
  matchSpecialistForTask,
  normalizeDispatchText,
  type DispatchCandidate,
} from '../src/main/agent/dispatch'
import { createScheduleTaskBridge } from '../src/main/agent/schedule-bridge'
import { createPilotAppHost } from '../src/main/agent/app-bridge'
import { SPECIALIST } from '../src/main/agent/tools/spec'
import type { ToolHost } from '../src/main/agent/tools/spec'
import { describeDispatchView, runPlanTool } from '../src/main/agent/tools/plan'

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

describe('远程派单的五态结算（派单台账）', () => {
  const probe = { isRunning: () => false, session: () => null }

  it('记一条带 hostId 的派单：未结算看板是「远程执行」，结算后落终态并重启保留', async () => {
    const { store, specialistId } = await setup()
    await store.recordSpecialistDispatch({
      specialistId,
      sessionId: 'remote-s-worker',
      workspacePath: '',
      hostId: 'mac-mini-dev',
      targetName: 'mac-mini-dev',
      content: '把构建脚本改好',
      source: 'agent',
    })
    const row = store.specialistDispatches(specialistId)[0]!
    expect(row.hostId).toBe('mac-mini-dev')
    expect(resolveDispatchView(row, probe).state).toBe('remote')

    expect(await store.settleSpecialistDispatchRemote(row.id, 'lost', '2026-12-16T10:20:00.000Z')).toBe(
      true,
    )
    const settled = store.specialistDispatches(specialistId)[0]!
    expect(settled.remoteOutcome).toBe('lost')
    expect(settled.remoteSettledAt).toBe('2026-12-16T10:20:00.000Z')
    expect(resolveDispatchView(settled, probe).state).toBe('lost')

    const reopened = new Store()
    await reopened.load()
    const back = reopened.specialistDispatches(specialistId)[0]!
    expect(back.remoteOutcome).toBe('lost')
    expect(resolveDispatchView(back, probe).state).toBe('lost')
  })
})

describe('本地派单的取消 / 重派 / 清理（store 层）', () => {
  it('取消只给记录打 reportedAt，不删记录；重复取消不报错', async () => {
    const { store, desk, specialistId } = await setup()
    await store.recordSpecialistDispatch({
      specialistId,
      sessionId: desk,
      workspacePath: '',
      targetName: '支付专员工位',
      content: '对一下昨天的账',
      source: 'agent',
    })
    const id = store.specialistDispatches(specialistId)[0]!.id

    expect(await store.cancelSpecialistDispatch(id)).toBe(true)
    const after = store.specialistDispatches(specialistId)[0]!
    expect(after.reportedAt).toBeTruthy()
    expect(store.specialistDispatches(specialistId)).toHaveLength(1)
    // 已消的记录再消一次也返回 true，不抛错
    expect(await store.cancelSpecialistDispatch(id)).toBe(true)
    // 不存在的记录返回 false，不抛错
    expect(await store.cancelSpecialistDispatch('no-such-id')).toBe(false)
  })

  it('重派是新开一条待结算的记录，原记录不动；旧记录不存在时报错', async () => {
    const { store, owner, desk, specialistId } = await setup()
    await store.recordSpecialistDispatch({
      specialistId,
      sessionId: desk,
      workspacePath: '',
      targetName: '支付专员工位',
      content: '把发票导出修好',
      source: 'workbench',
    })
    const id = store.specialistDispatches(specialistId)[0]!.id
    await store.cancelSpecialistDispatch(id)

    await store.redispatchSpecialistDispatch(id, {
      sessionId: owner,
      workspacePath: '',
      targetName: '新落点',
    })
    const rows = store.specialistDispatches(specialistId)
    expect(rows).toHaveLength(2)
    const fresh = rows.find((row) => row.id !== id)!
    expect(fresh.sessionId).toBe(owner)
    expect(fresh.content).toBe('把发票导出修好')
    expect(fresh.reportedAt).toBeUndefined()
    expect(fresh.pending).toBeUndefined()
    expect(rows.find((row) => row.id === id)?.reportedAt).toBeTruthy()

    await expect(
      store.redispatchSpecialistDispatch('no-such-id', {
        sessionId: owner,
        workspacePath: '',
        targetName: '新落点',
      }),
    ).rejects.toThrow('派单记录不存在')
  })

  it('清理尊重 7 天保留期：刚回报的留、超过 7 天的删、会话已删的删、远程单不算遗留', async () => {
    const { store, desk, specialistId } = await setup()
    const base = {
      specialistId,
      sessionId: 'gone-session',
      workspacePath: '',
      targetName: '已删会话',
      source: 'workbench' as const,
    }
    await store.recordSpecialistDispatch({ ...base, content: '旧单' })
    const old = store.specialistDispatches(specialistId)[0]!.id
    const now = Date.now()
    await store.markSpecialistDispatchReported(
      old,
      new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString(),
    )
    await store.recordSpecialistDispatch({
      ...base,
      sessionId: desk,
      content: '新单',
    })
    const fresh = store.specialistDispatches(specialistId)[0]!.id
    await store.markSpecialistDispatchReported(fresh, new Date(now).toISOString())
    await store.recordSpecialistDispatch({
      ...base,
      sessionId: 'remote-s-worker',
      hostId: 'mac-mini-dev',
      content: '远程单',
      source: 'agent',
    })
    const remote = store.specialistDispatches(specialistId)[0]!.id

    expect(await store.cleanupSpecialistDispatches(specialistId)).toBe(1)
    const left = store.specialistDispatches(specialistId).map((row) => row.id)
    expect(left).toContain(fresh)
    expect(left).toContain(remote)
    expect(left).not.toContain(old)
  })
})

describe('specialist action=dispatches（工位查进度）', () => {
  async function deskHost(fixture: Fixture, sessionId = fixture.desk): Promise<ToolHost> {
    const pilotApp = createPilotAppHost({
      store: fixture.store,
      sessionId,
      broadcast: () => {},
      sendToSession: async () => {},
    } as unknown as Parameters<typeof createPilotAppHost>[0])
    return {
      root: fixture.store.workspaces()[0]!.path,
      sessionId,
      pilotApp,
    } as unknown as ToolHost
  }

  it('不传 id 时查当前工位所属专员，状态与看板同一口径', async () => {
    const fixture = await setup()
    const { store, desk, specialistId } = fixture
    await store.recordSpecialistDispatch({
      specialistId,
      sessionId: desk,
      workspacePath: '',
      targetName: '支付专员工位',
      content: '对一下昨天的账',
      source: 'agent',
    })
    const expected = resolveDispatchView(store.specialistDispatches(specialistId)[0]!, store)
    const host = await deskHost(fixture)

    const result = await runPlanTool(
      SPECIALIST,
      { action: 'dispatches' },
      host,
      new AbortController().signal,
    )
    expect(result?.ok).toBe(true)
    expect(result?.output).toContain(`[${expected.state}]`)
    expect(result?.output).toContain('对一下昨天的账')
    expect(result?.output).toContain('Read-only')
    const meta = result?.metadata as { dispatches?: Array<{ state: string }> }
    expect(meta.dispatches?.[0]?.state).toBe(expected.state)
  })

  it('远程派单显示 remote，结算后显示终态；limit 与总数都如实报', async () => {
    const fixture = await setup()
    const { store, desk, specialistId } = fixture
    await store.recordSpecialistDispatch({
      specialistId,
      sessionId: desk,
      workspacePath: '',
      targetName: '支付专员工位',
      content: '本地单',
      source: 'agent',
    })
    await store.recordSpecialistDispatch({
      specialistId,
      sessionId: 'remote-s-worker',
      workspacePath: '',
      hostId: 'mac-mini-dev',
      targetName: 'mac-mini-dev',
      content: '远程单',
      source: 'agent',
    })
    const host = await deskHost(fixture)

    const all = await runPlanTool(
      SPECIALIST,
      { action: 'dispatches' },
      host,
      new AbortController().signal,
    )
    expect(all?.output).toContain('[remote]')
    expect(all?.output).toContain('远程单')

    const one = await runPlanTool(
      SPECIALIST,
      { action: 'dispatches', limit: 1 },
      host,
      new AbortController().signal,
    )
    expect(one?.output).toContain('showing 1 of 2')
    expect((one?.metadata as { total?: number }).total).toBe(2)
  })

  it('describeDispatchView 是纯函数：远程单写 host，没内容也不报错', () => {
    const line = describeDispatchView({
      id: 'd-1',
      specialistId: 'sp-a',
      sessionId: '',
      workspacePath: '',
      hostId: 'mac-mini-dev',
      targetName: 'mac-mini-dev',
      content: '   ',
      source: 'agent',
      createdAt: '2026-03-01T08:00:00.000Z',
      state: 'remote',
      sessionTitle: '',
    } as unknown as Parameters<typeof describeDispatchView>[0])
    expect(line).toContain('[remote]')
    expect(line).toContain('remote mac-mini-dev')
    expect(line).toContain('(empty task)')
  })

  it('非专员会话且没传 id 时报错，不返回空列表冒充成功', async () => {
    const fixture = await setup()
    const other = await fixture.store.createSession(fixture.store.workspaces()[0]!.path)
    const host = await deskHost(fixture, other.id)
    await expect(
      runPlanTool(
        SPECIALIST,
        { action: 'dispatches' },
        host,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/职责记录|does not exist|不存在/i)
  })
})
