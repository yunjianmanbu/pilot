// 派活给远程 Pilot：什么时候该派、派给谁、派不出去怎么办。
//
// 判据分两层：
// 1. `remote-dispatch.ts` 的纯函数：本地忙不忙、哪台主机能接、为什么选它；
// 2. `remote_pilot` 工具：只有真忙（或被点名）才发请求，发不出去时 `assigned:false`
//    且不抛错——那段活要留给本地继续做，不能因为远程不可达就丢掉。
//
// 下面用一台假的远程通道顶替真实网络：它记录收到过哪些方法，测试据此断言
// 「有没有真的发出去」，而不是只看返回文案。

import { describe, expect, it } from 'vitest'


import {
  BUSY_ACTIVE_RUNS,
  BUSY_QUEUED_MESSAGES,
  REMOTE_LOAD_STALE_MS,
  describeHostLoad,
  describeLocalLoad,
  hostPressure,
  isLocalBusy,
  pickRemoteHost,
  rankRemoteHosts,
  type RemoteHostDescriptor,
} from '../src/main/agent/remote-dispatch'
import { normalizeHostLoad } from '../src/main/remote/remote-shape'
import type { RemoteHostLoad } from '../src/shared/types'
import { runRemotePilotTool } from '../src/main/agent/tools/remote'
import type { ToolHost, RemotePilotHost } from '../src/main/agent/tools/spec'

const online = (id: string, name: string, kind: RemoteHostDescriptor['kind'] = 'desktop') =>
  ({ id, name, state: 'online', kind }) as RemoteHostDescriptor

/**
 * 一份资源快照：`ageMs` 是「多少毫秒之前量的」，`baseline` 是当时的「现在」。
 *
 * 纯函数用例把 baseline 固成 NOW；走工具层的用例用真实时钟——工具内部用
 * `Date.now()` 判过期，快照跟固定时间比会比真实时钟“旧”几百分钟。
 */
const load = (
  value: { activeRuns?: number; queuedMessages?: number; cpuPercent?: number | null },
  ageMs = 0,
  baseline: number = Date.now(),
): RemoteHostLoad => ({
  sampledAt: new Date(baseline - ageMs).toISOString(),
  activeRuns: value.activeRuns ?? 0,
  queuedMessages: value.queuedMessages ?? 0,
  sessions: 2,
  resource: {
    cpuPercent: value.cpuPercent === undefined ? 12 : value.cpuPercent,
    memoryUsedBytes: 4 * 1024 ** 3,
    memoryTotalBytes: 16 * 1024 ** 3,
    diskUsedBytes: 100 * 1024 ** 3,
    diskTotalBytes: 500 * 1024 ** 3,
    measuredAt: new Date(baseline - ageMs).toISOString(),
  },
})

/** 固定「现在」：快照有效期是相对的，用真实时钟会让用例在边界上抖。 */
const NOW = Date.parse('2026-12-10T12:00:00.000Z')

function fakeRemote(options: {
  hosts: RemoteHostDescriptor[]
  load?: { activeRuns: number; queuedMessages: number }
  sessions?: unknown
  workspaces?: unknown
}): { host: ToolHost; calls: Array<{ hostId: string; method: string; params: Record<string, unknown> }> } {
  const calls: Array<{ hostId: string; method: string; params: Record<string, unknown> }> = []
  const port: RemotePilotHost = {
    hosts: () => options.hosts,
    ...(options.load ? { load: () => options.load! } : {}),
    request: async (hostId, method, params) => {
      calls.push({ hostId, method, params: params ?? {} })
      if (method === 'workspaces.list') {
        return (
          options.workspaces ?? {
            roots: ['E:/work/demo'],
            workspaces: [{ path: 'E:/work/demo', name: 'demo' }],
          }
        )
      }
      if (method === 'sessions.create') {
        const workspacePath = String((params ?? {})['workspacePath'] ?? 'E:/work/demo')
        return { sessionId: 'remote-session-1', workspacePath, workspaceName: 'demo' }
      }
      if (method === 'sessions.list') {
        return (
          options.sessions ?? {
            roots: ['E:/work/demo'],
            workspaces: [{ path: 'E:/work/demo', name: 'demo' }],
            sessions: [{ id: 'remote-session-1', title: '夜间构建', workspacePath: 'E:/work/demo' }],
          }
        )
      }
      return { ok: true }
    },
  }
  // 这个工具只读 remotePilots；其余必填宿主字段在这几条用例里用不到。
  return { host: { root: '.', remotePilots: port } as unknown as ToolHost, calls }
}

