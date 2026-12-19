// 「远程连接改名」服务层：别名只改本机显示名，不向对端发请求；view 里别名优先于对端自报的设备名。
import { describe, expect, it, vi } from 'vitest'
import { RemoteService } from '../src/main/remote/remote-service'
import type { Store } from '../src/main/store'
import type { PersistedRemoteHost } from '../src/main/store-schema'

function hostRecord(overrides: Partial<PersistedRemoteHost> = {}): PersistedRemoteHost {
  return {
    id: 'host-1',
    deviceId: 'device-1',
    deviceName: '对端自报的名字',
    relayUrl: 'wss://relay.example.test',
    access: 'paired',
    room: 'room-123456',
    roomKey: 'roomkey-1234567890',
    phoneId: 'phone-123',
    tokenSealed: 'p1:token',
    keysSealed: 'p1:keys',
    addedAt: '2026-11-01T00:00:00.000Z',
    kind: 'desktop',
    ...overrides,
  }
}

function serviceWithHosts(hosts: PersistedRemoteHost[]): {
  service: RemoteService
  renameRemoteHost: ReturnType<typeof vi.fn>
  onChange: ReturnType<typeof vi.fn>
} {
  const renameRemoteHost = vi.fn(async (id: string, name: string) => {
    const entry = hosts.find((item) => item.id === id)
    if (!entry) throw new Error('这台远程电脑不在列表里，可能已经被移除')
    const clean = name.trim()
    if (clean) entry.alias = clean
    else delete entry.alias
    return hosts
  })
  const store = { remoteHosts: () => hosts, renameRemoteHost } as unknown as Store
  const onChange = vi.fn()
  return { service: new RemoteService(store, onChange), renameRemoteHost, onChange }
}

describe('RemoteService.rename：远程连接改名', () => {
  it('写别名后返回的视图显示新名字，并通知界面刷新', async () => {
    const { service, renameRemoteHost, onChange } = serviceWithHosts([hostRecord()])
    const view = await service.rename('host-1', '  研发机 2 号  ')
    expect(renameRemoteHost).toHaveBeenCalledWith('host-1', '  研发机 2 号  ')
    expect(view.deviceName).toBe('研发机 2 号')
    expect(onChange).toHaveBeenCalledTimes(1)
    // 列表里的那条也同步换了名字。
    expect(service.list()[0]?.deviceName).toBe('研发机 2 号')
  })

  it('传空名清掉别名，恢复显示对端自报的设备名', async () => {
    const { service } = serviceWithHosts([hostRecord({ alias: '旧别名' })])
    const view = await service.rename('host-1', '')
    expect(view.deviceName).toBe('对端自报的名字')
    expect(service.list()[0]?.deviceName).toBe('对端自报的名字')
  })

  it('机器不在列表里时把存储层的错误带出来，不通知刷新', async () => {
    const { service, onChange } = serviceWithHosts([hostRecord()])
    await expect(service.rename('missing', '新名字')).rejects.toThrow('不在列表里')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('名称不是字符串时直接拒绝，不写存储', async () => {
    const { service, renameRemoteHost } = serviceWithHosts([hostRecord()])
    await expect(service.rename('host-1', 123 as unknown as string)).rejects.toThrow(
      '名称格式不正确',
    )
    expect(renameRemoteHost).not.toHaveBeenCalled()
  })
})
