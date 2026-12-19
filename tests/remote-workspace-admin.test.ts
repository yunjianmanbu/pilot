// 专员管理对端工作区与会话（集群大管家）：
// `remote_pilot` 新增 workspaces / workspace-create / workspace-open / session-delete 四个动作。
//
// 约定：
// 1. 只走对端既有协议（workspaces.list / workspaces.create / workspaces.open / sessions.delete），
//    对端永远按 activate:false 登记——不切对方正在用的工作区，也不动已有会话；
// 2. 对端的授权目录（phoneRoots 白名单）是唯一可落点：没有授权目录就明确报错，不偷偷放宽；
// 3. 专员 remoteScope=selected 时仍由 requireSpecialistRemote 拦截，拦下就不发请求。
import { describe, expect, it } from 'vitest'
import { remotePilotTools, runRemotePilotTool } from '../src/main/agent/tools/remote'
import type { RemotePilotHost, ToolHost } from '../src/main/agent/tools/spec'
import type { RemoteHostDescriptor } from '../src/main/agent/remote-dispatch'
import type { Specialist } from '../src/shared/types'

interface Calls {
  hostId: string
  method: string
  params: Record<string, unknown>
}

function harness(options: {
  roots?: string[]
  workspaces?: Array<{ path: string; name: string }>
  specialist?: Partial<Specialist> | null
} = {}): { host: ToolHost; calls: Calls[] } {
  const calls: Calls[] = []
  const roots = options.roots ?? ['E:/work']
  const workspaces = options.workspaces ?? [{ path: 'E:/work/demo', name: 'demo' }]
  const port: RemotePilotHost = {
    hosts: () =>
      [{ id: 'mini', name: 'mac-mini', state: 'online', kind: 'desktop' }] as RemoteHostDescriptor[],
    request: async (hostId, method, params) => {
      calls.push({ hostId, method, params: params ?? {} })
      if (method === 'workspaces.list') return { workspaces, roots }
      if (method === 'workspaces.create') {
        const root = String(params?.['root'] ?? '')
        const name = String(params?.['name'] ?? '')
        return { path: `${root}/${name}`, name }
      }
      if (method === 'workspaces.open') {
        const root = String(params?.['root'] ?? '')
        const path = String(params?.['path'] ?? '')
        return { path: `${root}/${path}`, name: path }
      }
      return { ok: true }
    },
  }
  const specialist =
    options.specialist === null
      ? undefined
      : {
          id: 'spec-1',
          capabilities: ['remote'],
          remoteScope: 'all',
          remoteHostIds: [],
          ...(options.specialist ?? {}),
        }
  return {
    host: {
      root: '.',
      remotePilots: port,
      ...(specialist ? { specialist: () => specialist as never } : {}),
    } as unknown as ToolHost,
    calls,
  }
}

describe('remote_pilot 对端工作区管理', () => {
  it('workspaces 列出对端工作区与授权目录', async () => {
    const { host, calls } = harness()
    const result = await runRemotePilotTool('remote_pilot', { action: 'workspaces' }, host)
    expect(result?.ok).toBe(true)
    expect(result?.output).toContain('E:/work/demo')
    expect(result?.output).toContain('可新建工作区的授权目录：E:/work')
    expect(calls.map((call) => call.method)).toEqual(['workspaces.list'])
  })

  it('workspace-create 用唯一授权目录建工作区，回执给出新路径', async () => {
    const { host, calls } = harness()
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'workspace-create', name: 'health-tool' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata).toMatchObject({
      hostId: 'mini',
      workspacePath: 'E:/work/health-tool',
      workspaceName: 'health-tool',
    })
    expect(calls.map((call) => call.method)).toEqual(['workspaces.list', 'workspaces.create'])
    expect(calls.at(-1)).toMatchObject({
      method: 'workspaces.create',
      params: { root: 'E:/work', name: 'health-tool' },
    })
    // activate 由对端固定为 false：请求里不该出现，也不该要求切换工作区。
    expect(calls.at(-1)?.params['activate']).toBeUndefined()
  })

  it('workspace-create 缺 name 直接拒绝，不发请求', async () => {
    const { host, calls } = harness()
    const result = await runRemotePilotTool('remote_pilot', { action: 'workspace-create' }, host)
    expect(result?.ok).toBe(false)
    expect(result?.error).toContain('name')
    expect(calls).toHaveLength(0)
  })

  it('对端没有任何授权目录时明确报错，不偷偷放宽', async () => {
    const { host, calls } = harness({ roots: [] })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'workspace-create', name: 'health-tool' },
      host,
    )
    expect(result?.ok).toBe(false)
    expect(result?.error).toContain('授权目录')
    expect(calls.map((call) => call.method)).toEqual(['workspaces.list'])
  })

  it('多个授权目录未指定 root 时报错并列出候选', async () => {
    const { host, calls } = harness({ roots: ['E:/a', 'E:/b'] })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'workspace-create', name: 'x' },
      host,
    )
    expect(result?.ok).toBe(false)
    expect(result?.error).toContain('E:/a')
    expect(result?.error).toContain('E:/b')
    expect(calls.some((call) => call.method === 'workspaces.create')).toBe(false)
  })

  it('workspace-open 缺 path 报错；给了 root+path 时调用 workspaces.open', async () => {
    const { host, calls } = harness({ roots: ['E:/a', 'E:/b'] })
    const missing = await runRemotePilotTool(
      'remote_pilot',
      { action: 'workspace-open', root: 'E:/a' },
      host,
    )
    expect(missing?.ok).toBe(false)
    const opened = await runRemotePilotTool(
      'remote_pilot',
      { action: 'workspace-open', root: 'E:/b', path: 'proj' },
      host,
    )
    expect(opened?.ok).toBe(true)
    expect(opened?.metadata).toMatchObject({ workspacePath: 'E:/b/proj' })
    expect(calls.at(-1)).toMatchObject({
      method: 'workspaces.open',
      params: { root: 'E:/b', path: 'proj' },
    })
  })
})

describe('remote_pilot 对端会话清理', () => {
  it('session-delete 调 sessions.delete，缺 sessionId 时报错', async () => {
    const { host, calls } = harness()
    const missing = await runRemotePilotTool('remote_pilot', { action: 'session-delete' }, host)
    expect(missing?.ok).toBe(false)
    const deleted = await runRemotePilotTool(
      'remote_pilot',
      { action: 'session-delete', sessionId: 'remote-session-1' },
      host,
    )
    expect(deleted?.ok).toBe(true)
    expect(calls.at(-1)).toMatchObject({
      method: 'sessions.delete',
      params: { sessionId: 'remote-session-1' },
    })
  })
})

describe('remote_pilot 专员范围门禁', () => {
  it('remoteScope=selected 且清单不含该主机时拦下工作区动作，不发请求', async () => {
    const { host, calls } = harness({
      specialist: { remoteScope: 'selected', remoteHostIds: ['other-host'] },
    })
    await expect(
      runRemotePilotTool('remote_pilot', { action: 'workspaces', hostId: 'mini' }, host),
    ).rejects.toThrow(/remoteScope=selected/)
    expect(calls).toHaveLength(0)
  })
})

describe('remote_pilot 工具声明', () => {
  it('schema 列出了管理对端工作区与会话的动作', () => {
    const tool = remotePilotTools.find((entry) => entry.name === 'remote_pilot')
    const action = (tool?.inputSchema as { properties?: { action?: { enum?: string[] } } })
      ?.properties?.action?.enum
    for (const name of [
      'workspaces',
      'workspace-create',
      'workspace-open',
      'session-delete',
    ]) {
      expect(action).toContain(name)
    }
  })
})
