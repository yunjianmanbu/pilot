/**
 * 跨机批次分片：一份分批计划里，带 hostId 的批次交给那台远程 Pilot 执行。
 *
 * 判据分两层：
 * 1. `shared/batches.ts` 的纯函数：hostId/sessionId 的清洗与保留、识别远程批次、
 *    分片统计、预备文里的远程派单指引；
 * 2. `BatchController`：带 hostId 的批次不占本地会话（不调 sendMessage），
 *    经 dispatchRemote 发出后记为 done 并照常推进下一批；远程不可达时退回本地。
 */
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

import {
  BatchController,
  type BatchRemoteDispatchResult,
  type BatchRunHost,
} from '../src/main/agent/batches'
import {
  batchContextPreamble,
  batchDispatchTarget,
  batchShardStats,
  buildBatchPlan,
  sanitizeBatchPlan,
} from '../src/shared/batches'
import { Store } from '../src/main/store'
import { resetRemoteProbeCache, runRemotePilotTool } from '../src/main/agent/tools/remote'
import { REMOTE_PILOT, type RemotePilotHost, type ToolHost } from '../src/main/agent/tools/spec'
import type { RemoteHostDescriptor } from '../src/main/agent/remote-dispatch'
import type { BatchItem } from '../src/shared/types'

const cleanups: string[] = []
let workspacePath = ''

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-batches-remote-'))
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

const AT = '2026-12-15T00:00:00.000Z'

describe('批次条目上的远程主机字段', () => {
  it('无 hostId 时 buildBatchPlan 的输出与原来完全相同', () => {
    const built = buildBatchPlan(
      { items: [{ title: 'A', content: 'do A' }, { title: 'B', content: 'do B' }] },
      ['b1', 'b2'],
      'plan-1',
      AT,
    )
    expect(built).toEqual({
      id: 'plan-1',
      createdAt: AT,
      autoAdvance: true,
      items: [
        { id: 'b1', index: 1, title: 'A', content: 'do A', status: 'pending' },
        { id: 'b2', index: 2, title: 'B', content: 'do B', status: 'pending' },
      ],
    })
    expect(JSON.stringify(built)).not.toContain('hostId')
    expect(JSON.stringify(built)).not.toContain('sessionId')
  })

  it('buildBatchPlan 保留 hostId/sessionId，非法值丢弃、超长截断到 64', () => {
    const built = buildBatchPlan(
      {
        items: [
          { title: 'A', content: 'do A', hostId: 'mac-mini', sessionId: 's-1' },
          { title: 'B', content: 'do B', hostId: '  mac-mini  ' },
          { title: 'C', content: 'do C', hostId: 'x'.repeat(80) },
          { title: 'D', content: 'do D', hostId: 123 as unknown as string, sessionId: 'local-session' },
          { title: 'E', content: 'do E', sessionId: 's-2' },
        ],
      },
      ['b1', 'b2', 'b3', 'b4', 'b5'],
      'plan-2',
      AT,
    )!
    expect(built.items[0]).toMatchObject({ hostId: 'mac-mini', sessionId: 's-1' })
    expect(built.items[1]?.hostId).toBe('mac-mini')
    expect('sessionId' in built.items[1]!).toBe(false)
    expect(built.items[2]?.hostId).toBe('x'.repeat(64))
    expect('hostId' in built.items[3]!).toBe(false)
    expect('sessionId' in built.items[3]!).toBe(false)
    // 只有 sessionId 没有 hostId：说明不了是哪台机器，一并丢弃
    expect('sessionId' in built.items[4]!).toBe(false)
  })

  it('sanitizeBatchPlan 读回时保留并再次清洗 hostId/sessionId', () => {
    const built = buildBatchPlan(
      {
        items: [
          { title: 'A', content: 'do A', hostId: 'mac-mini', sessionId: 's-1' },
          { title: 'B', content: 'do B', hostId: 'y'.repeat(90) },
          { title: 'C', content: 'do C' },
        ],
      },
      ['b1', 'b2', 'b3'],
      'plan-3',
      AT,
    )!
    const again = sanitizeBatchPlan(JSON.parse(JSON.stringify(built)))!
    expect(again.items[0]).toMatchObject({ hostId: 'mac-mini', sessionId: 's-1' })
    expect(again.items[1]?.hostId).toBe('y'.repeat(64))
    expect('hostId' in again.items[2]!).toBe(false)

    const local = buildBatchPlan(
      { items: [{ title: 'A', content: 'do A' }] },
      ['b1'],
      'plan-4',
      AT,
    )!
    expect(sanitizeBatchPlan(JSON.parse(JSON.stringify(local)))).toEqual(local)
  })
})

