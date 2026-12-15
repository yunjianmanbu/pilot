/**
 * 排队任务给分批链让行。
 *
 * 用户的原话是「分批子任务执行完才执行排队任务」。缺这条约束时发生过两种坏结果：
 *
 * 1. 收尾时 `batches.settle`（推进下一批）与 `promoteNext`（推进队首）并发起跑，
 *    排队任务先占住 active，`settle` 里的 `startNext` 看到会话还在跑，就把这一批
 *    写成「这一轮还在跑，结束后再开始这一批」而不再推进——整条链断在用户随手
 *    发的那条消息上。
 * 2. 即便链没断，排队任务也会夹在两批之间跑一轮，占掉上下文与预算。
 *
 * 所以这里既测判据 `batchHoldsQueue`，也测真实接线：`promoteNext` 在链没跑完时
 * 不动队列，链跑完（或停住）后队列恢复。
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

import { AgentRunner } from '../src/main/agent/runner'
import { BatchController, type BatchRunHost } from '../src/main/agent/batches'
import { batchHoldsQueue } from '../src/shared/batches'
import type { BatchItem, BatchPlan } from '../src/shared/types'
import { Store } from '../src/main/store'

const cleanups: string[] = []
let root = ''
let workspacePath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-batch-queue-'))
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

function item(patch: Partial<BatchItem> & { id: string }): BatchItem {
  return {
    index: 1,
    title: patch.id,
    content: `第 ${patch.id} 批`,
    status: 'pending',
    startedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  } as BatchItem
}

function plan(items: BatchItem[], patch: Partial<BatchPlan> = {}): BatchPlan {
  return {
    id: 'plan-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    autoAdvance: true,
    items,
    ...patch,
  }
}

describe('batchHoldsQueue：什么情况下排队任务要让行', () => {
  it('链还在跑（一批在跑、后一批待跑）时让行', () => {
    const p = plan([
      item({ id: 'b1', status: 'running', runId: 'run-1' }),
      item({ id: 'b2', index: 2 }),
    ])
    expect(batchHoldsQueue(p, { paused: false })).toBe(true)
  })

  // 这一瞬最容易误放：上一批刚完成、下一批还没被 startNext 武装起来，盘上
  // 既没有 running 也没有 startOnSettle。链已经开过（有 runId），就该继续
  // 给队列关门，否则排队任务会在两批之间抢走会话。
  it('两批之间（无 running、无武装）也要让行', () => {
    const p = plan([
      item({ id: 'b1', status: 'done', runId: 'run-1' }),
      item({ id: 'b2', index: 2 }),
    ])
    expect(batchHoldsQueue(p, { paused: false })).toBe(true)
  })

  it('批次已发出、run 还没 bind（armed）时让行', () => {
    const p = plan([
      item({ id: 'b1', status: 'done', runId: 'run-1' }),
      item({ id: 'b2', index: 2 }),
    ])
    expect(batchHoldsQueue(p, { paused: false, armed: true })).toBe(true)
  })

  it('整条链跑完就不再挡队列', () => {
    const p = plan([item({ id: 'b1', status: 'done' }), item({ id: 'b2', status: 'done' })])
    expect(batchHoldsQueue(p, { paused: false })).toBe(false)
  })

  it('某批失败后 settle 已经停住，队列不能被一个不会自跑的链挡死', () => {
    const p = plan([item({ id: 'b1', status: 'failed' }), item({ id: 'b2', index: 2 })])
    expect(batchHoldsQueue(p, { paused: false })).toBe(false)
  })

  it('用户关掉了自动推进：每批都要手点，不能拿它挡队列', () => {
    const p = plan([item({ id: 'b1', status: 'done' }), item({ id: 'b2', index: 2 })], {
      autoAdvance: false,
    })
    expect(batchHoldsQueue(p, { paused: false })).toBe(false)
  })

  it('从没起飞、startNow=false 的计划在等用户手点，不算链在跑', () => {
    const p = plan([item({ id: 'b1' }), item({ id: 'b2', index: 2 })])
    expect(batchHoldsQueue(p, { paused: false })).toBe(false)
  })

  it('建计划那一轮刚结束就要起飞（startOnSettle）的算链在跑', () => {
    const p = plan([item({ id: 'b1' }), item({ id: 'b2', index: 2 })], { startOnSettle: true })
    expect(batchHoldsQueue(p, { paused: false })).toBe(true)
  })

  it('用户按了暂停：谁都不该自跑，队列按暂停处理而不是让行', () => {
    const p = plan([item({ id: 'b1', status: 'done' }), item({ id: 'b2', index: 2 })])
    expect(batchHoldsQueue(p, { paused: true })).toBe(false)
  })

  it('没有计划时不影响队列', () => {
    expect(batchHoldsQueue(null, { paused: false })).toBe(false)
    expect(batchHoldsQueue(plan([]), { paused: false })).toBe(false)
  })
})

// —— 接线：promoteNext 真的按上面的判据动作 ——

interface Harness {
  store: Store
  runner: AgentRunner
  sessionId: string
  /** 被要求开跑的次数：出队并起 run 才会 +1 */
  started: number
}

