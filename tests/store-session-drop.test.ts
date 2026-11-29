// 会话是账号绑定的宿主：会话消失时 store 必须通知外面（账号库在另一份文件里，
// 由装配方挂回调清理）。这里验证三条会掉会话的路径都走到了通知，且通知内容
// 正好是掉掉的 id——多报会误清别的会话的绑定，少报会留下幽灵绑定。
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function setup(): Promise<{
  store: Store
  workspacePath: string
  otherPath: string
  dropped: string[][]
}> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-session-drop-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  const workspacePath = join(root, 'ws-a')
  const otherPath = join(root, 'ws-b')
  await mkdir(workspacePath, { recursive: true })
  await mkdir(otherPath, { recursive: true })

  const store = new Store()
  await store.load()
  await store.addWorkspace(workspacePath)
  await store.addWorkspace(otherPath)

  const dropped: string[][] = []
  store.onSessionsDropped((ids) => dropped.push(ids))
  return { store, workspacePath, otherPath, dropped }
}

describe('会话消失时通知账号库', () => {
  it('删除会话只报那一个 id', async () => {
    const { store, workspacePath, dropped } = await setup()
    const keep = await store.createSession(workspacePath)
    const gone = await store.createSession(workspacePath)

    await store.deleteSession(gone.id)

    expect(dropped).toEqual([[gone.id]])
    expect(store.session(gone.id)).toBeNull()
    expect(store.session(keep.id)?.id).toBe(keep.id)
  })

  it('移除工作区把该工作区下的会话一次性报出来，别的工作区不受牵连', async () => {
    const { store, workspacePath, otherPath, dropped } = await setup()
    const a = await store.createSession(workspacePath)
    const b = await store.createSession(workspacePath)
    const other = await store.createSession(otherPath)

    await store.removeWorkspace(workspacePath)

    expect(dropped).toHaveLength(1)
    expect(new Set(dropped[0])).toEqual(new Set([a.id, b.id]))
    expect(store.session(other.id)?.id).toBe(other.id)
  })

  it('单工作区超过上限时的自动裁剪也走通知', async () => {
    const { store, workspacePath, dropped } = await setup()
    // 上限是 200（store.ts createSession）：第 201 条会顶掉最老的一条非运行会话。
    const ids: string[] = []
    for (let index = 0; index < 201; index += 1) {
      ids.push((await store.createSession(workspacePath)).id)
    }

    const oldest = ids[0] ?? ''
    const newest = ids[200] ?? ''
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).toEqual([oldest])
    expect(store.session(oldest)).toBeNull()
    expect(store.session(newest)?.id).toBe(newest)
  }, 60000)

  it('没有挂回调时删会话照常成功（清理是旁路，不能反过来挡住删除）', async () => {
    const { store, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    const bare = new Store()
    // 新实例没有任何监听者：deleteSession 不应该因此抛错。
    await bare.deleteSession(session.id)
    expect(store.session(session.id)?.id).toBe(session.id)
  })

  it('回调抛错时删除仍然完成（账号库写盘失败不该让会话删不掉）', async () => {
    const { store, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    store.onSessionsDropped(() => {
      throw new Error('账号库写盘失败')
    })

    await expect(store.deleteSession(session.id)).resolves.toBeUndefined()
    expect(store.session(session.id)).toBeNull()
  })
})
