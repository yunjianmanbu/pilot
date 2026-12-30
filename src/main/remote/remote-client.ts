/**
 * A 端（只当界面的机器）通过中继驱动 B 端（执行机）。
 *
 * 这条路走的是手机端已经跑通的同一条链路：中继房间只做盲转发，业务帧是
 * E2E 加密信封，因此这里能复用的正是 `companion/crypto.ts` 那套对称实现——
 * B 端用 `derivePairKeys` 派生的两把密钥，A 端用同一个函数得到同样的两把。
 *
 * 与 `companion/relay.ts` 的区别只有角色：那里是 host 接手机，这里是 phone
 * 连别人的 host。所以握手帧（pair.join / hello / hello.proof）逐字对齐
 * `companion/handlers/handshake.ts`，而不是另造一套轻量协议。
 */
import { WebSocket } from 'ws'
import {
  createKeyPair,
  decryptPayload,
  derivePairKeys,
  encryptPayload,
  randomSecret,
  tokenProof,
} from '../companion/crypto'
import { PUBLIC_KEY_RE } from '../companion/constants'
import { relayDeviceInfo } from '../companion/device-info'
import type { RunEvent } from '../../shared/types'
import { relayLaneUrl, type RelayLane } from '../../shared/relay'
import type { RemotePairingTarget } from './remote-pairing'

const CONNECT_TIMEOUT_MS = 15_000
const HANDSHAKE_TIMEOUT_MS = 20_000
const REQUEST_TIMEOUT_MS = 60_000
const DEFAULT_HEARTBEAT_MS = 25_000
/**
 * 连续这么多个心跳周期没收到 `pong` 就判定链路已假死。
 *
 * 中继收到 phone 的 `ping` 一定会回一行 `pong`（主机离线时由中继自己回），
 * 所以连续三次收不到只剩一种解释：这条 TCP 事实上已经不通了。内核要等好
 * 几分钟才报错，期间所有请求都只是超时，界面上看起来就是「连上了却什么都不
 * 动」——用户只能自己去点断开再连接。
 */
const DEFAULT_HEARTBEAT_MISS_LIMIT = 3
const CLOSE_GRACE_MS = 1_000
const PROTOCOL_VERSION = 2
/**
 * 在第一条中继通道（`/desktop`）上等被控端握手的时间。
 *
 * 正常握手只要一个往返；这里短等是为了让只在旧房间通道上有房间的老被控端
 * （如 pilot serve 0.1.72）尽快落到回退那一步，而不是先让人白等满 20 秒。
 */
const DESKTOP_LANE_HANDSHAKE_MS = 6_000

/**
 * 「换一条通道再试一次」才有意义的失败：中继那一层没连上，或者房间建好了却
 * 没有电脑回话。新版被控端在 `/desktop` 与旧房间通道上各开一份同号房间，
 * 旧版只在旧的房间通道（`/connector`）上开、旧版中继器也没有 `/desktop`，
 * 这两种情况都会落在这里。
 *
 * 电脑回了话却拒绝（令牌不对、版本过旧）不属于这一类：换通道一样被拒。
 */
class LaneUnavailableError extends Error {}

function laneUnavailable(error: unknown): Error {
  return new LaneUnavailableError(error instanceof Error ? error.message : String(error))
}

function isLaneUnavailable(error: unknown): boolean {
  return error instanceof LaneUnavailableError
}

type Frame = Record<string, unknown>

export interface RemoteCredentials {
  relayUrl: string
  access: string
  room: string
  roomKey: string
  deviceId: string
  deviceName: string
  phoneId: string
  /** 配对令牌。只在这里出现一次，后续用 challenge/proof 证明持有它。 */
  token: string
  /** 收方向密钥（base64url）。 */
  pcToPhone: string
  /** 发方向密钥（base64url）。 */
  phoneToPc: string
  /**
   * 局域网直连地址（`ws://<ip>:<port>/ws`）。来自接入码的 `l` 或上次握手时
   * 对端报的 `welcome.lan`；同网段时先连它，不通再回退中继房间。
   */
  lanHint?: string
}

/** 控制端到被控端实际走的传输方式：同网段走 `lan`，否则走 `relay`。 */
export type RemoteTransport = 'lan' | 'relay'

export interface RemoteRequestOptions {
  timeoutMs?: number
}

interface Waiter {
  predicate: (frame: Frame) => boolean
  resolve: (frame: Frame) => void
  reject: (error: Error) => void
}

