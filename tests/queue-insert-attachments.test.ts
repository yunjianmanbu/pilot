/**
 * 带附件的排队任务也能「插入当前任务」。
 *
 * 用户看到的毛病是「排队中的任务现在无法点击插入了」：界面上那条排队项带一张
 * 截图，插入按钮整颗被 disabled（早先的判据是 steering 只带文本，插进去会把附件
 * 悄悄丢掉）。任务不该因此被拦住——图片走 vision 通道、参照转成模型能照着读的
 * 说明块，两者都能跟插入的消息一起进当前这一轮的下一步。
 *
 * 这里同时钉住另一条更糟的边界：任务先从盘上出队、插入那一刻这一轮刚好收尾时，
 * 必须把任务放回队首，不能出现「点了插入、任务凭空消失」。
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
import { Store } from '../src/main/store'
import type { QueuedTask } from '../src/shared/types'

const IMAGE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const cleanups: string[] = []
let workspacePath = ''

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-queue-insert-'))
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

interface PendingMessage {
  message: { images?: string[]; content: string }
}

interface Harness {
  store: Store
  runner: AgentRunner
  sessionId: string
  active: () => PendingMessage[]
}

function queued(patch: Partial<QueuedTask> & { id: string }): QueuedTask {
  return { content: '排队里的活', createdAt: new Date().toISOString(), ...patch }
}

async function open(): Promise<Harness> {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  store.setApiKey('test-key-not-used')
  const runner = new AgentRunner(store, () => undefined)
  // execute 是真正发 run 的入口：桩掉它，测试不碰网络也不调模型。
  vi.spyOn(runner as unknown as { execute: () => Promise<void> }, 'execute').mockImplementation(
    async () => undefined,
  )
  return {
    store,
    runner,
    sessionId: session.id,
    active: () =>
      (
        runner as unknown as { active: Map<string, { pendingSteering: PendingMessage[] }> }
      ).active.get(session.id)?.pendingSteering ?? [],
  }
}

/** 起一轮「还在跑」的任务：execute 被桩掉，active 留在这里充当运行中的那一轮。 */
async function startRunning(h: Harness): Promise<void> {
  const result = await h.runner.sendMessage(h.sessionId, '先把报告写完', 'queue')
  expect(result.queued).toBe(false)
}

describe('插入带附件的排队任务', () => {
  it('带图片的排队项插进当前 run 时，图片跟着这条消息一起交给下一步', async () => {
    const h = await open()
    await startRunning(h)
    await h.store.setQueue(h.sessionId, [queued({ id: 'q1', content: '看这张图改配色', images: [IMAGE] })])

    await h.runner.insertQueueItem(h.sessionId, 'q1')

    expect(h.store.session(h.sessionId)?.queue ?? []).toHaveLength(0)
    const last = h.store.session(h.sessionId)?.messages.at(-1)
    expect(last?.images).toEqual([IMAGE])
    const pending = h.active()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.message.images).toEqual([IMAGE])
    expect(pending[0]?.message.content).toContain('改配色')
  })

  it('带参照的排队项把参照转成模型能照着读的说明块', async () => {
    const h = await open()
    await startRunning(h)
    await h.store.setQueue(h.sessionId, [
      queued({ id: 'q1', content: '按这个文件对齐命名', references: ['src/app.ts'] }),
    ])

    await h.runner.insertQueueItem(h.sessionId, 'q1')

    const pending = h.active()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.message.content).toContain('按这个文件对齐命名')
    expect(pending[0]?.message.content).toContain('src/app.ts')
  })

  it('输入框选「插入当前任务」时带图片不再降级成排队', async () => {
    const h = await open()
    await startRunning(h)

    const result = await h.runner.sendMessage(h.sessionId, '再看这张截图', 'insert', {
      images: [IMAGE],
    })

    expect(result.queued).toBe(false)
    expect(h.store.session(h.sessionId)?.queue ?? []).toHaveLength(0)
    expect(h.active()[0]?.message.images).toEqual([IMAGE])
  })

  it('插入那一刻这一轮刚好收尾：任务回到队首，不能凭空消失', async () => {
    const h = await open()
    await startRunning(h)
    await h.store.setQueue(h.sessionId, [queued({ id: 'q1', images: [IMAGE] })])
    vi.spyOn(
      h.runner as unknown as { insertIntoRun: () => Promise<void> },
      'insertIntoRun',
    ).mockRejectedValue(new Error('这一轮刚好结束'))

    await expect(h.runner.insertQueueItem(h.sessionId, 'q1')).rejects.toThrow('这一轮刚好结束')

    expect((h.store.session(h.sessionId)?.queue ?? []).map((item) => item.id)).toEqual(['q1'])
  })

  it('已暂停的那一轮只等收尾：任务放回队首并提示稍后再试', async () => {
    const h = await open()
    await startRunning(h)
    await h.store.setQueue(h.sessionId, [queued({ id: 'q1' })])
    vi.spyOn(h.runner as unknown as { waitForIdle: () => Promise<void> }, 'waitForIdle')
      .mockResolvedValue(undefined)
    const ctx = (
      h.runner as unknown as { active: Map<string, { stoppedByUser: boolean }> }
    ).active.get(h.sessionId)
    if (!ctx) throw new Error('active run missing')
    ctx.stoppedByUser = true

    await expect(h.runner.insertQueueItem(h.sessionId, 'q1')).rejects.toThrow('上一轮还在收尾')

    expect((h.store.session(h.sessionId)?.queue ?? []).map((item) => item.id)).toEqual(['q1'])
  })
})
