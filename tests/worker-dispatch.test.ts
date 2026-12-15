// 派单落点：专员收到任务后，要自己选定「目标工作区里的某条执行会话」再把指令投进去。
//
// 这里测三层：
// 1. 打分与选择是纯函数，直接喂候选列表（标题打分、复用会话、选工作区）；
// 2. dispatchWorkerTask 的编排：自动选工作区 → 复用或新建会话 → 只发一条消息；
// 3. 拒绝路径：选不出工作区、会话不在目标工作区、目标是专员自己的工作台，
//    都必须在「发消息」之前抛错，不能先发一半再报错。

import { describe, expect, it } from 'vitest'
import {
  MIN_REUSE_SCORE,
  WORKER_CONTENT_LIMIT,
  WORKER_TITLE_LIMIT,
  dispatchTitleScore,
  dispatchWorkerTask,
  dispatchWorkspaceScore,
  pickDispatchSession,
  pickDispatchWorkspace,
  pickReusableSession,
  sameDispatchPath,
  workerSessionTitle,
  workerTaskContent,
  type DispatchWorkspaceCandidate,
  type DispatchWorkerDeps,
} from '../src/main/agent/worker-dispatch'

function workspace(
  path: string,
  name: string,
  sessions: DispatchWorkspaceCandidate['sessions'] = [],
  preferred = false,
): DispatchWorkspaceCandidate {
  return { path, name, sessions, ...(preferred ? { preferred: true } : {}) }
}

/** 一套记录调用的假依赖：默认只有 createSession 会动状态。 */
function deps(
  workspaces: DispatchWorkspaceCandidate[],
  options: {
    sessions?: Record<string, DispatchWorkspaceCandidate['sessions']>
    existing?: Record<string, { id: string; title: string; workspacePath: string; running: boolean }>
    specialist?: string[]
  } = {},
) {
  const sent: Array<{ sessionId: string; content: string }> = []
  const created: Array<{ workspacePath: string; title: string }> = []
  const ensured: string[] = []
  const known = options.existing ?? {}
  let next = 1
  const fake: DispatchWorkerDeps = {
    ensureWorkspace: async (rawPath) => {
      ensured.push(rawPath)
      const found = workspaces.find((item) => sameDispatchPath(item.path, rawPath))
      return { path: found?.path ?? rawPath, name: found?.name ?? 'external' }
    },
    workspaces: () => workspaces,
    sessions: (workspacePath) =>
      options.sessions?.[workspacePath] ??
      workspaces.find((item) => sameDispatchPath(item.path, workspacePath))?.sessions ??
      [],
    session: (id) => known[id] ?? null,
    createSession: async (workspacePath, title) => {
      created.push({ workspacePath, title })
      const id = `created-${next++}`
      known[id] = { id, title, workspacePath, running: false }
      return { id, title }
    },
    send: async (sessionId, content) => {
      sent.push({ sessionId, content })
    },
    isSpecialistSession: (sessionId) => (options.specialist ?? []).includes(sessionId),
  }
  return { fake, sent, created, ensured }
}

describe('dispatchTitleScore', () => {
  it('中文按两字滑窗命中：标题的词出现在任务里就算命中', () => {
    expect(dispatchTitleScore('修复登录页样式错位', '修复登录页样式')).toBeGreaterThanOrEqual(
      MIN_REUSE_SCORE,
    )
  })

  it('英文/数字取整词', () => {
    expect(dispatchTitleScore('please fix the login page css', 'fix login page css')).toBe(4)
  })

  it('说的是两件事就是 0 分', () => {
    expect(dispatchTitleScore('把官网下载区更新到 2.3.0', '修复登录页样式')).toBe(0)
  })
})

describe('pickReusableSession', () => {
  it('标题对得上就复用那条会话', () => {
    const picked = pickReusableSession('修复登录页样式错位', [
      { id: 'a', title: '修复登录页样式' },
      { id: 'b', title: '部署官网' },
    ])
    expect(picked?.id).toBe('a')
  })

  it('命中比例太低不复用：宁可新建，也不塞进不相干的会话', () => {
    const picked = pickReusableSession('修复登录页', [
      { id: 'a', title: '修复登录页样式并统一导出按钮的间距与配色' },
    ])
    expect(picked).toBeNull()
  })

  it('分数相同时取更新的那条', () => {
    const picked = pickReusableSession('修复登录页样式', [
      { id: 'old', title: '修复登录页样式', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'new', title: '修复登录页样式', updatedAt: '2026-06-01T00:00:00.000Z' },
    ])
    expect(picked?.id).toBe('new')
  })
})

