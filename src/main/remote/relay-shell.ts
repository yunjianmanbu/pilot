// 直连探测用小工具：判断被控端给的 SSH 目标能不能在控制端直接连上。
//
// 经中继的逐行终端本身在 `embedded-terminal.ts`（不再是系统终端里另起一个
// 回环客户端进程）；这里只留下探测与别名判断，供 `RemoteService` 决定
// 「先直连、连不上再经中继」。
import { connect } from 'node:net'

/** 直连探测的等待上限：TCP 握手没回应就按不可达处理，不再拖长用户等待。 */
export const DIRECT_PROBE_TIMEOUT_MS = 2_500

/** 把目标里的主机名拆出来：`user@[::1]` → `::1`。 */
export function sshHostOf(target: string): string {
  const at = target.lastIndexOf('@')
  const host = at >= 0 ? target.slice(at + 1) : target
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/**
 * 目标是不是 ssh_config 里的别名（`devbox` 这种没有点号的简写）。
 *
 * 这类目标的地址由 ssh 自己从配置里解析，控制端做 TCP 探测只会拿到「解析不到」，
 * 不能据此判定直连不通，所以别名不走中继回退，保持原来的直连行为。
 */
export function looksLikeSshAlias(target: string): boolean {
  const host = sshHostOf(target).toLowerCase()
  if (!host) return true
  if (host === 'localhost') return false
  if (host.includes(':')) return false
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false
  return !host.includes('.')
}

/** 从控制端直连探测目标的 SSH 端口是否可达；拒绝、超时、解析失败都算不可达。 */
export function probeDirectSsh(
  target: string,
  port = 22,
  timeoutMs = DIRECT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  const host = sshHostOf(target)
  if (!host || !Number.isFinite(port) || port <= 0) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const socket = connect({ host, port })
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}
