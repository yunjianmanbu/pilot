import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildSystemPrompt } from '../src/main/agent/prompt'
import { seatPromptLines } from '../src/main/agent/specialist-prompt'
import { createPilotAppHost } from '../src/main/agent/app-bridge'
import { SPECIALIST } from '../src/main/agent/tools/spec'
import { planTools, runPlanTool } from '../src/main/agent/tools/plan'
import type { ToolHost } from '../src/main/agent/tools/spec'
import { Store } from '../src/main/store'
import type { Specialist } from '../src/shared/types'

// Store 的会话分片存储要去 app.getPath('userData') 落盘：不 mock 就整条
// 「真写盘」链路不成立（同 tests/persist-roundtrip.test.ts 的做法）。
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
  userDataDir = await mkdtemp(join(tmpdir(), 'pilot-specialist-userdata-'))
})

afterAll(async () => {
  if (userDataDir) await rm(userDataDir, { recursive: true, force: true })
})

/**
 * 一套「真 store + 真宿主」的最小现场：专员工具的价值不在返回字符串，而在
 * 「记录写进磁盘 + 这条会话被绑定 + 下一轮提示词带目标」。三者任缺其一，
 * 用户看到的都是「我让它当专员，它下一轮又忘了」。
 */
async function setup(): Promise<{
  store: Store
  sessionId: string
  host: ToolHost
  root: string
  /** 经派单通道发出的消息：证明任务真的投进了另一条会话。 */
  sent: Array<{ sessionId: string; content: string }>
  cleanup: () => Promise<void>
}> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-specialist-'))
  const workspacePath = join(dir, 'workspace')
  await mkdir(workspacePath, { recursive: true })
  const store = new Store()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  const sent: Array<{ sessionId: string; content: string }> = []
  const pilotApp = createPilotAppHost({
    store,
    sessionId: session.id,
    broadcast: () => {},
    sendToSession: async (target: string, content: string) => {
      sent.push({ sessionId: target, content })
    },
  } as unknown as Parameters<typeof createPilotAppHost>[0])
  const host = { root: workspace.path, sessionId: session.id, pilotApp } as unknown as ToolHost
  return {
    store,
    sessionId: session.id,
    host,
    root: workspace.path,
    sent,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

function promptWith(specialist: Specialist | null): string {
  return buildSystemPrompt({
    root: 'E:/code/agent/manbu-agent-workspace',
    topLevel: 'src',
    memory: [],
    profile: null,
    plan: null,
    selfUpdate: false,
    locale: 'zh-CN',
    specialist,
  })
}

describe('specialist tool', () => {
  it('is offered to every normal run', () => {
    // 工具体系只把 planTools 里的定义交给模型：漏一条就等于这个能力不存在。
    expect(planTools.some((tool) => tool.name === SPECIALIST)).toBe(true)
  })

  it('creates a record with no write root, defaulting to a generalist desk bound to this session', async () => {
    const env = await setup()
    try {
      await env.store.updateSession(env.sessionId, { approvalMode: 'manual' })

      const result = await runPlanTool(
        SPECIALIST,
        { action: 'create', name: '只报名字' },
        env.host,
        new AbortController().signal,
      )
      expect(result?.ok).toBe(true)
      // 缺主仓库不再是错误：它是无归属的全能员工，落点是当前活动工作区。
      expect(result?.output).toContain('No repository set')

      const [record] = env.store.specialists()
      expect(record).toMatchObject({
        name: '只报名字',
        kind: 'general',
        primaryRoot: '',
        stage: 'learn',
        sessionId: env.sessionId,
      })
      expect(env.store.specialistForSession(env.sessionId)?.id).toBe(record?.id)
      // 认领工作台仍然抬到「全部自动」：用户要的是不用逐步授权。
      expect(record?.autonomy).toBe('partner')
      expect(env.store.session(env.sessionId)?.approvalMode).toBe('auto')
    } finally {
      await env.cleanup()
    }
  })

  it('creates a product record with a write root, binds this session and lifts the approval mode', async () => {
    const env = await setup()
    try {
      // 先把工作台降到「每次都要点头」，否则 defaultApprovalMode 本来就是 auto，
      // 抬档这一步根本不会被执行，断言也就证明不了任何事。
      await env.store.updateSession(env.sessionId, { approvalMode: 'manual' })

      const result = await runPlanTool(
        SPECIALIST,
        {
          action: 'create',
          name: 'Pilot 桌面端专员',
          kind: 'product',
          primaryRoot: env.root,
          goals: [{ text: 'typecheck 与全量测试全绿', check: 'pnpm typecheck && pnpm test' }],
        },
        env.host,
        new AbortController().signal,
      )
      expect(result?.ok).toBe(true)

      const [record] = env.store.specialists()
      expect(record).toMatchObject({
        name: 'Pilot 桌面端专员',
        kind: 'product',
        stage: 'learn',
        sessionId: env.sessionId,
      })
      // 会话侧也要反向记住：提示词注入靠 specialistForSession。
      expect(env.store.specialistForSession(env.sessionId)?.id).toBe(record?.id)
      // 受托伙伴（默认）认领工作台 = 这条会话抬到「全部自动」：用户要的是
      // 「不用我授权」，而不是每步弹一张卡。
      expect(record?.autonomy).toBe('partner')
      expect(env.store.session(env.sessionId)?.approvalMode).toBe('auto')
    } finally {
      await env.cleanup()
    }
  })

  it('keeps the session approval mode when the user asks for assisted mode', async () => {
    const env = await setup()
    try {
      await env.store.updateSession(env.sessionId, { approvalMode: 'manual' })
      await runPlanTool(
        SPECIALIST,
        {
          action: 'create',
          name: '需要逐步确认的专员',
          kind: 'scenario',
          primaryRoot: env.root,
          autonomy: 'assisted',
        },
        env.host,
        new AbortController().signal,
      )
      expect(env.store.specialists()[0]?.autonomy).toBe('assisted')
      // assisted 是显式要求的逐步确认：不许被「信任伙伴」的默认值顺手抬走。
      expect(env.store.session(env.sessionId)?.approvalMode).toBe('manual')
    } finally {
      await env.cleanup()
    }
  })

  it('appends evidence instead of replacing the earlier hand-off', async () => {
    const env = await setup()
    try {
      await runPlanTool(
        SPECIALIST,
        { action: 'create', name: '发版专员', kind: 'scenario', primaryRoot: env.root },
        env.host,
        new AbortController().signal,
      )
      await runPlanTool(
        SPECIALIST,
        {
          action: 'update',
          stage: 'release',
          evidence: { kind: 'issue', conclusion: '1.0.76 的 wgt 清单版本落后一版' },
        },
        env.host,
        new AbortController().signal,
      )
      const result = await runPlanTool(
        SPECIALIST,
        {
          action: 'update',
          evidence: {
            kind: 'change',
            conclusion: 'wgt 版本号已对齐',
            ref: 'pilot/scripts/deploy-android-release.ps1',
            status: 'done',
          },
        },
        env.host,
        new AbortController().signal,
      )
      expect(result?.ok).toBe(true)

      const [record] = env.store.specialists()
      expect(record?.stage).toBe('release')
      expect(record?.evidence.map((entry) => entry.kind)).toEqual(['issue', 'change'])
      expect(record?.evidence[1]?.status).toBe('done')
      // 第二条没有显式传 status 时才该落到 open：这里显式传了 done，必须留住
      expect(record?.evidence[0]?.status).toBe('open')
    } finally {
      await env.cleanup()
    }
  })

  it('rejects an unknown stage instead of silently keeping learn', async () => {
    const env = await setup()
    try {
      await runPlanTool(
        SPECIALIST,
        { action: 'create', name: '专员', primaryRoot: env.root },
        env.host,
        new AbortController().signal,
      )
      const message = await runPlanTool(
        SPECIALIST,
        { action: 'update', stage: 'shipping' },
        env.host,
        new AbortController().signal,
      ).then(
        () => 'resolved',
        (error: Error) => error.message,
      )
      expect(message).toContain('stage must be')
    } finally {
      await env.cleanup()
    }
  })
})

describe('specialist prompt', () => {
  it('spawns a subordinate with its own desk, parentId and a capped depth', async () => {
    const env = await setup()
    try {
      await runPlanTool(
        SPECIALIST,
        { action: 'create', name: 'Pilot 产品专员', kind: 'product', primaryRoot: env.root },
        env.host,
        new AbortController().signal,
      )
      const parent = env.store.specialists()[0]
      expect(parent?.autonomy).toBe('partner')

      const childRoot = join(env.root, '..', 'mobile')
      await mkdir(childRoot, { recursive: true })
      const result = await runPlanTool(
        SPECIALIST,
        {
          action: 'spawn',
          name: '移动端专员',
          primaryRoot: childRoot,
          workspacePath: childRoot,
          title: '移动端专员工作台',
        },
        env.host,
        new AbortController().signal,
      )
      expect(result?.ok).toBe(true)

      const child = env.store.specialists().find((entry) => entry.parentId === parent?.id)
      expect(child).toMatchObject({ name: '移动端专员', kind: 'product', stage: 'learn' })
      // 子专员必须是另一个员工：有自己的会话，会话落在它自己的工作区。
      expect(child?.sessionId).not.toBe(env.sessionId)
      expect(env.store.session(child!.sessionId)?.workspacePath).toBe(childRoot)
      expect(env.store.specialistDepth(child!.id)).toBe(1)
      // 派生出来的工作台同样是受托伙伴：不该每步都停下来等授权。
      expect(env.store.session(child!.sessionId)?.approvalMode).toBe('auto')

      // 深度用满后拒绝：MAX_SPECIALIST_DEPTH=2 允许「子、孙」两级派生，
      // 从孙再往下派就该自己干，不能无限扩张。
      const hostFor = (sessionId: string): ToolHost =>
        ({
          ...env.host,
          sessionId,
          pilotApp: createPilotAppHost({
            store: env.store,
            sessionId,
            broadcast: () => {},
          } as unknown as Parameters<typeof createPilotAppHost>[0]),
        }) as unknown as ToolHost

      const grand = await runPlanTool(
        SPECIALIST,
        { action: 'spawn', name: '孙级专员', primaryRoot: childRoot },
        hostFor(child!.sessionId),
        new AbortController().signal,
      )
      expect(grand?.ok).toBe(true)
      const grandChild = env.store.specialists().find((entry) => entry.parentId === child?.id)
      expect(grandChild?.name).toBe('孙级专员')
      expect(env.store.specialistDepth(grandChild!.id)).toBe(2)

      const tooDeep = await runPlanTool(
        SPECIALIST,
        { action: 'spawn', name: '曾孙专员', primaryRoot: childRoot },
        hostFor(grandChild!.sessionId),
        new AbortController().signal,
      ).then(
        () => 'resolved',
        (error: Error) => error.message,
      )
      expect(tooDeep).toContain('派生层级最多')
    } finally {
      await env.cleanup()
    }
  })

  it('is absent when the session has no specialist', () => {
    expect(seatPromptLines(null)).toEqual([])
    expect(promptWith(null)).not.toContain('specialist desk')
  })

  it('carries goals, checks and open hand-offs into every turn', () => {
    const specialist: Specialist = {
      id: 'sp-1',
      kind: 'product',
      name: 'Pilot 桌面端专员',
      primaryRoot: 'E:/code/agent/manbu-agent-workspace/pilot/pilot',
      memberRoots: ['E:/code/agent/manbu-agent-workspace/pilot/pilot-link'],
      goals: [
        { text: 'typecheck 全绿', check: 'pnpm typecheck' },
        { text: '用户认可体验', check: '' },
      ],
      stage: 'build',
      evidence: [
        {
          kind: 'release',
          status: 'done',
          conclusion: '1.0.76 已发布',
          at: '2026-12-01T00:00:00.000Z',
        },
        {
          kind: 'issue',
          status: 'open',
          conclusion: '手机端设置页在窄屏溢出一行',
          ref: 'pilot-link/pages/settings.vue',
          at: '2026-12-02T00:00:00.000Z',
        },
      ],
      sessionId: 'session-1',
      scope: 'all',
      remoteScope: 'all',
      parentId: '',
      capabilities: ['tools', 'skills', 'mcp', 'schedule', 'spawn', 'self-improve', 'remote'],
      autonomy: 'partner',
      updatedAt: '2026-12-02T00:00:00.000Z',
    }
    const text = promptWith(specialist)
    expect(text).toContain('Pilot 桌面端专员')
    expect(text).toContain('pnpm typecheck')
    // 空判据必须说成「由人决定」，否则模型会自判达标
    expect(text).toContain('no check: the user decides')
    // 已关闭的 release 不该继续占用「待接手」列表
    expect(text).toContain('手机端设置页在窄屏溢出一行')
    expect(text).not.toContain('1.0.76 已发布')
    // 成员仓库必须在提示词里说清楚
    expect(text).toContain('pilot/pilot-link')
    // scope=all 时要说「每个工作区都能看」，而不是只写一个仓库
    expect(text).toContain('Range is every workspace')
    // 主仓库不再是「默认写入目标」这种产品锚点：它只是先读的起点
    expect(text).not.toContain('default write target')
    expect(text).toContain('One of your repositories')
    // 受托伙伴不逐事回问，但审批层仍归会话管
    expect(text).toContain('trusted partner')
    // 托管伙伴也能把活派给受控的远程 Pilot，但任务原文会变成对方机器上的普通文本。
    expect(text).toContain('approval layer is not yours to change')
    expect(text).toContain('Remote desks are yours to schedule too')
    expect(text).toContain('never credentials, tokens or private file contents')
    // 范围=全部时要说「以后新增的也在内」，否则用户新开工件夹会被模型当成越界。
    expect(text).toContain('a workspace created later is already in range')
    expect(text).toContain('Remote range covers every Pilot this machine controls')
    // 职责边界：坐在控制面上，长活交出去干，否则对话会被一条构建堵住。
    expect(text).toContain('Your seat is the control plane')
    expect(text).toContain('the actual execution belongs to a worker session')
    expect(text).toContain('Keep this conversation session free')
    // 汇报是本职的一部分，而不是「顺手」。
    expect(text).toContain('Reporting is part of the job')
  })

  it('names the ticked workspaces and remote hosts, and says so when the list is empty', () => {
    const base: Specialist = {
      id: 'sp-4',
      kind: 'general',
      name: '范围专员',
      primaryRoot: '',
      memberRoots: [],
      goals: [],
      stage: 'build',
      evidence: [],
      sessionId: '',
      scope: 'selected',
      workspacePaths: ['E:/code/a', 'E:/code/b'],
      remoteScope: 'selected',
      remoteHostIds: ['host-1'],
      parentId: '',
      capabilities: ['tools', 'workspace', 'remote'],
      autonomy: 'partner',
      updatedAt: '2026-12-02T00:00:00.000Z',
    }
    const picked = promptWith(base)
    expect(picked).toContain('E:/code/a, E:/code/b')
    expect(picked).toContain('A workspace the user adds later is also out of range')
    expect(picked).toContain('by host id: host-1')
    expect(picked).not.toContain('Range is every workspace')

    // 选了「指定」但一个都没勾：清单为空就是全拒，不能退回 all，也不能假装有远程。
    const empty = promptWith({ ...base, workspacePaths: [], remoteHostIds: [] })
    expect(empty).toContain('Range is an empty list')
    expect(empty).toContain('You have no usable remote machine right now')
    expect(empty).not.toContain('Range is every workspace')
    // 入口清单里也不能出现一路已被关死的资源，否则模型会拿它去试一个必被拒的调用。
    expect(empty).not.toContain('another workspace → pilot_app action=list-workspaces')
    expect(empty).not.toContain('another machine → remote_pilot')

    // 远程资源关掉时同样明说「没有可用的远程机器」，而不是推荐把活派出去。
    const noRemote = promptWith({
      ...base,
      remoteScope: 'all',
      remoteHostIds: [],
      capabilities: ['tools', 'workspace'],
    })
    expect(noRemote).toContain('You have no usable remote machine right now')
    expect(noRemote).not.toContain('Remote desks are yours to schedule too')
  })

  it('describes a generalist desk as owning every resource, with the door for each one', () => {
    const generalist: Specialist = {
      id: 'sp-3',
      kind: 'general',
      name: '全能员工',
      primaryRoot: '',
      memberRoots: [],
      goals: [],
      stage: 'learn',
      evidence: [],
      sessionId: '',
      scope: 'all',
      remoteScope: 'all',
      parentId: '',
      capabilities: [
        'tools',
        'skills',
        'mcp',
        'schedule',
        'spawn',
        'self-improve',
        'workspace',
        'remote',
        'batch',
      ],
      autonomy: 'partner',
      updatedAt: '2026-12-02T00:00:00.000Z',
    }
    const text = promptWith(generalist)
    // 无固定归属：不得出现把它写成某个产品附属的说法
    expect(text).toContain('generalist employee with no fixed product')
    expect(text).toContain('No fixed repository')
    expect(text).not.toContain('default write target')
    // 每类资源都要给出入口，而不是只说「资源都对你开放」
    expect(text).toContain('pilot_app action=list-workspaces')
    expect(text).toContain('open-workspace')
    expect(text).toContain('remote_pilot')
    expect(text).toContain('plan_batches')
    expect(text).toContain('schedule_task')
    expect(text).toContain('remember')
  })

  it('narrows the loop when capabilities are missing and never claims approval control', () => {
    const specialist: Specialist = {
      id: 'sp-2',
      kind: 'scenario',
      name: '只读评审专员',
      primaryRoot: 'E:/code/agent/manbu-agent-workspace/pilot',
      memberRoots: [],
      goals: [],
      stage: 'idle',
      evidence: [],
      sessionId: '',
      scope: 'roots',
      remoteScope: 'all',
      parentId: '',
      capabilities: ['tools'],
      autonomy: 'assisted',
      updatedAt: '2026-12-02T00:00:00.000Z',
    }
    const text = promptWith(specialist)
    expect(text).toContain('Range is limited')
    expect(text).toContain('may not spawn subordinates')
    expect(text).toContain('may not create scheduled tasks')
    expect(text).toContain('Assisted mode')
    expect(text).not.toContain('trusted partner')
  })
})

describe('specialist dispatch', () => {
  // 专员是控制面：收到任务后要选「目标工作区里的哪条会话」并把指令投进去，
  // 而不是在自己的对话会话里开干（那样用户下一句话只能排队）。
  async function deskWithWorker(): Promise<{
    env: Awaited<ReturnType<typeof setup>>
    host: ToolHost
    workerId: string
  }> {
    const env = await setup()
    await runPlanTool(
      SPECIALIST,
      { action: 'create', name: '前端专员', primaryRoot: env.root },
      env.host,
      new AbortController().signal,
    )
    // 同一工作区里已经有一条讲的正是这件事的执行会话。
    const worker = await env.store.createSession(env.root, { title: '优惠券页面改版' })
    // 资源判据要走专员记录：只有专员会话里 host.specialist() 才非空。
    const specialist = () => env.store.specialistForSession(env.sessionId) ?? null
    const host = { ...env.host, specialist } as unknown as ToolHost
    return { env, host, workerId: worker.id }
  }

  it('puts the task into the matching worker session instead of this conversation', async () => {
    const { env, host, workerId } = await deskWithWorker()
    try {
      const result = await runPlanTool(
        SPECIALIST,
        { action: 'dispatch', text: '优惠券页面改版：把满减规则放到第一屏' },
        host,
        new AbortController().signal,
      )
      expect(result?.ok).toBe(true)
      // 只发了一条，而且发进了那条执行会话——不是专员自己的会话。
      expect(env.sent).toEqual([
        { sessionId: workerId, content: '优惠券页面改版：把满减规则放到第一屏' },
      ])
      expect(result?.output).toContain(workerId)
      // 落点缘由要在回执里看得见：标题对得上的空闲会话，而不是新开一条。
      expect(result?.output).toContain('an idle session there already about this task')
      // 台账：对话旁的看板靠它显示「谁把什么派到了哪条会话」。
      const logged = env.store.specialistDispatches()
      expect(logged[0]).toMatchObject({ sessionId: workerId, workspacePath: env.root })
    } finally {
      await env.cleanup()
    }
  })

  it('reuses an idle session in the target workspace instead of opening a new one', async () => {
    const { env, host, workerId } = await deskWithWorker()
    try {
      const before = env.store.sessions(env.root).length
      // 任务与前一条会话的标题无关，但它是这个工作区里唯一的空闲执行会话。
      const result = await runPlanTool(
        SPECIALIST,
        { action: 'dispatch', text: '把下载区换成 2.3.0\n顺便校对文案', workspacePath: env.root },
        host,
        new AbortController().signal,
      )
      expect(result?.ok).toBe(true)
      expect(env.store.sessions(env.root).length).toBe(before)
      expect(result?.output).toContain('an idle session there, reused instead of opening a new one')
      expect(result?.output).toContain('the work does not run in this conversation')
      expect(env.sent.at(-1)).toEqual({
        sessionId: workerId,
        content: '把下载区换成 2.3.0\n顺便校对文案',
      })
    } finally {
      await env.cleanup()
    }
  })

  it('refuses to dispatch without the task text, and sends nothing', async () => {
    const { env, host } = await deskWithWorker()
    try {
      await expect(
        runPlanTool(SPECIALIST, { action: 'dispatch', text: '   ' }, host, new AbortController().signal),
      ).rejects.toThrow(/text .*required/)
      expect(env.sent).toHaveLength(0)
    } finally {
      await env.cleanup()
    }
  })

  it('refuses a workspace outside the specialist range before creating anything', async () => {
    const { env, host } = await deskWithWorker()
    try {
      const outside = await mkdtemp(join(tmpdir(), 'pilot-outside-'))
      // 范围之外的目录：派单必须在建会话/发消息之前就被拒。
      // 把范围收窄成「只允许当前工作区」，再拿一个范围外目录试派单。
      await env.store.saveSpecialist({
        id: env.store.specialistForSession(env.sessionId)!.id,
        scope: 'selected',
        workspacePaths: [env.root],
      } as unknown as Parameters<typeof env.store.saveSpecialist>[0])
      await expect(
        runPlanTool(
          SPECIALIST,
          { action: 'dispatch', text: '改点东西', workspacePath: outside },
          host,
          new AbortController().signal,
        ),
      ).rejects.toThrow(/不在这个专员的范围内/)
      expect(env.sent).toHaveLength(0)
      await rm(outside, { recursive: true, force: true })
    } finally {
      await env.cleanup()
    }
  })
})