describe('识别远程批次与分片统计', () => {
  it('batchDispatchTarget：带 hostId 是远程，其余是本地', () => {
    expect(batchDispatchTarget({ hostId: 'mac-mini', sessionId: 's-1' })).toEqual({
      remote: true,
      hostId: 'mac-mini',
      sessionId: 's-1',
    })
    expect(batchDispatchTarget({ hostId: 'mac-mini' })).toEqual({
      remote: true,
      hostId: 'mac-mini',
    })
    expect(batchDispatchTarget({ sessionId: 's-1' })).toEqual({ remote: false })
    expect(batchDispatchTarget({ hostId: '   ' })).toEqual({ remote: false })
    expect(batchDispatchTarget({ hostId: 'z'.repeat(100) }).hostId).toBe('z'.repeat(64))
  })

  it('batchShardStats：本地几批、每台远程主机各领几批', () => {
    const plan = buildBatchPlan(
      {
        items: [
          { title: 'L1', content: 'one' },
          { title: 'R1', content: 'two', hostId: 'mac-mini' },
          { title: 'L2', content: 'three' },
          { title: 'R2', content: 'four', hostId: 'mac-mini', sessionId: 's-9' },
          { title: 'R3', content: 'five', hostId: 'mac-pro' },
        ],
      },
      ['b1', 'b2', 'b3', 'b4', 'b5'],
      'plan-5',
      AT,
    )!
    expect(batchShardStats(plan)).toEqual({
      total: 5,
      local: 2,
      remote: 3,
      byHost: { 'mac-mini': 2, 'mac-pro': 1 },
    })
    expect(batchShardStats(null)).toEqual({ total: 0, local: 0, remote: 0, byHost: {} })
  })
})

describe('批次预备文里的远程派单指引', () => {
  const plan = buildBatchPlan(
    {
      items: [
        { title: '本地批', content: 'do local' },
        { title: '远端批', content: 'do remote', hostId: 'mac-mini', sessionId: 's-1' },
        { title: '远端批二', content: 'do remote 2', hostId: 'mac-pro' },
      ],
    },
    ['b1', 'b2', 'b3'],
    'plan-6',
    AT,
  )!

  it('带 hostId 的批次：指引用 remote_pilot action=dispatch，带 hostId 与已有 sessionId', () => {
    const preamble = batchContextPreamble(plan, plan.items[1]!)
    expect(preamble).toContain('第 2/3 批')
    expect(preamble).toContain('remote_pilot action=dispatch')
    expect(preamble).toContain('hostId=mac-mini')
    expect(preamble).toContain('sessionId=s-1')
    expect(preamble).toContain('不要再调用 plan_batches')
  })

  it('带 hostId 没 sessionId：指引只带 hostId', () => {
    const preamble = batchContextPreamble(plan, plan.items[2]!)
    expect(preamble).toContain('hostId=mac-pro')
    expect(preamble).not.toContain('sessionId=')
  })

  it('不带 hostId 的批次：预备文完全不含远程指引', () => {
    const preamble = batchContextPreamble(plan, plan.items[0]!)
    expect(preamble).not.toContain('remote_pilot')
    expect(preamble).toContain('第 1/3 批')
  })
})