describe('本地负载判据', () => {
  it('单个会话在跑不算忙：否则每个会话都会把活推给别人', () => {
    expect(isLocalBusy({ activeRuns: 1, queuedMessages: 0 })).toBe(false)
    expect(isLocalBusy({ activeRuns: 0, queuedMessages: 0 })).toBe(false)
  })

  it('三个会话同时跑、或排着三条消息，算忙', () => {
    expect(isLocalBusy({ activeRuns: BUSY_ACTIVE_RUNS, queuedMessages: 0 })).toBe(true)
    expect(isLocalBusy({ activeRuns: 0, queuedMessages: BUSY_QUEUED_MESSAGES })).toBe(true)
    expect(isLocalBusy({ activeRuns: 2, queuedMessages: 2 })).toBe(false)
  })

  it('一行人话：结论在前，数字在后', () => {
    expect(describeLocalLoad({ activeRuns: 0, queuedMessages: 0 })).toContain('不忙')
    expect(describeLocalLoad({ activeRuns: 4, queuedMessages: 9 })).toContain('忙')
    expect(describeLocalLoad({ activeRuns: 4, queuedMessages: 9 })).toContain('4')
  })
})

describe('挑一台远程主机', () => {
  const hosts: RemoteHostDescriptor[] = [
    online('h1', '设计台'),
    { id: 'h2', name: '构建机', state: 'idle', kind: 'cli' },
    online('h3', '构建机-2', 'cli'),
  ]

  it('只留在线的主机：没连上的派过去只会等超时', () => {
    const ids = rankRemoteHosts(hosts).map((pick) => pick.host.id)
    expect(ids).toContain('h1')
    expect(ids).toContain('h3')
    expect(ids).not.toContain('h2')
  })

  it('任务里出现主机名时优先它，并把理由写出来', () => {
    const pick = pickRemoteHost(hosts, { text: '在构建机-2 上跑一遍打包' })
    expect(pick?.host.id).toBe('h3')
    expect(pick?.why).toContain('名字')
  })

  it('点名的机器没连上时不悄悄换一台', () => {
    expect(pickRemoteHost(hosts, { hostId: 'h2' })).toBeNull()
    expect(pickRemoteHost(hosts, { hostId: 'nope' })).toBeNull()
  })

  it('全都不在线就是没有目标', () => {
    expect(pickRemoteHost([])).toBeNull()
    expect(pickRemoteHost([{ id: 'x', name: 'x', state: 'connecting', kind: 'desktop' }])).toBeNull()
  })
})

