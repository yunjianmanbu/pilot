import { mkdtemp, rm } from 'node:fs/promises'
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
import { handleRemoteRequest } from '../src/main/companion/handlers/enroll'
import type { AccessLevel } from '../src/main/companion/access-level'
import type { CompanionOptions, StoredPhone } from '../src/main/companion/types'
import { Store } from '../src/main/store'

/**
 * 手机端「远程 Pilot 管理」：控制端（A 端）把电脑上同一组 `remote.*` 动作开放给手机。
 * 这里只验门面：参数校验、客户机用户拒绝、版本不支持提示，以及每个方法都把参数
 * 原样交给注入的远程服务（真实连接逻辑在 remote-service 自己的测试里）。
 */

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

const phone = {
  phoneId: 'p1',
  name: '测试手机',
  platform: 'android',
  role: 'user',
} as unknown as StoredPhone

function fakeRemote() {
  const calls: Array<[string, ...unknown[]]> = []
  const record =
    <T>(name: string, value: T) =>
    async (...args: unknown[]): Promise<T> => {
      calls.push([name, ...args])
      return value
    }
  const view = {
    id: 'host-1',
    deviceId: 'device-1',
    deviceName: '客厅电脑',
    relayHost: 'wss://relay.example',
    addedAt: '2026-12-15T00:00:00.000Z',
    state: 'idle' as const,
    kind: 'desktop' as const,
  }
  const remote: NonNullable<CompanionOptions['remote']> = {
    list: () => [view],
    pair: record('pair', view),
    pairByCode: record('pairByCode', view),
    connect: record('connect', view),
    disconnect: record('disconnect', view),
    remove: record('remove', []),
    rename: record('rename', view),
    setReverse: record('setReverse', { ...view, reverse: true }),
    openSshTerminal: record('openSshTerminal', {} as never),
    sshFix: () => null,
    openSshSettings: record('openSshSettings', {} as never),
    stopRunningSession: record('stopRunningSession', { ok: true }),
  }
  return { remote, calls }
}

async function setup(withRemote: boolean): Promise<{
  server: CompanionServer
  calls: Array<[string, ...unknown[]]>
}> {
  const base = await mkdtemp(join(tmpdir(), 'pilot-remote-hosts-'))
  cleanups.push(base)
  userDataDir = join(base, 'user-data')
  const store = new Store()
  await store.load()
  const { remote, calls } = fakeRemote()
  const server = new CompanionServer({
    store,
    runner: {} as never,
    dataDir: join(base, 'companion'),
    assetsDir: base,
    deviceName: 'Test Desktop',
    appVersion: '0.1.0-test',
    pluginRoot: base,
    billing: { report: () => Promise.reject(new Error('billing is not stubbed')) },
    onStatus: () => undefined,
    remote: withRemote ? remote : undefined,
  })
  return { server, calls }
}

function request(
  server: CompanionServer,
  method: string,
  params: Record<string, unknown> = {},
  access: AccessLevel = 'paired',
): Promise<unknown> {
  return server.handleRequest(method, params, phone, access)
}

