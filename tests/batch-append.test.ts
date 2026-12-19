/**
 * 分批计划「只追加」模式。
 *
 * 背景：`plan_batches` 是全量替换，而一次调用的参数受输出上限约束。jiangnanjinzu
 * 会话 3d9ce94c 的计划写到 7-8 批就在 JSON 中间被截断，模型按旧提示「每次只交
 * 2-3 批」重发——但全量替换语义下重发会抹掉上一次，于是它反复重试直到步数耗尽。
 * append 让「分几次交」真的成立：已有批次的 id、序号、状态、runId 全部保留。
 *
 * 落盘口径沿用 persist-roundtrip：写完读磁盘，再 new Store().load() 重读。
 */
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

import { BatchController, type BatchRunHost } from '../src/main/agent/batches'
import { appendBatchPlan, batchOverwriteRejection } from '../src/shared/batches'
import { Store } from '../src/main/store'
import type { BatchPlan } from '../src/shared/types'

const cleanups: string[] = []
let root = ''
let workspacePath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-batch-append-'))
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

function fakeHost(): BatchRunHost & { sent: string[] } {
  const host = {
    sent: [] as string[],
    isRunning: () => false,
    sendMessage: async (_sessionId: string, content: string) => {
      host.sent.push(content)
      return { queued: false }
    },
    continueRun: async () => ({ queued: false }),
  }
  return host
}

async function open() {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  const host = fakeHost()
  const controller = new BatchController(store, host, () => undefined)
  return { store, sessionId: session.id, host, controller }
}

const plan: BatchPlan = {
  id: 'plan-1',
  createdAt: '2026-12-09T12:00:00.000Z',
  autoAdvance: true,
  items: [
    { id: 'b1', index: 1, title: '第 1 批', content: '做第一件事', status: 'done', runId: 'run-1' },
    { id: 'b2', index: 2, title: '第 2 批', content: '做第二件事', status: 'running', runId: 'run-2' },
  ],
}

describe('appendBatchPlan', () => {
  it('把新批次接在末尾，已有批次的 id / 状态 / runId 与序号都不动', () => {
    const next = appendBatchPlan(
      plan,
      { items: [{ title: '第 3 批', content: '做第三件事' }] },
      ['b3'],
      'plan-2',
      '2026-12-09T13:00:00.000Z',
    )!

    expect(next.items).toHaveLength(3)
    expect(next.items[0]).toMatchObject({ id: 'b1', index: 1, status: 'done', runId: 'run-1' })
    expect(next.items[1]).toMatchObject({ id: 'b2', index: 2, status: 'running', runId: 'run-2' })
    expect(next.items[2]).toMatchObject({ id: 'b3', index: 3, status: 'pending', content: '做第三件事' })
    // 计划身份与创建时间沿用旧的：追加不是新计划
    expect(next.id).toBe('plan-1')
    expect(next.createdAt).toBe(plan.createdAt)
  })

  it('已有批次在跑时不重新置 startOnSettle，避免整条链提前起飞', () => {
    const next = appendBatchPlan(plan, { items: [{ content: '补充' }], startOnSettle: true }, ['b3'], 'p', 'at')!
    expect(next.startOnSettle).toBeUndefined()
  })

  it('追加时传 startOnSettle=false 不清掉已设好的待起飞标记（D-客户端优化-2 现场）', () => {
    const waiting: BatchPlan = {
      id: 'plan-w',
      createdAt: '2026-12-15T22:54:22.000Z',
      autoAdvance: true,
      startOnSettle: true,
      items: [
        { id: 'b1', index: 1, title: '第 1 批', content: '做第一件事', status: 'pending' },
        { id: 'b2', index: 2, title: '第 2 批', content: '做第二件事', status: 'pending' },
      ],
    }
    const next = appendBatchPlan(
      waiting,
      { items: [{ content: '做第三件事' }, { content: '做第四件事' }], startOnSettle: false },
      ['b3', 'b4'],
      'p',
      'at',
    )!
    expect(next.items).toHaveLength(4)
    expect(next.startOnSettle).toBe(true)
  })

  it('追加未传 startOnSettle 时保留旧标记', () => {
    const waiting: BatchPlan = {
      id: 'plan-w',
      createdAt: '2026-12-15T22:54:22.000Z',
      autoAdvance: true,
      startOnSettle: true,
      items: [{ id: 'b1', index: 1, title: '第 1 批', content: '做第一件事', status: 'pending' }],
    }
    const kept = appendBatchPlan(waiting, { items: [{ content: '补充' }] }, ['b2'], 'p', 'at')!
    expect(kept.startOnSettle).toBe(true)
    const plain = appendBatchPlan(
      { ...waiting, startOnSettle: undefined },
      { items: [{ content: '补充' }] },
      ['b2'],
      'p',
      'at',
    )!
    expect(plain.startOnSettle).toBeUndefined()
  })

  it('没有旧计划时等同于新建', () => {
    const next = appendBatchPlan(
      null,
      { items: [{ title: 'A', content: '甲' }], startOnSettle: true },
      ['x1'],
      'plan-new',
      '2026-12-09T13:00:00.000Z',
    )!
    expect(next.id).toBe('plan-new')
    expect(next.items).toHaveLength(1)
    expect(next.startOnSettle).toBe(true)
  })

  it('空 items 不改动计划', () => {
    expect(appendBatchPlan(plan, { items: [] }, [], 'p', 'at')).toBeNull()
  })

  it('追加不会被「已有进度」的整份重写守卫拦下', () => {
    // 同一份输入如果不带 append，会被拒绝；这正是被拦死的那条路径。
    const rejection = batchOverwriteRejection(plan, [{ title: '第 3 批', content: '做第三件事' }])
    expect(rejection).toContain('append=true')
  })
})

