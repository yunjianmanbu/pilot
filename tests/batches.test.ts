/**
 * 分批推进：十几批不能靠人点「继续」。
 *
 * 这组测试盯的是「自动接力」本身——每批是一次独立运行，跑完由 BatchController
 * 直接把下一批发进同一会话。所以断言的重点不是某个函数返回值，而是
 * **没有人调用 startNext 的情况下，sendMessage 被连续调用了 12 次**。
 *
 * 落盘那一节沿用 persist-roundtrip 的口径：先看磁盘字节，再 new Store().load()
 * 重读，证明关窗重启后进度还在（不接受只改内存）。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
import {
  batchCarriesOver,
  batchChainStopped,
  batchContentDigest,
  batchContextPreamble,
  batchManifestRelPath,
  batchPlanManifest,
  batchProgress,
  shouldArchiveBatches,
} from '../src/shared/batches'
import { Store } from '../src/main/store'
import type { BatchItem, BatchPlan, BatchStatus } from '../src/shared/types'

const cleanups: string[] = []
let root = ''
let workspacePath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-batches-'))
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

/** 假宿主：只记录「被要求开跑的第几条指令」，代表一次真实运行的起点。 */
function fakeHost(): BatchRunHost & { sent: string[]; resumes: string[] } {
  const host = {
    sent: [] as string[],
    resumes: [] as string[],
    isRunning: () => false,
    sendMessage: async (_sessionId: string, content: string) => {
      host.sent.push(content)
      return { queued: false }
    },
    /** 步数用完后的同批续跑：不改批次内容，只是再跑一轮。 */
    continueRun: async (sessionId: string) => {
      host.resumes.push(sessionId)
      return { queued: false }
    },
  }
  return host
}

const PAGES = 12

function batchInput(count = PAGES) {
  return {
    items: Array.from({ length: count }, (_, index) => ({
      title: `第 ${index + 1} 批`,
      content: `生成第 ${index + 1} 批页面`,
    })),
  }
}

interface Harness {
  store: Store
  sessionId: string
  host: ReturnType<typeof fakeHost>
  controller: BatchController
  /** batches.changed 的广播次数：面板靠它重读进度。 */
  emits: string[]
}

async function open(): Promise<Harness> {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  const host = fakeHost()
  const emits: string[] = []
  const controller = new BatchController(store, host, (sessionId) => emits.push(sessionId))
  return { store, sessionId: session.id, host, controller, emits }
}

/** 跑完当前这一批：先绑 runId，再用 completed 结算，跟真实的一轮结束一致。 */
async function finish(h: Harness, index: number, status: 'completed' | 'max_steps' | 'failed' = 'completed') {
  const runId = `run-${index}`
  await h.controller.bind(h.sessionId, runId)
  await h.controller.settle(h.sessionId, runId, status)
}

