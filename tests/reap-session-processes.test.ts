import { describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applySettingsUpdate } from '../src/main/settings-update'
import { defaults, sanitize } from '../src/main/store-schema'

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

const hooks = {
  setTestCaptcha: () => undefined,
  setApiKey: () => undefined,
  setSmtpPassword: () => undefined,
}

/**
 * 「会话结束回收进程」是一个设置开关，出厂默认开启（用户在「运行参数」里可关）：
 * - 新装与缺字段的旧存档都按「开」处理，否则升级后端口残留会突然回来；
 * - 显式存过 false 之后重启仍要记得，不能被默认值覆盖；
 * - 手改配置写进 "no"/0 这类非布尔值按关闭处理（值只认布尔语义）。
 */
describe('reapSessionProcesses setting', () => {
  it('is on by default', () => {
    expect(sanitize({ settings: {} }).settings.reapSessionProcesses).toBe(true)
    expect(defaults().settings.reapSessionProcesses).toBe(true)
  })

  it('keeps an explicit false', () => {
    expect(
      sanitize({ settings: { reapSessionProcesses: false } }).settings.reapSessionProcesses,
    ).toBe(false)
  })

  it('treats a truthy non-boolean as off', () => {
    expect(
      sanitize({ settings: { reapSessionProcesses: 'yes' } }).settings.reapSessionProcesses,
    ).toBe(false)
    expect(sanitize({ settings: { reapSessionProcesses: 1 } }).settings.reapSessionProcesses).toBe(
      false,
    )
  })

  it('writes through applySettingsUpdate only when the field is present', () => {
    const state = sanitize({ settings: {} })

    applySettingsUpdate(state.settings, { reapSessionProcesses: false }, hooks)
    expect(state.settings.reapSessionProcesses).toBe(false)

    // 别的字段一起提交时不能把它顺手改回默认值。
    applySettingsUpdate(state.settings, { notifyDesktop: true }, hooks)
    expect(state.settings.reapSessionProcesses).toBe(false)

    applySettingsUpdate(state.settings, { reapSessionProcesses: true }, hooks)
    expect(state.settings.reapSessionProcesses).toBe(true)
  })
})

/**
 * 落盘与重启回显：这个开关只改内存就白做了——重启后回到默认值等于用户关不掉它。
 * 所以走真实磁盘：写一次 → 读磁盘字节 → `new Store().load()` 冷启动再断言。
 */
describe('reapSessionProcesses persistence', () => {
  it('survives a restart after the user turns it off', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-reap-'))
    userDataDir = join(root, 'user-data')
    await mkdir(userDataDir, { recursive: true })
    try {
      const { Store } = await import('../src/main/store')
      const store = new Store()
      await store.load()
      expect(store.settings().reapSessionProcesses).toBe(true)

      await store.updateSettings({ reapSessionProcesses: false })
      expect(store.settings().reapSessionProcesses).toBe(false)

      // 磁盘上真的写成了 false，而不是只在内存里改了一下。
      const raw = JSON.parse(
        await (await import('node:fs/promises')).readFile(
          join(userDataDir, 'pilot-core.json'),
          'utf8',
        ),
      ) as { settings: { reapSessionProcesses?: boolean } }
      expect(raw.settings.reapSessionProcesses).toBe(false)

      // 冷启动读回：新 Store 实例（等价重启）。
      const after = new Store()
      await after.load()
      expect(after.settings().reapSessionProcesses).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
