// 专员任务板（对话右侧那块「这个专员派出去的单现在跑到哪」）。
//
// 这里测两件事：
// 1. 派单记录本身：落盘、重启回显、按专员隔离、超量截断、删专员时连带清掉；
// 2. 状态推演：本地状态（在跑 / 暂停 / 完成 / 失败 / 未开始 / 会话已删 / 远程）
//    与远程派单结算后的四种终态（已停止 / 会话丢失 / 超时）各自映射对，
//    且「在跑」优先于上一轮的结果——这是看板上唯一会说错话的地方。
//
// 落盘口径沿用 persist-roundtrip：先写，再读磁盘字节断言，最后 new Store().load()
// 重读断言，避免「只改内存也算过」。

import { readFileSync } from 'node:fs'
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
import type { SpecialistDispatch, SpecialistDispatchState } from '../src/shared/types'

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

  it('远程派单还没结算时只看「派出去了」，不去猜对方的状态', () => {
    const view = resolveDispatchView(
      { ...base, hostId: 'host-1', workspacePath: '' },
      probe({ running: true, lastRunStatus: 'completed' }),
    )
    expect(view.state).toBe('remote')
    expect(view.sessionTitle).toBe('')
  })

  it('远程派单按结算结论落终态：completed→done，其余各自同名', () => {
    const remote = { ...base, hostId: 'host-1', workspacePath: '' }
    const pairs: Array<[NonNullable<SpecialistDispatch['remoteOutcome']>, SpecialistDispatchState]> = [
      ['completed', 'done'],
      ['failed', 'failed'],
      ['stopped', 'stopped'],
      ['lost', 'lost'],
      ['timeout', 'timeout'],
    ]
    for (const [remoteOutcome, expected] of pairs) {
      const view = resolveDispatchView(
        { ...remote, remoteOutcome, remoteSettledAt: '2026-12-16T10:20:00.000Z' },
        probe({}),
      )
      expect(view.state).toBe(expected)
      expect(view.sessionTitle).toBe('')
      expect(view.remoteOutcome).toBe(remoteOutcome)
    }
  })

  it('已回报或已取消（reportedAt 落了）不改状态：状态仍然按落点会话现算', () => {
    const view = resolveDispatchView(
      { ...base, reportedAt: '2026-12-11T04:00:00.000Z' },
      probe({ lastRunStatus: 'completed' }),
    )
    expect(view.state).toBe('done')
    expect(view.reportedAt).toBe('2026-12-11T04:00:00.000Z')
  })
})

describe('看板行内操作（源码守卫）', () => {
  const BOARD = readFileSync(
    join(__dirname, '../src/renderer/src/components/SpecialistBoard.tsx'),
    'utf8',
  )
  const EN = readFileSync(join(__dirname, '../src/renderer/src/locale-en.ts'), 'utf8')

  it('取消 / 重派 / 删除 / 清理四个入口都在行内，调的是本批新增的桥接方法', () => {
    for (const call of [
      'cancelSpecialistDispatch(row.id, specialistId)',
      'redispatchSpecialistDispatch(row.id, specialistId)',
      'removeSpecialistDispatch(row.id, specialistId)',
      'cleanupSpecialistDispatches(specialistId)',
    ]) {
      expect(BOARD).toContain(call)
    }
  })

  it('只有运行中给取消，只有会话已删的 missing 行给清理，远程单不提供取消与重派', () => {
    expect(BOARD).toContain("row.state === 'running' && !row.hostId")
    expect(BOARD).toContain("row.state === 'missing'")
    expect(BOARD).toContain('{!row.hostId')
  })

  it('图标按钮都带 title 与 aria-label，且中文文案有英文翻译', () => {
    expect(BOARD).toContain('title={label}')
    expect(BOARD).toContain('aria-label={label}')
    for (const label of ['取消派单', '重派', '删除派单记录', '清理遗留派单']) {
      expect(BOARD).toContain(`t('${label}')`)
      expect(EN).toContain(`"${label}":`)
    }
  })

  it('每行挂上 hover / focus-within 锚点类，否则右上行内操作永远显不出来', () => {
    expect(BOARD).toContain('className="specialist-board-row"')
    const CSS = readFileSync(
      join(__dirname, '../src/renderer/src/styles/15-specialists.css'),
      'utf8',
    )
    expect(CSS).toContain('.specialist-board-row:hover .specialist-board-actions')
    expect(CSS).toContain('.specialist-board-row:focus-within .specialist-board-actions')
    expect(CSS).toContain('.specialist-board-actions .icon-button:disabled')
  })

  it('行内操作处理中整组禁用并标 aria-busy，重复点击不会重复派单', () => {
    expect(BOARD).toContain('disabled={busyKey !== null}')
    expect(BOARD).toContain('aria-busy={busyKey === label}')
    // 防连点靠同步 ref，不靠渲染前的 state：两下点在同一帧内只准跑一次。
    expect(BOARD).toContain('if (busyRef.current) return')
    expect(BOARD).toContain('busyRef.current = true')
  })

  it('首次读回之前显示「读取中…」而不是空态，且该文案有英文翻译', () => {
    expect(BOARD).toContain("t('读取中…')")
    expect(BOARD).toContain('aria-busy="true"')
    expect(EN).toContain('"读取中…":')
    expect(BOARD.indexOf("t('读取中…')")).toBeLessThan(
      BOARD.indexOf("t('还没有派出去的任务')"),
    )
  })
})