describe('分批自动推进', () => {
  it('12 批一路跑完：全程没有任何一次人工「开始下一批」', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(), startOnSettle: true })

    // 建计划的那一轮正常结束 → 第一批自动起飞（指令前面带「第 1/12 批」定位）
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    expect(h.host.sent).toHaveLength(1)
    expect(h.host.sent[0]).toContain('生成第 1 批页面')
    expect(h.host.sent[0]).toContain('第 1/12 批')

    // 之后每批跑完都自动接下一条；这里一次 startNext 都没调。
    for (let index = 1; index <= PAGES; index += 1) {
      expect(h.host.sent).toHaveLength(index)
      await finish(h, index)
    }

    expect(h.host.sent).toHaveLength(PAGES)
    const plan = h.store.batches(h.sessionId)!
    expect(plan.items.map((item) => item.status)).toEqual(Array(PAGES).fill('done'))
    expect(batchProgress(plan)).toMatchObject({ total: PAGES, done: PAGES, ratio: 1 })
    // 每批各自绑到自己的运行上，不是同一个 runId 复用
    expect(plan.items.map((item) => item.runId)).toEqual(
      Array.from({ length: PAGES }, (_, index) => `run-${index + 1}`),
    )
    // 面板要能收到通知才知道进度变了；不广播就只会停在「第 1/12 批」
    expect(h.emits.length).toBeGreaterThan(PAGES)
  })

  it('步数上限先续跑同一批，不跳到下一批', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(), startOnSettle: true })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    await finish(h, 1)
    await finish(h, 2)
    await finish(h, 3, 'max_steps')

    // 没发下一条指令（不跳批），而是续跑同一批：续跑也算一次新运行，
    // 所以紧接着要有新的 runId 绑到同一批上。
    expect(h.host.sent).toHaveLength(3)
    expect(h.host.resumes).toHaveLength(1)
    const plan = h.store.batches(h.sessionId)!
    expect(plan.items[2]?.status).toBe('running')
    expect(plan.items[2]?.note).toContain('步数用完')
    expect(plan.items[3]?.status).toBe('pending')

    // 续跑也有上限：连续三次都撞上限之后，才把这一批判失败等人处理。
    await finish(h, 3, 'max_steps')
    await finish(h, 3, 'max_steps')
    expect(h.store.batches(h.sessionId)!.items[2]?.status).toBe('running')
    await finish(h, 3, 'max_steps')
    const failed = h.store.batches(h.sessionId)!
    expect(h.host.resumes).toHaveLength(3)
    expect(failed.items[2]?.status).toBe('failed')
    expect(failed.items[2]?.note).toContain('步数上限')
    expect(failed.items[3]?.status).toBe('pending')
  })

  it('关掉自动推进：这一批跑完就停在这儿', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(3), autoAdvance: false })
    await h.controller.startNext(h.sessionId)
    expect(h.host.sent).toHaveLength(1)
    await finish(h, 1)

    expect(h.host.sent).toHaveLength(1)
    expect(h.store.batches(h.sessionId)!.items.map((item) => item.status)).toEqual([
      'done',
      'pending',
      'pending',
    ])
  })

  it('用户随手聊一轮不会被当成「某一批做完了」', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, batchInput(3))
    // 没有 running 批次，runId 也对不上任何一批
    await h.controller.settle(h.sessionId, 'run-chat', 'completed')
    expect(h.host.sent).toHaveLength(0)
    expect(h.store.batches(h.sessionId)!.items.every((item) => item.status === 'pending')).toBe(true)
  })

  it('会话被暂停时不推进', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(3), startOnSettle: true })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    await h.store.setPaused(h.sessionId, '先停一下')
    await finish(h, 1)

    expect(h.host.sent).toHaveLength(1)
    expect(h.store.batches(h.sessionId)!.items[1]?.status).toBe('pending')
    // 但这一批确实结算了：暂停只拦「下一批」，不该把做完的批改回待跑
    expect(h.store.batches(h.sessionId)!.items[0]?.status).toBe('done')
  })

  it('会话忙时不起新批，也不留一个永远不动的假 running', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(2), startOnSettle: true })
    const busy = await open()
    // 换成「一直忙」的宿主，验证拒绝路径
    const blocked = new BatchController(
      busy.store,
      { isRunning: () => true, sendMessage: async () => ({ queued: true }), continueRun: async () => ({ queued: true }) },
      () => undefined,
    )
    await blocked.save(busy.sessionId, batchInput(2))
    expect(await blocked.startNext(busy.sessionId)).toBeNull()
    const plan = busy.store.batches(busy.sessionId)!
    expect(plan.items[0]?.status).toBe('pending')
    expect(plan.items[0]?.note).toContain('结束后再开始')
    // 另一个会话的那份计划不受影响
    expect(h.store.batches(h.sessionId)!.items[0]?.status).toBe('pending')
  })

  it('批次没能在空闲窗口起跑（消息进了队列）时停下自动推进，不被队列反输', async () => {
    const h = await open()
    // isRunning 看到空闲、sendMessage 却回了「已排队」：这是真实存在的竞态窗口。
    const racing = new BatchController(
      h.store,
      {
        isRunning: () => false,
        sendMessage: async () => ({ queued: true }),
        continueRun: async () => ({ queued: true }),
      },
      () => undefined,
    )
    await racing.save(h.sessionId, batchInput(3))

    expect(await racing.startNext(h.sessionId)).toBeNull()
    const plan = h.store.batches(h.sessionId)!
    // 这一批退回 pending：不能留一个永远不动的假 running
    expect(plan.items[0]?.status).toBe('pending')
    // 自动推进必须关掉，否则排队任务被「链还没完」永久挡住，而批次自己
    // 又没有 run 会结束来再次推进——两边一起饿死。
    expect(plan.autoAdvance).toBe(false)
    expect(plan.items[0]?.note).toContain('自动推进已停止')
  })
})

