// 派单行内操作（批 2/8）：
// 1. 取消：停掉落点会话当前这一轮，并把记录标成已回报；远程单拒绝取消；
// 2. 重派：按原内容重新登记一条并投回原落点，原落点没了就换一条专员工位
//    所在工作区的普通会话（没有就新建）；
// 3. 清理：删掉落点会话已不存在的遗留记录与已回报超过 7 天的旧记录，
//    排队中与远程记录不算遗留；
// 4. 工位会话落点：runner 收尾直接结算，不再挂成「未回报」，也不把结果
//    作为消息投回工位会话自己。
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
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
import { registerSpecialistIpc } from '../src/main/ipc/specialists'
import { AgentRunner } from '../src/main/agent/runner'
import type { IpcContext } from '../src/main/ipc-context'
import type {
  RunStatus,
  SpecialistDispatch,
  SpecialistDispatchView,
} from '../src/shared/types'

const cleanups: string[] = []
let root = ''
let workspacePath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-dispatch-actions-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  workspacePath = join(root, 'workspace')
  await mkdir(workspacePath, { recursive: true })
})

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

interface Harness {
  store: Store
  specialistId: string
  deskSessionId: string
  workerSessionId: string
  workspace: string
}

async function open(): Promise<Harness> {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const desk = await store.createSession(workspace.path)
  const worker = await store.createSession(workspace.path, { title: '执行会话' })
  const specialist = await store.saveSpecialist({ name: '调度专员', primaryRoot: workspace.path })
  await store.bindSpecialist(specialist.id, desk.id)
  return {
    store,
    specialistId: specialist.id,
    deskSessionId: desk.id,
    workerSessionId: worker.id,
    workspace: workspace.path,
  }
}

interface IpcHarness {
  call: <T>(channel: string, ...args: unknown[]) => Promise<T>
  canceled: string[]
  sent: Array<{ sessionId: string; content: string; delivery: string }>
  broadcasts: Array<Record<string, unknown>>
}

function ipcFor(store: Store, options: { running?: string[] } = {}): IpcHarness {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const canceled: string[] = []
  const sent: IpcHarness['sent'] = []
  const broadcasts: Array<Record<string, unknown>> = []
  const running = new Set(options.running ?? [])
  const runner = {
    isRunning: (sessionId: string) => running.has(sessionId),
    cancelRun: async (sessionId: string) => {
      canceled.push(sessionId)
      running.delete(sessionId)
    },
    sendMessage: async (sessionId: string, content: string, delivery: string) => {
      sent.push({ sessionId, content, delivery })
      return { queued: true }
    },
  }
  const ctx = {
    store,
    runner,
    broadcast: (event: Record<string, unknown>) => {
      broadcasts.push(event)
    },
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    },
  } as unknown as IpcContext
  registerSpecialistIpc(ctx)
  const call = async <T>(channel: string, ...args: unknown[]): Promise<T> => {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`missing handler ${channel}`)
    return (await handler(...args)) as T
  }
  return { call, canceled, sent, broadcasts }
}

describe('取消派单 pilot:specialist-dispatch-cancel', () => {
  it('停掉落点会话当前这一轮，并把记录标为已回报', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch({
      specialistId: h.specialistId,
      sessionId: h.workerSessionId,
      workspacePath: h.workspace,
      targetName: '执行会话',
      content: '把首页改成两栏',
      source: 'workbench',
    })
    const id = h.store.specialistDispatches(h.specialistId)[0]!.id
    const ipc = ipcFor(h.store, { running: [h.workerSessionId] })

    const rows = await ipc.call<SpecialistDispatchView[]>(
      'pilot:specialist-dispatch-cancel',
      id,
      h.specialistId,
    )

    expect(ipc.canceled).toEqual([h.workerSessionId])
    expect(rows).toHaveLength(1)
    expect(rows[0]?.reportedAt).toBeTruthy()
    expect(ipc.broadcasts).toContainEqual({
      type: 'specialists.changed',
      specialistId: h.specialistId,
    })
  })

  it('会话没在跑时不调 cancelRun，只把记录标成已回报', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch({
      specialistId: h.specialistId,
      sessionId: h.workerSessionId,
      workspacePath: h.workspace,
      targetName: '执行会话',
      content: '已经跑完了',
      source: 'workbench',
    })
    const id = h.store.specialistDispatches(h.specialistId)[0]!.id
    const ipc = ipcFor(h.store)

    const rows = await ipc.call<SpecialistDispatchView[]>(
      'pilot:specialist-dispatch-cancel',
      id,
      h.specialistId,
    )

    expect(ipc.canceled).toEqual([])
    expect(rows[0]?.reportedAt).toBeTruthy()
  })

  it('远程派单不能在本机取消，报中文原因且不改记录', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch({
      specialistId: h.specialistId,
      sessionId: 'remote-s-worker',
      workspacePath: '',
      hostId: 'mac-mini-dev',
      targetName: 'mac-mini-dev',
      content: '把构建脚本改好',
      source: 'agent',
    })
    const id = h.store.specialistDispatches(h.specialistId)[0]!.id
    const ipc = ipcFor(h.store)

    await expect(
      ipc.call('pilot:specialist-dispatch-cancel', id, h.specialistId),
    ).rejects.toThrow('远程派单请在对应的主机上停止')
    expect(h.store.specialistDispatches(h.specialistId)[0]?.reportedAt).toBeUndefined()
  })

  it('记录已被删时给出中文原因，不静默成功', async () => {
    const h = await open()
    const ipc = ipcFor(h.store)
    await expect(
      ipc.call('pilot:specialist-dispatch-cancel', 'no-such-id', h.specialistId),
    ).rejects.toThrow('派单记录不存在')
  })
})

