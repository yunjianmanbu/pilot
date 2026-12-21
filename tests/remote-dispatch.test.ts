// 派活给远程 Pilot：什么时候该派、派给谁、派不出去怎么办。
//
// 判据分两层：
// 1. `remote-dispatch.ts` 的纯函数：本地忙不忙、哪台主机能接、为什么选它；
// 2. `remote_pilot` 工具：只有真忙（或被点名）才发请求，发不出去时 `assigned:false`
//    且不抛错——那段活要留给本地继续做，不能因为远程不可达就丢掉。
//
// 下面用一台假的远程通道顶替真实网络：它记录收到过哪些方法，测试据此断言
// 「有没有真的发出去」，而不是只看返回文案。

import { beforeEach, describe, expect, it, vi } from 'vitest'


import {
  BUSY_ACTIVE_RUNS,
  BUSY_QUEUED_MESSAGES,
  REMOTE_LOAD_STALE_MS,
  describeHostLoad,
  describeLocalLoad,
  hostLoadTrusted,
  hostPressure,
  isLocalBusy,
  pickHostByCapability,
  pickRemoteHost,
  rankRemoteHosts,
  type RemoteHostDescriptor,
} from '../src/main/agent/remote-dispatch'

// 本机画像探的是真实 PATH：钉成一台没有 xcodebuild 的 Windows，用例才不会在装了
// Xcode 的 mac 上得到相反结果（工具层那条「本地不忙也按能力派」依赖它）。
vi.mock('../src/main/host-profile', () => ({
  hostProfile: () => ({ platform: 'win32', arch: 'x64', toolchain: ['node', 'pnpm'] }),
}))
import { normalizeHostLoad } from '../src/main/remote/remote-shape'
import type { RemoteHostLoad } from '../src/shared/types'
import { resetRemoteProbeCache, runRemotePilotTool } from '../src/main/agent/tools/remote'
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

/** 一份带环境画像的资源快照：`system.load` 回包归一化后就是这个形状。 */
const hostWithProfile = (profile: {
  platform: string
  arch: string
  toolchain: string[]
}): RemoteHostLoad => ({ ...load({ activeRuns: 0 }), ...profile }) as RemoteHostLoad

/** 假对端默认自报的版本：模拟一台已升级、模型也配好的远程 Pilot。 */
const DEFAULT_PROBE_VERSION = '2.6.16-dev.test'

// 探测缓存是模块级单例：不清掉的话，上一条用例探到的主机结果会串到下一条。
beforeEach(() => {
  resetRemoteProbeCache()
})