describe('暂停后继续：续跑的新一轮认回被中断的批次', () => {
  it('暂停退回 pending 后，claimResume 把新 runId 挂回同一批；跑完自动接下一批', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(3), startOnSettle: true })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    expect(h.host.sent).toHaveLength(1)

    // 第 1 批跑到一半被暂停：settle 把它退回 pending，但保留旧 runId
    await h.controller.bind(h.sessionId, 'run-1')
    await h.controller.settle(h.sessionId, 'run-1', 'paused')
    let plan = h.store.batches(h.sessionId)!
    expect(plan.items[0]?.status).toBe('pending')
    expect(plan.items[0]?.runId).toBe('run-1')

    // 用户点「继续」：续跑带着新 runId，认回同一批而不是另起一批
    const claimed = await h.controller.claimResume(h.sessionId, 'run-resumed')
    expect(claimed?.index).toBe(1)
    expect(claimed?.status).toBe('running')
    plan = h.store.batches(h.sessionId)!
    expect(plan.items[0]).toMatchObject({ status: 'running', runId: 'run-resumed', note: '' })

    // 续跑正常结束 → 第 2 批自动起飞（全程没有人工点「开始下一批」）
    await h.controller.settle(h.sessionId, 'run-resumed', 'completed')
    plan = h.store.batches(h.sessionId)!
    expect(plan.items[0]?.status).toBe('done')
    expect(plan.items[1]?.status).toBe('running')
    expect(h.host.sent).toHaveLength(2)
  })

  it('认领结果真落盘：重启后这一批带着新 runId 归回待跑', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(3), startOnSettle: true })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    await h.controller.bind(h.sessionId, 'run-1')
    await h.controller.settle(h.sessionId, 'run-1', 'paused')
    await h.controller.claimResume(h.sessionId, 'run-resumed')
    await h.store.flush()

    const shard = await readFile(join(userDataDir, 'sessions', `${h.sessionId}.json`), 'utf8')
    expect(shard).toContain('"runId":"run-resumed"')
    const after = new Store()
    await after.load()
    expect(after.batches(h.sessionId)!.items[0]).toMatchObject({
      status: 'pending',
      runId: 'run-resumed',
    })
  })

  it('有失败批时不认领，避免把失败后随手的一轮当成那一批', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(3) })
    const plan = h.store.batches(h.sessionId)!
    await h.store.updateBatch(h.sessionId, plan.items[0]!.id, { status: 'failed', runId: 'run-0' })
    await h.store.updateBatch(h.sessionId, plan.items[1]!.id, { status: 'pending', runId: 'run-old' })
    expect(await h.controller.claimResume(h.sessionId, 'run-new')).toBeNull()
    expect(h.store.batches(h.sessionId)!.items[1]).toMatchObject({
      status: 'pending',
      runId: 'run-old',
    })
  })

  it('关掉自动推进时不认领：节奏由用户自己控', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(3), autoAdvance: false })
    const plan = h.store.batches(h.sessionId)!
    await h.store.updateBatch(h.sessionId, plan.items[0]!.id, { status: 'pending', runId: 'run-old' })
    expect(await h.controller.claimResume(h.sessionId, 'run-new')).toBeNull()
  })
})

