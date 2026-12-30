/**
 * A 端（只当界面的电脑）的远程主机登记与连接管理。
 *
 * 这里只做三件事：把接入码换成一对凭据并加密存盘、按需把记录变成活的连接、
 * 把「这台机器现在能不能用」如实报给界面。业务调用不在这里绕一层，调用方
 * 直接拿 `connection(id).request(method, params)`——方法名与手机端是同一份表。
 *
 * 启动后自动连上登记表里的每台机器，不需要用户逐台点「连接」。连上之后
 * 靠链路心跳与每分钟一次的资源轮询维持在线；连不上时按退避持续重试，
 * 对端开机或网络恢复后自动回来。只有用户显式 `disconnect` 才停掉那条连接。
 */
import { randomUUID } from 'node:crypto'
import { seal, unseal } from '../companion/helpers'
import type { PersistedRemoteHost } from '../store-schema'
import type {
  RemoteDesktopFrame,
  RemoteDesktopInputEvent,
  RemoteDesktopStatus,
  RemoteDesktopTiles,
  RemoteHostLoad,
  RemoteHostView,
  RemoteRunningSession,
  RemoteSshFix,
  RemoteSshSettingsResult,
  RemoteSshTerminalResult,
  RemoteTerminalEvent,
  RunEvent,
} from '../../shared/types'
import { parseRemoteDesktopTiles } from './remote-desktop-tiles'
import type { Store } from '../store'
import {
  pairRemoteDesktop,
  pairRemoteDesktopByCode,
  RemotePilotLink,
  type RemoteCredentials,
  type RemoteTransport,
} from './remote-client'
import {
  parseRemoteCodePairing,
  parseRemotePairingText,
  type RemotePairingTarget,
} from './remote-pairing'
import { normalizeHostLoad, normalizeRunningSessions } from './remote-shape'
import {
  buildSshFix,
  normalizePlatform,
  normalizeTunnelProbe,
  resolveSshTerminalTarget,
} from './ssh-terminal'
import { looksLikeSshAlias, probeDirectSsh } from './relay-shell'
import {
  RELAY_TERMINAL_TIMEOUT_MS,
  RemoteTerminalManager,
  type DirectSshOpener,
  type TerminalExec,
} from './embedded-terminal'
import { runShellCommand } from '../companion/handlers/ssh'
import { looksLikeSshPublicKey, pilotSshPublicKey } from './ssh-key'

export type RemoteHostState = RemoteHostView['state']

/** 内嵌远程终端的外围依赖；测试里整体注入假实现。 */
export interface RemoteTerminalDeps {
  /** 目标是否 ssh 配置别名：别名由 ssh 自己解析地址，不做 TCP 探测。 */
  isAlias?: (target: string) => boolean
  /** 从控制端探测 SSH 端口是否可达。 */
  probe?: (target: string, port?: number) => Promise<boolean>
  /** 直连 ssh 子进程的启动器；默认 spawn 本机 ssh。测试里可注入假实现。 */
  directOpener?: DirectSshOpener
  /** 推送本机 SSH 公钥给对方；默认读 `~/.ssh/id_ed25519.pub`，没有就生成。测试可注入。 */
  publicKey?: () => string
  /** 终端事件（data / exit）回调：宿主接 broadcast 推给界面。 */
  onEvent?: (event: RemoteTerminalEvent) => void
  /**
   * 被控端推来的运行事件（与手机端同一份 `RunEvent`），附主机 id：
   * 宿主把它转成 `remote.event` 广播给界面，界面按 hostId + sessionId 过滤。
   */
  onAgentEvent?: (hostId: string, event: RunEvent) => void
  /** 经中继每条命令的超时；默认 120s（对端 ssh.exec 自身上限 600s）。 */
  relayTimeoutMs?: number
}

/**
 * 资源上报的间隔。
 *
 * 一分钟一次：调度需要看见「刚闲下来」，不需要看到毫秒级波动；每次采样在
 * 对端要读两个 CPU tick 快照（约 200ms），太频会变成负担。
 */
export const LOAD_POLL_MS = 60_000

/** 取一次资源最多等多久。超过就算一次上报失败，不让吊着的请求占着轮询。 */
const LOAD_TIMEOUT_MS = 8_000

/**
 * 第一次取资源失败后隔多久补测一次。
 *
 * 正常节奏是一分钟一轮，那套间隔是为「看见机器刚闲下来」定的；可一旦某一轮
 * 失败，就说明对端可能已经不在了，再等满一分钟才复查，用户这期间发出的请求
 * 只能一条条等超时。这里改成失败即补测：正常时不增加任何请求。
 */
export const LOAD_RETRY_MS = 5_000

/**
 * 第一次失败之后快速补测的边界：只在前几次失败时插这个短间隔。
 *
 * 补测是为了尽快拿到「刚闲下来」的数字；一旦连续几次都没有回应，再 5 秒
 * 一次也只是给对端加负担，改回正常的一分钟轮询即可。
 */
export const LOAD_FAILURES_TO_OFFLINE = 2