/**
 * 一条中继上的 phone 连接：负责 `relay.hello`、`relay.frame` 拆包，以及把
 * 收到的帧按注册顺序交给等待者。只有一个消费者（`run` 循环），避免两处
 * 同时 shift 同一个队列。
 */
class RelayPhoneChannel {
  private socket: WebSocket | null = null
  /** 心跳间隔与判死阈值；默认是经验值，测试会调小。 */
  private readonly heartbeatMs: number
  private readonly heartbeatMissLimit: number
  private readonly waiters: Waiter[] = []
  private failure: Error | null = null
  private closed = false
  private earlyFail: ((error: Error) => void) | null = null
  /** 最近几帧的类型，只用于让超时错误说明中继到底回了什么。 */
  private readonly trace: string[] = []
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private readonly listeners = new Set<(frame: Frame) => void>()
  /** 从上次收到 `pong` 起发过几个心跳。收到 `pong` 即清零。 */
  private missedPongs = 0
  /** 本机主动关闭：上层不该把它当成断线去重连。 */
  private manualClose = false
  private readonly closeListeners = new Set<(error: Error | null) => void>()
  /**
   * 是否包一层 `relay.frame`。只有中继房间才需要：局域网直连就是被控端
   * 自己的 `/ws`，那边 `handleFrame` 读的是裸业务帧，包起来会被当成未知类型。
   */
  private relayed = true

  /** 走哪条中继通道：`desktop` 是远程桌面的隔离通道，`relay` 是旧的房间通道。 */
  private readonly lane: RelayLane

  constructor(
    timing: { heartbeatMs?: number; heartbeatMissLimit?: number } = {},
    lane: RelayLane = 'desktop',
  ) {
    this.heartbeatMs = timing.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
    this.heartbeatMissLimit = timing.heartbeatMissLimit ?? DEFAULT_HEARTBEAT_MISS_LIMIT
    this.lane = lane
  }

  /**
   * 连上中继并完成 `relay.hello`，返回时房间已经就绪。
   *
   * 默认走 `/desktop`；`relay` 是旧版被控端与旧版中继器上唯一存在的房间
   * 通道，只在回退时用（见 `RemotePilotLink.connectRelay()`）。
   */
  static async open(
    target: RemotePairingTarget,
    timing: { heartbeatMs?: number; heartbeatMissLimit?: number } = {},
    lane: RelayLane = 'desktop',
  ): Promise<RelayPhoneChannel> {
    const channel = new RelayPhoneChannel(timing, lane)
    await channel.connect(target)
    return channel
  }