describe('重派 pilot:specialist-dispatch-redispatch', () => {
  it('原落点还在时投回同一条会话，原记录保留、新记录不带回报时间', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch({
      specialistId: h.specialistId,
      sessionId: h.workerSessionId,
      workspacePath: h.workspace,
      targetName: '执行会话',
      content: '把首页改成两栏',
      source: 'workbench',
    })
    const id = h.store.specialistDispatches(h.specialistId)[0]!.id
    await h.store.markSpecialistDispatchReported(id)
    const ipc = ipcFor(h.store)

    const rows = await ipc.call<SpecialistDispatchView[]>(
      'pilot:specialist-dispatch-redispatch',
      id,
      h.specialistId,
    )

    expect(ipc.sent).toEqual([
      { sessionId: h.workerSessionId, content: '把首页改成两栏', delivery: 'queue' },
    ])
    expect(rows).toHaveLength(2)
    // 新的那条排在最前，是重新发出的一单；旧的那条原样留着当历史。
    expect(rows[0]?.id).not.toBe(id)
    expect(rows[0]?.reportedAt).toBeUndefined()
    expect(rows[0]?.content).toBe('把首页改成两栏')
    expect(rows[0]?.sessionId).toBe(h.workerSessionId)
    expect(rows[1]?.id).toBe(id)
    expect(rows[1]?.reportedAt).toBeTruthy()
  })

  it('落点会话已删时改投专员工位所在工作区的普通会话，没有就新建一条', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch({
      specialistId: h.specialistId,
      sessionId: h.workerSessionId,
      workspacePath: h.workspace,
      targetName: '执行会话',
      content: '重跑一遍回归',
      source: 'workbench',
    })
    const id = h.store.specialistDispatches(h.specialistId)[0]!.id
    // 原落点删掉：这时工作区里只剩工位会话（不能当落点），所以要新建。
    await h.store.deleteSession(h.workerSessionId)
    const ipc = ipcFor(h.store)

    const rows = await ipc.call<SpecialistDispatchView[]>(
      'pilot:specialist-dispatch-redispatch',
      id,
      h.specialistId,
    )

    const fresh = rows[0]
    expect(fresh?.id).not.toBe(id)
    expect(fresh?.sessionId).not.toBe(h.workerSessionId)
    expect(fresh?.sessionId).not.toBe(h.deskSessionId)
    expect(h.store.session(fresh!.sessionId)).toBeTruthy()
    expect(ipc.sent.map((entry) => entry.sessionId)).toEqual([fresh?.sessionId])
  })

  it('原落点是工位会话时同样换到普通会话，不把任务塞进工位', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch({
      specialistId: h.specialistId,
      sessionId: h.deskSessionId,
      workspacePath: h.workspace,
      targetName: '专员工位',
      content: '查一下订单导出',
      source: 'agent',
    })
    const id = h.store.specialistDispatches(h.specialistId)[0]!.id
    const ipc = ipcFor(h.store)

    const rows = await ipc.call<SpecialistDispatchView[]>(
      'pilot:specialist-dispatch-redispatch',
      id,
      h.specialistId,
    )

    expect(rows[0]?.sessionId).not.toBe(h.deskSessionId)
    expect(ipc.sent.map((entry) => entry.sessionId)).toEqual([rows[0]?.sessionId])
  })
})