describe('重启后自动接上', () => {
  it('跑到一半的计划：新进程启动后自己接上下一批', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(4), startOnSettle: true })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    await finish(h, 1)
    await h.store.flush()

    // 关窗重启：新的 Store、新的控制器（armed / budgetResumes 都清空），
    // 只有磁盘上的计划还在。
    const after = new Store()
    await after.load()
    const host = fakeHost()
    const revived = new BatchController(after, host, () => undefined)
    const item = await revived.resume(h.sessionId)

    expect(item?.index).toBe(2)
    expect(host.sent[0]).toContain('生成第 2 批页面')
    const plan = after.batches(h.sessionId)!
    expect(plan.items[1]?.status).toBe('running')
    // 面板要能说清这一批不是人点的，否则重启后看到「第 2 批进行中」会莫名其妙
    expect(plan.items[1]?.note).toContain('自动接上')
  })

  it('startNow=false（startOnSettle 缺省）不会自动起飞，但第一批要写明是等人点', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, batchInput(3))
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')

    expect(h.host.sent).toHaveLength(0)
    const plan = h.store.batches(h.sessionId)!
    expect(plan.items.every((item) => item.status === 'pending')).toBe(true)
    // 真实会话里这一批停在 pending、note 为空，面板看不出是等人点还是坏了
    expect(plan.items[0]?.note ?? '').toContain('startNow=false')

    // 重启也不该替用户点：那条「等人点」的说明就是判据
    const host = fakeHost()
    const revived = new BatchController(h.store, host, () => undefined)
    expect(await revived.resume(h.sessionId)).toBeNull()
    expect(host.sent).toHaveLength(0)
  })

  it('会话还在跑时点开始：不能把待起飞标记吃掉，否则这一轮结束再也不会起飞', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(2), startOnSettle: true })
    h.host.isRunning = () => true

    expect(await h.controller.startNext(h.sessionId)).toBeNull()
    expect(h.store.batches(h.sessionId)?.startOnSettle).toBe(true)

    h.host.isRunning = () => false
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    expect(h.host.sent[0]).toContain('生成第 1 批页面')
  })

  it('待起飞标记在会话忙时被吃掉、一批都没跑过：重启要把第一批接上', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(3), startOnSettle: true })
    // 旧版 startNext 先清标记再判「这一轮还在跑」，结果一批都没起来（jiangnanjinzu
    // 会话 95dc14ab 就这样停在 3 批全 pending、无 runId、note 为空）
    h.host.isRunning = () => true
    expect(await h.controller.startNext(h.sessionId)).toBeNull()
    await h.store.patchBatchPlan(h.sessionId, { startOnSettle: false })
    h.host.isRunning = () => false
    await h.store.flush()

    const after = new Store()
    await after.load()
    const host = fakeHost()
    const revived = new BatchController(after, host, () => undefined)

    const item = await revived.resume(h.sessionId)
    expect(item?.index).toBe(1)
    expect(host.sent[0]).toContain('生成第 1 批页面')
    expect(after.batches(h.sessionId)!.items[0]?.note).toContain('一批都没跑过')
  })

  it('计划刚建好、进程在起飞前退出：重启后把第一批接上', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(2), startOnSettle: true })
    await h.store.flush()

    const after = new Store()
    await after.load()
    const host = fakeHost()
    const revived = new BatchController(after, host, () => undefined)

    const item = await revived.resume(h.sessionId)
    expect(item?.index).toBe(1)
    expect(host.sent[0]).toContain('生成第 1 批页面')
  })

  it('有失败批的计划不接：失败要人先看，自动往下跑很可能再踩一次', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(3), startOnSettle: true })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    await finish(h, 1)
    await finish(h, 2, 'failed')

    const host = fakeHost()
    const revived = new BatchController(h.store, host, () => undefined)
    expect(await revived.resume(h.sessionId)).toBeNull()
    expect(host.sent).toHaveLength(0)
    expect(h.store.batches(h.sessionId)!.items[1]?.status).toBe('failed')
  })

  it('用户关过自动推进就不接', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(3), autoAdvance: false })
    await h.controller.startNext(h.sessionId)
    await finish(h, 1)

    const host = fakeHost()
    const revived = new BatchController(h.store, host, () => undefined)
    expect(await revived.resume(h.sessionId)).toBeNull()
    expect(host.sent).toHaveLength(0)
  })
})