describe('companion remote.* 手机端远程 Pilot 管理', () => {
  it('hosts 列出已接入的远程主机', async () => {
    const { server } = await setup(true)
    const hosts = (await request(server, 'remote.hosts')) as unknown[]
    expect(hosts).toHaveLength(1)
    expect((hosts[0] as { deviceName: string }).deviceName).toBe('客厅电脑')
  })

  it('pair / connect / disconnect / remove / rename / setReverse 透传参数', async () => {
    const { server, calls } = await setup(true)
    await request(server, 'remote.pair', { linkText: ' pilot://pair#p=x', name: '书房' })
    await request(server, 'remote.pairCode', { code: '123456789', password: '654321', name: '小机' })
    await request(server, 'remote.connect', { id: 'host-1' })
    await request(server, 'remote.disconnect', { id: 'host-1' })
    await request(server, 'remote.remove', { id: 'host-1' })
    await request(server, 'remote.rename', { id: 'host-1', name: '新名字' })
    await request(server, 'remote.setReverse', { id: 'host-1', enabled: true })
    await request(server, 'remote.openSshSettings', { id: 'host-1' })
    expect(calls).toEqual([
      ['pair', 'pilot://pair#p=x', '书房'],
      ['pairByCode', '123456789', '654321', '小机'],
      ['connect', 'host-1'],
      ['disconnect', 'host-1'],
      ['remove', 'host-1'],
      ['rename', 'host-1', '新名字'],
      ['setReverse', 'host-1', true],
      ['openSshSettings', 'host-1'],
    ])
  })

  it('openSshTerminal 在手机端直接拒绝：内嵌终端只开在电脑端窗口里', async () => {
    const { server, calls } = await setup(true)
    await expect(request(server, 'remote.openSshTerminal', { id: 'host-1' })).rejects.toThrow(
      '远程终端在电脑端的 Pilot 窗口里打开',
    )
    expect(calls).toEqual([])
  })

  it('setReverse 只认严格的 true', async () => {
    const { server, calls } = await setup(true)
    await request(server, 'remote.setReverse', { id: 'host-1', enabled: 'true' })
    expect(calls).toEqual([['setReverse', 'host-1', false]])
  })

  it('缺 id 或接入码时给出明确错误且不调远端', async () => {
    const { server, calls } = await setup(true)
    await expect(request(server, 'remote.connect', {})).rejects.toThrow('缺少远程主机')
    await expect(request(server, 'remote.pair', { linkText: '  ' })).rejects.toThrow(
      '请先粘贴对方电脑生成的接入码',
    )
    expect(calls).toEqual([])
  })

  it('客户机用户不能管理远程电脑', async () => {
    const { server, calls } = await setup(true)
    // 路由层先按「客户机没有独立数据面」拒绝；即便走到了这一域，也按身份拒绝。
    await expect(request(server, 'remote.hosts', {}, 'client')).rejects.toThrow(/客户机用户/)
    await expect(
      handleRemoteRequest(server, 'remote.hosts', {}, { ...phone, role: 'client' } as StoredPhone, 'client'),
    ).rejects.toThrow('客户机用户不能管理远程电脑')
    await expect(
      handleRemoteRequest(server, 'remote.connect', { id: 'host-1' }, phone, 'client'),
    ).rejects.toThrow('客户机用户不能管理远程电脑')
    expect(calls).toEqual([])
  })

  it('电脑端没注入 remote 时报版本不支持', async () => {
    const { server } = await setup(false)
    await expect(request(server, 'remote.hosts')).rejects.toThrow(
      '这台电脑的 Pilot 版本不支持在手机上管理远程 Pilot，请升级电脑端后再试',
    )
  })

  it('reversePeers 只列开启反控的配对设备，并标出在线状态', async () => {
    const { server } = await setup(true)
    const now = '2026-12-15T00:00:00.000Z'
    server.state.phones['peer-online'] = {
      phoneId: 'peer-online',
      name: '书房电脑',
      platform: 'desktop',
      pairedAt: now,
      reverse: true,
    } as unknown as StoredPhone
    server.state.phones['peer-offline'] = {
      phoneId: 'peer-offline',
      name: '旧电脑',
      platform: 'desktop',
      pairedAt: now,
      reverse: true,
    } as unknown as StoredPhone
    server.state.phones['peer-plain'] = {
      phoneId: 'peer-plain',
      name: '手机',
      platform: 'android',
      pairedAt: now,
    } as unknown as StoredPhone
    server.byPhone.set('peer-online', {} as never)
    const peers = (await request(server, 'remote.reversePeers')) as Array<{
      phoneId: string
      name: string
      online: boolean
    }>
    expect(peers.map((peer) => peer.phoneId).sort()).toEqual(['peer-offline', 'peer-online'])
    expect(peers.find((peer) => peer.phoneId === 'peer-online')?.online).toBe(true)
    expect(peers.find((peer) => peer.phoneId === 'peer-offline')?.online).toBe(false)
    // 客户机用户同样看不到反控对端。
    await expect(
      handleRemoteRequest(server, 'remote.reversePeers', {}, phone, 'client'),
    ).rejects.toThrow('客户机用户不能管理远程电脑')
  })

  it('stopSession 停掉远程主机上正在跑的会话，缺主机或会话 id 时拒绝', async () => {
    const { server, calls } = await setup(true)
    expect(await request(server, 'remote.stopSession', { id: 'host-1', sessionId: 's1' })).toEqual({
      ok: true,
    })
    expect(calls).toContainEqual(['stopRunningSession', 'host-1', 's1'])
    await expect(request(server, 'remote.stopSession', { id: 'host-1' })).rejects.toThrow(
      '缺少要停止的会话',
    )
    await expect(request(server, 'remote.stopSession', { sessionId: 's1' })).rejects.toThrow(
      '缺少远程主机',
    )
  })
})