interface FakeHost extends BatchRunHost {
  sent: string[]
  dispatched: Array<{ hostId?: string; sessionId?: string; content: string }>
}

function fakeHost(
  onDispatch?: (item: BatchItem) => BatchRemoteDispatchResult | Promise<BatchRemoteDispatchResult>,
): FakeHost {
  const host: FakeHost = {
    sent: [],
    dispatched: [],
    isRunning: () => false,
    sendMessage: async (_sessionId: string, content: string) => {
      host.sent.push(content)
      return { queued: false }
    },
    continueRun: async () => ({ queued: false }),
  }
  if (onDispatch) {
    host.dispatchRemote = async (item: BatchItem) => {
      host.dispatched.push({ hostId: item.hostId, sessionId: item.sessionId, content: item.content })
      return onDispatch(item)
    }
  }
  return host
}

interface Harness {
  store: Store
  sessionId: string
  host: FakeHost
  controller: BatchController
}

async function open(host: FakeHost): Promise<Harness> {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  const controller = new BatchController(store, host, () => undefined)
  return { store, sessionId: session.id, host, controller }
}

describe('调度侧：远程批次', () => {
  it('带 hostId 的批次经远程派单发出，不占本地会话，并自动推进下一批', async () => {
    const host = fakeHost((item) => ({
      dispatched: true,
      remoteSessionId: item.sessionId ?? 'remote-new',
      hostName: 'Mac mini',
    }))
    const h = await open(host)
    await h.controller.save(h.sessionId, {
      startOnSettle: true,
      items: [
        { title: '远端一', content: '做第一件事', hostId: 'mac-mini' },
        { title: '远端二', content: '做第二件事', hostId: 'mac-mini', sessionId: 's-fixed' },
      ],
    })
    await h.controller.startNext(h.sessionId)

    expect(h.host.sent).toHaveLength(0)
    expect(h.host.dispatched).toHaveLength(2)
    expect(h.host.dispatched[0]?.hostId).toBe('mac-mini')
    expect(h.host.dispatched[0]?.sessionId).toBeUndefined()
    // 发给对端的指令带批次定位文，但不带「交给远程主机执行」的指引，避免对端再派一次
    expect(h.host.dispatched[0]?.content).toContain('第 1/2 批')
    expect(h.host.dispatched[0]?.content).toContain('做第一件事')
    expect(h.host.dispatched[0]?.content).not.toContain('remote_pilot action=dispatch')
    expect(h.host.dispatched[1]?.sessionId).toBe('s-fixed')

    const plan = h.store.batches(h.sessionId)!
    expect(plan.items.map((item) => item.status)).toEqual(['done', 'done'])
    // 对端新建的会话写回第一批，下一批可以顺着它继续派
    expect(plan.items[0]?.sessionId).toBe('remote-new')
    expect(plan.items[0]?.note).toContain('已交给远程 Pilot「Mac mini」的会话 remote-new 执行')
    expect(plan.items[1]?.sessionId).toBe('s-fixed')
  })

  it('远程不可达时退回本地执行并在 note 写明原因', async () => {
    const host = fakeHost(() => ({
      dispatched: false,
      reason: '远程主机「Mac mini」现在离线，等它连上再派',
    }))
    const h = await open(host)
    await h.controller.save(h.sessionId, {
      startOnSettle: true,
      items: [
        { title: '远端一', content: '做第一件事', hostId: 'mac-mini' },
        { title: '本地二', content: '做第二件事' },
      ],
    })
    const started = await h.controller.startNext(h.sessionId)

    expect(started?.status).toBe('running')
    expect(h.host.dispatched).toHaveLength(1)
    expect(h.host.sent).toHaveLength(1)
    expect(h.host.sent[0]).toContain('第 1/2 批')
    expect(h.host.sent[0]).toContain('做第一件事')
    const item = h.store.batches(h.sessionId)!.items[0]!
    expect(item.note).toContain('远程主机 mac-mini 暂不可用')
    expect(item.note).toContain('退回本地执行')
    expect(item.note).toContain('现在离线')
  })

  it('宿主没有接入远程能力时退回本地执行', async () => {
    const h = await open(fakeHost())
    await h.controller.save(h.sessionId, {
      startOnSettle: true,
      items: [
        { title: '远端一', content: '做第一件事', hostId: 'mac-mini' },
        { title: '本地二', content: '做第二件事' },
      ],
    })
    const started = await h.controller.startNext(h.sessionId)

    expect(started?.status).toBe('running')
    expect(h.host.sent).toHaveLength(1)
    expect(h.store.batches(h.sessionId)!.items[0]?.note).toContain('当前宿主没有接入远程连接服务')
    expect(h.store.batches(h.sessionId)!.items[0]?.note).toContain('退回本地执行')
  })

  it('混合计划：本地批正常跑完后自动把下一批派给远程主机', async () => {
    const host = fakeHost(() => ({ dispatched: true, remoteSessionId: 's-remote', hostName: 'Mac mini' }))
    const h = await open(host)
    await h.controller.save(h.sessionId, {
      startOnSettle: true,
      items: [
        { title: '本地一', content: '做本地事' },
        { title: '远端二', content: '做远程事', hostId: 'mac-mini' },
      ],
    })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    expect(h.host.sent).toHaveLength(1)
    expect(h.host.sent[0]).toContain('做本地事')

    await h.controller.bind(h.sessionId, 'run-1')
    await h.controller.settle(h.sessionId, 'run-1', 'completed')

    expect(h.host.sent).toHaveLength(1)
    expect(h.host.dispatched).toHaveLength(1)
    expect(h.host.dispatched[0]?.hostId).toBe('mac-mini')
    expect(h.store.batches(h.sessionId)!.items.map((item) => item.status)).toEqual(['done', 'done'])
  })

  it('hostId/sessionId 落盘，重启后 new Store().load() 仍能读回', async () => {
    const h = await open(fakeHost())
    await h.controller.save(h.sessionId, {
      items: [
        { title: '远端一', content: '做第一件事', hostId: 'mac-mini', sessionId: 's-1' },
        { title: '本地二', content: '做第二件事' },
      ],
    })
    const reloaded = new Store()
    await reloaded.load()
    const items = reloaded.batches(h.sessionId)?.items ?? []
    expect(items[0]?.hostId).toBe('mac-mini')
    expect(items[0]?.sessionId).toBe('s-1')
    expect('hostId' in (items[1] ?? {})).toBe(false)
  })
})

