// 远端进度回流：控制端在每次资源轮询（`system.load`）后附带一次 `sessions.list`，
// 把对端正在跑的会话塞进 `RemoteHostView.runningSessions`，列表变化时经 onChange
// 推给界面；请求失败只保留上一次成功的进度，不影响 load；断线即清空。
import { describe, expect, it, vi } from 'vitest'
import { RemoteService } from '../src/main/remote/remote-service'
import type { Store } from '../src/main/store'
import type { RemoteRunningSession } from '../src/shared/types'

const HOST = {
  id: 'h1',
  deviceId: 'device-1',
  deviceName: '测试机',
  relayUrl: 'wss://relay.example.com',
  addedAt: '2026-12-01T00:00:00.000Z',
  kind: 'desktop',
}

function remoteSession(
  id: string,
  running: boolean,
  updatedAt: string,
): Record<string, unknown> {
  return {
    id,
    title: `会话 ${id}`,
    workspacePath: '/work/demo',
    workspaceName: 'Demo 工作区',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt,
    running,
    paused: false,
    canContinue: false,
    messageCount: 0,
    queueCount: 0,
    todoCount: 0,
  }
}

function sessionsPayload(sessions: Array<Record<string, unknown>>): Record<string, unknown> {
  return { sessions, workspaces: [], roots: [] }
}

/** `system.load` 的一份可用快照。 */
function loadPayload(): Record<string, unknown> {
  return {
    sampledAt: '2026-12-15T00:00:00.000Z',
    activeRuns: 1,
    queuedMessages: 0,
    sessions: 2,
    resource: null,
  }
}

function makeService(options: {
  sessions?: () => unknown
} = {}): {
  service: RemoteService
  onChange: ReturnType<typeof vi.fn>
  request: ReturnType<typeof vi.fn>
  setSessions: (next: () => unknown) => void
  setLoad: (next: () => unknown) => void
} {
  const onChange = vi.fn()
  const store = { remoteHosts: () => [HOST] } as unknown as Store
  const service = new RemoteService(store, onChange, {
    loadTimeoutMs: 50,
    loadRetryMs: 10,
    loadPollMs: 60_000,
  })
  let sessionsImpl = options.sessions ?? (() => sessionsPayload([]))
  let loadImpl: () => unknown = () => loadPayload()
  const request = vi.fn(async (method: string) => {
    if (method === 'system.load') return loadImpl()
    if (method === 'sessions.list') return sessionsImpl()
    throw new Error(`unexpected ${method}`)
  })
  const entry = {
    state: 'online',
    link: {
      connected: true,
      request,
      close: async () => undefined,
    },
  }
  ;(service as unknown as { links: Map<string, unknown> }).links.set('h1', entry)
  return {
    service,
    onChange,
    request,
    setSessions: (next) => {
      sessionsImpl = next
    },
    setLoad: (next) => {
      loadImpl = next
    },
  }
}

function runningOf(service: RemoteService): RemoteRunningSession[] | undefined {
  return service.list()[0]?.runningSessions
}