function fakeRemote(options: {
  hosts: RemoteHostDescriptor[]
  load?: { activeRuns: number; queuedMessages: number }
  sessions?: unknown
  workspaces?: unknown
  /** `sessions.get` 的回包；不给时返回一条正在跑的会话。 */
  detail?: unknown
  /** 给了就注入 recentDispatch（null 表示「台账里没有记录」）；不给就不注入，模拟旧宿主。 */
  recent?: { sessionId: string; workspacePath?: string } | null
  /** 给了就当作本次 run 所属的专员；不给 = 普通会话。 */
  specialistId?: string
  /**
   * `host.probe` 的回包。不给 = 一台已配好模型的新版对端；
   * 传 null = 探测抛错（旧版对端不认识这个方法，或这一轮网络不通）。
   */
  probe?: unknown
}): {
  host: ToolHost
  calls: Array<{ hostId: string; method: string; params: Record<string, unknown> }>
  recorded: Array<Record<string, unknown>>
  specialistDispatches: Array<Record<string, unknown>>
  recentQueries: Array<{ hostId: string; workspacePath?: string }>
} {
  const calls: Array<{ hostId: string; method: string; params: Record<string, unknown> }> = []
  const recorded: Array<Record<string, unknown>> = []
  const specialistDispatches: Array<Record<string, unknown>> = []
  const recentQueries: Array<{ hostId: string; workspacePath?: string }> = []
  const port: RemotePilotHost = {
    hosts: () => options.hosts,
    ...(options.load ? { load: () => options.load! } : {}),
    recordDispatch: async (input) => {
      recorded.push({ ...input })
      return { ok: true }
    },
    recordSpecialistDispatch: async (input) => {
      specialistDispatches.push({ ...input })
      return []
    },
    ...(options.recent !== undefined
      ? {
          recentDispatch: (hostId: string, workspacePath?: string) => {
            recentQueries.push({ hostId, workspacePath })
            if (!options.recent) return null
            return {
              id: `rd-${options.recent.sessionId}`,
              hostId,
              hostName: '',
              sessionId: options.recent.sessionId,
              workspacePath: options.recent.workspacePath ?? '',
              content: '',
              status: 'sent' as const,
              createdAt: '2026-12-10T10:00:00.000Z',
              updatedAt: '2026-12-10T10:00:00.000Z',
            }
          },
        }
      : {}),
    request: async (hostId, method, params) => {
      calls.push({ hostId, method, params: params ?? {} })
      if (method === 'host.probe') {
        if (options.probe === null) throw new Error('不支持该操作：host.probe')
        return (
          options.probe ?? {
            appVersion: DEFAULT_PROBE_VERSION,
            modelConfigured: true,
            modelName: 'deepseek-chat',
            workspaces: 1,
          }
        )
      }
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
      if (method === 'sessions.get') {
        return (
          options.detail ?? {
            session: {
              id: String((params ?? {})['sessionId'] ?? ''),
              title: '夜间构建',
              workspacePath: 'E:/work/demo',
              running: true,
              queueCount: 2,
              messages: [
                { role: 'user', content: '把构建脚本改好' },
                { role: 'tool', content: 'tool output' },
                { role: 'assistant', content: '已经改完并跑了构建' },
              ],
            },
            workspaceName: 'demo',
            activeRun: { runId: 'run-1', startedAt: '2026-12-10T11:00:00.000Z' },
          }
        )
      }
      return { ok: true }
    },
  }
  // 这个工具只读 remotePilots（与可选的 specialist）；其余必填宿主字段在这几条用例里用不到。
  return {
    host: {
      root: '.',
      remotePilots: port,
      ...(options.specialistId
        ? {
            specialist: () =>
              ({
                id: options.specialistId,
                capabilities: ['remote'],
              }) as never,
          }
        : {}),
    } as unknown as ToolHost,
    calls,
    recorded,
    specialistDispatches,
    recentQueries,
  }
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

describe('按能力换机：本地不忙时的第二种理由', () => {
  const mac = (id: string): RemoteHostDescriptor => ({
    ...online(id, 'mac-mini'),
    load: hostWithProfile({ platform: 'darwin', arch: 'arm64', toolchain: ['xcodebuild'] }),
  })
  const win = (id: string): RemoteHostDescriptor => ({
    ...online(id, 'win-box'),
    load: hostWithProfile({ platform: 'win32', arch: 'x64', toolchain: ['node'] }),
  })
  const localWin = { platform: 'win32', arch: 'x64', toolchain: ['node'] }
  const iosTask = '把 iOS 打包上传到 TestFlight'

  it('本机是 Windows、任务要 darwin + xcodebuild：挑那台在线 mac', () => {
    const pick = pickHostByCapability([mac('h1')], { text: iosTask, local: localWin })
    expect(pick?.host.id).toBe('h1')
    expect(pick?.why).toContain('本机不适合')
    expect(pick?.why).toContain('mac-mini')
  })

  it('本机自己就有 Xcode：不换机', () => {
    expect(
      pickHostByCapability([mac('h1')], {
        text: iosTask,
        local: { platform: 'darwin', arch: 'arm64', toolchain: ['xcodebuild'] },
      }),
    ).toBeNull()
  })

  it('任务没提主机要求、或在线主机都不比本机强：不换机', () => {
    expect(pickHostByCapability([mac('h1')], { text: '整理发布记录', local: localWin })).toBeNull()
    expect(pickHostByCapability([win('h1')], { text: iosTask, local: localWin })).toBeNull()
  })

  it('本机画像未知时不据此换机：不知道它行不行，就没理由说它不行', () => {
    expect(pickHostByCapability([mac('h1')], { text: iosTask, local: {} })).toBeNull()
  })

  it('匹配的那台不在线：不换机', () => {
    expect(
      pickHostByCapability([{ ...mac('h1'), state: 'idle' }], { text: iosTask, local: localWin }),
    ).toBeNull()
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

  it('本地不忙但任务是 iOS 打包、在线有一台有 Xcode 的 mac：照样派出，并在回执写明原因', async () => {
    const { host, calls } = fakeRemote({
      hosts: [
        {
          ...online('h1', 'mac-mini'),
          load: hostWithProfile({ platform: 'darwin', arch: 'arm64', toolchain: ['xcodebuild'] }),
        },
      ],
      load: { activeRuns: 0, queuedMessages: 0 },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '把 iOS 打包上传到 TestFlight' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata).toMatchObject({ assigned: true, hostId: 'h1' })
    expect(result?.output ?? '').toContain('本机不适合')
    expect(calls.map((call) => call.method)).toEqual([
      'host.probe',
      'workspaces.list',
      'sessions.create',
      'chat.send',
    ])
  })

  it('本地不忙、在线只有一台同样做不了这件事的 Windows：不比本机强，仍留在本地', async () => {
    const { host, calls } = fakeRemote({
      hosts: [
        {
          ...online('h1', 'win-box'),
          load: hostWithProfile({ platform: 'win32', arch: 'x64', toolchain: ['node'] }),
        },
      ],
      load: { activeRuns: 0, queuedMessages: 0 },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '把 iOS 打包上传到 TestFlight' },
      host,
    )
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
      'host.probe',
      'workspaces.list',
      'sessions.create',
      'chat.send',
    ])
    expect(calls[3]?.params).toMatchObject({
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

  it('list 探测在线主机：写出对端版本、模型与工作区名字，并放进 metadata.inventory', async () => {
    const { host, calls } = fakeRemote({
      hosts: [online('h1', 'mac-mini'), { id: 'h2', name: '离线机', state: 'error', kind: 'cli' }],
      probe: {
        appVersion: '2.8.0',
        modelConfigured: true,
        modelName: 'deepseek-chat',
        workspaces: 2,
        workspaceNames: ['Pilot', '官网'],
      },
    })
    const result = await runRemotePilotTool('remote_pilot', { action: 'list' }, host)
    expect(result?.ok).toBe(true)
    expect(result?.output ?? '').toContain('对端情况：对端版本 2.8.0，2 个工作区（Pilot、官网），会话模型 deepseek-chat')
    // 只探在线主机：离线机不发 host.probe。
    expect(calls.map((call) => `${call.hostId}:${call.method}`)).toEqual(['h1:host.probe'])
    expect(result?.metadata?.inventory).toEqual([
      {
        hostId: 'h1',
        name: 'mac-mini',
        probe: '对端版本 2.8.0，2 个工作区（Pilot、官网），会话模型 deepseek-chat',
      },
    ])
  })

  it('list 探测失败（旧对端不认识 host.probe）：照样列出主机，不写对端情况也不进 inventory', async () => {
    const { host } = fakeRemote({ hosts: [online('h1', '旧版本')], probe: null })
    const result = await runRemotePilotTool('remote_pilot', { action: 'list' }, host)
    expect(result?.ok).toBe(true)
    expect(result?.output ?? '').toContain('旧版本')
    expect(result?.output ?? '').not.toContain('对端情况')
    expect(result?.metadata?.inventory).toEqual([])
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

  it('R2 资源上报失败时：list 写明失败原因，dispatch 回执标 hostLoadTrusted:false 并提醒数字可能过时', async () => {
    const hostWithError = {
      ...online('h1', '构建机'),
      load: load({ activeRuns: 1, queuedMessages: 0 }),
      loadError: '对端没有回应 system.load（超时）',
    }
    const listed = await runRemotePilotTool(
      'remote_pilot',
      { action: 'list' },
      fakeRemote({ hosts: [hostWithError] }).host,
    )
    expect(listed?.output ?? '').toContain('最近一次资源上报失败：对端没有回应 system.load（超时）')

    const { host } = fakeRemote({
      hosts: [hostWithError],
      load: { activeRuns: 3, queuedMessages: 2 },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '把这批改动跑一遍回归' },
      host,
    )
    expect(result?.metadata?.assigned).toBe(true)
    expect(result?.metadata?.hostLoadTrusted).toBe(false)
    expect(result?.output ?? '').toContain('负载数字可能已过时')
  })

  it('R2 负载可信判定与压力同一口径：没上报或过快照有效期都不算可信', () => {
    expect(hostLoadTrusted(undefined, NOW)).toBe(false)
    expect(hostLoadTrusted(load({ activeRuns: 0, cpuPercent: 10 }, 0, NOW), NOW)).toBe(true)
    expect(
      hostLoadTrusted(load({ activeRuns: 0, cpuPercent: 10 }, REMOTE_LOAD_STALE_MS + 1_000, NOW), NOW),
    ).toBe(false)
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
    expect(calls.map((call) => call.method)).toEqual(['host.probe', 'chat.send'])
    expect(calls[1]?.params).toMatchObject({ sessionId: 's9' })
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

describe('远程派单闭环：status / stop / 会话复用 / 派单台账', () => {
  it('status 调对端 sessions.get 并报出运行中、标题、工作区与最近消息', async () => {
    const { host, calls } = fakeRemote({ hosts: [online('h1', '设计台')] })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'status', hostId: 'h1', sessionId: 's-9' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(calls).toEqual([{ hostId: 'h1', method: 'sessions.get', params: { sessionId: 's-9' } }])
    expect(result?.metadata).toMatchObject({
      hostId: 'h1',
      sessionId: 's-9',
      running: true,
      title: '夜间构建',
      workspacePath: 'E:/work/demo',
      queueCount: 2,
    })
    expect(result?.output ?? '').toContain('运行中')
    expect(result?.output ?? '').toContain('夜间构建')
    expect(result?.output ?? '').toContain('demo')
    expect(result?.output ?? '').toContain('排队中的消息：2 条')
    expect(result?.output ?? '').toContain('已经改完并跑了构建')
    // 最近消息只留对话，不带工具消息
    expect(result?.output ?? '').not.toContain('tool output')
  })

  it('status 对空闲会话报空闲，未命名会话有兑底标题', async () => {
    const { host } = fakeRemote({
      hosts: [online('h1', '设计台')],
      detail: {
        session: { id: 's-idle', title: '', workspacePath: 'E:/work/demo', messages: [] },
        activeRun: null,
      },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'status', hostId: 'h1', sessionId: 's-idle' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata?.running).toBe(false)
    expect(result?.output ?? '').toContain('空闲')
    expect(result?.output ?? '').toContain('(未命名)')
    expect(result?.output ?? '').toContain('最近还没有对话消息')
  })

  it('status / stop 缺 sessionId 时报错且不发请求', async () => {
    const { host, calls } = fakeRemote({ hosts: [online('h1', '设计台')] })
    const status = await runRemotePilotTool('remote_pilot', { action: 'status', hostId: 'h1' }, host)
    const stop = await runRemotePilotTool('remote_pilot', { action: 'stop', hostId: 'h1' }, host)
    expect(status?.ok).toBe(false)
    expect(status?.error ?? '').toContain('status 需要 sessionId')
    expect(stop?.ok).toBe(false)
    expect(stop?.error ?? '').toContain('stop 需要 sessionId')
    expect(calls).toEqual([])
  })

  it('stop 调对端 chat.stop 并带上 sessionId', async () => {
    const { host, calls } = fakeRemote({ hosts: [online('h1', '设计台')] })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'stop', hostId: 'h1', sessionId: 's-9' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(calls).toEqual([{ hostId: 'h1', method: 'chat.stop', params: { sessionId: 's-9' } }])
    expect(result?.metadata).toMatchObject({ hostId: 'h1', sessionId: 's-9', stopped: true })
    expect(result?.output ?? '').toContain('s-9')
  })

  it('台账里有上次派单时复用那条会话：不调 sessions.create，直接 chat.send', async () => {
    const { host, calls, recorded, recentQueries } = fakeRemote({
      hosts: [online('h1', '构建机', 'cli')],
      load: { activeRuns: 3, queuedMessages: 2 },
      recent: { sessionId: 'remote-session-old', workspacePath: 'E:/work/demo' },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '继续上一轮的重构' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata).toMatchObject({
      assigned: true,
      hostId: 'h1',
      sessionId: 'remote-session-old',
      reused: true,
      workspacePath: 'E:/work/demo',
    })
    expect(calls.map((call) => call.method)).toEqual(['host.probe', 'chat.send'])
    expect(calls.some((call) => call.method === 'sessions.create')).toBe(false)
    expect(calls[1]?.params).toEqual({ sessionId: 'remote-session-old', content: '继续上一轮的重构' })
    expect(recentQueries).toEqual([{ hostId: 'h1', workspacePath: undefined }])
    // 发送成功后写台账：定位 + 主机名 + 会话 + 工作区 + 任务摘要
    expect(recorded).toEqual([
      {
        hostId: 'h1',
        hostName: '构建机',
        sessionId: 'remote-session-old',
        workspacePath: 'E:/work/demo',
        content: '继续上一轮的重构',
      },
    ])
  })

  it('指定 workspacePath 时按主机 + 工作区查台账', async () => {
    const { host, calls, recentQueries } = fakeRemote({
      hosts: [online('h1', '构建机', 'cli')],
      load: { activeRuns: 3, queuedMessages: 2 },
      recent: null,
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', hostId: 'h1', workspacePath: 'E:/work/demo', content: '整理日志' },
      host,
    )
    expect(result?.metadata?.assigned).toBe(true)
    expect(recentQueries).toEqual([{ hostId: 'h1', workspacePath: 'E:/work/demo' }])
    // 没有命中：保持原来的 新建会话 → 发送 流程
    expect(calls.map((call) => call.method)).toEqual(['host.probe', 'sessions.create', 'chat.send'])
  })

  it('台账无记录时行为不变：列工作区 → 新建会话 → 发送，并补记一条台账', async () => {
    const { host, calls, recorded } = fakeRemote({
      hosts: [online('h1', '构建机', 'cli')],
      load: { activeRuns: 3, queuedMessages: 2 },
      recent: null,
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '把日志归档' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata?.reused).toBeUndefined()
    expect(result?.metadata?.sessionId).toBe('remote-session-1')
    expect(calls.map((call) => call.method)).toEqual([
      'host.probe',
      'workspaces.list',
      'sessions.create',
      'chat.send',
    ])
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      hostId: 'h1',
      hostName: '构建机',
      sessionId: 'remote-session-1',
      workspacePath: 'E:/work/demo',
      content: '把日志归档',
    })
  })

  it('send 没给 sessionId 时先复用台账；没台账仍照旧报错', async () => {
    const reused = fakeRemote({
      hosts: [online('h1', '设计台')],
      recent: { sessionId: 's-old', workspacePath: 'E:/work/demo' },
    })
    const ok = await runRemotePilotTool(
      'remote_pilot',
      { action: 'send', hostId: 'h1', content: '继续跑测试' },
      reused.host,
    )
    expect(ok?.ok).toBe(true)
    expect(reused.calls.map((call) => call.method)).toEqual(['host.probe', 'chat.send'])
    expect(reused.calls[1]?.params).toEqual({ sessionId: 's-old', content: '继续跑测试' })
    expect(reused.recorded[0]).toMatchObject({ sessionId: 's-old', content: '继续跑测试' })

    const none = fakeRemote({ hosts: [online('h1', '设计台')], recent: null })
    const failed = await runRemotePilotTool(
      'remote_pilot',
      { action: 'send', hostId: 'h1', content: '继续跑测试' },
      none.host,
    )
    expect(failed?.ok).toBe(false)
    expect(failed?.error ?? '').toContain('需要 sessionId')
    // 连 sessionId 都没有：在探测之前就返回了，一个远程调用都不发。
    expect(none.calls).toEqual([])
    expect(none.recorded).toEqual([])
  })

  it('旧宿主没接 recentDispatch / recordDispatch 时照旧能派，不报错', async () => {
    const { host, calls } = fakeRemote({
      hosts: [online('h1', '构建机', 'cli')],
      load: { activeRuns: 3, queuedMessages: 2 },
    })
    // 把两个回调去掉，模拟 B1 之前的宿主
    const port = host.remotePilots as unknown as Record<string, unknown>
    delete port['recordDispatch']
    delete port['recentDispatch']
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '旧宿主也能派' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata?.assigned).toBe(true)
    expect(calls.map((call) => call.method)).toEqual([
      'host.probe',
      'workspaces.list',
      'sessions.create',
      'chat.send',
    ])
  })
})

describe('专员派到远程的活要进专员派单台账', () => {
  it('专员调 remote_pilot 派出去：远程台账与专员台账各记一笔', async () => {
    const { host, recorded, specialistDispatches } = fakeRemote({
      hosts: [online('h1', 'mac-mini-dev')],
      load: { activeRuns: 3, queuedMessages: 2 },
      recent: null,
      specialistId: 'sp-001',
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '把构建脚本改好' },
      host,
    )
    expect(result?.metadata).toMatchObject({ assigned: true, hostId: 'h1' })
    // 远程台账照旧记（复用会话、重启后还能看）
    expect(recorded).toHaveLength(1)
    // 工作台看板读的是专员台账：不记这一笔，派出去的单在工作台上看不到
    expect(specialistDispatches).toEqual([
      {
        specialistId: 'sp-001',
        sessionId: 'remote-session-1',
        workspacePath: 'E:/work/demo',
        hostId: 'h1',
        targetName: 'mac-mini-dev',
        content: '把构建脚本改好',
        source: 'agent',
      },
    ])
  })

  it('普通会话（没有专员）派到远程时不写专员台账', async () => {
    const { host, recorded, specialistDispatches } = fakeRemote({
      hosts: [online('h1', 'mac-mini-dev')],
      load: { activeRuns: 3, queuedMessages: 2 },
      recent: null,
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '把构建脚本改好' },
      host,
    )
    expect(result?.metadata?.assigned).toBe(true)
    expect(recorded).toHaveLength(1)
    expect(specialistDispatches).toEqual([])
  })

  it('专员台账写失败不影响这次派单已经发出去', async () => {
    const { host, calls } = fakeRemote({
      hosts: [online('h1', 'mac-mini-dev')],
      load: { activeRuns: 3, queuedMessages: 2 },
      recent: null,
      specialistId: 'sp-001',
    })
    const port = host.remotePilots as unknown as Record<string, unknown>
    port['recordSpecialistDispatch'] = async () => {
      throw new Error('disk full')
    }
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', content: '把构建脚本改好' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata?.assigned).toBe(true)
    expect(calls.some((call) => call.method === 'chat.send')).toBe(true)
  })
})

describe('派前探测 host.probe：对端模型与版本', () => {
  it('未配模型：dispatch 不派出，assigned:false 并写明原因', async () => {
    const { host, calls, recorded } = fakeRemote({
      hosts: [online('h1', 'mac-mini-dev')],
      load: { activeRuns: 3, queuedMessages: 2 },
      probe: { appVersion: '2.6.16-dev.test', modelConfigured: false, workspaces: 2 },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', hostId: 'h1', content: '整理构建日志' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.output ?? '').toContain('对端未配置模型，请先在其设置里填模型 key')
    expect(result?.metadata).toMatchObject({
      assigned: false,
      hostVersion: '2.6.16-dev.test',
      modelConfigured: false,
      hostWorkspaces: 2,
    })
    // 只探了一次，workspaces.list / sessions.create / chat.send 一个都没发
    expect(calls.map((call) => call.method)).toEqual(['host.probe'])
    expect(recorded).toEqual([])
  })

  it('未配模型：send 直接报错，不派出也不写台账', async () => {
    const { host, calls, recorded } = fakeRemote({
      hosts: [online('h1', 'mac-mini-dev')],
      probe: { appVersion: '2.6.16-dev.test', modelConfigured: false, workspaces: 1 },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'send', hostId: 'h1', sessionId: 's-9', content: '把日志归档' },
      host,
    )
    expect(result?.ok).toBe(false)
    expect(result?.error ?? '').toContain('对端未配置模型，请先在其设置里填模型 key')
    expect(result?.metadata).toMatchObject({ assigned: false, modelConfigured: false })
    expect(calls.map((call) => call.method)).toEqual(['host.probe'])
    expect(recorded).toEqual([])
  })

  it('成功派出时回执与 metadata 带上对端版本、模型状态与工作区数', async () => {
    const { host } = fakeRemote({
      hosts: [online('h1', 'mac-mini-dev')],
      load: { activeRuns: 3, queuedMessages: 2 },
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', hostId: 'h1', content: '整理构建日志' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata).toMatchObject({
      assigned: true,
      hostVersion: DEFAULT_PROBE_VERSION,
      modelConfigured: true,
      hostWorkspaces: 1,
    })
    expect(result?.output ?? '').toContain(`对端版本 ${DEFAULT_PROBE_VERSION}`)
    expect(result?.output ?? '').toContain('1 个工作区')
    expect(result?.output ?? '').toContain('会话模型 deepseek-chat')
  })

  it('旧对端不认识 host.probe：探测失败照常派单，metadata 不写探测字段', async () => {
    const { host, calls, recorded } = fakeRemote({
      hosts: [online('h1', 'mac-mini-dev')],
      load: { activeRuns: 3, queuedMessages: 2 },
      probe: null,
    })
    const result = await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', hostId: 'h1', content: '整理构建日志' },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.metadata?.assigned).toBe(true)
    expect(result?.metadata && 'hostVersion' in result.metadata).toBe(false)
    expect(result?.metadata && 'modelConfigured' in result.metadata).toBe(false)
    expect(calls.map((call) => call.method)).toEqual([
      'host.probe',
      'workspaces.list',
      'sessions.create',
      'chat.send',
    ])
    expect(recorded).toHaveLength(1)
  })

  it('探测结果按主机缓存 60 秒：连续两次派单只探一次', async () => {
    const { host, calls, recorded } = fakeRemote({
      hosts: [online('h1', 'mac-mini-dev')],
      load: { activeRuns: 3, queuedMessages: 2 },
    })
    await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', hostId: 'h1', content: '第一件活' },
      host,
    )
    await runRemotePilotTool(
      'remote_pilot',
      { action: 'dispatch', hostId: 'h1', content: '第二件活' },
      host,
    )
    expect(calls.filter((call) => call.method === 'host.probe')).toHaveLength(1)
    expect(recorded).toHaveLength(2)
  })

  it('超过 60 秒后重新探测', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-16T08:00:00.000Z'))
      const { host, calls } = fakeRemote({
        hosts: [online('h1', 'mac-mini-dev')],
        load: { activeRuns: 3, queuedMessages: 2 },
      })
      await runRemotePilotTool(
        'remote_pilot',
        { action: 'dispatch', hostId: 'h1', content: '第一件活' },
        host,
      )
      vi.setSystemTime(new Date('2026-12-16T08:01:01.000Z'))
      await runRemotePilotTool(
        'remote_pilot',
        { action: 'dispatch', hostId: 'h1', content: '第二件活' },
        host,
      )
      expect(calls.filter((call) => call.method === 'host.probe')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