describe('dispatchWorkspaceScore / pickDispatchWorkspace', () => {
  it('工作区里有同一件事的会话时，那个工作区得分最高并给出可复用会话', () => {
    const marketing = workspace('E:\\repo\\marketing', '营销后台', [
      { id: 'm1', title: '优惠券页面改版' },
    ])
    const site = workspace('E:\\repo\\site', '官网', [{ id: 's1', title: '下载区改版' }])
    const choice = pickDispatchWorkspace('优惠券页面改版：把满减规则放到第一屏', [
      marketing,
      site,
    ])
    expect(choice?.workspace.path).toBe(marketing.path)
    expect(choice?.session?.id).toBe('m1')
    expect(choice?.why).toBe('session')
  })

  it('任务里提到工作区名时按名字命中（中文两字滑窗也要能命中整名）', () => {
    const marketing = workspace('E:\\repo\\marketing', '营销后台')
    const site = workspace('E:\\repo\\site', '官网')
    expect(dispatchWorkspaceScore('营销后台的订单导出有问题', marketing)).toBeGreaterThan(0)
    const choice = pickDispatchWorkspace('营销后台的订单导出有问题', [site, marketing])
    expect(choice?.workspace.path).toBe(marketing.path)
    expect(choice?.session).toBeNull()
    expect(choice?.why).toBe('path')
  })

  it('都对不上时落到专员自己的工位', () => {
    const desk = workspace('E:\\desk\\spec-1', 'spec-1', [], true)
    const other = workspace('E:\\repo\\site', '官网')
    const choice = pickDispatchWorkspace('把这件事做完', [other, desk])
    expect(choice?.workspace.path).toBe(desk.path)
    expect(choice?.why).toBe('preferred')
  })

  it('只有一个工作区可用时不必猜', () => {
    const only = workspace('E:\\repo\\site', '官网')
    expect(pickDispatchWorkspace('把这件事做完', [only])?.why).toBe('only')
  })

  it('多个工作区都对不上又不给工位时返回 null，而不是替用户猜', () => {
    expect(
      pickDispatchWorkspace('把这件事做完', [
        workspace('E:\\repo\\a', '甲项目'),
        workspace('E:\\repo\\b', '乙项目'),
      ]),
    ).toBeNull()
  })
})

describe('标题与正文', () => {
  it('标题取任务首行并截断', () => {
    const long = `${'改'.repeat(WORKER_TITLE_LIMIT)}后面的内容`
    expect(workerSessionTitle(`第一行\n第二行`)).toBe('第一行')
    expect(workerSessionTitle(long).length).toBe(WORKER_TITLE_LIMIT)
    expect(workerSessionTitle('   ')).toBe('派单任务')
  })

  it('正文超长截断而不是整条失败', () => {
    expect(workerTaskContent('x'.repeat(WORKER_CONTENT_LIMIT + 100)).length).toBe(
      WORKER_CONTENT_LIMIT,
    )
  })
})

describe('pickDispatchSession：空闲优先', () => {
  it('空闲且标题对得上：优先复用那一条', () => {
    const picked = pickDispatchSession('修复登录页样式错位', [
      { id: 'mismatch', title: '部署官网', updatedAt: '2026-12-01T00:00:00.000Z' },
      { id: 'match', title: '修复登录页样式', updatedAt: '2026-01-01T00:00:00.000Z' },
    ])
    expect(picked?.session.id).toBe('match')
    expect(picked?.reason).toBe('title')
    expect(picked?.queued).toBe(false)
  })

  it('有会话但标题都对不上：复用最近更新的空闲会话，不新开', () => {
    const picked = pickDispatchSession('把下载区换成 2.3.0', [
      { id: 'old', title: '定价页', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'new', title: '活动页', updatedAt: '2026-06-01T00:00:00.000Z' },
    ])
    expect(picked?.session.id).toBe('new')
    expect(picked?.reason).toBe('idle')
    expect(picked?.queued).toBe(false)
  })

  it('空闲的不匹配也比繁忙的匹配优先：先找能马上跑的', () => {
    const picked = pickDispatchSession('修复登录页样式', [
      { id: 'busy-match', title: '修复登录页样式', running: true },
      { id: 'idle-other', title: '部署官网' },
    ])
    expect(picked?.session.id).toBe('idle-other')
    expect(picked?.reason).toBe('idle')
  })

  it('全都在跑：排到最合适的那条后面，并说清是排队', () => {
    const picked = pickDispatchSession('修复登录页样式', [
      { id: 'other', title: '部署官网', running: true },
      { id: 'match', title: '修复登录页样式', running: true },
    ])
    expect(picked?.session.id).toBe('match')
    expect(picked?.reason).toBe('busy')
    expect(picked?.queued).toBe(true)
  })

  it('一条会话都没有：返回 null，交给调用方新建', () => {
    expect(pickDispatchSession('随便一件事', [])).toBeNull()
  })
})