describe('分批进度落盘', () => {
  it('写进会话分片，重启后进度还在；running 归回待跑', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(4), startOnSettle: true })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    await finish(h, 1)
    await h.store.flush()

    // 1) 磁盘上真有这份计划（不只是内存里有）
    const shard = await readFile(
      join(userDataDir, 'sessions', `${h.sessionId}.json`),
      'utf8',
    )
    expect(shard).toContain('生成第 2 批页面')
    expect(shard).toContain('"autoAdvance":true')

    // 2) 第二批正在跑时关窗：重启后不能显示一个幽灵 running
    await h.store.updateBatch(h.sessionId, h.store.batches(h.sessionId)!.items[1]!.id, {
      status: 'running',
    })
    const after = new Store()
    await after.load()
    const plan = after.batches(h.sessionId)!
    expect(plan.items.map((item) => item.status)).toEqual([
      'done',
      'pending',
      'pending',
      'pending',
    ])
    expect(batchProgress(plan)).toMatchObject({ total: 4, done: 1, ratio: 0.25 })
  })

  it('运行途中重写计划：没带 replace 被拒，replace=true 也不能越过在跑批次；停下后才允许重排', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(3), startOnSettle: true })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    // 第一批真的开跑了：bind 把 runId 记到第 1 条上
    await h.controller.bind(h.sessionId, 'run-1')

    const rewrite = (extra: { replace?: boolean } = {}) =>
      h.controller.save(h.sessionId, {
        items: Array.from({ length: 5 }, (_, index) => ({
          title: `第 ${index + 1} 批`,
          content: `生成第 ${index + 1} 批页面`,
        })),
        startOnSettle: true,
        ...extra,
      })

    // 事故现场：模型在轮内又调一次 plan_batches，把 26 批改成 3 批。
    // 现在这一下必须被拦住，而不是回一句 Saved。
    await expect(rewrite()).rejects.toThrow(/正在跑/)
    expect(h.store.batches(h.sessionId)!.items).toHaveLength(3)

    // replace=true 是「显式重排」的逃生口，但不能越过正在跑的批次：重写会把
    // runId 从盘上抹掉，settle 就找不到归属，这一批结束后没人推下一批。
    await expect(rewrite({ replace: true })).rejects.toThrow(/正在跑/)
    const still = h.store.batches(h.sessionId)!
    expect(still.items).toHaveLength(3)
    expect(still.items[0]?.status).toBe('running')
    expect(still.items[0]?.runId).toBe('run-1')

    // 这一批的步数用完：在跑批次仍有归属，同批续跑而不是整份计划停死
    await h.controller.settle(h.sessionId, 'run-1', 'max_steps')
    expect(h.host.resumes).toHaveLength(1)
    expect(h.store.batches(h.sessionId)!.items[0]?.status).toBe('running')

    // 这一批正常结束、没有别的批次在跑之后，显式重排才放行
    await h.controller.settle(h.sessionId, 'run-1', 'completed')
    const reordered = await h.controller.save(h.sessionId, {
      items: Array.from({ length: 5 }, (_, index) => ({
        title: `重排后的第 ${index + 1} 批`,
        content: `生成第 ${index + 1} 批页面`,
      })),
      startOnSettle: false,
      replace: true,
    })
    expect(reordered?.items.map((item) => item.title)).toEqual([
      '重排后的第 1 批',
      '重排后的第 2 批',
      '重排后的第 3 批',
      '重排后的第 4 批',
      '重排后的第 5 批',
    ])
    // 面板不能显示「一批都没跑，却在跑」：重排后全是待跑
    expect(reordered?.items.every((item) => item.status === 'pending')).toBe(true)
  })

  it('bind 之前重写计划：arm 要跟着搬到新条目上，第一批才不会丢', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(3), startOnSettle: true })
    // 本轮结束，第一批已 arm 并发出；真实运行时 run 还没起来就又被重写一次
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    expect(h.host.sent).toHaveLength(1)
    await h.controller.save(h.sessionId, {
      items: Array.from({ length: 4 }, (_, index) => ({
        title: `第 ${index + 1} 批`,
        content: `生成第 ${index + 1} 批页面`,
      })),
      startOnSettle: false,
      // 这是显式重排的场景：不加 replace 会被覆盖守卫拦下。
      replace: true,
    })
    await h.controller.bind(h.sessionId, 'run-1')

    const plan = h.store.batches(h.sessionId)!
    expect(plan.items[0]?.status).toBe('running')
    expect(plan.items[0]?.runId).toBe('run-1')
  })

  it('startOnSettle 也要读回来，否则重启后计划再也起不来', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(2), startOnSettle: true })
    await h.store.flush()

    const after = new Store()
    await after.load()
    expect(after.batches(h.sessionId)?.startOnSettle).toBe(true)
  })

  /**
   * 江南金租会话 95dc14ab：26 批建好后 B01 跑完，B02 那一轮里模型又调了一次
   * plan_batches（3 批）把整份计划覆盖掉，工具只回「Saved a batch plan with 3
   * batch(es)」。这三条盯的就是「覆盖不能再静默发生」。
   */
  it('已有批次有进度时，提交更少的计划被拒且原计划原样保留', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(6), startOnSettle: true })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    await finish(h, 1)

    await expect(
      h.controller.save(h.sessionId, {
        items: Array.from({ length: 3 }, (_, index) => ({
          title: `B02-${index + 1}`,
          content: `重做第 ${index + 1} 段`,
        })),
      }),
    ).rejects.toThrow(/拒绝重写整份分批计划/)

    const plan = h.store.batches(h.sessionId)!
    expect(plan.items).toHaveLength(6)
    expect(plan.items[0]?.status).toBe('done')
  })

  it('一批都没跑完但把 26 批缩成 3 批，也拒（规模骤减）', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { items: batchInput(20).items, autoAdvance: false })
    await expect(
      h.controller.save(h.sessionId, {
        items: batchInput(3).items,
      }),
    ).rejects.toThrow(/缩成 3 批/)
    expect(h.store.batches(h.sessionId)!.items).toHaveLength(20)
  })

  it('replace=true 是唯一逃生口：显式重排才允许作废旧进度', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(6), startOnSettle: true })
    await h.controller.settle(h.sessionId, 'run-setup', 'completed')
    await finish(h, 1)

    const plan = await h.controller.save(h.sessionId, {
      items: [{ title: '重排后的一批', content: '重做全部' }],
      replace: true,
      startOnSettle: false,
    })
    expect(plan?.items.map((item) => item.title)).toEqual(['重排后的一批'])
  })
})

