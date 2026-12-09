/**
 * A 端（只当界面的电脑）的远程主机登记与连接管理。
 *
 * 这里只做三件事：把接入码换成一对凭据并加密存盘、按需把记录变成活的连接、
 * 把「这台机器现在能不能用」如实报给界面。业务调用不在这里绕一层，调用方
 * 直接拿 `connection(id).request(method, params)`——方法名与手机端是同一份表。
 *
 * 连接是进程内的东西，进程重启后不自动重连：`relayUrl` 可能是内网地址，
 * 开机就往外连会让人以为机器在偷偷外联。用户点「连接」再连。
 */
import { randomUUID } from 'node:crypto'
import { seal, unseal } from '../companion/helpers'
import type { PersistedRemoteHost } from '../store-schema'
import type { RemoteHostView } from '../../shared/types'
import type { Store } from '../store'
import { pairRemoteDesktop, RemotePilotLink } from './remote-client'
import { parseRemotePairingText } from './remote-pairing'

export type RemoteHostState = RemoteHostView['state']

interface LinkEntry {
  link: RemotePilotLink
  state: RemoteHostState
  error?: string
  connectedAt?: string
}

interface SealedKeys {
  pcToPhone: string
  phoneToPc: string
}

/** `wss://host:port/path?x=y` → `wss://host:port`，只给界面看，不参与连接。 */
function relayHostOf(relayUrl: string): string {
  try {
    const url = new URL(relayUrl)
    return `${url.protocol}//${url.host}`
  } catch {
    return relayUrl
  }
}

export class RemoteService {
  private readonly links = new Map<string, LinkEntry>()

  constructor(private readonly store: Store) {}

  list(): RemoteHostView[] {
    return this.store.remoteHosts().map((host) => this.view(host))
  }

  private view(host: PersistedRemoteHost): RemoteHostView {
    const entry = this.links.get(host.id)
    return {
      id: host.id,
      deviceId: host.deviceId,
      deviceName: host.deviceName,
      relayHost: relayHostOf(host.relayUrl),
      addedAt: host.addedAt,
      kind: host.kind,
      state: entry?.state ?? 'idle',
      ...(entry?.error ? { error: entry.error } : {}),
      ...(entry?.connectedAt ? { connectedAt: entry.connectedAt } : {}),
    }
  }

  /**
   * 用 B 端生成的接入码完成一次配对，并把凭据加密后落盘。
   *
   * 配对本轮只在 B 端点了「允许」之后才会返回；`pairRemoteDesktop` 内部已经
   * 处理了 `pair.pending`，这里不重复实现等待逻辑。
   */
  async pair(linkText: string, name?: string): Promise<RemoteHostView> {
    return this.adopt(linkText, name, 'desktop')
  }

  /**
   * 登记码批准后控制端主动反连被控端。
   *
   * 与 `pair` 的唯一区别是 `kind: 'cli'`——它来自 `remote.enroll`，不是用户
   * 粘进来的接入码。配对本身仍然是同一条协议，所以凭据、幂等、落盘都复用。
   */
  async adopt(
    linkText: string,
    name: string | undefined,
    kind: 'desktop' | 'cli',
  ): Promise<RemoteHostView> {
    const target = parseRemotePairingText(linkText)
    const credentials = await pairRemoteDesktop(target, name ? { name } : {})
    const keys: SealedKeys = {
      pcToPhone: credentials.pcToPhone,
      phoneToPc: credentials.phoneToPc,
    }
    const record: PersistedRemoteHost = {
      // 同一台设备重新配对会替换旧记录（store 按 deviceId 去重），因此 id 只在
      // 首次配对时生成：第二次扫码后仍指向同一条，界面不会多出一行幽灵主机。
      id: this.existingIdFor(credentials.deviceId) ?? randomUUID(),
      deviceId: credentials.deviceId,
      deviceName: credentials.deviceName || target.deviceName || '远程电脑',
      relayUrl: credentials.relayUrl,
      access: credentials.access,
      room: credentials.room,
      roomKey: credentials.roomKey,
      phoneId: credentials.phoneId,
      tokenSealed: seal(credentials.token),
      keysSealed: seal(JSON.stringify(keys)),
      addedAt: new Date().toISOString(),
      kind,
    }
    await this.store.addRemoteHost(record)
    await this.dropLink(record.id)
    return this.view(record)
  }

  private existingIdFor(deviceId: string): string | undefined {
    return this.store.remoteHosts().find((host) => host.deviceId === deviceId)?.id
  }

  private credentialsFor(id: string) {
    const host = this.store.remoteHosts().find((entry) => entry.id === id)
    if (!host) throw new Error('这台远程电脑不在列表里，可能已经被移除')
    let keys: SealedKeys
    try {
      keys = JSON.parse(unseal(host.keysSealed)) as SealedKeys
    } catch {
      throw new Error('远程电脑的密钥无法解开，请在对方电脑上重新配对')
    }
    if (!keys?.pcToPhone || !keys?.phoneToPc) {
      throw new Error('远程电脑的密钥不完整，请重新配对')
    }
    return {
      relayUrl: host.relayUrl,
      access: host.access,
      room: host.room,
      roomKey: host.roomKey,
      deviceId: host.deviceId,
      deviceName: host.deviceName,
      phoneId: host.phoneId,
      token: unseal(host.tokenSealed),
      pcToPhone: keys.pcToPhone,
      phoneToPc: keys.phoneToPc,
    }
  }

  /** 已连上就直接返回同一条连接，重复点击「连接」不会开出第二条中继房间。 */
  async connect(id: string): Promise<RemoteHostView> {
    const existing = this.links.get(id)
    if (existing?.state === 'online' && existing.link.connected) {
      return this.viewOf(id)
    }
    await this.dropLink(id)
    const credentials = this.credentialsFor(id)
    const link = new RemotePilotLink(credentials)
    const entry: LinkEntry = { link, state: 'connecting' }
    this.links.set(id, entry)
    try {
      await link.connect()
      entry.state = 'online'
      entry.connectedAt = new Date().toISOString()
      delete entry.error
    } catch (error) {
      entry.state = 'error'
      entry.error = error instanceof Error ? error.message : String(error)
      throw error
    }
    return this.viewOf(id)
  }

  async disconnect(id: string): Promise<RemoteHostView> {
    await this.dropLink(id)
    return this.viewOf(id)
  }

  async remove(id: string): Promise<RemoteHostView[]> {
    await this.dropLink(id)
    await this.store.removeRemoteHost(id)
    return this.list()
  }

  private async dropLink(id: string): Promise<void> {
    const entry = this.links.get(id)
    this.links.delete(id)
    await entry?.link.close().catch(() => undefined)
  }

  private viewOf(id: string): RemoteHostView {
    const host = this.store.remoteHosts().find((entry) => entry.id === id)
    if (!host) throw new Error('这台远程电脑不在列表里，可能已经被移除')
    return this.view(host)
  }

  /** 取一条在线连接；未连接时把「点连接」这条要求说清楚，而不是抛底层错误。 */
  link(id: string): RemotePilotLink {
    const entry = this.links.get(id)
    if (!entry || entry.state !== 'online') {
      throw new Error('这台远程电脑还没有连接，请先点「连接」')
    }
    return entry.link
  }

  isOnline(id: string): boolean {
    const entry = this.links.get(id)
    return Boolean(entry && entry.state === 'online' && entry.link.connected)
  }

  async closeAll(): Promise<void> {
    const ids = [...this.links.keys()]
    await Promise.all(ids.map((id) => this.dropLink(id)))
  }
}