// 远程批次走的就是 runner.dispatchRemote → remote_pilot dispatch 这条路，
// 那里会先做一次 `host.probe`。下面用真实工具链路 + 假远程通道验证两种探测结果
// 对批次的影响：对端没配模型就退回本地（不丢活），探测失败（旧对端）照常派。
describe('调度侧：远程批次的派前探测', () => {
  const host = (): RemoteHostDescriptor =>
    ({ id: 'mac-mini', name: 'Mac mini', state: 'online', kind: 'desktop' }) as RemoteHostDescriptor

  /** 照 runner.dispatchRemote 的口径把探测结果落成批次派单结果。 */
  function dispatchThroughTool(remote: RemotePilotHost): BatchRunHost['dispatchRemote'] {
    return async (item: BatchItem) => {
      const toolHost = { root: '', remotePilots: remote } as ToolHost
      const result = await runRemotePilotTool(
        REMOTE_PILOT,
        {
          action: 'dispatch',
          hostId: (item.hostId ?? '').trim(),
          ...(item.sessionId ? { sessionId: item.sessionId } : {}),
          content: item.content,
        },
        toolHost,
      )
      const metadata = result?.metadata ?? {}
      if (result?.ok && metadata['assigned'] === true) {
        return {
          dispatched: true,
          ...(typeof metadata['sessionId'] === 'string' ? { remoteSessionId: metadata['sessionId'] } : {}),
          ...(typeof metadata['hostName'] === 'string' ? { hostName: metadata['hostName'] } : {}),
        }
      }
      const reason = (result?.error ?? result?.output ?? '').trim().split('\n')[0] ?? ''
      return { dispatched: false, reason: reason || '远程没有接单' }
    }
  }

  /** 一台只认 host.probe / workspaces.list / sessions.create / chat.send 的假对端。 */
  function remoteWithProbe(probe: () => unknown): {
    remote: RemotePilotHost
    calls: string[]
  } {
    const calls: string[] = []
    const remote: RemotePilotHost = {
      hosts: () => [host()],
      request: async (_hostId, method) => {
        calls.push(method)
        if (method === 'host.probe') return probe()
        if (method === 'workspaces.list') return { roots: ['E:/work/demo'], workspaces: [{ path: 'E:/work/demo', name: 'demo' }] }
        if (method === 'sessions.create') return { sessionId: 's-remote', workspacePath: 'E:/work/demo', workspaceName: 'demo' }
        if (method === 'chat.send') return { ok: true }
        return {}
      },
    }
    return { remote, calls }
  }

  beforeEach(() => {
    resetRemoteProbeCache()
  })

  it('对端未配模型：这一批退回本地执行，note 写明原因且不调 chat.send', async () => {
    const { remote, calls } = remoteWithProbe(() => ({
      appVersion: '2.6.16-dev.test',
      modelConfigured: false,
      workspaces: 1,
    }))
    const h = await open(fakeHost())
    h.host.dispatchRemote = dispatchThroughTool(remote)
    await h.controller.save(h.sessionId, {
      startOnSettle: true,
      items: [
        { title: '远端一', content: '做第一件事', hostId: 'mac-mini' },
        { title: '本地二', content: '做第二件事' },
      ],
    })
    const started = await h.controller.startNext(h.sessionId)

    expect(started?.status).toBe('running')
    expect(calls).toEqual(['host.probe'])
    expect(h.host.sent).toHaveLength(1)
    expect(h.host.sent[0]).toContain('做第一件事')
    const item = h.store.batches(h.sessionId)!.items[0]!
    expect(item.note).toContain('远程主机 mac-mini 暂不可用')
    expect(item.note).toContain('对端未配置模型，请先在其设置里填模型 key')
    expect(item.note).toContain('退回本地执行')
  })

  it('旧对端不认识 host.probe：探测失败不阻断，这一批照常派到远程', async () => {
    const { remote, calls } = remoteWithProbe(() => {
      throw new Error('不支持该操作：host.probe')
    })
    const h = await open(fakeHost())
    h.host.dispatchRemote = dispatchThroughTool(remote)
    await h.controller.save(h.sessionId, {
      startOnSettle: true,
      items: [
        { title: '远端一', content: '做第一件事', hostId: 'mac-mini' },
        { title: '本地二', content: '做第二件事' },
      ],
    })
    await h.controller.startNext(h.sessionId)

    expect(calls).toEqual(['host.probe', 'workspaces.list', 'sessions.create', 'chat.send'])
    // 第一批远程接住了：本地只发下一批（本地二），远程那批不在本地发
    expect(h.host.sent).toHaveLength(1)
    expect(h.host.sent[0]).toContain('做第二件事')
    expect(h.host.sent[0]).not.toContain('做第一件事')
    const items = h.store.batches(h.sessionId)!.items
    expect(items[0]?.status).toBe('done')
    expect(items[0]?.sessionId).toBe('s-remote')
    expect(items[0]?.note).toContain('已交给远程 Pilot')
  })
})