async function open(): Promise<Harness> {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  // 没有 key 时 promoteNext 在闸门之后就会早退，测不出「让行」。给一个明文 key
  // （safeStorage 在测试里不可用），再把 execute 换掉，避免真去调模型。
  store.setApiKey('test-key-not-used')
  await store.setQueue(session.id, [
    { id: 'q1', content: '排队里的活：整份报告收尾', createdAt: new Date().toISOString() },
  ])
  const runner = new AgentRunner(store, () => undefined)
  const harness: Harness = { store, runner, sessionId: session.id, started: 0 }
  // execute 是真正发 run 的入口；这里只记账，测试不碰网络。
  vi.spyOn(runner as unknown as { execute: () => Promise<void> }, 'execute').mockImplementation(
    async () => {
      harness.started += 1
    },
  )
  // 这一组只测 promoteNext 与计划的相互作用，批次驱动器本身的行为在 batches.test.ts。
  const host: BatchRunHost = {
    isRunning: () => false,
    sendMessage: async () => ({ queued: true }),
    continueRun: async () => ({ queued: true }),
  }
  runner.useBatches(new BatchController(store, host, () => undefined))
  return harness
}

async function setPlan(h: Harness, items: BatchItem[], patch: Partial<BatchPlan> = {}): Promise<void> {
  // 走 store 的公开写入口，保证盘上的形状与真实一致。
  const saved = await h.store.setBatches(h.sessionId, {
    autoAdvance: patch.autoAdvance ?? true,
    ...(patch.startOnSettle === undefined ? {} : { startOnSettle: patch.startOnSettle }),
    items: items.map((entry) => ({ title: entry.title, content: entry.content })),
  })
  if (!saved) throw new Error('plan not saved')
  for (const [index, entry] of items.entries()) {
    if (entry.status === 'pending' && !entry.runId) continue
    const target = saved.items[index]
    if (!target) throw new Error('batch missing after save')
    await h.store.updateBatch(h.sessionId, target.id, {
      status: entry.status,
      runId: entry.runId,
    })
  }
}

async function promote(h: Harness): Promise<void> {
  await (h.runner as unknown as { promoteNext: (id: string) => Promise<void> }).promoteNext(
    h.sessionId,
  )
}

describe('promoteNext 与分批链', () => {
  it('链还剩一批时不动队列', async () => {
    const h = await open()
    await setPlan(h, [
      item({ id: 'b1', status: 'done', runId: 'run-1' }),
      item({ id: 'b2', index: 2 }),
    ])

    await promote(h)

    expect(h.store.session(h.sessionId)?.queue.map((entry) => entry.id)).toEqual(['q1'])
    expect(h.started).toBe(0)
  })

  it('最后一批跑完后队列恢复', async () => {
    const h = await open()
    await setPlan(h, [
      item({ id: 'b1', status: 'done', runId: 'run-1' }),
      item({ id: 'b2', index: 2, status: 'done', runId: 'run-2' }),
    ])

    await promote(h)

    expect(h.store.session(h.sessionId)?.queue).toEqual([])
    expect(h.started).toBe(1)
  })

  it('某批失败、链停住时队列恢复，不会被卡死', async () => {
    const h = await open()
    await setPlan(h, [
      item({ id: 'b1', status: 'failed', runId: 'run-1' }),
      item({ id: 'b2', index: 2 }),
    ])

    await promote(h)

    expect(h.store.session(h.sessionId)?.queue).toEqual([])
    expect(h.started).toBe(1)
  })

  it('没有计划时排队任务照旧立刻开始', async () => {
    const h = await open()

    await promote(h)

    expect(h.store.session(h.sessionId)?.queue).toEqual([])
    expect(h.started).toBe(1)
  })
})