/**
 * 链路层还连着、但资源请求连续这么多次没有回应，才按「半开连接」重建。
 *
 * 为什么不沿用「两次就重连」：`system.load` 走的是同一条业务通道，对端跑满
 * 会话时长任务会把这条请求排在后面直到超时，而 socket 与心跳都是好的。
 * 原来那种判法会把一条能用的连接关掉、重连、再超时，侧栏就一直显示
 * 「连接已断开，正在重连」，用户看到的就是远程段每分钟刷新一次。
 * 真正的断开由链路的 onClose 与心跳判死立即上报（不经过这里），所以这里
 * 只兜「socket 开着但应用层再也不回」这种情况，阈值按分钟轮询放宽到 8 轮。
 */
export const LOAD_MISSES_TO_REBUILD = 8

/**
 * 断线后自动重连的间隔。
 *
 * 前两次快一些：中继满载踢人、桌面端瞬时抖动这类断线，一两秒就能重新握手，
 * 用户几乎看不到它掉过。之后逐步拉长，最后一档 60 秒一直重来：远程机器关机、
 * 重启、换网都是常态，它回来以后不需要用户再点一次「连接」。
 */
const RECONNECT_DELAYS_MS = [1_000, 3_000, 6_000, 12_000, 20_000, 30_000, 60_000]

interface LinkEntry {
  link: RemotePilotLink
  state: RemoteHostState
  /** 当前链路实际走的传输方式：同网段走 `lan`，否则走 `relay`。 */
  transport?: RemoteTransport
  error?: string
  connectedAt?: string
  /** 对端自报的最新一份资源状态。 */
  load?: RemoteHostLoad
  /** 上一次上报失败的原因。 */
  loadError?: string
  /** 连续失败次数，成功一次就清零。 */
  loadMisses?: number
  /** 轮询定时器；断线或断开时清掉。 */
  timer?: ReturnType<typeof setInterval>
  /** 上一次请求还没回来时不再叠一条。 */
  polling?: boolean
  /** 自动重连定时器；用户断开或重连成功时清掉。 */
  retryTimer?: ReturnType<typeof setTimeout>
  /** 已经自动重连过几次；成功一次就清零。 */
  retries?: number
  /** 资源请求失败后的补测定时器；成功一次或连接断开时清掉。 */
  loadRetryTimer?: ReturnType<typeof setTimeout>
  /**
   * 线上正在跑的会话，随每轮资源轮询附带的 `sessions.list` 刷新。
   * 请求失败时保留上一次成功的列表，直到下一次成功或断线。
   */
  progress?: RemoteRunningSession[]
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
  /** 每台机器最近一次「打开 SSH 终端」失败时算好的修复动作；只在内存里。 */
  private readonly sshFixes = new Map<string, RemoteSshFix>()
  /** 内嵌远程终端的会话表：直连 ssh 子进程与经中继的逐行终端都在这里。 */
  private readonly terminals: RemoteTerminalManager
  private readonly terminalDeps: RemoteTerminalDeps

  /**
   * `onChange` 在每次连接状态或资源上报变化后调一次：宿主用它把
   * `remote.changed` 推给界面，否则界面要等到用户下一次点击才看到新数字。
   */
  private readonly loadTimeoutMs: number
  private readonly loadRetryMs: number
  private readonly loadPollMs: number
  private readonly loadMissesToRebuild: number

  constructor(
    private readonly store: Store,
    private readonly onChange: () => void = () => {},
    timing: {
      loadTimeoutMs?: number
      loadRetryMs?: number
      loadPollMs?: number
      loadMissesToRebuild?: number
    } = {},
    /**
     * 反控开启后，被控端经这条链路发来的非 SSH 请求（`sessions.list` / `chat.send`…）；
     * 由宿主注入本机 CompanionServer 的方法表。缺失时只支持 `ssh.*`。
     */
    private readonly forwardReverse?: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<unknown>,
    /** 内嵌远程终端的外围依赖；默认 TCP 探测 + 本机 ssh 子进程 + 中继逐行回退。 */
    terminals: RemoteTerminalDeps = {},
  ) {
    this.terminalDeps = terminals
    this.terminals = new RemoteTerminalManager({
      emit: (event) => terminals.onEvent?.(event),
      ...(terminals.directOpener ? { directOpener: terminals.directOpener } : {}),
      ...(terminals.relayTimeoutMs ? { relayTimeoutMs: terminals.relayTimeoutMs } : {}),
    })
    this.loadTimeoutMs = timing.loadTimeoutMs ?? LOAD_TIMEOUT_MS
    this.loadRetryMs = timing.loadRetryMs ?? LOAD_RETRY_MS
    this.loadPollMs = timing.loadPollMs ?? LOAD_POLL_MS
    this.loadMissesToRebuild = timing.loadMissesToRebuild ?? LOAD_MISSES_TO_REBUILD
  }

  list(): RemoteHostView[] {
    return this.store.remoteHosts().map((host) => this.view(host))
  }