/**
 * 「整份分批结果该不该挂到这一轮结果下面」的判据。
 *
 * 挂错时有两种可见后果：链还在往前走时每批都挂一份越来越长的计划（十几批时
 * 消息流被计划淹没），或者最后一批失败后一条快照都没有（用户看不到停在哪）。
 * 所以四个分支逐个钉住，不靠「跑一遍看看」。
 */
describe('分批链停住的判据', () => {
  function planWith(statuses: BatchStatus[]): BatchPlan {
    const items: BatchItem[] = statuses.map((status, index) => ({
      id: `b-${index + 1}`,
      index: index + 1,
      title: `第 ${index + 1} 批`,
      content: `生成第 ${index + 1} 批页面`,
      status,
    }))
    return { id: 'plan-1', createdAt: '2026-01-01T00:00:00.000Z', autoAdvance: true, items }
  }

  it('还有批次在跑：没停，它结束时会推下一批', () => {
    expect(batchChainStopped(planWith(['done', 'running', 'pending']))).toBe(false)
  })

  it('有待跑且没有失败：没停，autoAdvance 会接上', () => {
    expect(batchChainStopped(planWith(['done', 'pending', 'pending']))).toBe(false)
  })

  it('有失败批次：停了，没人跨过失败自动推进', () => {
    expect(batchChainStopped(planWith(['done', 'failed', 'pending']))).toBe(true)
  })

  it('全部收尾（完成 + 跳过）：停了', () => {
    expect(batchChainStopped(planWith(['done', 'skipped', 'done']))).toBe(true)
  })

  it('没有计划：不挂（普通对话也没有快照可挂）', () => {
    expect(batchChainStopped(null)).toBe(false)
  })
})