  private connect(target: RemotePairingTarget): Promise<void> {
    // 没有房间号＝局域网直连：`pairing.ts:100-108` 只有走中继时才写 `x`/`h`，
    // 那种接入码里的 `r` 就是被控端自己的 `/ws`。这条路上不存在中继那一层，
    // 所以不握手 `relay.hello`、不等 `relay.ready`、也不包 `relay.frame`。
    this.relayed = Boolean(target.room && target.roomKey)
    // 远程桌面不借手机的房间通道：走中继器的 /desktop 通道，被控端在那边
    // 有一份同房间号的双生房间（companion/handlers/pairing.ts 的 ensureRelayRoom）。
    // 回退时改用旧房间通道（`lane === 'relay'`）：旧版被控端只在那里开房间。
    const laneUrl = this.relayed ? relayLaneUrl(target.relayUrl, this.lane) : ''
    const socketUrl = laneUrl || target.relayUrl
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(socketUrl)
      this.socket = socket
      let settled = false
      const settle = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.earlyFail = null
        if (error) {
          this.failure ??= error
          reject(error)
          return
        }
        resolve()
      }
      const timer = setTimeout(() => {
        const seen = this.trace.length ? `（中继回了：${this.trace.join(', ')}）` : '（中继没有回任何帧）'
        settle(new Error(`连接中继超时${seen}`))
        try {
          socket.terminate()
        } catch {
          // ignore
        }
      }, CONNECT_TIMEOUT_MS)
      timer.unref?.()
      // 中继可能直接拒连（房间密钥不对、满载、开了严格准入），此时必须
      // 立刻失败而不是等到超时——否则用户只看到「超时」猜不出原因。
      this.earlyFail = settle
      socket.once('error', (error) => settle(new Error(`连接中继失败：${error.message}`)))
      socket.once('open', () => {
        if (!this.relayed) {
          settle()
          this.start()
          return
        }
        socket.send(
          JSON.stringify({
            type: 'relay.hello',
            role: 'phone',
            room: target.room,
            key: target.roomKey,
            protocol: 1,
            // 中继控制台里「谁在控制这台电脑」靠它区分机型与客户端版本。
            device: relayDeviceInfo(),
            ...(target.access ? { access: target.access } : {}),
          }),
        )
        const ready = this.waitFor(
          (frame) => frame['type'] === 'relay.ready',
          CONNECT_TIMEOUT_MS,
          '等待中继确认房间超时',
        )
        ready.then(
          () => {
            settle()
            this.start()
          },
          (error: Error) => settle(error),
        )
      })
      socket.on('message', (data) => this.ingest(data))
      socket.on('close', () => {
        this.closed = true
        const error = this.failure ?? new Error('中继连接已关闭')
        this.earlyFail?.(error)
        this.failure = error
        for (const waiter of this.waiters.splice(0)) waiter.reject(error)
        const reported = this.manualClose ? null : error
        for (const listener of this.closeListeners) {
          try {
            listener(reported)
          } catch {
            // 一个订阅者出错不该影响其余清理。
          }
        }
        this.closeListeners.clear()
      })
      socket.on('error', () => {
        // `close` 之后还会来一次；真正的信息在 close 上。
      })
    })
  }

  /**
   * 每帧到达即分发。这里刻意没有队列：连接阶段的 `relay.ready` 和
   * `pair.accepted` 都必须在 `run` 循环启动之前就能被等待者拿到，
   * 否则就只能等到超时（这正是第一版写成队列时踩的坑）。
   */
  private ingest(data: WebSocket.RawData): void {
    let frame: Frame
    try {
      frame = JSON.parse(data.toString()) as Frame
    } catch {
      return
    }
    if (!frame || typeof frame !== 'object') return
    const type = typeof frame['type'] === 'string' ? frame['type'] : '?'
    this.trace.push(type)
    if (this.trace.length > 6) this.trace.shift()
    if (type === 'pong') {
      // 心跳回执只用于链路判活，不进业务等待队列。
      this.missedPongs = 0
      return
    }
    if (type === 'relay.error') {
      const message =
        typeof frame['message'] === 'string' ? frame['message'] : '中继拒绝了这条连接'
      // `fatal` 为假表示中继暂时满载，退避重连仍有意义；这里只负责让
      // 当前这次连接失败原因可见。
      this.earlyFail?.(new Error(message))
    }
    if (this.deliver(frame)) return
    for (const listener of this.listeners) {
      try {
        listener(frame)
      } catch {
        // 一个订阅者出错不该让整条连接停摆。
      }
    }
  }

  /** 业务帧：中继要 `relay.frame` 包裹，局域网直连就是裸帧。 */
  sendBusiness(data: Frame): void {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('中继连接不可用')
    socket.send(JSON.stringify(this.relayed ? { type: 'relay.frame', data } : data))
  }

  onFrame(listener: (frame: Frame) => void): void {
    this.listeners.add(listener)
  }

  /**
   * 最近几帧的类型。只给失败诊断用：区分「对端没回」与「回了但解不开」
   * ——后者以前是静默丢弃，界面上只看到一句「等待电脑回应超时」。
   */
  recentTypes(): string[] {
    return [...this.trace]
  }

  waitFor(
    predicate: (frame: Frame) => boolean,
    timeoutMs: number,
    label = '等待电脑回应超时',
  ): Promise<Frame> {
    return new Promise<Frame>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const waiter: Waiter = {
        predicate,
        resolve: (frame) => {
          clearTimeout(timer)
          resolve(frame)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      }
      timer = setTimeout(() => {
        const at = this.waiters.indexOf(waiter)
        if (at >= 0) this.waiters.splice(at, 1)
        reject(new Error(label))
      }, timeoutMs)
      timer.unref?.()
      // 连接已经断开时不要再等满超时。
      if (this.closed || this.failure) {
        clearTimeout(timer)
        reject(this.failure ?? new Error('中继连接已关闭'))
        return
      }
      // 入队放在定时器就绪之后：`deliver` 只可能在入队之后同步调用 `resolve`。
      this.waiters.push(waiter)
    })
  }

  private start(): void {
    this.heartbeat = setInterval(() => {
      if (this.missedPongs >= this.heartbeatMissLimit) {
        this.dropDead(
          new Error(
            `与中继的链路已连续 ${this.heartbeatMissLimit} 个心跳没有回应（约 ${Math.round(
              (this.heartbeatMs * this.heartbeatMissLimit) / 1000,
            )} 秒）`,
          ),
        )
        return
      }
      try {
        this.sendBusiness({ type: 'ping', t: Date.now() })
        this.missedPongs += 1
      } catch {
        // 心跳失败由 close / 下一次请求暴露。
      }
    }, this.heartbeatMs)
    this.heartbeat.unref?.()
  }

  /**
   * 链路假死：socket 还挂着，但对面已经不再回任何东西。
   *
   * 只标记原因并 terminate，清理统一走 `close` 事件——等待者与上层订阅者
   * 都只在那一处被通知，避免出现两条清理路径。
   */
  private dropDead(error: Error): void {
    this.failure ??= error
    try {
      this.socket?.terminate()
    } catch {
      // ignore
    }
  }

  /**
   * 连接关闭后通知一次；`error` 为 `null` 表示本机主动关闭。
   *
   * `RemotePilotLink` 用它把「断链」交给上层决定要不要重连。
   */
  onClose(listener: (error: Error | null) => void): void {
    if (this.closed) {
      listener(this.manualClose ? null : (this.failure ?? new Error('中继连接已关闭')))
      return
    }
    this.closeListeners.add(listener)
  }

  /** 把帧交给第一个认领它的等待者；返回是否有人认领。 */
  private deliver(frame: Frame): boolean {
    for (let index = 0; index < this.waiters.length; index += 1) {
      const waiter = this.waiters[index]
      if (!waiter || !waiter.predicate(frame)) continue
      this.waiters.splice(index, 1)
      waiter.resolve(frame)
      return true
    }
    return false
  }

  async close(): Promise<void> {
    this.manualClose = true
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    const socket = this.socket
    this.socket = null
    if (!socket || socket.readyState === WebSocket.CLOSED) return
    const done = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          socket.terminate()
        } catch {
          // ignore
        }
        resolve()
      }, CLOSE_GRACE_MS)
      timer.unref?.()
      socket.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    try {
      socket.close()
    } catch {
      // ignore
    }
    await done
  }
}