describe('清理遗留派单 pilot:specialist-dispatch-cleanup', () => {
  it('删掉落点会话已不存在的记录与已回报超过 7 天的旧记录，排队中与远程记录留下', async () => {
    const h = await open()
    const orphan = await h.store.createSession(h.workspace)
    // 1) 落点会话后来删掉了 → missing，一直挂着的遗留
    await h.store.recordSpecialistDispatch({
      specialistId: h.specialistId,
      sessionId: orphan.id,
      workspacePath: h.workspace,
      targetName: '已删会话',
      content: '会话已删的遗留单',
      source: 'workbench',
    })
    const orphanId = h.store.specialistDispatches(h.specialistId)[0]!.id
    await h.store.deleteSession(orphan.id)

    const store = h.store
    // 2) 已回报但超过 7 天 → 一起清掉
    const now = Date.now()
    await store.recordSpecialistDispatch({
      specialistId: h.specialistId,
      sessionId: h.workerSessionId,
      workspacePath: h.workspace,
      targetName: '执行会话',
      content: '很旧的已回报单',
      source: 'workbench',
    })
    const oldId = store.specialistDispatches(h.specialistId)[0]!.id
    await store.markSpecialistDispatchReported(
      oldId,
      new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString(),
    )

    // 3) 刚回报的本地单 → 留下
    await store.recordSpecialistDispatch({
      specialistId: h.specialistId,
      sessionId: h.workerSessionId,
      workspacePath: h.workspace,
      targetName: '执行会话',
      content: '刚回报的单',
      source: 'workbench',
    })
    const freshId = store.specialistDispatches(h.specialistId)[0]!.id
    await store.markSpecialistDispatchReported(freshId, new Date(now - 60_000).toISOString())

    // 4) 远程单：本机查不到会话不代表对方没了 → 留下
    await store.recordSpecialistDispatch({
      specialistId: h.specialistId,
      sessionId: 'remote-s-worker',
      workspacePath: '',
      hostId: 'mac-mini-dev',
      targetName: 'mac-mini-dev',
      content: '远程单',
      source: 'agent',
    })
    const remoteId = store.specialistDispatches(h.specialistId)[0]!.id

    const ipc = ipcFor(store)
    const rows = await ipc.call<SpecialistDispatchView[]>(
      'pilot:specialist-dispatch-cleanup',
      h.specialistId,
    )

    const ids = rows.map((row) => row.id)
    expect(ids).toContain(freshId)
    expect(ids).toContain(remoteId)
    expect(ids).not.toContain(orphanId)
    expect(ids).not.toContain(oldId)
  })

  it('清理只动指定专员，且没有可清理的不写盘', async () => {
    const h = await open()
    const other = await h.store.saveSpecialist({ name: '另一个专员', primaryRoot: h.workspace })
    await h.store.recordSpecialistDispatch({
      specialistId: h.specialistId,
      sessionId: 'gone-session',
      workspacePath: h.workspace,
      targetName: '已删会话',
      content: '待清理',
      source: 'workbench',
    })
    await h.store.recordSpecialistDispatch({
      specialistId: other.id,
      sessionId: 'gone-session-2',
      workspacePath: h.workspace,
      targetName: '已删会话',
      content: '别人的待清理',
      source: 'workbench',
    })

    expect(await h.store.cleanupSpecialistDispatches(h.specialistId)).toBe(1)
    expect(h.store.specialistDispatches(h.specialistId)).toHaveLength(0)
    expect(h.store.specialistDispatches(other.id)).toHaveLength(1)
    expect(await h.store.cleanupSpecialistDispatches(h.specialistId)).toBe(0)
  })
})

describe('工位会话落点的派单在收尾时直接结算', () => {
  interface FakeOptions {
    sessionId: string
    dispatch?: Partial<SpecialistDispatch>
  }

  function fakeStore(options: FakeOptions) {
    const list: SpecialistDispatch[] = [
      {
        id: 'on-desk',
        specialistId: 'sp-1',
        sessionId: options.sessionId,
        workspacePath,
        hostId: '',
        targetName: '专员工位',
        content: '让专员自己处理的一件事',
        source: 'agent' as const,
        createdAt: '2026-12-11T10:00:00.000Z',
        ...options.dispatch,
      },
    ]
    const reported: string[] = []
    const store = {
      settings: () => ({ reapSessionProcesses: false }),
      onSessionsDropped: () => undefined,
      specialistForSession: (id: string) => (id === options.sessionId ? { id: 'sp-1' } : null),
      specialistDispatches: (specialistId?: string) =>
        specialistId ? list.filter((entry) => entry.specialistId === specialistId) : list,
      specialist: (id: string) => (id === 'sp-1' ? { id, sessionId: options.sessionId } : null),
      session: (id: string) => ({ id, title: '专员工位' }),
      markSpecialistDispatchReported: async (id: string) => {
        reported.push(id)
        const hit = list.find((entry) => entry.id === id)
        if (hit) hit.reportedAt = '2026-12-11T11:00:00.000Z'
        return true
      },
    } as unknown as Store
    return { store, list, reported }
  }

  it('落点是工位会话时直接标已回报，不往工位发回执消息', async () => {
    const { store, reported } = fakeStore({ sessionId: 's-desk' })
    const runner = new AgentRunner(store, () => undefined)
    const sendMessage = vi.spyOn(runner, 'sendMessage').mockResolvedValue({ queued: true })
    const report = (sessionId: string, status: RunStatus, answer: string) =>
      (
        runner as unknown as {
          reportDispatches: (id: string, s: RunStatus, a: string) => Promise<void>
        }
      ).reportDispatches(sessionId, status, answer)

    await report('s-desk', 'completed', '已经处理完，结论写在会话里')

    expect(reported).toEqual(['on-desk'])
    // 落点是工位时不再作为结果消息投回工位自己：结算只发生在记录上。
    expect(sendMessage).not.toHaveBeenCalled()
  })
})
