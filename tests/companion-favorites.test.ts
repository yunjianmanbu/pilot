import { mkdir, mkdtemp, rm } from 'node:fs/promises'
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

import { CompanionServer } from '../src/main/companion/server'
import { Store } from '../src/main/store'
import type { AccessLevel } from '../src/main/companion/access-level'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function setup(guest: boolean = false): Promise<{
  server: CompanionServer
  store: Store
  base: string
}> {
  const base = await mkdtemp(join(tmpdir(), 'pilot-favorites-'))
  cleanups.push(base)
  userDataDir = join(base, 'user-data')
  const store = new Store()
  await store.load()
  const server = new CompanionServer({
    store,
    runner: {} as never,
    dataDir: join(base, 'companion'),
    assetsDir: base,
    deviceName: 'Test Desktop',
    appVersion: '0.1.0-test',
    billing: { report: () => Promise.reject(new Error('billing is not stubbed')) },
    onStatus: () => undefined,
  })
  if (guest) {
    // 客户机用户有自己的数据面：收藏必须读它自己那一套，不能看到主机的。
    const guestStore = new Store(join(base, 'guest-data'))
    await guestStore.load()
    server.attachGuest({ role: 'client', store: guestStore, runner: {} as never })
  }
  return { server, store, base }
}

function request(
  server: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  access: AccessLevel,
): Promise<unknown> {
  return (
    server as unknown as {
      handleRequest(
        name: string,
        input: Record<string, unknown>,
        phone: unknown,
        level: AccessLevel,
      ): Promise<unknown>
    }
  ).handleRequest(method, params, {}, access)
}

interface FavoritesPayload {
  favorites: Array<{
    id: string
    workspace: string
    workspaceName: string
    path: string
    name: string
    addedAt: string
  }>
  hidden: number
}

describe('files.favorites (phone view of desktop favorites)', () => {
  it('returns only favorites whose workspace is still open on the desktop', async () => {
    const { server, store, base } = await setup()
    const openDir = join(base, 'open-project')
    const closedDir = join(base, 'closed-project')
    await mkdir(openDir, { recursive: true })
    await mkdir(closedDir, { recursive: true })
    // addWorkspace 会 realpath：以它返回的 path 为准，否则 Windows 上收藏的
    // workspace 字段和已打开工作区的 path 可能对不上。
    const workspace = await store.addWorkspace(openDir)
    await store.addFavoriteFile({ workspace: workspace.path, path: 'reports/a.md', name: 'a.md' })
    await store.addFavoriteFile({ workspace: closedDir, path: 'b.md', name: 'b.md' })

    const result = (await request(server, 'files.favorites', {}, 'paired')) as FavoritesPayload

    expect(result.favorites).toHaveLength(1)
    expect(result.favorites[0]).toMatchObject({
      workspace: workspace.path,
      workspaceName: workspace.name,
      path: 'reports/a.md',
      name: 'a.md',
    })
    // 未打开工作区里的那条不算丢失：手机端要靠 hidden 解释「还有几个看不到」。
    expect(result.hidden).toBe(1)
  })

  it('keeps newest-first order and drops nothing when every workspace is open', async () => {
    const { server, store, base } = await setup()
    const dir = join(base, 'project')
    await mkdir(dir, { recursive: true })
    const workspace = await store.addWorkspace(dir)
    await store.addFavoriteFile({ workspace: workspace.path, path: 'old.md', name: 'old.md' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await store.addFavoriteFile({ workspace: workspace.path, path: 'new.md', name: 'new.md' })

    const result = (await request(server, 'files.favorites', {}, 'paired')) as FavoritesPayload

    expect(result.favorites.map((entry) => entry.path)).toEqual(['new.md', 'old.md'])
    expect(result.hidden).toBe(0)
  })

  it('gives a client phone its own (empty) favorites, not the desktop user data', async () => {
    const { server, store, base } = await setup(true)
    const dir = join(base, 'project')
    await mkdir(dir, { recursive: true })
    const workspace = await store.addWorkspace(dir)
    await store.addFavoriteFile({ workspace: workspace.path, path: 'host-only.md', name: 'host-only.md' })

    const result = (await request(server, 'files.favorites', {}, 'client')) as FavoritesPayload

    expect(result.favorites).toEqual([])
    expect(result.hidden).toBe(0)
  })
})