/**
 * 一次性配对：用 B 端生成的接入码换回令牌与两把方向密钥。
 *
 * 连接用完即弃——配对那条 socket 不承载业务，B 端 `consumeOffer` 之后这条
 * 二维码就失效了（`handshake.ts:134`），重连必须走 `hello` 挑战式握手。
 */
export async function pairRemoteDesktop(
  target: RemotePairingTarget,
  options: { name?: string } = {},
): Promise<RemoteCredentials> {
  return completeRemotePairing(target, options, null)
}

/** 唯一码直连配对：9 位唯一码 + 当前动态密码，不走一次性接入码。 */
export async function pairRemoteDesktopByCode(
  target: RemotePairingTarget,
  code: string,
  password: string,
  options: { name?: string } = {},
): Promise<RemoteCredentials> {
  return completeRemotePairing(target, options, { code, password })
}

async function completeRemotePairing(
  target: RemotePairingTarget,
  options: { name?: string },
  codeJoin: { code: string; password: string } | null,
): Promise<RemoteCredentials> {
  // 先走 `/desktop`；旧版被控端只在旧房间通道上有房间，换通道再配一次。
  try {
    return await attemptRemotePairing(target, options, codeJoin, 'desktop')
  } catch (error) {
    if (!isLaneUnavailable(error)) throw error
    return attemptRemotePairing(target, options, codeJoin, 'relay')
  }
}