/**
 * 分批计划的逐项清单文件：计划不只活在面板里，工作区下要有一份能打开的 Markdown。
 * 先断言内容纯函数，再读盘断言文件真的写进了 `.pilot/batches/`。
 */
describe('分批计划清单文件', () => {
  const plan: BatchPlan = {
    id: 'plan-abc',
    createdAt: '2026-12-16T00:00:00.000Z',
    autoAdvance: true,
    items: [
      {
        id: 'b-1',
        index: 1,
        title: '远程派单',
        content: '第一行\n第二行',
        status: 'pending',
        pages: ['a.ts', 'b.ts'],
      },
      { id: 'b-2', index: 2, title: '分批清单', content: 'x'.repeat(200), status: 'pending' },
    ],
  }

  it('清单 Markdown 含标题、总批数，每批一行「序号 | 标题 | 首行摘要 | pages」', () => {
    const md = batchPlanManifest(plan)
    expect(md).toContain('# 分批计划清单（共 2 批）')
    expect(md).toContain('| 1 | 远程派单 | 第一行 第二行 | a.ts, b.ts |')
    expect(md).toContain(`| 2 | 分批清单 | ${'x'.repeat(119)}… | — |`)
    expect(batchContentDigest('x'.repeat(200))).toHaveLength(120)
  })

  it('每批的定位说明带清单相对路径与总批数', () => {
    const preamble = batchContextPreamble(plan, plan.items[0]!)
    expect(preamble).toContain('完整清单：.pilot/batches/plan-abc.md（共 2 批）')
  })

  it('save 后真的写成 .pilot/batches/<planId>.md，内容含全部批次标题与序号', async () => {
    const h = await open()
    const saved = (await h.controller.save(h.sessionId, { ...batchInput(3), startOnSettle: false }))!
    expect(batchManifestRelPath(saved)).toBe(`.pilot/batches/${saved.id}.md`)
    const md = await readFile(join(workspacePath, '.pilot', 'batches', `${saved.id}.md`), 'utf8')
    expect(md).toContain('# 分批计划清单（共 3 批）')
    expect(md).toContain('| 1 | 第 1 批 | 生成第 1 批页面 | — |')
    expect(md).toContain('| 2 | 第 2 批 | 生成第 2 批页面 | — |')
    expect(md).toContain('| 3 | 第 3 批 | 生成第 3 批页面 | — |')
  })

  it('append 追加批次后清单文件同步补齐新批次', async () => {
    const h = await open()
    const saved = (await h.controller.save(h.sessionId, { ...batchInput(2), startOnSettle: false }))!
    await h.controller.save(h.sessionId, {
      items: [{ title: '补的第 3 批', content: '补第三批' }],
      append: true,
    })
    const md = await readFile(join(workspacePath, '.pilot', 'batches', `${saved.id}.md`), 'utf8')
    expect(md).toContain('共 3 批')
    expect(md).toContain('| 3 | 补的第 3 批 | 补第三批 | — |')
  })

  it('工作区不可写时写盘失败不阻断建计划', async () => {
    const h = await open()
    const blocker = join(root, 'blocker.txt')
    await writeFile(blocker, 'not a directory', 'utf8')
    h.store.session(h.sessionId)!.workspacePath = blocker
    const saved = await h.controller.save(h.sessionId, { ...batchInput(2), startOnSettle: false })
    expect(saved?.items).toHaveLength(2)
    expect(h.store.batches(h.sessionId)?.items).toHaveLength(2)
  })
})

