/**
 * 专员开箱即用：创建就有工作台，开放给它的资源默认全开、可逐项关掉并真的拒绝。
 *
 * 这两件事都容易“看起来做了”：面板上新加一个勾选框，模型仍可能绕过去调那个工具；
 * 或者保存记录时忘了建台，用户面对一个「没有工作台」的专员还得自己点一次。
 * 所以这里从两个真实入口钉住行为：
 *   1. IPC `pilot:specialist-save`（用户点保存的那条路径）→ 记录落盘 + 会话已建 + 广播；
 *   2. 工具层 `requireSpecialistResource` → 关掉的那一路真的抛错，错误里点明是哪一项，
 *      而普通会话（没有专员记录）完全不受影响。
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { IpcContext } from '../src/main/ipc-context'
import { registerSpecialistIpc } from '../src/main/ipc/specialists'
import { Store } from '../src/main/store'
import { runPlanTool } from '../src/main/agent/tools/plan'
import { runRemotePilotTool } from '../src/main/agent/tools/remote'
import { runAppTool } from '../src/main/agent/tools/app'
import {
  requireSpecialistRemote,
  requireSpecialistWorkspace,
  specialistRemoteAllowed,
  specialistWorkspaceAllowed,
} from '../src/main/agent/tools/resource-gate'
import { PILOT_APP, PLAN_BATCHES, REMEMBER, REMOTE_PILOT } from '../src/main/agent/tools/spec'
import type { ToolHost } from '../src/main/agent/tools/spec'
import type { Specialist, SpecialistCapability } from '../src/shared/types'

// Store 的会话分片存储要去 app.getPath('userData') 落盘，不 mock 就建不出会话，
// 「保存即建台」这条链路也就测不了（同 tests/specialist.test.ts 的做法）。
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

beforeAll(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'pilot-desk-userdata-'))
})

afterAll(async () => {
  if (userDataDir) await rm(userDataDir, { recursive: true, force: true })
})

/** 一份最小可用的职责记录：只关心 capabilities，其余字段取默认形状。 */
function specialistWith(
  capabilities: SpecialistCapability[] | undefined,
  overrides: Partial<Specialist> = {},
): Specialist {
  return {
    id: 'sp-test',
    name: '全能员工',
    kind: 'general',
    keywords: [],
    goals: [],
    evidence: [],
    autonomy: 'partner',
    scope: 'all',
    stage: 'learn',
    capabilities,
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
    ...overrides,
  } as Specialist
}

/**
 * 只实现被这两个工具用到的那几个口子。资源门用的是 `host.specialist()`，
 * 门开着时工具才会去要 `host.planBatches` / `host.remotePilots`。
 */
function hostFor(specialist: Specialist | null, extra: Partial<ToolHost> = {}): ToolHost {
  return {
    root: 'E:/tmp/desk',
    sessionId: 's-desk',
    specialist: () => specialist,
    remember: async (content: string) => ({ id: 'mem-1', content }),
    preference: async (content: string) => ({ id: 'pref-1', existing: false, content }),
    planBatches: async () => ({ batches: [] }),
    remotePilots: { hosts: () => [], load: () => ({ activeRuns: 0, queuedMessages: 0 }) },
    ...extra,
  } as unknown as ToolHost
}

/**
 * 一个会记账的 `pilotApp`：范围判据要在「碰应用层之前」拦住，而不是先改了状态
 * 再报错。`opened` 里出现路径就说明判据没拦住。
 */
function spyApp(): { app: ToolHost['pilotApp']; opened: string[]; created: string[] } {
  const opened: string[] = []
  const created: string[] = []
  const app = {
    listSessions: () => [],
    createSession: async (workspacePath?: string) => {
      created.push(workspacePath ?? '')
      return { id: 's-new', title: '新会话', workspacePath: workspacePath ?? '' }
    },
    openWorkspace: async (path: string) => {
      opened.push(path)
      return { path, name: 'w', sessions: 0 }
    },
  } as unknown as ToolHost['pilotApp']
  return { app, opened, created }
}

/** 两台都在线的远程主机，用来分「清单内 / 清单外」。 */
const TWO_HOSTS = [
  { id: 'host-a', name: '办公机', state: 'online' as const, kind: 'cli' as const },
  { id: 'host-b', name: '家里的机器', state: 'online' as const, kind: 'desktop' as const },
]