/** 在一条中继通道上走完配对；两条通道之间只有房间所在的通道不同。 */
async function attemptRemotePairing(
  target: RemotePairingTarget,
  options: { name?: string },
  codeJoin: { code: string; password: string } | null,
  lane: RelayLane,
): Promise<RemoteCredentials> {
  const keyPair = createKeyPair()
  const phoneId = randomSecret(12)
  let channel: RelayPhoneChannel
  try {
    channel = await RelayPhoneChannel.open(target, {}, lane)
  } catch (error) {
    throw laneUnavailable(error)
  }
  try {
    const firstHandshakeMs =
      lane === 'desktop' && target.room && target.roomKey
        ? DESKTOP_LANE_HANDSHAKE_MS
        : HANDSHAKE_TIMEOUT_MS
    const result = channel.waitFor(
      (frame) => frame['type'] === 'pair.accepted' || frame['type'] === 'pair.rejected',
      firstHandshakeMs,
      '等待电脑完成配对超时',
    )
    channel.sendBusiness({
      type: 'pair.join',
      ...(codeJoin ? codeJoin : { lookup: target.lookup }),
      phoneId,
      name: options.name?.trim() || 'Pilot 桌面端',
      phonePub: keyPair.publicBase64,
      platform: 'desktop',
      protocol: PROTOCOL_VERSION,
    })
    // B 端校验通过后直接回 pair.accepted，不再有等待桌面确认的 pair.pending 帧。
    // 等不到回应：房间里没有电脑，旧版被控端在另一条通道上。
    const frame = await result.catch((error: unknown) => {
      throw laneUnavailable(error)
    })
    if (frame['type'] === 'pair.rejected') {
      throw new Error(
        typeof frame['reason'] === 'string' ? frame['reason'] : '电脑拒绝了这次配对',
      )
    }
    // 唯一码模式下 B 端不在接入码里给公钥，从 pair.accepted 顶层的 hostPublicKey 取。
    const hostPublicKey = codeJoin
      ? typeof frame['hostPublicKey'] === 'string'
        ? frame['hostPublicKey']
        : ''
      : target.hostPublicKey
    if (codeJoin && !PUBLIC_KEY_RE.test(hostPublicKey)) {
      throw new Error('电脑返回的公钥不正确')
    }
    const keys = derivePairKeys(keyPair.privateKey, hostPublicKey, target.secret)
    const opened = decryptPayload(keys.pcToPhone, frame['payload'])
    const value = opened.value as Record<string, unknown>
    const token = value['token']
    if (typeof token !== 'string' || !token) throw new Error('配对回应缺少令牌')
    const deviceId =
      (typeof value['deviceId'] === 'string' && value['deviceId']) ||
      (typeof frame['deviceId'] === 'string' && frame['deviceId']) ||
      target.deviceId
    if (!deviceId) throw new Error('配对回应缺少设备标识')
    return {
      relayUrl: target.relayUrl,
      access: target.access,
      room: target.room,
      roomKey: target.roomKey,
      deviceId,
      deviceName:
        typeof value['deviceName'] === 'string' && value['deviceName']
          ? value['deviceName']
          : target.deviceName,
      phoneId,
      token,
      pcToPhone: keys.pcToPhone.toString('base64url'),
      phoneToPc: keys.phoneToPc.toString('base64url'),
      ...(target.lanHint ? { lanHint: target.lanHint } : {}),
    }
  } finally {
    await channel.close()
  }
}

/** 已配对之后的常连通道：握手一次，之后按 `method` 收发。 */
export interface RemoteLinkOptions {
  /**
   * 链路非本机主动断开时调一次。
   *
   * 上层据此决定要不要重连：中继满载踢人、被控端重启、网络切换都走这里，
   * 而不是让界面一直显示「已连接」直到下一次请求超时。
   */
  onLost?: (reason: string) => void
  /** 心跳间隔，默认 25 秒；调小仅用于测试。 */
  heartbeatMs?: number
  /** 连续多少个心跳无回执判定假死，默认 3。 */
  heartbeatMissLimit?: number
  /**
   * 被控端反向发来的请求（反控开启后 A → B）。返回值作为 `data` 回给对端；
   * 抛错时只把错误文本回给对端，不把异常带崩这条链路。
   */
  onRequest?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>
  /**
   * 握手通过后调一次：实际走的传输方式（局域网/中继）与对端当前报的局域网地址。
   * 上层据此把 `welcome.lan` 回写到主机记录，下次直接从局域网起连。
   */
  onWelcome?: (info: { transport: RemoteTransport; lan: string[] }) => void
  /**
   * 被控端推来的运行事件，与手机端收到的 `{ type: 'event', data }` 是同一份载荷：
   * 正文/推理增量、工具调用与结果、运行结束等。控制端据此做实时渲染，
   * 不必再靠定时拉整份历史来发现变化。
   */
  onAgentEvent?: (event: RunEvent) => void
}

export class RemotePilotLink {
  private channel: RelayPhoneChannel | null = null
  private outSeq = 1
  private inSeq = 0
  private counter = 0
  /** 本机正在主动关闭：此时 `close` 事件不是断线。 */
  private closing = false
  /** 当前这条连接实际走的传输方式。 */
  private transportValue: RemoteTransport = 'relay'
  /** 收到了几条加密业务帧、其中多少条解不开；只用于失败诊断。 */
  private messageFrames = 0
  private decryptFailed = 0
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()

