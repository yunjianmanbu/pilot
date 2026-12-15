// 专员任务板（对话右侧那块「这个专员派出去的单现在跑到哪」）。
//
// 这里测两件事：
// 1. 派单记录本身：落盘、重启回显、按专员隔离、超量截断、删专员时连带清掉；
// 2. 状态推演：六种状态（在跑 / 暂停 / 完成 / 失败 / 未开始 / 会话已删 / 远程）
//    各自映射对，且「在跑」优先于上一轮的结果——这是看板上唯一会说错话的地方。
//
// 落盘口径沿用 persist-roundtrip：先写，再读磁盘字节断言，最后 new Store().load()
// 重读断言，避免「只改内存也算过」。

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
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
import { resolveDispatchView, type DispatchProbe } from '../src/main/ipc/specialists'
import { CORE_FILE } from '../src/main/session-store'
import type { SpecialistDispatch } from '../src/shared/types'

const cleanups: string[] = []
let root = ''
let workspacePath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-dispatch-board-'))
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
  sessionId: string
}

async function open(): Promise<Harness> {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  const specialist = await store.saveSpecialist({ name: '调度专员', primaryRoot: workspace.path })
  await store.bindSpecialist(specialist.id, session.id)
  return { store, specialistId: specialist.id, sessionId: session.id }
}

function dispatchInput(specialistId: string, sessionId: string, content = '把首页改成两栏') {
  return {
    specialistId,
    sessionId,
    workspacePath,
    targetName: '工作台',
    content,
    source: 'workbench' as const,
  }
}

describe('派单记录落盘', () => {
  it('写一条派单：进内存、进磁盘字节，新 Store 冷启动后仍读得到', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch(dispatchInput(h.specialistId, h.sessionId))
    await h.store.flush()

    const onDisk = await readFile(join(userDataDir, CORE_FILE), 'utf8')
    expect(onDisk).toContain('specialistDispatches')
    expect(onDisk).toContain('把首页改成两栏')

    const reloaded = new Store()
    await reloaded.load()
    const rows = reloaded.specialistDispatches(h.specialistId)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.content).toBe('把首页改成两栏')
    expect(rows[0]?.source).toBe('workbench')
    // id 与时间由 store 补，不靠调用方传，否则两条派单可能共用一个 id。
    expect(rows[0]?.id).toMatch(/\S/)
    expect(Number.isNaN(Date.parse(rows[0]?.createdAt ?? ''))).toBe(false)
  })

  it('按专员隔离：查别人的派单不会串到这一条', async () => {
    const h = await open()
    const other = await h.store.saveSpecialist({ name: '另一个专员', primaryRoot: workspacePath })
    await h.store.recordSpecialistDispatch(dispatchInput(h.specialistId, h.sessionId))
    expect(h.store.specialistDispatches(other.id)).toHaveLength(0)
    expect(h.store.specialistDispatches()).toHaveLength(1)
  })

  it('超量截断：只留最近 200 条，最新的排在最前', async () => {
    const h = await open()
    for (let index = 0; index < 205; index += 1) {
      await h.store.recordSpecialistDispatch(
        dispatchInput(h.specialistId, h.sessionId, `第 ${index} 单`),
      )
    }
    const rows = h.store.specialistDispatches(h.specialistId)
    expect(rows).toHaveLength(200)
    expect(rows[0]?.content).toBe('第 204 单')
  })

  it('正文超长截断到 4000 字：看板只显示前两行，但记录本身不该无限长', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch(
      dispatchInput(h.specialistId, h.sessionId, 'x'.repeat(9_000)),
    )
    const rows = h.store.specialistDispatches(h.specialistId)
    expect(rows[0]?.content.length).toBe(4_000)
  })

  it('删专员时连带清掉他的派单，别留一批点不开的孤儿', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch(dispatchInput(h.specialistId, h.sessionId))
    await h.store.removeSpecialist(h.specialistId)
    await h.store.flush()

    const reloaded = new Store()
    await reloaded.load()
    expect(reloaded.specialistDispatches()).toHaveLength(0)
  })

  it('清空单个专员的派单不影响别人', async () => {
    const h = await open()
    const other = await h.store.saveSpecialist({ name: '另一个专员', primaryRoot: workspacePath })
    await h.store.recordSpecialistDispatch(dispatchInput(h.specialistId, h.sessionId))
    await h.store.recordSpecialistDispatch(dispatchInput(other.id, h.sessionId))
    await h.store.clearSpecialistDispatches(h.specialistId)

    expect(h.store.specialistDispatches(h.specialistId)).toHaveLength(0)
    expect(h.store.specialistDispatches(other.id)).toHaveLength(1)
  })
})

describe('看板状态推演', () => {
  const base: SpecialistDispatch = {
    id: 'dispatch-1',
    specialistId: 'spec-1',
    sessionId: 'session-1',
    workspacePath: 'E:/work/a',
    hostId: '',
    targetName: '工作台',
    content: '跑一遍全量测试',
    source: 'workbench',
    createdAt: '2026-12-11T03:00:00.000Z',
  }

  function probe(options: {
    running?: boolean
    paused?: boolean
    lastRunStatus?: 'completed' | 'failed' | 'running'
    missing?: boolean
  }): DispatchProbe {
    return {
      isRunning: () => options.running === true,
      session: () =>
        options.missing
          ? null
          : {
              id: 'session-1',
              title: '把首页改成两栏',
              paused: options.paused === true,
              ...(options.lastRunStatus ? { lastRunStatus: options.lastRunStatus } : {}),
            },
    }
  }

  it('正在跑就是 running，即使上一轮是失败的', () => {
    const view = resolveDispatchView(base, probe({ running: true, lastRunStatus: 'failed' }))
    expect(view.state).toBe('running')
    expect(view.sessionTitle).toBe('把首页改成两栏')
  })

  it('停着等用户是 paused，不当成已完成', () => {
    expect(resolveDispatchView(base, probe({ paused: true, lastRunStatus: 'completed' })).state).toBe(
      'paused',
    )
  })

  it('上一轮完成 / 失败分别映射成 done / failed', () => {
    expect(resolveDispatchView(base, probe({ lastRunStatus: 'completed' })).state).toBe('done')
    expect(resolveDispatchView(base, probe({ lastRunStatus: 'failed' })).state).toBe('failed')
  })

  it('派出去了但还没开跑是 idle', () => {
    expect(resolveDispatchView(base, probe({})).state).toBe('idle')
  })

  it('落点会话已删是 missing，标题留空', () => {
    const view = resolveDispatchView(base, probe({ missing: true }))
    expect(view.state).toBe('missing')
    expect(view.sessionTitle).toBe('')
  })

  it('排队中的派单是 queued，不能报成「会话已删除」', () => {
    // 排队项故意没有落点会话（槽位不足时不去选工作区、不建会话），
    // 按 sessionId 去找必然找不到；漏了这一分支就会让用户以为任务丢了。
    const view = resolveDispatchView(
      { ...base, sessionId: '', workspacePath: '', targetName: '排队等待空闲槽位', pending: true },
      probe({ missing: true }),
    )
    expect(view.state).toBe('queued')
    expect(view.sessionTitle).toBe('')
  })

  it('远程派单只看「派出去了」，不去猜对方的状态', () => {
    const view = resolveDispatchView({ ...base, hostId: 'host-1', workspacePath: '' }, probe({
      running: true,
      lastRunStatus: 'completed',
    }))
    expect(view.state).toBe('remote')
    expect(view.sessionTitle).toBe('')
  })
})