describe('dispatchWorkerTask', () => {
  const marketing = workspace('E:\\repo\\marketing', '营销后台', [
    { id: 'm1', title: '优惠券页面改版' },
  ])
  const site = workspace('E:\\repo\\site', '官网', [{ id: 's1', title: '下载区改版' }])

  it('不给工作区时按任务选工作区，并复用该工作区里对得上的会话', async () => {
    const { fake, sent, created } = deps([marketing, site])
    const result = await dispatchWorkerTask(
      { text: '优惠券页面改版：满减规则放到第一屏' },
      fake,
    )
    expect(result.workspacePath).toBe(marketing.path)
    expect(result.sessionId).toBe('m1')
    expect(result.created).toBe(false)
    expect(result.chosenBy).toBe('session')
    expect(created).toHaveLength(0)
    expect(sent).toEqual([{ sessionId: 'm1', content: '优惠券页面改版：满减规则放到第一屏' }])
  })

  it('工作区里有空闲会话但标题对不上时也复用，不再新开一条', async () => {
    const { fake, sent, created } = deps([site])
    const result = await dispatchWorkerTask({ text: '把下载区换成 2.3.0\n顺便校对文案' }, fake)
    expect(result.workspacePath).toBe(site.path)
    expect(result.created).toBe(false)
    expect(result.reuse).toBe('idle')
    expect(result.sessionId).toBe('s1')
    expect(created).toHaveLength(0)
    expect(sent).toEqual([{ sessionId: 's1', content: '把下载区换成 2.3.0\n顺便校对文案' }])
  })

  it('工作区里一条会话都没有时才新建，标题取任务首行', async () => {
    const empty = workspace('E:\\repo\\site', '官网')
    const { fake, sent, created } = deps([empty])
    const result = await dispatchWorkerTask({ text: '把下载区换成 2.3.0\n顺便校对文案' }, fake)
    expect(result.workspacePath).toBe(empty.path)
    expect(result.created).toBe(true)
    expect(result.sessionTitle).toBe('把下载区换成 2.3.0')
    expect(created).toEqual([{ workspacePath: empty.path, title: '把下载区换成 2.3.0' }])
    expect(sent).toHaveLength(1)
  })

  it('会话都在跑时排队：不新建，running=true 让回执说清在等', async () => {
    const busy = workspace('E:\\repo\\site', '官网', [
      { id: 's1', title: '下载区改版', running: true },
    ])
    const { fake, sent, created } = deps([busy])
    const result = await dispatchWorkerTask({ text: '把下载区换成 2.3.0' }, fake)
    expect(result.created).toBe(false)
    expect(result.reuse).toBe('busy')
    expect(result.running).toBe(true)
    expect(created).toHaveLength(0)
    expect(sent.map((item) => item.sessionId)).toEqual(['s1'])
  })

  it('显式给工作区时只在那一个工作区里落，不再猜', async () => {
    const { fake, sent } = deps([marketing, site])
    const result = await dispatchWorkerTask(
      { text: '随便一件和名字无关的事', workspacePath: site.path },
      fake,
    )
    expect(result.workspacePath).toBe(site.path)
    expect(result.chosenBy).toBe('explicit')
    expect(sent).toHaveLength(1)
  })

  it('选不出工作区时抛错，并且一条消息都不发', async () => {
    const { fake, sent, created } = deps([
      workspace('E:\\repo\\a', '甲项目'),
      workspace('E:\\repo\\b', '乙项目'),
    ])
    await expect(dispatchWorkerTask({ text: '把这件事做完' }, fake)).rejects.toThrow(
      /没有工作区与这条任务对得上/,
    )
    expect(sent).toHaveLength(0)
    expect(created).toHaveLength(0)
  })

  it('点名的会话不在目标工作区时拒绝，且不发消息', async () => {
    const existing = {
      s1: { id: 's1', title: '下载区改版', workspacePath: site.path, running: false },
    }
    const { fake, sent } = deps([marketing, site], { existing })
    await expect(
      dispatchWorkerTask(
        { text: '顺手改一下', workspacePath: marketing.path, sessionId: 's1' },
        fake,
      ),
    ).rejects.toThrow(/不在目标工作区/)
    expect(sent).toHaveLength(0)
  })

  it('点名的会话是专员自己的工作台时拒绝：不能塞回控制面自己执行', async () => {
    const existing = {
      m1: { id: 'm1', title: '优惠券页面改版', workspacePath: marketing.path, running: false },
    }
    const { fake, sent } = deps([marketing], { existing, specialist: ['m1'] })
    await expect(
      dispatchWorkerTask(
        { text: '顺手改一下', workspacePath: marketing.path, sessionId: 'm1' },
        fake,
      ),
    ).rejects.toThrow(/控制面/)
    expect(sent).toHaveLength(0)
  })

  it('自动选路时也跳过专员会话，落到执行会话上', async () => {
    const existing = {
      m1: { id: 'm1', title: '优惠券页面改版', workspacePath: marketing.path, running: false },
    }
    const { fake, sent, created } = deps([marketing], { existing, specialist: ['m1'] })
    const result = await dispatchWorkerTask({ text: '优惠券页面改版：满减规则放到第一屏' }, fake)
    expect(result.created).toBe(true)
    expect(created).toHaveLength(1)
    expect(sent.map((item) => item.sessionId)).not.toContain('m1')
  })

  it('空内容直接拒绝', async () => {
    const { fake, sent } = deps([marketing])
    await expect(dispatchWorkerTask({ text: '   ' }, fake)).rejects.toThrow(/不能为空/)
    expect(sent).toHaveLength(0)
  })
})

describe('sameDispatchPath', () => {
  it('Windows 下大小写与分隔符不同也视为同一路径', () => {
    expect(sameDispatchPath('E:\\Repo\\App', 'e:/repo/app')).toBe(
      process.platform === 'win32',
    )
  })
})