  constructor(
    private readonly credentials: RemoteCredentials,
    private readonly handlers: RemoteLinkOptions = {},
  ) {}

  get connected(): boolean {
    return Boolean(this.channel)
  }

  get transport(): RemoteTransport {
    return this.transportValue
  }

  async connect(): Promise<void> {
    if (this.channel) return
    this.closing = false
    const timing: { heartbeatMs?: number; heartbeatMissLimit?: number } = {}
    if (this.handlers.heartbeatMs !== undefined) timing.heartbeatMs = this.handlers.heartbeatMs
    if (this.handlers.heartbeatMissLimit !== undefined) {
      timing.heartbeatMissLimit = this.handlers.heartbeatMissLimit
    }
    // 中继目标：房间号 + 房间密钥 + 准入码，走 relay.hello 那一层。
    const relayTarget: RemotePairingTarget = {
      relayUrl: this.credentials.relayUrl,
      access: this.credentials.access,
      room: this.credentials.room,
      roomKey: this.credentials.roomKey,
      deviceId: this.credentials.deviceId,
      deviceName: this.credentials.deviceName,
      lookup: '',
      secret: '',
      hostPublicKey: '',
    }
    const lan = this.credentials.lanHint
    if (lan) {
      // 局域网优先：`lanHint` 就是被控端自己的 `/ws`，同网段时不必绕中继。
      // 连不上（跨网段 / IP 已变）时把两边的失败原因一起抛出，界面才看得出
      // 是地址过期还是中继不通。
      const lanTarget: RemotePairingTarget = {
        ...relayTarget,
        relayUrl: lan,
        access: '',
        room: '',
        roomKey: '',
      }
      try {
        await this.openChannel(lanTarget, timing, 'lan')
        return
      } catch (lanError) {
        const lanMessage = lanError instanceof Error ? lanError.message : String(lanError)
        if (!this.credentials.room || !this.credentials.roomKey) {
          throw new Error(`局域网直连失败：${lanMessage}`)
        }
        try {
          await this.connectRelay(relayTarget, timing)
          return
        } catch (relayError) {
          const relayMessage =
            relayError instanceof Error ? relayError.message : String(relayError)
          throw new Error(`局域网直连失败（${lanMessage}），中继连接也失败（${relayMessage}）`)
        }
      }
    }
    await this.connectRelay(relayTarget, timing)
  }

  /**
   * 走中继连上电脑：先试 `/desktop`，不行就换回旧房间通道再试一次。
   *
   * 新版被控端在两条通道上各开一份同号房间，所以新对端第一次就能握上；
   * 旧版被控端（例如 pilot serve 0.1.72）与旧版中继器只有旧的房间通道，
   * `/desktop` 这一跳要么连不上、要么房间建好了却没人回话——换回去就能连。
   * 电脑回了话却拒绝（令牌不对、版本过旧）时不换通道。
   */
  private async connectRelay(
    relayTarget: RemotePairingTarget,
    timing: { heartbeatMs?: number; heartbeatMissLimit?: number },
  ): Promise<void> {
    try {
      await this.openChannel(relayTarget, timing, 'relay', 'desktop')
    } catch (error) {
      if (!isLaneUnavailable(error)) throw error
      const desktopMessage = error instanceof Error ? error.message : String(error)
      try {
        await this.openChannel(relayTarget, timing, 'relay', 'relay')
      } catch (legacyError) {
        const legacyMessage =
          legacyError instanceof Error ? legacyError.message : String(legacyError)
        throw new Error(`远程桌面通道失败（${desktopMessage}），旧房间通道也失败（${legacyMessage}）`)
      }
    }
  }