  private view(host: PersistedRemoteHost): RemoteHostView {
    const entry = this.links.get(host.id)
    return {
      id: host.id,
      deviceId: host.deviceId,
      // 用户改过名就显示别名；没改过显示对端自报的设备名。
      deviceName: host.alias || host.deviceName,
      relayHost: relayHostOf(host.relayUrl),
      addedAt: host.addedAt,
      kind: host.kind,
      ...(host.reverse === true ? { reverse: true } : {}),
      ...(host.lanHint ? { lanHint: host.lanHint } : {}),
      ...(entry?.transport ? { transport: entry.transport } : {}),
      state: entry?.state ?? 'idle',
      ...(entry?.error ? { error: entry.error } : {}),
      ...(entry?.connectedAt ? { connectedAt: entry.connectedAt } : {}),
      ...(entry?.load ? { load: entry.load } : {}),
      ...(entry?.loadError ? { loadError: entry.loadError } : {}),
      ...(entry?.state === 'online' && entry?.progress
        ? { runningSessions: entry.progress }
        : {}),
    }
  }

  /**
   * 用 B 端生成的接入码完成一次配对，并把凭据加密后落盘。
   *
   * 配对本轮在 B 端校验通过后直接返回（不再等 B 端人工点「允许」）；
   * `pairRemoteDesktop` 只等最终的 pair.accepted / pair.rejected。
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
    return this.storeCredentials(target, credentials, kind)
  }

  /** 唯一码直连：9 位唯一码 + 当前 6 位动态密码，不需要粘贴接入码。 */
  async pairByCode(code: string, password: string, name?: string): Promise<RemoteHostView> {
    const pairing = parseRemoteCodePairing({
      code,
      password,
      relayUrl: this.store.settingsView().relayUrl,
    })
    const credentials = await pairRemoteDesktopByCode(
      pairing.target,
      pairing.code,
      pairing.password,
      name ? { name } : {},
    )
    return this.storeCredentials(pairing.target, credentials, 'desktop')
  }