/**
 * 分批计划跟着创建它的那条指令记录走：与「本轮计划」（shouldResetPlan）同一口径。
 *
 * 之前的问题：上一轮建好的分批计划一直挂在会话上，用户发新指令（如「出开发版」）
 * 后输入框上方仍显示「分批任务 共 2 批 · 完成 0 · 失败 0」。所以分四个分支钉住：
 * 真实新指令归档、续跑沿用、批次自己发出的下一批沿用、评审会话不动。
 */
describe('分批计划归属当前这一轮指令', () => {
  function planWith(statuses: BatchStatus[]): BatchPlan {
    return {
      id: 'plan-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      autoAdvance: true,
      items: statuses.map((status, index) => ({
        id: `b-${index + 1}`,
        index: index + 1,
        title: `第 ${index + 1} 批`,
        content: `生成第 ${index + 1} 批页面`,
        status,
      })),
    }
  }

  it('没有计划：无需归档（普通对话也没有东西可清）', () => {
    expect(shouldArchiveBatches({ plan: null, userMessage: {} })).toBe(false)
    expect(shouldArchiveBatches({ plan: planWith([]), userMessage: {} })).toBe(false)
  })

  it('真实用户新指令：上一回合留下的批次归档', () => {
    expect(shouldArchiveBatches({ plan: planWith(['done', 'pending']), userMessage: {} })).toBe(
      true,
    )
  })

  it('续跑（control 消息）沿用原计划，不归档', () => {
    expect(batchCarriesOver({ control: true })).toBe(true)
    expect(
      shouldArchiveBatches({ plan: planWith(['done', 'pending']), userMessage: { control: true } }),
    ).toBe(false)
  })

  it('这一轮就是批次自己发出的下一批：不归档（否则下一批跑到一半计划就没了）', () => {
    expect(
      shouldArchiveBatches({
        plan: planWith(['done', 'running', 'pending']),
        userMessage: {},
        batchRun: true,
      }),
    ).toBe(false)
  })

  it('评审会话不动分批计划', () => {
    expect(
      shouldArchiveBatches({ plan: planWith(['done']), userMessage: {}, isReview: true }),
    ).toBe(false)
  })

  it('archive：先挂到上一轮结果消息，再清掉会话上的批次，并落盘', async () => {
    const h = await open()
    await h.controller.save(h.sessionId, { ...batchInput(2), startOnSettle: false })
    await h.store.addMessages(h.sessionId, [
      { id: 'u1', role: 'user', content: '帮我拆成两批', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'a1', role: 'assistant', content: '已拆分两批', createdAt: '2026-01-01T00:00:01.000Z' },
      { id: 'u2', role: 'user', content: '出开发版', createdAt: '2026-01-01T00:00:02.000Z' },
    ])
    const emitted = h.emits.length

    await h.controller.archive(h.sessionId)

    expect(h.store.batches(h.sessionId)).toBeNull()
    const messages = h.store.session(h.sessionId)!.messages
    expect(messages.find((m) => m.id === 'a1')?.batches?.items).toHaveLength(2)
    expect(messages.find((m) => m.id === 'u1')?.batches).toBeUndefined()
    expect(messages.find((m) => m.id === 'u2')?.batches).toBeUndefined()
    expect(h.emits.length).toBe(emitted + 1)

    // 真落盘：重读一份新的 Store，会话上确实不再挂着这份分批计划。
    await h.store.flush()
    const after = new Store()
    await after.load()
    expect(after.batches(h.sessionId)).toBeNull()
  })

  it('archive：没有计划时什么都不做', async () => {
    const h = await open()
    await h.controller.archive(h.sessionId)
    expect(h.store.batches(h.sessionId)).toBeNull()
    expect(h.emits).toEqual([])
  })
})
