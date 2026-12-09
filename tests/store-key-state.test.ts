/**
 * 密钥三态：`none`（没配过）/ `ok`（能用）/ `unreadable`（盘上有密文，本机解不开）。
 *
 * 存在的理由：布尔 `hasKey` 把后两种混成 false，界面就只会说「缺少密钥」并把人
 * 送回填写框——用户明明填过一次，换机器或重装后却看到「没配」，完全不知道该
 * 重填还是查配置。这里钉住三件事：
 *   1. 没配过是 `none`，别报成"解不开"；
 *   2. 正常写入后是 `ok`；
 *   3. 同一份密文在解不开的机器上是 `unreadable`，且设置视图里的资源行要带上
 *      `keyUnreadable`，好让模型页说清原因。
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
    // 测试环境里系统凭据不可用：写入退化成 base64 + keyPlain=true，读得回来。
    // 把盘上的 keyPlain 改成 false 就得到「合法 base64 但不是本机加密的」——
    // 与换机器/重装后真实发生的情形一致（decryptString 抛错）。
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
  const root = await mkdtemp(join(tmpdir(), 'pilot-key-state-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
})

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function open(): Promise<Store> {
  const store = new Store()
  await store.load()
  return store
}

/** 模拟一次重启：新实例、新 load，只靠磁盘。 */
async function restart(): Promise<Store> {
  return open()
}

/**
 * 把盘上所有密钥字段标成「不是本机加的密」。
 *
 * 两处都要改：新版走 `modelResources[].keyCipher`，旧装（首次启动会迁移）走
 * `settings.apiKeyCipher`。写死一处会让测试在不迁移的分支上假绿。
 */
async function breakMachineBinding(): Promise<void> {
  const path = join(userDataDir, 'pilot-core.json')
  const core = JSON.parse(await readFile(path, 'utf8')) as {
    settings?: Record<string, unknown>
    [key: string]: unknown
  }
  const settings = (core.settings ?? core) as Record<string, unknown>
  settings['apiKeyPlain'] = false
  const resources = settings['modelResources']
  if (Array.isArray(resources)) {
    for (const entry of resources) {
      if (entry && typeof entry === 'object') {
        ;(entry as Record<string, unknown>)['keyPlain'] = false
      }
    }
  }
  await writeFile(path, JSON.stringify(core), 'utf8')
}

describe('密钥三态', () => {
  it('没配过是 none，不能说成「解不开」', async () => {
    const store = await open()
    expect(store.keyState()).toBe('none')
    expect(store.settingsView().hasKey).toBe(false)
    expect(store.settingsView().keyState).toBe('none')
    expect(store.modelResources().every((entry) => !entry.keyUnreadable)).toBe(true)
  })

  it('写入后是 ok，重启仍然 ok', async () => {
    const store = await open()
    store.setApiKey('sk-test-1234')
    await store.save()
    expect(store.keyState()).toBe('ok')

    const restarted = await restart()
    expect(restarted.keyState()).toBe('ok')
    expect(restarted.settingsView().hasKey).toBe(true)
    expect(restarted.settingsView().keyState).toBe('ok')
    expect(restarted.modelResources().every((entry) => !entry.keyUnreadable)).toBe(true)
  })

  it('密文在盘上但本机解不开时是 unreadable，资源行要带 keyUnreadable', async () => {
    const store = await open()
    store.setApiKey('sk-test-1234')
    await store.save()

    await breakMachineBinding()
    const restarted = await restart()

    expect(restarted.keyState()).toBe('unreadable')
    // 能不能发消息仍以 hasKey 为准：解不开就是不可用，但没有被当成「没配过」。
    expect(restarted.settingsView().hasKey).toBe(false)
    expect(restarted.settingsView().keyState).toBe('unreadable')
    const rows = restarted.modelResources()
    expect(rows.length).toBeGreaterThan(0)
    expect(rows[0]?.keyUnreadable).toBe(true)
  })
})
