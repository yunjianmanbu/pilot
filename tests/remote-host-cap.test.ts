// 集群规模上限：远程主机登记数从 8 提到 64，专员的远程主机勾选也同步到 64。
//
// 以前 8 台是写死的常量，一旦多台开发机 + Mac 构建机 + 云服务器节点一起配，
// 第 9 台直接被 `saveRemoteHosts` 拒掉。这里钉住两件事：
// 1. 64 台以内完整保留（读侧白名单不提前截断）；
// 2. 第 65 台被丢弃（护栏仍在，不是无上限）。
import { describe, expect, it } from 'vitest'
import {
  MAX_REMOTE_HOSTS,
  MAX_SPECIALIST_REMOTE_HOSTS,
  normalizeRemoteHosts,
  sanitizeSpecialist,
} from '../src/main/store-schema'

/** 一条能通过读侧白名单的最小远程主机记录；`index` 只用来保证 id/deviceId 唯一。 */
function hostRecord(index: number): Record<string, unknown> {
  const n = String(index).padStart(3, '0')
  return {
    id: `host-${n}`,
    deviceId: `device-${n}`,
    deviceName: `节点 ${n}`,
    relayUrl: 'wss://relay.example',
    phoneId: 'phone-1',
    tokenSealed: 'sealed-token',
    keysSealed: 'sealed-keys',
    addedAt: '2026-12-19T00:00:00.000Z',
  }
}

describe('远程主机规模上限 64', () => {
  it('两台一份的上限常量都是 64', () => {
    expect(MAX_REMOTE_HOSTS).toBe(64)
    expect(MAX_SPECIALIST_REMOTE_HOSTS).toBe(64)
  })

  it('读侧白名单保留 64 台、丢掉第 65 台与之后的记录', () => {
    const records = Array.from({ length: 70 }, (_, i) => hostRecord(i))
    const kept = normalizeRemoteHosts(records)
    expect(kept).toHaveLength(64)
    expect(kept[0]?.id).toBe('host-000')
    expect(kept[63]?.id).toBe('host-063')
  })

  it('专员远程勾选清单最多保留 64 条', () => {
    const ids = Array.from({ length: 70 }, (_, i) => `host-${String(i).padStart(3, '0')}`)
    const specialist = sanitizeSpecialist({
      name: '集群调度',
      remoteScope: 'selected',
      remoteHostIds: ids,
    })
    expect(specialist?.remoteHostIds).toHaveLength(64)
    expect(specialist?.remoteHostIds?.[63]).toBe('host-063')
  })
})