const signal = new AbortController().signal

describe('资源开关（capabilities）在工具层生效', () => {
  it('关掉「记忆」后，remember 直接拒绝并点明是哪一项', async () => {
    const off = specialistWith(['tools', 'skills', 'mcp'])
    await expect(
      runPlanTool(REMEMBER, { content: '用户偏好简洁' }, hostFor(off), signal),
    ).rejects.toThrow(/长期记忆/)
  })

  it('关掉「远程 Pilot」后，remote_pilot 连 list 都不给', async () => {
    const off = specialistWith(['tools', 'skills', 'mcp'])
    await expect(runRemotePilotTool(REMOTE_PILOT, { action: 'list' }, hostFor(off))).rejects.toThrow(
      /远程 Pilot/,
    )
  })

  it('关掉「批量计划」后，plan_batches 被拒绝（不是“本会话不支持”那种误报）', async () => {
    const off = specialistWith(['tools'])
    await expect(
      runPlanTool(PLAN_BATCHES, { items: [{ content: '干活' }] }, hostFor(off), signal),
    ).rejects.toThrow(/批量计划/)
  })

  it('默认全开时同一批调用放行到各自实现', async () => {
    const all = specialistWith([
      'tools',
      'skills',
      'mcp',
      'workspace',
      'remote',
      'batch',
      'schedule',
      'spawn',
      'delegate',
      'memory',
      'self-improve',
    ])
    const host = hostFor(all)
    await expect(runPlanTool(REMEMBER, { content: '记一条' }, host, signal)).resolves.toBeTruthy()
    await expect(runRemotePilotTool(REMOTE_PILOT, { action: 'list' }, host)).resolves.toBeTruthy()
  })

  it('没有专员记录的普通会话不受这些开关约束', async () => {
    await expect(
      runPlanTool(REMEMBER, { content: '用户偏好简洁' }, hostFor(null), signal),
    ).resolves.toBeTruthy()
  })
})

describe('资源范围（工作区 / 远程）在工具层生效', () => {
  it('范围=全部时不存清单，以后新增的工作区与远程自动可用', () => {
    const open = specialistWith(['workspace', 'remote'], { scope: 'all', remoteScope: 'all' })
    const host = hostFor(open)
    // 「全部」靠的是判据不读清单，所以两个从未出现在记录里的路径/主机也照样放行。
    expect(open.workspacePaths, '全部绝不快照当前清单').toBeUndefined()
    expect(open.remoteHostIds).toBeUndefined()
    expect(specialistWorkspaceAllowed(host, 'E:/code/从未出现过的项目')).toBe(true)
    expect(specialistRemoteAllowed(host, 'host-以后才配对的')).toBe(true)
    expect(() => requireSpecialistWorkspace(host, 'E:/code/从未出现过的项目')).not.toThrow()
    expect(() => requireSpecialistRemote(host, 'host-以后才配对的')).not.toThrow()
  })

  it('范围=指定时清单外的工作区被拒，清单内与它的子目录通过', async () => {
    const picked = specialistWith(['workspace'], {
      scope: 'selected',
      workspacePaths: ['E:/code/shop/product-site'],
    })
    const { app, opened } = spyApp()
    const host = hostFor(picked, { pilotApp: app })

    await expect(
      runAppTool(PILOT_APP, { action: 'open-workspace', workspacePath: 'E:/code/private/账单' }, host),
    ).rejects.toThrow(/不在这个专员的范围内/)
    // 被拒时不去碰应用层：没有多出一个工作区
    expect(opened).toEqual([])

    expect(specialistWorkspaceAllowed(host, 'E:/code/shop/product-site')).toBe(true)
    // 斜杠方向与盘符大小写不影响判定，子目录也算在内
    expect(specialistWorkspaceAllowed(host, 'e:\\code\\shop\\product-site\\src')).toBe(true)
    // 分段比较而不是前缀字符串：/product-site-old 不在 /product-site 里
    expect(specialistWorkspaceAllowed(host, 'E:/code/shop/product-site-old')).toBe(false)

    await expect(
      runAppTool(PILOT_APP, { action: 'open-workspace', workspacePath: 'E:/code/shop/product-site' }, host),
    ).resolves.toBeTruthy()
    expect(opened).toEqual(['E:/code/shop/product-site'])
  })

  it('范围=指定时清单外的远程主机被拒，清单内通过（自动选主机那条路同样受约束）', async () => {
    const picked = specialistWith(['remote'], { remoteScope: 'selected', remoteHostIds: ['host-a'] })
    const requested: string[] = []
    const host = hostFor(picked, {
      remotePilots: {
        hosts: () => TWO_HOSTS,
        request: async (hostId: string) => {
          requested.push(hostId)
          return { workspaces: [], sessions: [] }
        },
      },
    })

    await expect(
      runRemotePilotTool(REMOTE_PILOT, { action: 'sessions', hostId: 'host-b' }, host),
    ).rejects.toThrow(/不在这个专员的范围内/)
    // 越界的主机连请求都不发
    expect(requested).toEqual([])

    await expect(
      runRemotePilotTool(REMOTE_PILOT, { action: 'sessions', hostId: 'host-a' }, host),
    ).resolves.toBeTruthy()
    expect(requested).toEqual(['host-a'])
  })

  it('范围=旧档 roots 时只认主仓库与成员仓库', () => {
    const roots = specialistWith(['workspace'], {
      scope: 'roots',
      primaryRoot: 'E:/code/agent/manbu-agent-workspace/pilot/pilot',
      memberRoots: ['E:/code/agent/manbu-agent-workspace/pilot/pilot-link'],
    })
    const host = hostFor(roots)
    expect(specialistWorkspaceAllowed(host, 'E:/code/agent/manbu-agent-workspace/pilot/pilot-link')).toBe(
      true,
    )
    expect(specialistWorkspaceAllowed(host, 'E:/code/agent/manbu-agent-workspace/pilot/site')).toBe(
      false,
    )
    // 远程范围在 roots 这一档仍然按 remoteScope 判：旧存档没有这个字段，缺省是全部
    expect(specialistRemoteAllowed(host, 'host-任意')).toBe(true)
  })

  it('不是专员会话时范围判据一律放行', async () => {
    const host = hostFor(null)
    expect(specialistWorkspaceAllowed(host, 'E:/任意目录')).toBe(true)
    expect(specialistRemoteAllowed(host, 'host-任意')).toBe(true)
  })
})

