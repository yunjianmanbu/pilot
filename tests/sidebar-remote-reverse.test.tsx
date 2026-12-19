/**
 * 被控端侧栏「反控本机的设备」可见性回归。
 *
 * 事故现场：远程 Mac 打开反控后，控制端的设备已经出现在「反控本机的设备」里，
 * 被控端停在某个工作区时侧栏里却完全看不到——`reversePeersShown` 与远程执行机
 * 共用了一条 `if (activeProject) return []`，反控段被工作区筛选一并清空。
 */
import { describe, expect, it } from 'vitest'
import type { RemoteHostView, RemoteReversePeer } from '../src/shared/types'
import { selectRemoteSidebarItems } from '../src/renderer/src/components/Sidebar'

function host(deviceName: string): RemoteHostView {
  return { id: `host-${deviceName}`, deviceName, relayHost: 'wss://relay', state: 'idle' } as RemoteHostView
}

function peer(name: string, phoneId = `phone-${name}`): RemoteReversePeer {
  return {
    phoneId,
    name,
    online: true,
    pairedAt: '2026-12-01T00:00:00.000Z',
    lastSeen: '2026-12-15T00:00:00.000Z',
  }
}

describe('sidebar remote section: 反控对端不随工作区筛选消失', () => {
  it('选中工作区时远程执行机隐藏，反控对端仍然显示', () => {
    const shown = selectRemoteSidebarItems([host('mac-mini-dev')], [peer('DESKTOP-AAA')], {
      activeProject: 'E:\\code\\agent\\manbu-agent-workspace',
      query: '',
    })
    expect(shown.hosts).toEqual([])
    expect(shown.reversePeers.map((item) => item.name)).toEqual(['DESKTOP-AAA'])
  })

  it('未选工作区时两类都显示', () => {
    const shown = selectRemoteSidebarItems([host('mac-mini-dev')], [peer('DESKTOP-AAA')], {
      activeProject: '',
      query: '',
    })
    expect(shown.hosts.map((item) => item.deviceName)).toEqual(['mac-mini-dev'])
    expect(shown.reversePeers.map((item) => item.name)).toEqual(['DESKTOP-AAA'])
  })

  it('搜索词只按设备名匹配两侧，且大小写不敏感', () => {
    const shown = selectRemoteSidebarItems(
      [host('mac-mini-dev'), host('mac-mini')],
      [peer('DESKTOP-AAA'), peer('Laptop-B')],
      { activeProject: '', query: '  mac ' },
    )
    expect(shown.hosts.map((item) => item.deviceName)).toEqual(['mac-mini-dev', 'mac-mini'])
    expect(shown.reversePeers).toEqual([])

    const peersOnly = selectRemoteSidebarItems(
      [host('mac-mini-dev')],
      [peer('DESKTOP-AAA'), peer('Laptop-B')],
      { activeProject: 'E:\\code\\other', query: 'laptop' },
    )
    expect(peersOnly.hosts).toEqual([])
    expect(peersOnly.reversePeers.map((item) => item.name)).toEqual(['Laptop-B'])
  })
})