  private async openChannel(
    target: RemotePairingTarget,
    timing: { heartbeatMs?: number; heartbeatMissLimit?: number },
    transport: RemoteTransport,
    lane: RelayLane = 'desktop',
  ): Promise<void> {
    let channel: RelayPhoneChannel
    try {
      channel = await RelayPhoneChannel.open(target, timing, lane)
    } catch (error) {
      // 中继这一层就没连上（旧版中继器没有 `/desktop`）：可以换回旧通道再试。
      throw laneUnavailable(error)
    }
    this.channel = channel
    channel.onFrame((frame) => this.handleFrame(frame))
    try {
      const challengePromise = channel.waitFor(
        (frame) =>
          frame['type'] === 'hello.challenge' ||
          frame['type'] === 'hello.legacy' ||
          frame['type'] === 'error',
        transport === 'relay' && lane === 'desktop'
          ? DESKTOP_LANE_HANDSHAKE_MS
          : HANDSHAKE_TIMEOUT_MS,
        '等待电脑握手超时',
      )
      channel.sendBusiness({
        type: 'hello',
        role: 'phone',
        deviceId: this.credentials.deviceId,
        phoneId: this.credentials.phoneId,
        protocol: PROTOCOL_VERSION,
      })
      const challenge = await challengePromise.catch((error: unknown) => {
        // 房间里没有电脑回话：旧版被控端只在另一条通道上有房间。
        throw laneUnavailable(error)
      })
      if (challenge['type'] === 'error') {
        throw new Error(this.errorText(challenge, '电脑拒绝了这次连接'))
      }
      if (challenge['type'] === 'hello.legacy') throw new Error('电脑端版本过旧，请先升级它')
      const secret = challenge['challenge']
      if (typeof secret !== 'string' || !secret) throw new Error('握手缺少挑战值')
      const welcomePromise = channel.waitFor(
        (frame) => frame['type'] === 'welcome' || frame['type'] === 'error',
        HANDSHAKE_TIMEOUT_MS,
        '等待电脑确认身份超时',
      )
      channel.sendBusiness({
        type: 'hello.proof',
        deviceId: this.credentials.deviceId,
        phoneId: this.credentials.phoneId,
        proof: tokenProof(this.credentials.token, secret),
      })
      const welcome = await welcomePromise
      if (welcome['type'] === 'error') {
        throw new Error(this.errorText(welcome, '电脑没有接受这次连接'))
      }
      this.transportValue = transport
      const lanUrls = Array.isArray(welcome['lan'])
        ? welcome['lan'].filter((item): item is string => typeof item === 'string' && item.length > 0)
        : []
      this.handlers.onWelcome?.({ transport, lan: lanUrls })
      // 断链只在这一条 socket 真正关闭时上报：pending 请求立即失败，
      // `connected` 也随之变成 false，不必等下一次请求超时才暴露。
      channel.onClose((error) => {
        if (this.channel === channel) this.channel = null
        for (const entry of this.pending.values()) entry.reject(new Error('连接已断开'))
        this.pending.clear()
        if (error && !this.closing) this.handlers.onLost?.(error.message)
      })
    } catch (error) {
      this.channel = null
      await channel.close()
      throw error
    }
  }

  /**
   * 请求超时的诊断文案。
   *
   * 三种情形在界面上曾是完全同一句「等待电脑回应超时」：对端根本没处理、
   * 中继没把帧送过去、帧到了但两侧帧格式对不上（静默丢弃）。
   * 把观察到的计数写进错误里，下一次复现就能直接看出是哪一种。
   */
  private timeoutText(method: string, waitedMs: number): string {
    const seconds = Math.max(1, Math.round(waitedMs / 1000))
    const parts = [`${method} 等了 ${seconds} 秒没有回应`]
    parts.push(`期间收到业务帧 ${this.messageFrames} 条`)
    if (this.decryptFailed > 0) {
      parts.push(
        `其中 ${this.decryptFailed} 条解不开：请确认控制端与被控端是同一版本（先升级被控端）`,
      )
    }
    const recent = this.channel?.recentTypes() ?? []
    if (recent.length > 0) parts.push(`中继最近帧：${recent.join(' / ')}`)
    return parts.join('；')
  }

  private errorText(frame: Frame, fallback: string): string {
    const error = frame['error']
    // 被控端的回复帧把原因放在**字符串** `error` 里（`handshake.ts` 的
    // `String(error.message)`），连接阶段的拒绝帧则可能给对象。两种都要认，
    // 否则真实原因会被下面那句兜底文案盖掉，远端只能看到「电脑执行失败」。
    if (typeof error === 'string' && error) return error
    if (error && typeof error === 'object') {
      const message = (error as Record<string, unknown>)['message']
      if (typeof message === 'string' && message) return message
    }
    return typeof frame['message'] === 'string' && frame['message']
      ? frame['message']
      : fallback
  }