describe('保存专员就自动建好工作台', () => {
  it('新建（主仓库留空）之后会话已绑定、目录落在专员自己的专属目录、并广播了会话变化', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pilot-desk-auto-'))
    const workspacePath = join(dir, 'workspace')
    await mkdir(workspacePath, { recursive: true })
    const store = new Store()
    // 工作台落在「当前活动工作区」，这也是用户日常的形状：先开一个工作区再建专员。
    const workspace = await store.addWorkspace(workspacePath, { activate: true })

    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const broadcast = vi.fn()
    const ctx = {
      store,
      broadcast,
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(channel, handler)
      },
    } as unknown as IpcContext
    registerSpecialistIpc(ctx)

    try {
      const save = handlers.get('pilot:specialist-save')
      expect(save).toBeTypeOf('function')
      const snapshot = (await save!({ name: '全能员工' })) as {
        specialists: { sessionId?: string; primaryRoot: string; capabilities: string[] }[]
        desks: { sessionId: string; workspacePath: string }[]
      }

      const created = snapshot.specialists[0]!
      expect(created.sessionId, '新建即建台').toBeTypeOf('string')
      expect(created.primaryRoot).toBe('')
      // 默认全开：不给 capabilities 时十一项都在。
      expect(created.capabilities.sort()).toEqual(
        [
          'batch',
          'delegate',
          'mcp',
          'memory',
          'remote',
          'schedule',
          'self-improve',
          'skills',
          'spawn',
          'tools',
          'workspace',
        ].sort(),
      )
      expect(snapshot.desks).toHaveLength(1)
      // 无主仓库专员：工位落在它自己的专属目录，不是用户眼前的活动工作区。
      const deskPath = snapshot.desks[0]!.workspacePath
      expect(deskPath.startsWith(store.specialistDeskRoot())).toBe(true)
      expect(deskPath).not.toBe(workspace.path)
      // 会话真的存在（面板靠它显示「进入工作台」）。
      expect(store.session(created.sessionId!)).toBeTruthy()
      expect(broadcast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'sessions.changed', workspacePath: deskPath }),
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