describe('远端进度回流：runningSessions', () => {
  it('资源轮询附带 sessions.list，只挑 running 的会话、最多 5 条并按更新时间倒序', async () => {
    const { service, request } = makeService({
      sessions: () =>
        sessionsPayload([
          remoteSession('idle-1', false, '2026-12-15T10:00:00.000Z'),
          remoteSession('run-1', true, '2026-12-15T01:00:00.000Z'),
          remoteSession('run-2', true, '2026-12-15T02:00:00.000Z'),
          remoteSession('run-3', true, '2026-12-15T03:00:00.000Z'),
          remoteSession('run-4', true, '2026-12-15T04:00:00.000Z'),
          remoteSession('run-5', true, '2026-12-15T05:00:00.000Z'),
          remoteSession('run-6', true, '2026-12-15T06:00:00.000Z'),
        ]),
    })

    const load = await service.refreshLoad('h1')
    expect(load).toBeTruthy()

    const sent = request.mock.calls.map((call) => call[0])
    expect(sent).toContain('sessions.list')
    const listCall = request.mock.calls.find((call) => call[0] === 'sessions.list')
    expect(listCall?.[2]).toEqual({ timeoutMs: 50 })

    const running = runningOf(service)
    expect(running).toHaveLength(5)
    expect(running?.map((item) => item.id)).toEqual([
      'run-6',
      'run-5',
      'run-4',
      'run-3',
      'run-2',
    ])
    expect(running?.[0]).toEqual({
      id: 'run-6',
      title: '会话 run-6',
      workspaceName: 'Demo 工作区',
    })
  })

  it('进度变化时触发 onChange，内容没变时不额外触发', async () => {
    let sessions = [remoteSession('run-1', true, '2026-12-15T01:00:00.000Z')]
    const { service, onChange } = makeService({
      sessions: () => sessionsPayload(sessions),
    })

    await service.refreshLoad('h1')
    expect(runningOf(service)?.map((item) => item.id)).toEqual(['run-1'])
    expect(onChange).toHaveBeenCalled()

    // 同一份数据再来一轮：只有 refreshLoad 成功收尾那一次，进度本身不再触发。
    const unchangedBefore = onChange.mock.calls.length
    await service.refreshLoad('h1')
    expect(onChange.mock.calls.length).toBe(unchangedBefore + 1)

    // 会话列表变了：progress 内部多触发一次，共 +2。
    sessions = [
      remoteSession('run-1', true, '2026-12-15T01:00:00.000Z'),
      remoteSession('run-2', true, '2026-12-15T02:00:00.000Z'),
    ]
    const changedBefore = onChange.mock.calls.length
    await service.refreshLoad('h1')
    expect(runningOf(service)?.map((item) => item.id)).toEqual(['run-2', 'run-1'])
    expect(onChange.mock.calls.length).toBe(changedBefore + 2)
  })

  it('sessions.list 失败不影响 load，并保留上一次成功的进度', async () => {
    const { service, setSessions } = makeService({
      sessions: () => sessionsPayload([remoteSession('run-1', true, '2026-12-15T01:00:00.000Z')]),
    })
    await service.refreshLoad('h1')
    expect(runningOf(service)?.map((item) => item.id)).toEqual(['run-1'])

    setSessions(() => {
      throw new Error('请求超时')
    })
    const load = await service.refreshLoad('h1')
    expect(load).toBeTruthy()
    expect(service.list()[0]?.load).toEqual(loadPayload())
    expect(service.list()[0]?.loadError).toBeUndefined()
    expect(runningOf(service)?.map((item) => item.id)).toEqual(['run-1'])
  })

  it('从没成功拿到进度时 sessions.list 失败也不报错、不出现 runningSessions', async () => {
    const { service } = makeService({
      sessions: () => {
        throw new Error('对端版本较旧')
      },
    })
    const load = await service.refreshLoad('h1')
    expect(load).toBeTruthy()
    expect(service.list()[0]?.load).toEqual(loadPayload())
    expect(runningOf(service)).toBeUndefined()
  })

  it('断线时清空已有进度', async () => {
    const { service, onChange } = makeService({
      sessions: () => sessionsPayload([remoteSession('run-1', true, '2026-12-15T01:00:00.000Z')]),
    })
    await service.refreshLoad('h1')
    expect(runningOf(service)).toHaveLength(1)

    const before = onChange.mock.calls.length
    ;(service as unknown as { handleLost: (id: string, reason: string) => void }).handleLost(
      'h1',
      '中继断开',
    )
    expect(onChange.mock.calls.length).toBeGreaterThan(before)
    expect(service.list()[0]?.state).toBe('connecting')
    expect(runningOf(service)).toBeUndefined()

    // 清掉自动重连定时器，别让测试进程留着挂起的计时器。
    await service.closeAll()
  })
})