describe('append 走控制器与落盘', () => {
  it('已有 2 批完成记录后追加 2 批：总数变 4，旧进度与 id 全保留，重启后仍在', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, {
      items: [
        { title: '第 1 批', content: '做第一件事' },
        { title: '第 2 批', content: '做第二件事' },
      ],
    })
    const created = h.store.batches(h.sessionId)!
    const originalIds = created.items.map((item) => item.id)
    expect(created.items).toHaveLength(2)

    // 直接把第 1 批标成完成，制造「已有记录」
    await h.store.updateBatch(h.sessionId, created.items[0]!.id, { status: 'done', runId: 'run-a' })

    // 不带 append 的整份重写会被拒绝
    await expect(
      h.controller.save(h.sessionId, { items: [{ title: '第 3 批', content: '做第三件事' }] }),
    ).rejects.toThrow(/拒绝重写整份分批计划/)

    // 带 append 就只加不删
    const appended = await h.controller.save(h.sessionId, {
      items: [
        { title: '第 3 批', content: '做第三件事' },
        { title: '第 4 批', content: '做第四件事' },
      ],
      append: true,
    })
    expect(appended?.items).toHaveLength(4)
    expect(appended?.items.map((item) => item.id).slice(0, 2)).toEqual(originalIds)
    expect(appended?.items[0]).toMatchObject({ status: 'done', runId: 'run-a' })
    expect(appended?.items.slice(2).map((item) => item.status)).toEqual(['pending', 'pending'])
    expect(appended?.items.map((item) => item.index)).toEqual([1, 2, 3, 4])

    // 磁盘字节里确实有 4 条，再新建实例重读证明不是内存假象
    const raw = await readFile(join(userDataDir, 'sessions', `${h.sessionId}.json`), 'utf8')
    expect((raw.match(/"title":"第 \d 批"/g) ?? []).length).toBe(4)
    const reloaded = new Store()
    await reloaded.load()
    expect(reloaded.batches(h.sessionId)?.items).toHaveLength(4)
    expect(reloaded.batches(h.sessionId)?.items[0]?.status).toBe('done')
  })

  it('先 startOnSettle=true 建计划、再带 startOnSettle=false 追加：标记保留，整轮结束照常起飞', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, {
      items: [
        { title: '第 1 批', content: '做第一件事' },
        { title: '第 2 批', content: '做第二件事' },
        { title: '第 3 批', content: '做第三件事' },
        { title: '第 4 批', content: '做第四件事' },
      ],
      startOnSettle: true,
    })
    const appended = await h.controller.save(h.sessionId, {
      items: [
        { title: '第 5 批', content: '做第五件事' },
        { title: '第 6 批', content: '做第六件事' },
      ],
      append: true,
      startOnSettle: false,
    })
    expect(appended?.items).toHaveLength(6)
    expect(appended?.startOnSettle).toBe(true)

    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    expect(h.host.sent).toHaveLength(1)
    expect(h.host.sent[0]).toContain('第 1/6 批')

    // 重启后计划与标记都在
    const reloaded = new Store()
    await reloaded.load()
    expect(reloaded.batches(h.sessionId)?.items).toHaveLength(6)
  })

  it('append + 空 items 只改待起飞标记：不增删批次，改回 true 后本轮结束照常起飞', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { items: [{ title: '第 1 批', content: '做第一件事' }] })
    const idsBefore = h.store.batches(h.sessionId)!.items.map((item) => item.id)
    expect(h.store.batches(h.sessionId)?.startOnSettle).toBeUndefined()

    const on = await h.controller.save(h.sessionId, {
      items: [],
      append: true,
      startOnSettle: true,
    })
    expect(on?.items.map((item) => item.id)).toEqual(idsBefore)
    expect(on?.startOnSettle).toBe(true)
    const reloaded = new Store()
    await reloaded.load()
    expect(reloaded.batches(h.sessionId)?.startOnSettle).toBe(true)

    const off = await h.controller.save(h.sessionId, {
      items: [],
      append: true,
      startOnSettle: false,
    })
    expect(off?.startOnSettle).toBeUndefined()
    expect(off?.items.map((item) => item.id)).toEqual(idsBefore)

    await h.controller.save(h.sessionId, { items: [], append: true, startOnSettle: true })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    expect(h.host.sent).toHaveLength(1)
    expect(h.host.sent[0]).toContain('第 1/1 批')
  })

  it('没有计划时空 items 的 append 不新建空计划', async () => {
    const h = await open()
    expect(await h.controller.save(h.sessionId, { items: [], append: true, startOnSettle: true })).toBeNull()
    expect(h.store.batches(h.sessionId)).toBeNull()
  })

  it('append 与 replace 同时给直接报错，不产生半份计划', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { items: [{ title: '第 1 批', content: '做第一件事' }] })
    await expect(
      h.controller.save(h.sessionId, {
        items: [{ title: '第 2 批', content: '做第二件事' }],
        append: true,
        replace: true,
      }),
    ).rejects.toThrow(/cannot be used together/)
    expect(h.store.batches(h.sessionId)?.items).toHaveLength(1)
  })

  it('分两次提交 4 批：第二次 append 后整份计划仍是 4 批，并按顺序推进', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, {
      items: [
        { title: '第 1 批', content: '做第一件事' },
        { title: '第 2 批', content: '做第二件事' },
      ],
      startOnSettle: true,
    })
    await h.controller.save(h.sessionId, {
      items: [
        { title: '第 3 批', content: '做第三件事' },
        { title: '第 4 批', content: '做第四件事' },
      ],
      append: true,
      startOnSettle: true,
    })
    const planAfter = h.store.batches(h.sessionId)!
    expect(planAfter.items).toHaveLength(4)
    expect(planAfter.items.map((item) => item.title)).toEqual(['第 1 批', '第 2 批', '第 3 批', '第 4 批'])

    // 建计划那一轮结束 → 起飞第 1 批；之后按 1→2→3→4 顺序推进
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    expect(h.host.sent[0]).toContain('第 1/4 批')
    for (const index of [1, 2, 3]) {
      const runId = `run-${index}`
      await h.controller.bind(h.sessionId, runId)
      await h.controller.settle(h.sessionId, runId, 'completed')
    }
    expect(h.host.sent).toHaveLength(4)
    // 第 4 批刚被发出、正在跑；前三批已结算
    expect(h.store.batches(h.sessionId)!.items.map((item) => item.status)).toEqual([
      'done',
      'done',
      'done',
      'running',
    ])
  })
})
