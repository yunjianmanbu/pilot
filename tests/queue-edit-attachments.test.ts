/**
 * 排队项编辑时的附件：改文字不能顺手把图片清掉，显式给附件才生效。
 *
 * 这条链路是「界面上一改文字，图就没了」最容易复发的地方：
 * 渲染层提交时若带上一个空对象 `{}`，`sanitizeImages(undefined)` 得到 `[]`，
 * 于是排队项上的图片被静默删除。所以这里既断言「带附件时真落盘、重启能读回」，
 * 也断言「不带附件时原图仍在」——两个方向都要。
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

import { AgentRunner } from '../src/main/agent/runner'
import { Store } from '../src/main/store'

const cleanups: string[] = []
const IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

let root = ''
let workspacePath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-queue-attach-'))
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

async function open(): Promise<{ store: Store; sessionId: string; taskId: string }> {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  await store.setQueue(session.id, [
    { id: 'q-plain', content: '先放一条没有附件的排队任务', createdAt: new Date().toISOString() },
  ])
  return { store, sessionId: session.id, taskId: 'q-plain' }
}

async function restart(): Promise<Store> {
  const store = new Store()
  await store.load()
  return store
}

async function queueShard(sessionId: string): Promise<string> {
  return readFile(join(userDataDir, 'sessions', `${sessionId}.json`), 'utf8')
}

describe('updateQueueItem 与附件', () => {
  it('给排队任务补图后图片落盘，重启读回还在', async () => {
    const { store, sessionId, taskId } = await open()
    const runner = new AgentRunner(store, () => undefined)

    await runner.updateQueueItem(sessionId, taskId, '这条现在带一张图', { images: [IMAGE] })

    expect(await queueShard(sessionId)).toContain('iVBORw0KGgo')

    const after = await restart()
    const task = after.session(sessionId)?.queue[0]
    expect(task?.content).toBe('这条现在带一张图')
    expect(task?.images).toEqual([IMAGE])
  })

  it('只改文字、不带附件时不会把排队项上已有的图片清掉', async () => {
    const { store, sessionId, taskId } = await open()
    const runner = new AgentRunner(store, () => undefined)
    await runner.updateQueueItem(sessionId, taskId, '先补一张图', { images: [IMAGE] })

    await runner.updateQueueItem(sessionId, taskId, '再改一次文字')

    const after = await restart()
    const task = after.session(sessionId)?.queue[0]
    expect(task?.content).toBe('再改一次文字')
    expect(task?.images).toEqual([IMAGE])
  })

  it('显式给空数组表示用户真的删掉了图片', async () => {
    const { store, sessionId, taskId } = await open()
    const runner = new AgentRunner(store, () => undefined)
    await runner.updateQueueItem(sessionId, taskId, '先补一张图', { images: [IMAGE] })

    await runner.updateQueueItem(sessionId, taskId, '这张不要了', { images: [] })

    const after = await restart()
    const task = after.session(sessionId)?.queue[0]
    expect(task?.content).toBe('这张不要了')
    expect(task?.images ?? []).toEqual([])
  })
})
