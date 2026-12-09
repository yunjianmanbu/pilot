/**
 * 应用与工作区彼此独立的两条硬约束：
 *   1. 应用不再被「一个工作区最多 16 个插件」的上限截断——第 17 个应用必须
 *      还能读到，否则用户看到的就是「应用凭空少了一个」。
 *   2. 应用目录当工作区打开时，侧栏显示的是应用名（「储值台账」），
 *      不是目录 id（`ledger`），否则一列 id 认不出是哪个应用。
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

import { MAX_APPS, MAX_PLUGINS, loadWorkspaceEntries } from '../src/main/plugins/manifest'
import { Store } from '../src/main/store'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
  delete process.env['PILOT_HOME']
})

beforeEach(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'pilot-apps-independent-'))
  cleanups.push(userDataDir)
  process.env['PILOT_HOME'] = join(userDataDir, 'home', '.pilot')
})

async function appDir(root: string, id: string, name: string): Promise<void> {
  const dir = join(root, id)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'app.json'),
    `${JSON.stringify(
      {
        id,
        title: name,
        version: 1,
        home: { route: 'home', method: 'POST', body: {} },
        actions: [],
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  await writeFile(join(dir, 'index.mjs'), 'export default {}\n', 'utf8')
}

describe('应用数量上限', () => {
  it('应用上限高于插件上限，且第 17 个应用仍然被扫出来', async () => {
    expect(MAX_APPS).toBeGreaterThan(MAX_PLUGINS)
    const apps = join(userDataDir, 'apps')
    const total = MAX_PLUGINS + 4
    for (let index = 0; index < total; index += 1) {
      await appDir(apps, `biz-${String(index).padStart(2, '0')}`, `业务 ${index}`)
    }
    const entries = await loadWorkspaceEntries(join(userDataDir, 'workspace'), {
      appsRoot: apps,
      pluginsBase: '',
    })
    expect(entries.length).toBe(total)
    expect(entries.every((entry) => entry.kind === 'app')).toBe(true)
  })
})

describe('应用目录作为工作区', () => {
  it('addWorkspace 传应用名时，工作区名用应用名而不是目录 id', async () => {
    const apps = join(userDataDir, 'apps')
    await appDir(apps, 'ledger', '储值台账')
    const dataDir = join(userDataDir, 'data')
    const store = new Store(dataDir)
    await store.load()

    const opened = await store.addWorkspace(join(apps, 'ledger'), { name: '储值台账' })
    expect(opened.name).toBe('储值台账')

    // 换一个 Store 重读，等价于重启后侧栏还在显示中文名。
    await store.save()
    const reloaded = new Store(dataDir)
    await reloaded.load()
    expect(reloaded.workspaces().find((entry) => entry.path === opened.path)?.name).toBe('储值台账')
  })
})
