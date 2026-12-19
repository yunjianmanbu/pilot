// 反控对端视图：被控端（A）把「已允许反控本机」的控制端（B）列给界面看。
//
// 方向是：B 连到 A，并在 B 的「远程 Pilot 管理」里打开反控 → B 发 `reverse.set` →
// A 侧这条配对记录（B 的 `StoredPhone`）被打上 `reverse: true`。A 自己的
// `remoteHosts` 只存 A 连出去的主机，不含 B，所以那一块要单独从配对记录里取。
import type { RemoteReversePeer } from '../../shared/types'
import type { StoredPhone } from './types'

/**
 * 从配对记录里筛出 `reverse === true` 的条目，按接入时间倒序（最近接入的在前）。
 * `isOnline` 由调用方给出（连接表在 CompanionServer 上，纯函数不碰它）。
 */
export function reversePeerViews(
  phones: Record<string, StoredPhone>,
  isOnline: (phoneId: string) => boolean,
): RemoteReversePeer[] {
  return Object.entries(phones)
    .filter(([, phone]) => phone.reverse === true)
    .map(([key, phone]) => {
      const phoneId = phone.phoneId || key
      return {
        phoneId,
        name: phone.name || phoneId,
        online: isOnline(phoneId),
        pairedAt: phone.pairedAt,
        lastSeen: phone.lastSeen,
      }
    })
    .sort((a, b) => (a.pairedAt < b.pairedAt ? 1 : a.pairedAt > b.pairedAt ? -1 : 0))
}
