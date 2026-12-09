/**
 * 开机自启默认值的迁移：老存档写的是旧默认 false，升级后要一次性打开，
 * 但用户自己关掉之后不能被下一次启动再次覆盖。
 *
 * 这里走的是真实磁盘：先写一份 version 2 的 core，再 new Store().load()。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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

const cleanups: string[] = []

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-login-item-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  await mkdir(userDataDir, { recursive: true })
})

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function writeLegacyCore(version: number, openAtLogin: boolean): Promise<void> {
  await writeFile(
    join(userDataDir, 'pilot-core.json'),
    JSON.stringify({ version, settings: { openAtLogin } }, null, 2),
    'utf8',
  )
}

async function reload(): Promise<Store> {
  const store = new Store()
  await store.load()
  return store
}

describe('openAtLogin migration', () => {
  it('turns on the old default once for stores written before v3', async () => {
    await writeLegacyCore(2, false)

    expect((await reload()).settings().openAtLogin).toBe(true)
  })

  it('keeps a user-chosen false across restarts', async () => {
    await writeLegacyCore(2, false)
    const store = await reload()
    await store.updateSettings({ openAtLogin: false })

    // 同一个 Store 已经推进到当前版本，重启后就是 version 3，不会再被迁移覆盖。
    const after = await reload()
    expect(after.settings().openAtLogin).toBe(false)
  })

  it('keeps an explicit true for stores already on the current version', async () => {
    await writeLegacyCore(3, true)

    expect((await reload()).settings().openAtLogin).toBe(true)
  })
})