  private handleFrame(frame: Frame): void {
    if (frame['type'] !== 'message') return
    this.messageFrames += 1
    const pcToPhone = Buffer.from(this.credentials.pcToPhone, 'base64url')
    let opened: { seq: number; value: unknown }
    try {
      opened = decryptPayload(pcToPhone, frame['payload'])
    } catch {
      // 解密失败在过去是静默 return：两侧版本不一致时，握手（明文）能过，
      // 之后每一条业务帧都解不开，界面只会看到「等待电脑回应超时」。
      // 计数留给 request 的超时提示，让失败原因一次说清。
      this.decryptFailed += 1
      return
    }
    // 序号必须严格递增：回放旧帧不该被执行第二次。
    if (opened.seq <= this.inSeq) return
    this.inSeq = opened.seq
    const value = opened.value
    if (!value || typeof value !== 'object') return
    const record = value as Record<string, unknown>
    // 反控：被控端（A）反向发来的请求，在本机执行后把结果用 phoneToPc 回过去。
    if (record['type'] === 'request') {
      const id = typeof record['id'] === 'string' ? record['id'].slice(0, 80) : ''
      if (!id) return
      const method = typeof record['method'] === 'string' ? record['method'] : ''
      const params =
        record['params'] && typeof record['params'] === 'object'
          ? (record['params'] as Record<string, unknown>)
          : {}
      void this.answerReverseRequest(id, method, params).catch(() => {
        // 回包失败由对端的请求超时兜底；这里只保证没有未处理的 rejection。
      })
      return
    }
    // 事件推送：被控端把本机运行事件推给每个已连接设备（手机端正是靠它做实时
    // 流式渲染）。桌面控制端以前在这里丢掉这一帧，只能轮询历史。
    if (record['type'] === 'event') {
      const data = record['data']
      if (!data || typeof data !== 'object') return
      const type = (data as Record<string, unknown>)['type']
      if (typeof type !== 'string' || !type) return
      try {
        this.handlers.onAgentEvent?.(data as RunEvent)
      } catch {
        // 界面订阅方自己的异常不能打断这条链路。
      }
      return
    }
    if (record['type'] !== 'response') return
    const id = record['id']
    if (typeof id !== 'string') return
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    if (record['ok'] === true) {
      entry.resolve(record['data'])
      return
    }
    entry.reject(new Error(this.errorText(record, '电脑执行失败')))
  }

  /** 执行被控端反向发来的请求并回包；超时与断链由对端的等待方处理。 */
  private async answerReverseRequest(
    id: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const handler = this.handlers.onRequest
    let answer: Record<string, unknown>
    try {
      if (!handler) throw new Error('本机没有开启反控处理')
      const data = await handler(method, params)
      answer = { type: 'response', id, ok: true, data }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      answer = { type: 'response', id, ok: false, error: message.slice(0, 4_000) }
    }
    const channel = this.channel
    if (!channel) return
    const seq = this.outSeq
    this.outSeq += 1
    let payload: ReturnType<typeof encryptPayload>
    try {
      payload = encryptPayload(
        Buffer.from(this.credentials.phoneToPc, 'base64url'),
        answer,
        seq,
      )
    } catch {
      return
    }
    try {
      channel.sendBusiness({ type: 'message', payload })
    } catch {
      // 链路已断：对端会按请求超时处理。
    }
  }

  /** 发一条加密请求；`method` 与手机端用的是同一份方法名表。 */
  async request(
    method: string,
    params: Record<string, unknown> = {},
    options: RemoteRequestOptions = {},
  ): Promise<unknown> {
    const channel = this.channel
    if (!channel) throw new Error('还没有连上这台电脑')
    this.counter += 1
    const id = `d${this.counter}`
    const seq = this.outSeq
    this.outSeq += 1
    const payload = encryptPayload(
      Buffer.from(this.credentials.phoneToPc, 'base64url'),
      { type: 'request', id, method, params },
      seq,
    )
    const answer = new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
      timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          // 超时以前只说「等待电脑回应超时」（旧文案），用户无从分辨是被控端没回、
          // 还是回了但两侧加密帧对不上。这里把已经观察到的证据一次说清。
          reject(new Error(this.timeoutText(method, timeoutMs)))
        }
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
    })
    try {
      channel.sendBusiness({ type: 'message', payload })
    } catch (error) {
      this.pending.delete(id)
      throw error
    }
    return answer
  }

  async close(): Promise<void> {
    this.closing = true
    const channel = this.channel
    this.channel = null
    for (const entry of this.pending.values()) entry.reject(new Error('连接已关闭'))
    this.pending.clear()
    await channel?.close()
  }
}