  private async storeCredentials(
    target: RemotePairingTarget,
    credentials: RemoteCredentials,
    kind: 'desktop' | 'cli',
  ): Promise<RemoteHostView> {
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
      ...(credentials.lanHint ? { lanHint: credentials.lanHint } : {}),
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
      ...(host.lanHint ? { lanHint: host.lanHint } : {}),
      token: unseal(host.tokenSealed),
      pcToPhone: keys.pcToPhone,
      phoneToPc: keys.phoneToPc,
    }
  }

  /**
   * 握手通过：记下这条链路实际走的传输方式，并把对端报的局域网地址回写到记录。
   *
   * 回写只为下一次连接省一跳：对端 IP 变了时 `welcome.lan` 会把过期地址刷新；
   * 本次走的是什么传输不影响已经建立的这条连接。
   */
  private handleWelcome(id: string, transport: RemoteTransport, lan: string[]): void {
    const entry = this.links.get(id)
    if (entry) entry.transport = transport
    const host = this.store.remoteHosts().find((item) => item.id === id)
    if (!host) return
    // 这次已经走局域网就连到当前的地址，不要被对端报的第一条换掉。
    const next = transport === 'lan' ? host.lanHint ?? lan[0] ?? '' : lan[0] ?? ''
    if (next === (host.lanHint ?? '')) return
    void this.store
      .setRemoteHostLanHint(id, next)
      .then(() => this.onChange())
      .catch(() => undefined)
  }

  /** 已连上就直接返回同一条连接，重复点击「连接」不会开出第二条中继房间。 */
  async connect(id: string): Promise<RemoteHostView> {
    const existing = this.links.get(id)
    if (existing?.state === 'online' && existing.link.connected) {
      return this.viewOf(id)
    }
    await this.dropLink(id)
    const credentials = this.credentialsFor(id)
    const link = new RemotePilotLink(credentials, {
      // 链路自己发现断了（或心跳判死）时回到这里，立刻进入自动重连，
      // 而不是让界面继续显示一个已经不通的「已连接」。
      onLost: (reason) => this.handleLost(id, reason),
      // 反控：被控端（A）反向发来的请求在这台电脑上执行；开关以本机记录为准。
      onRequest: (method, params) => this.handleReverseRequest(id, method, params),
      // 握手后回写实际传输方式与对端报的局域网地址。
      onWelcome: (info) => this.handleWelcome(id, info.transport, info.lan),
      // 被控端推来的运行事件：透传给界面，会话控制走上增量渲染而不是轮询。
      onAgentEvent: (event) => {
        try {
          this.terminalDeps.onAgentEvent?.(id, event)
        } catch {
          // 宿主广播失败不应影响这条链路。
        }
      },
    })
    const entry: LinkEntry = { link, state: 'connecting', retries: 0 }
    this.links.set(id, entry)
    try {
      await link.connect()
      entry.state = 'online'
      entry.connectedAt = new Date().toISOString()
      delete entry.error
      // 一上线就先问一次：调度第一次调用 `remote_pilot list` 时就能看到数字，
      // 不必等到一分钟后。
      this.startLoadWatch(id)
      // 状态变了要立刻推给界面：启动自动连接时窗口可能已经打开，
      // 不能等首次资源响应（或超时）才从「连接中」变成「已连接」。
      this.onChange()
    } catch (error) {
      entry.state = 'error'
      entry.error = error instanceof Error ? error.message : String(error)
      throw error
    }
    return this.viewOf(id)
  }

  /**
   * 启动时把所有已登记的主机连起来，不需要用户逐台点「连接」。
   *
   * 连不上的那台留在列表里（`error` + 原因）并按退避持续重试，对端稍后
   * 开机或网络恢复时自动转为在线；凭据解不开的那台不重试（重试同样解不开），
   * 也不挡住其它主机。显式 `disconnect` 的机器不受影响。
   */
  async autoConnectAll(): Promise<void> {
    const hosts = this.store.remoteHosts()
    await Promise.all(
      hosts.map(async (host) => {
        try {
          await this.connect(host.id)
        } catch (error) {
          const entry = this.links.get(host.id)
          if (!entry) return
          const message = error instanceof Error ? error.message : String(error)
          entry.state = 'error'
          entry.error = `暂时连不上，稍后自动重试：${message}`
          entry.retries = 0
          this.onChange()
          this.scheduleReconnect(host.id, entry)
        }
      }),
    )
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
    this.stopLoadWatch(id)
    this.links.delete(id)
    await this.terminals.closeHost(id).catch(() => undefined)
    if (entry?.retryTimer) clearTimeout(entry.retryTimer)
    await entry?.link.close().catch(() => undefined)
  }

  /**
   * 链路断了：对端重启、中继踢人、网络切换、心跳判死都走这里。
   *
   * 立刻从「在线」退到「连接中」并按退避自动重连，用户不需要自己点断开
   * 再连接。重连一直重试到成功为止，中间失败的原因写在 `error` 里。
   */
  private handleLost(id: string, reason: string): void {
    const entry = this.links.get(id)
    if (!entry || entry.state !== 'online') return
    this.stopLoadWatch(id)
    entry.state = 'connecting'
    entry.error = `连接已断开，正在重连：${reason}`
    entry.retries = 0
    // 断线后不再展示旧的「运行中」列表：对端可能已经把任务跑完或停掉，
    // 挂着一份过期进度会让人对着不存在的任务点「停止」。
    delete entry.progress
    // 这条 link 可能还挂着一个已经假死的 socket：不先关掉，下一次
    // `connect()` 会看到 channel 非空而直接返回，重连就成了空动作。
    void entry.link.close().catch(() => undefined)
    this.onChange()
    this.scheduleReconnect(id, entry)
  }

  private scheduleReconnect(id: string, entry: LinkEntry): void {
    const attempt = entry.retries ?? 0
    // 不设上限：最后一档间隔持续重试，对端开机或网络恢复后自动回到在线。
    // 用户显式断开走 `dropLink`，会把这里排下的定时器清掉。
    const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)]
    if (entry.retryTimer) clearTimeout(entry.retryTimer)
    const timer = setTimeout(() => {
      entry.retryTimer = undefined
      void this.retryConnect(id, entry).catch(() => undefined)
    }, delay)
    timer.unref?.()
    entry.retryTimer = timer
  }

  private async retryConnect(id: string, entry: LinkEntry): Promise<void> {
    // 期间用户可能已经断开或删除了这台主机：旧定时器不得作用到新连接上。
    if (this.links.get(id) !== entry) return
    entry.retries = (entry.retries ?? 0) + 1
    try {
      await entry.link.connect()
      if (this.links.get(id) !== entry) {
        await entry.link.close().catch(() => undefined)
        return
      }
      entry.state = 'online'
      entry.connectedAt = new Date().toISOString()
      delete entry.error
      delete entry.loadError
      delete entry.progress
      entry.loadMisses = 0
      entry.retries = 0
      this.startLoadWatch(id)
      this.onChange()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      entry.error = `重连失败，稍后自动重试：${message}`
      this.onChange()
      this.scheduleReconnect(id, entry)
    }
  }

  /** 开始定时自报：对端每分钟报一次资源，本机缓存住供调度读取。 */
  private startLoadWatch(id: string): void {
    this.stopLoadWatch(id)
    const entry = this.links.get(id)
    if (!entry) return
    const timer = setInterval(() => {
      // 这一次请求失败不能变成未处理的拒绝：失败本身已经写进 entry.loadError。
      void this.refreshLoad(id).catch(() => undefined)
    }, this.loadPollMs)
    // 别让一个只剩后台连接的进程吊着不退出。
    timer.unref?.()
    entry.timer = timer
    void this.refreshLoad(id).catch(() => undefined)
  }

  private stopLoadWatch(id: string): void {
    const entry = this.links.get(id)
    if (!entry) return
    if (entry.timer) {
      clearInterval(entry.timer)
      delete entry.timer
    }
    if (entry.loadRetryTimer) {
      clearTimeout(entry.loadRetryTimer)
      delete entry.loadRetryTimer
    }
  }

  /** 失败后快速补测一次：正常间隔下要再等一分钟才知道对端不在了。 */
  private scheduleLoadRetry(id: string, entry: LinkEntry): void {
    if (entry.loadRetryTimer) clearTimeout(entry.loadRetryTimer)
    const timer = setTimeout(() => {
      entry.loadRetryTimer = undefined
      void this.refreshLoad(id).catch(() => undefined)
    }, this.loadRetryMs)
    timer.unref?.()
    entry.loadRetryTimer = timer
  }

  /**
   * 问一次对端「你现在有多忙」。
   *
   * 返回值是这次刚拿到的快照（失败时是上一份）。失败不等于断线：链路是否
   * 活着由 socket 与心跳决定（`link.connected` 为 false 就是真断了，走
   * `handleLost` 立即重建）。socket 还连着时只记下 `loadError` 并继续轮询，
   * 因为对端跑满会话时这条请求会排在长任务后面，一次超时什么也说明不了。
   * 只有连续 `LOAD_MISSES_TO_REBUILD` 轮都没有任何回应，才按半开连接重建。
   */
  async refreshLoad(id: string): Promise<RemoteHostLoad | undefined> {
    const entry = this.links.get(id)
    if (!entry || entry.state !== 'online') return entry?.load
    if (entry.polling) return entry.load
    entry.polling = true
    try {
      const raw = await entry.link.request('system.load', {}, { timeoutMs: this.loadTimeoutMs })
      const load = normalizeHostLoad(raw)
      if (!load) throw new Error('对端没有返回可用的资源状态')
      entry.load = load
      delete entry.loadError
      entry.loadMisses = 0
      if (entry.loadRetryTimer) {
        clearTimeout(entry.loadRetryTimer)
        delete entry.loadRetryTimer
      }
      await this.refreshProgress(id, entry)
      this.onChange()
      return load
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      entry.loadError = message
      entry.loadMisses = (entry.loadMisses ?? 0) + 1
      // 链路已经没了：这时不必等满次数，直接重建。
      if (!entry.link.connected) {
        entry.loadMisses = 0
        this.handleLost(id, `连接已断开：${message}`)
        return entry.load
      }
      if (entry.loadMisses >= this.loadMissesToRebuild) {
        // 保留最后一次数字：界面能看见「上次说它在忙，之后就没消息了」，
        // 比直接清空更容易判断到底哪台机器失联了。
        entry.loadMisses = 0
        this.handleLost(id, `连续 ${this.loadMissesToRebuild} 次没有回应资源请求：${message}`)
        return entry.load
      }
      // 前几次失败隔几秒补测，而不是等下一次一分钟轮询；再往后按正常节奏，
      // 既不放弃这台机器，也不拿高频请求去打扰一个正忙的对端。
      if (entry.loadMisses < LOAD_FAILURES_TO_OFFLINE) {
        this.scheduleLoadRetry(id, entry)
      }
      this.onChange()
      return entry.load
    } finally {
      entry.polling = false
    }
  }

  /**
   * 附带问一次对端有哪些会话正在跑（`sessions.list`），写进 `entry.progress`。
   *
   * 超时与资源请求相同；失败只保留上一次成功的进度，不影响这一轮 load，
   * 也不计进 `loadMisses`——弱网下两个请求先后超时不该被当成对端失联。
   * 列表真的变了才通知上层（`onChange`）；断线后返回的回包直接丢掉。
   */
  private async refreshProgress(id: string, entry: LinkEntry): Promise<void> {
    try {
      const raw = await entry.link.request('sessions.list', {}, { timeoutMs: this.loadTimeoutMs })
      if (entry.state !== 'online' || this.links.get(id) !== entry) return
      const next = normalizeRunningSessions(raw)
      const before = entry.progress
      if (
        before &&
        before.length === next.length &&
        before.every((item, index) => {
          const other = next[index]
          return (
            other !== undefined &&
            item.id === other.id &&
            item.title === other.title &&
            item.workspaceName === other.workspaceName
          )
        })
      ) {
        return
      }
      entry.progress = next
      this.onChange()
    } catch {
      // 弱网或旧版对端：保留已有进度，等下一次轮询成功再更新。
    }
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

  /**
   * 停掉远程主机上正在跑的一条会话：转发对端 `chat.stop`。
   *
   * 管理面板「线上正在跑」列表的停止按钮与手机端 `remote.stopSession` 共用这一条，
   * 不在各自调用处重复拼 `link(id).request(...)`。
   */
  async stopRunningSession(id: string, sessionId: string): Promise<unknown> {
    return this.link(id).request('chat.stop', { sessionId })
  }

  /**
   * 远程桌面：先问对端 `remote-desktop` 插件是否已就绪。
   *
   * 抓屏与输入都是被控端插件的能力，两端都装了并启用才能开；这里只转发，
   * 不把「没装插件」当成链路错误，也不自己缓存结果——插件可能在期间被装/被停。
   */
  async remoteDesktopStatus(id: string): Promise<RemoteDesktopStatus> {
    const answer = await this.link(id).request('remoteDesktop.status', {})
    const record = answer && typeof answer === 'object' ? (answer as Record<string, unknown>) : {}
    const reason = String(record['reason'] ?? '')
    return {
      available: record['available'] === true,
      installed: record['installed'] === true,
      enabled: record['enabled'] === true,
      granted: record['granted'] === true,
      reason: (['ready', 'missing', 'disabled', 'unauthorized', 'invalid', 'no-host'].includes(reason)
        ? reason
        : 'no-host') as RemoteDesktopStatus['reason'],
      hint: typeof record['hint'] === 'string' ? record['hint'] : '',
      pluginId: typeof record['pluginId'] === 'string' ? record['pluginId'] : 'remote-desktop',
      permissions: Array.isArray(record['permissions'])
        ? record['permissions'].filter((item): item is string => typeof item === 'string')
        : [],
    }
  }

  /** 远程桌面：取一帧画面。图像大小由对端插件限额（中继单帧 1MB），这里只转发。 */
  async remoteDesktopScreen(
    id: string,
    options?: { maxWidth?: number; quality?: number; sinceId?: string },
  ): Promise<RemoteDesktopFrame> {
    const params: Record<string, unknown> = {}
    if (typeof options?.maxWidth === 'number') params['maxWidth'] = options.maxWidth
    if (typeof options?.quality === 'number') params['quality'] = options.quality
    if (typeof options?.sinceId === 'string' && options.sinceId) params['sinceId'] = options.sinceId.slice(0, 64)
    const answer = await this.link(id).request('remoteDesktop.screen', params)
    const record = answer && typeof answer === 'object' ? (answer as Record<string, unknown>) : {}
    const dataUrl = typeof record['dataUrl'] === 'string' ? record['dataUrl'] : ''
    const num = (value: unknown, fallback: number): number =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
    const width = num(record['width'], 1)
    const height = num(record['height'], 1)
    const frameId = typeof record['frameId'] === 'string' && record['frameId'] ? record['frameId'] : undefined
    const base = {
      width,
      height,
      screenWidth: num(record['screenWidth'], width),
      screenHeight: num(record['screenHeight'], height),
      scaleFactor: num(record['scaleFactor'], 1),
      ...(frameId ? { frameId } : {}),
      ...(record['locked'] === true ? { locked: true } : {}),
      ...(record['locked'] === true && typeof record['lockedInput'] === 'boolean'
        ? { lockedInput: record['lockedInput'] }
        : {}),
    }
    // 对端内容没变：只回一个空壳，调用方保留上一张图。
    if (record['unchanged'] === true) return { ...base, dataUrl: '', unchanged: true }
    // 分块增量：对端只回了变化块，没有整帧。
    const tiles = parseRemoteDesktopTiles(record['tiles'])
    if (tiles) return { ...base, dataUrl: '', unchanged: false, tiles }
    if (!dataUrl.startsWith('data:image/')) throw new Error('对端没有返回画面')
    return { ...base, dataUrl, unchanged: false }
  }

  /** 远程桌面：把一次鼠标/键盘事件转给对端注入（坐标是被控端逻辑屏幕坐标）。 */
  async remoteDesktopInput(id: string, event: RemoteDesktopInputEvent): Promise<{ ok: boolean }> {
    const params: Record<string, unknown> = { action: event.action }
    if (typeof event.x === 'number' && Number.isFinite(event.x)) params['x'] = event.x
    if (typeof event.y === 'number' && Number.isFinite(event.y)) params['y'] = event.y
    if (event.button === 'right') params['button'] = 'right'
    if (typeof event.key === 'string' && event.key) params['key'] = event.key
    if (typeof event.text === 'string' && event.text) params['text'] = event.text
    const scroll = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) ? Math.max(-1200, Math.min(1200, Math.round(value))) : undefined
    const deltaX = scroll(event.deltaX)
    const deltaY = scroll(event.deltaY)
    if (deltaX !== undefined) params['deltaX'] = deltaX
    if (deltaY !== undefined) params['deltaY'] = deltaY
    const answer = await this.link(id).request('remoteDesktop.input', params)
    const record = answer && typeof answer === 'object' ? (answer as Record<string, unknown>) : {}
    return { ok: record['ok'] === true }
  }

  isOnline(id: string): boolean {
    const entry = this.links.get(id)
    return Boolean(entry && entry.state === 'online' && entry.link.connected)
  }

  /**
   * 反控开关：控制端（B）请求被控端（A）写入 `reverse.set`。
   *
   * 以对端确认为准：请求成功才落盘，界面重开或进程重启后仍能回显；
   * 对端拒绝或断线时直接抛错，本地记录不变。
   */
  /**
   * 反控：控制端（B）把被控端（A）经配对通道反向发来的请求在本地执行。
   *
   * 只有本机记录里这台主机的 `reverse === true` 才处理：开关以本机（B）自己
   * 同意为准，对端不能替它打开，关掉后立刻拒绝。SSH 用 companion 的本地实现，
   * 其余方法交给宿主注入的 `forwardReverse`（本机 CompanionServer 方法表）。
   */
  private async handleReverseRequest(
    hostId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const host = this.store.remoteHosts().find((entry) => entry.id === hostId)
    if (!host || host.reverse !== true) throw new Error('没有开启反控，拒绝反向请求')
    if (method === 'ssh.tunnel') {
      // 反向场景里对端要连的是这台电脑的对外 SSH 目标，只认显式配置的
      // `PILOT_SSH_TUNNEL_TARGET`；不把 127.0.0.1 交给对端，否则它会连到自己。
      const target = (process.env['PILOT_SSH_TUNNEL_TARGET'] ?? '').trim()
      return target
        ? { available: true, target }
        : { available: false, reason: '反控端没有配置可对外连接的 SSH 隧道目标' }
    }
    if (method === 'ssh.exec') {
      const command = typeof params['command'] === 'string' ? params['command'].trim() : ''
      if (!command) throw new Error('缺少要执行的命令')
      const rawCwd = typeof params['cwd'] === 'string' ? params['cwd'].trim() : ''
      const rawTimeout = Number(params['timeoutMs'])
      const timeoutMs =
        Number.isFinite(rawTimeout) && rawTimeout > 0
          ? Math.min(Math.floor(rawTimeout), 600_000)
          : 60_000
      return runShellCommand(command, {
        ...(rawCwd ? { cwd: rawCwd } : {}),
        timeoutMs,
      })
    }
    if (!this.forwardReverse) throw new Error(`反控端不支持该操作：${method}`)
    return this.forwardReverse(method, params)
  }

  /**
   * 问被控端要它的操作系统（`device.info` 的 `platform`），返回认识的平台名。
   *
   * 新版 `ssh.tunnel` 已经带上平台；只有旧版对端没带时才补问这一下。
   * 拿不到、超时或对端不认识这个方法都当未知平台，不耽误用户看到接下来的指引。
   */
  private async remotePlatform(link: RemotePilotLink): Promise<string | undefined> {
    try {
      const info = await link.request('device.info', {}, { timeoutMs: 2_000 })
      const raw =
        info && typeof info === 'object'
          ? (info as Record<string, unknown>)['platform']
          : undefined
      return normalizePlatform(raw)
    } catch {
      return undefined
    }
  }

  /**
   * 在应用内的终端面板里开一条到远程电脑的终端。
   *
   * 优先局域网直连：对方 `ssh.tunnel` 给的目标 TCP 可达时，本机起 `ssh -tt`
   * 子进程直连（真正的 pty，vim / top 这类交互程序也能用）；直连连不上、本机
   * 没有 ssh、或对方没开 sshd 时回退到经中继的逐行终端（走已有 companion
   * 通道的 `ssh.exec`，不需要对端开 sshd）。两条路都返回 sessionId，界面挂上
   * 终端面板后收 `remote.terminal` 事件。
   */
  async openSshTerminal(id: string): Promise<RemoteSshTerminalResult> {
    const link = this.link(id)
    let raw: unknown
    try {
      raw = await link.request('ssh.tunnel', {}, { timeoutMs: 8_000 })
    } catch (error) {
      this.sshFixes.delete(id)
      throw new Error(
        `向对方查询 SSH 目标失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const probe = normalizeTunnelProbe(raw)
    const platform =
      probe.platform ?? (probe.available ? undefined : await this.remotePlatform(link))
    const resolved = platform ? { ...probe, platform } : probe
    // 对方开不了 SSH 时先算好「一键跳转授权页」的动作，界面在终端面板上显示按钮。
    const fix = buildSshFix(resolved)
    if (fix) this.sshFixes.set(id, fix)
    else this.sshFixes.delete(id)
    const port = probe.port

    let target: string | undefined
    let unresolved: Error | null = null
    try {
      target = resolveSshTerminalTarget(resolved)
    } catch (error) {
      // 没开 sshd / 只探到回环地址 / 没配 PILOT_SSH_TUNNEL_TARGET：直连这条路
      // 用不了，下面直接走中继。中继本身不依赖 sshd，仍能开出一个可用终端。
      target = undefined
      unresolved = error instanceof Error ? error : new Error(String(error))
    }

    if (target) {
      // ssh 配置别名由 ssh 自己解析地址，控制端做 TCP 探测只会得到「解析不到」，
      // 所以别名直接当可达，交给 ssh 自己连。
      const alias = (this.terminalDeps.isAlias ?? looksLikeSshAlias)(target)
      let reachable = alias
      if (!reachable) {
        try {
          reachable = await (this.terminalDeps.probe ?? probeDirectSsh)(target, port ?? 22)
        } catch {
          reachable = false
        }
      }
      if (reachable) {
        // 先把本机公钥推过去，用户只输一次密码就能免密直连。
        await this.pushSshPublicKey(link)
        try {
          const sessionId = await this.terminals.openDirect(id, target, port)
          this.sshFixes.delete(id)
          return { sessionId, target, ...(port ? { port } : {}), transport: 'direct' }
        } catch {
          // 本机没有 ssh、或子进程起不来：退回经中继的逐行终端。
        }
      }
    }

    try {
      return await this.openRelayTerminal(id, link, {
        ...(target ? { target } : {}),
        ...(port ? { port } : {}),
        ...(fix ? { fix } : {}),
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const hint = unresolved ? `（直连不可用：${unresolved.message}）` : ''
      throw new Error(`打开远程终端失败：${reason}${hint}`)
    }
  }

  /** 经中继的逐行终端：每条命令交给对端 `ssh.exec` 执行，不需要对端开 sshd。 */
  private async openRelayTerminal(
    id: string,
    link: RemotePilotLink,
    meta: { target?: string; port?: number; fix?: RemoteSshFix },
  ): Promise<RemoteSshTerminalResult> {
    const exec: TerminalExec = (command, cwd, timeoutMs) => {
      const budget = timeoutMs ?? RELAY_TERMINAL_TIMEOUT_MS
      return link.request(
        'ssh.exec',
        {
          command,
          ...(cwd ? { cwd } : {}),
          timeoutMs: budget,
        },
        { timeoutMs: budget + 5_000 },
      )
    }
    const sessionId = await this.terminals.openRelay(id, exec)
    return {
      sessionId,
      ...(meta.target ? { target: meta.target } : {}),
      ...(meta.port ? { port: meta.port } : {}),
      transport: 'relay',
      ...(meta.fix ? { fix: meta.fix } : {}),
    }
  }

  /** 界面挂好终端面板后调用：补发挂载之前攒下的输出。 */
  attachTerminal(sessionId: string): void {
    this.terminals.attach(sessionId)
  }

  /** 键盘输入：直连写到 ssh 子进程的 stdin，中继交给逐行终端处理。 */
  writeTerminal(sessionId: string, data: string): void {
    this.terminals.write(sessionId, data)
  }

  /** 关掉一条内嵌终端（标签页关闭按钮、断开连接、退出应用都会走到）。 */
  async closeTerminal(sessionId: string): Promise<void> {
    await this.terminals.close(sessionId)
  }

  /**
   * 把本机公钥追加到对方的 `~/.ssh/authorized_keys`（经 `ssh.authorizeKey`）。
   *
   * 直连终端前先推一次，用户只输一次密码就能免密直连；对方那条记录已经在里面时
   * 对端按 base64 主体去重。旧版对端不认识这个方法、或写不进去，都不影响打开终端。
   */
  private async pushSshPublicKey(link: RemotePilotLink): Promise<void> {
    try {
      const publicKey = (this.terminalDeps.publicKey ?? pilotSshPublicKey)()
      if (!looksLikeSshPublicKey(publicKey)) return
      await link.request('ssh.authorizeKey', { publicKey }, { timeoutMs: 4_000 })
    } catch {
      // 对端版本较旧 / 无权限 / 本机没有 ssh-keygen：静默跳过，沿用原有打开方式。
    }
  }

  /** 最近一次「打开 SSH 终端」失败时算好的修复动作；没有或后来成功了就是 null。 */
  sshFix(id: string): RemoteSshFix | null {
    return this.sshFixes.get(id) ?? null
  }

  /**
   * 让对方那台电脑打开它的系统授权设置页（macOS「共享」/ Windows「可选功能」）。
   *
   * 只把窗口带到对端前台；真正开启 SSH 还要对端电脑前的人点一下（macOS 要管理员
   * 授权），控制端不替它绕过这一步。旧版对端不认识这个方法时给一句可执行的指引。
   */
  async openSshSettings(id: string): Promise<RemoteSshSettingsResult> {
    const link = this.link(id)
    let raw: unknown
    try {
      raw = await link.request('ssh.openSettings', {}, { timeoutMs: 8_000 })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (detail.includes('不支持该操作')) {
        throw new Error(
          '对方那台 Pilot 版本较旧，不支持远程打开设置页；请在对方电脑上手动开启 SSH 服务，或升级那台 Pilot 后重试',
        )
      }
      throw new Error(`让对方打开设置页失败：${detail}`)
    }
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const platform = normalizePlatform(record['platform'])
    const reason = typeof record['reason'] === 'string' ? record['reason'].trim() : ''
    const hint = typeof record['hint'] === 'string' ? record['hint'].trim() : ''
    return {
      opened: record['opened'] === true,
      ...(platform ? { platform } : {}),
      ...(reason ? { reason } : {}),
      ...(hint ? { hint } : {}),
    }
  }

  /**
   * 给远程电脑改名：只改本机记录里的别名，不向对端发任何请求。
   * 传空字符串恢复显示对端自报的设备名。
   */
  async rename(id: string, name: string): Promise<RemoteHostView> {
    if (typeof name !== 'string') throw new Error('名称格式不正确')
    await this.store.renameRemoteHost(id, name)
    this.onChange()
    return this.viewOf(id)
  }

  async setReverse(id: string, enabled: boolean): Promise<RemoteHostView> {
    const link = this.link(id)
    await link.request('reverse.set', { enabled }, { timeoutMs: 10_000 })
    await this.store.setRemoteHostReverse(id, enabled)
    this.onChange()
    return this.viewOf(id)
  }

  async closeAll(): Promise<void> {
    const ids = [...this.links.keys()]
    await Promise.all([
      ...ids.map((id) => this.dropLink(id)),
      this.terminals.closeAll(),
    ])
  }
}