describe('按对方自报的资源挑机器', () => {
  it('空闲的往前排，正在忙的往后排', () => {
    const hosts: RemoteHostDescriptor[] = [
      {
        ...online('busy', '忙的机器'),
        load: load({ activeRuns: 3, queuedMessages: 2 }, 0, NOW),
      },
      {
        ...online('free', '空的机器'),
        load: load({ activeRuns: 0, queuedMessages: 0 }, 0, NOW),
      },
    ]
    const picks = rankRemoteHosts(hosts, { now: NOW })
    expect(picks.map((pick) => pick.host.id)).toEqual(['free', 'busy'])
    expect(picks[0]?.why).toContain('空闲')
    expect(picks[1]?.why).toContain('忙')
  })

  it('超载扣得比忙更多，但不会被踢出候选：没人可派时它接了也比死在本地好', () => {
    const hosts: RemoteHostDescriptor[] = [
      { ...online('hot', '超载的'), load: load({ activeRuns: 6, queuedMessages: 5 }, 0, NOW) },
      { ...online('busy', '忙的'), load: load({ activeRuns: 3, queuedMessages: 2 }, 0, NOW) },
    ]
    const picks = rankRemoteHosts(hosts, { now: NOW })
    expect(picks.map((pick) => pick.host.id)).toEqual(['busy', 'hot'])
    expect(picks[1]?.why).toContain('运行 6 个会话')
  })

  it('过期的快照不参与打分：上次报「空闲」说明不了现在', () => {
    const stale = load({ activeRuns: 0 }, REMOTE_LOAD_STALE_MS + 1_000, NOW)
    const fresh = load({ activeRuns: 3, queuedMessages: 2 }, 1_000, NOW)
    expect(hostPressure(stale, NOW).level).toBe('stale')
    const picks = rankRemoteHosts(
      [
        { ...online('stale', '旧数字'), load: stale },
        { ...online('fresh', '新的数字'), load: fresh },
      ],
      { now: NOW },
    )
    // 新数字按时忙扣 4 分，旧数字不扣也不加：两台差不多，靠登记顺序决出。
    expect(picks[0]?.why).not.toContain('空闲')
    expect(picks[1]?.why).toContain('忙')
    expect(describeHostLoad(stale, NOW)).toContain('已过期')
  })

  it('没上报过资源的主机照常可派，只说明「还没上报」', () => {
    const pick = pickRemoteHost([online('h1', '新装的')], { now: NOW })
    expect(pick?.host.id).toBe('h1')
    expect(pick?.why).toContain('还没上报')
    expect(describeHostLoad(undefined, NOW)).toBe('资源：还没上报')
  })

  it('CPU 吃紧或内存快满也算忙，并在理由里点名', () => {
    const hotCpu = load({ activeRuns: 0, cpuPercent: 92 }, 0, NOW)
    expect(hostPressure(hotCpu, NOW).level).toBe('busy')
    expect(describeHostLoad(hotCpu, NOW)).toContain('CPU 92%')
    const tight = load({ activeRuns: 0, cpuPercent: 5 }, 0, NOW)
    tight.resource = { ...tight.resource!, memoryUsedBytes: 15 * 1024 ** 3 }
    const pressure = hostPressure(tight, NOW)
    expect(pressure.level).toBe('busy')
    expect(pressure.notes.join('、')).toContain('内存吃紧')
  })
})

describe('system.load 回包收窄', () => {
  it('数字缺项当没报到，不补 0：0 会被当成空闲', () => {
    const parsed = normalizeHostLoad({
      sampledAt: '2026-12-10T12:00:00.000Z',
      activeRuns: '3',
      queuedMessages: 1,
      sessions: 4,
      resource: { cpuPercent: null, memoryUsedBytes: -1 },
    })
    expect(parsed).toMatchObject({ activeRuns: 0, queuedMessages: 1, sessions: 4 })
    expect(parsed?.resource?.cpuPercent).toBeNull()
    expect(parsed?.resource?.memoryUsedBytes).toBeNull()
  })

  it('没有采样时间整份丢掉：不知道什么时候量的就没有意义', () => {
    expect(normalizeHostLoad({ activeRuns: 2 })).toBeNull()
    expect(normalizeHostLoad(null)).toBeNull()
    expect(normalizeHostLoad('nope')).toBeNull()
  })
})

describe('remote_pilot 工具', () => {
  it('list 把本地负载与主机状态一起说出来', async () => {
    const { host } = fakeRemote({
      hosts: [online('h1', '设计台'), { id: 'h2', name: '构建机', state: 'idle', kind: 'cli' }],
      load: { activeRuns: 0, queuedMessages: 0 },
    })
    const result = await runRemotePilotTool('remote_pilot', { action: 'list' }, host)
    expect(result?.ok).toBe(true)
    expect(result?.output ?? '').toContain('设计台')
    expect(result?.output ?? '').toContain('还没连上')
    expect(result?.metadata?.localBusy).toBe(false)
  })

  it('本地不忙时 dispatch 不派：留在本地做', async () => {
    const { host, calls } = fakeRemote({
      hosts: [online('h1', '设计台')],
      load: { activeRuns: 0, queuedMessages: 0 },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '整理一下这周的发布记录' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata?.assigned).toBe(false)
    expect(calls).toEqual([])
  })

  it('本地忙时自动挑一台在线主机，必要时在那边建会话再把任务发进去', async () => {
    const { host, calls } = fakeRemote({
      hosts: [online('h1', '构建机', 'cli')],
      load: { activeRuns: 3, queuedMessages: 2 },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '把官网重新构建并部署到测试环境' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata).toMatchObject({ assigned: true, hostId: 'h1', sessionId: 'remote-session-1' })
    expect(calls.map((call) => call.method)).toEqual([
      'workspaces.list',
      'sessions.create',
      'chat.send',
    ])
    expect(calls[2]?.params).toMatchObject({
      sessionId: 'remote-session-1',
      content: '把官网重新构建并部署到测试环境',
    })
  })

  it('list 把对方自报的资源也写出来', async () => {
    const { host } = fakeRemote({
      hosts: [{ ...online('h1', '构建机'), load: load({ activeRuns: 1, queuedMessages: 0 }) }],
      load: { activeRuns: 0, queuedMessages: 0 },
    })
    const result = await runRemotePilotTool('remote_pilot', { action: 'list' }, host)
    expect(result?.output ?? '').toContain('运行 1 个会话、排队 0 条')
  })

  it('对方已经在忙时仍然派，但回执里说明会排队', async () => {
    const { host } = fakeRemote({
      hosts: [{ ...online('h1', '构建机'), load: load({ activeRuns: 4, queuedMessages: 3 }) }],
      load: { activeRuns: 3, queuedMessages: 2 },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '把这批改动跑一遍回归' },
      host,
    )
    expect(result?.metadata?.assigned).toBe(true)
    expect(result?.metadata?.hostLoadLevel).toBe('busy')
    expect(result?.output ?? '').toContain('只会排队')
  })

  it('本地忙但没有在线远程：回退本地，不抛错也不丢任务', async () => {
    const { host, calls } = fakeRemote({
      hosts: [{ id: 'h1', name: '构建机', state: 'error', kind: 'cli' }],
      load: { activeRuns: 5, queuedMessages: 0 },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '跑一遍回归' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata?.assigned).toBe(false)
    expect(result?.output ?? '').toContain('本地')
    expect(calls).toEqual([])
  })

  it('send 指定会话时直接用那条会话，不再新建', async () => {
    const { host, calls } = fakeRemote({ hosts: [online('h1', '设计台')] })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'send', hostId: 'h1', sessionId: 's9', content: '改一下首页文案' },
      host,
    )
    expect(result?.metadata?.assigned).toBe(true)
    expect(calls.map((call) => call.method)).toEqual(['chat.send'])
    expect(calls[0]?.params).toMatchObject({ sessionId: 's9' })
  })

  it('send 没点名且有两台在线：要求点名，不替用户选机器', async () => {
    const { host, calls } = fakeRemote({ hosts: [online('h1', '设计台'), online('h2', '构建机')] })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'send', sessionId: 's1', content: '跑测试' },
      host,
    )
    expect(result?.ok).toBe(false)
    expect(result?.error).toContain('hostId')
    expect(calls).toEqual([])
  })

  it('sessions 把远程工作区与会话列出来', async () => {
    const { host } = fakeRemote({ hosts: [online('h1', '设计台')] })
    const result = await runRemotePilotTool('remote_pilot', { action: 'sessions', hostId: 'h1' }, host)
    expect(result?.ok).toBe(true)
    expect(result?.output ?? '').toContain('夜间构建')
    expect(result?.output ?? '').toContain('E:/work/demo')
  })

  it('宿主没接远程服务时明确报不可用', async () => {
    await expect(
      runRemotePilotTool('remote_pilot', { action: 'list' }, { root: '.' } as unknown as ToolHost),
    ).rejects.toThrow('没有接远程连接服务')
  })
})
