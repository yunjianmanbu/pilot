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
import type { RemotePairingTarget } from './remote-pairing'

const CONNECT_TIMEOUT_MS = 15_000
const HANDSHAKE_TIMEOUT_MS = 20_000
const REQUEST_TIMEOUT_MS = 60_000
const HEARTBEAT_MS = 25_000
const CLOSE_GRACE_MS = 1_000
const PROTOCOL_VERSION = 2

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
}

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
  private readonly waiters: Waiter[] = []
  private failure: Error | null = null
  private closed = false
  private earlyFail: ((error: Error) => void) | null = null
  /** 最近几帧的类型，只用于让超时错误说明中继到底回了什么。 */
  private readonly trace: string[] = []
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private readonly listeners = new Set<(frame: Frame) => void>()
  /**
   * 是否包一层 `relay.frame`。只有中继房间才需要：局域网直连就是被控端
   * 自己的 `/ws`，那边 `handleFrame` 读的是裸业务帧，包起来会被当成未知类型。
   */
  private relayed = true

  /** 连上中继并完成 `relay.hello`，返回时房间已经就绪。 */
  static async open(target: RemotePairingTarget): Promise<RelayPhoneChannel> {
    const channel = new RelayPhoneChannel()
    await channel.connect(target)
    return channel
  }

  private connect(target: RemotePairingTarget): Promise<void> {
    // 没有房间号＝局域网直连：`pairing.ts:100-108` 只有走中继时才写 `x`/`h`，
    // 那种接入码里的 `r` 就是被控端自己的 `/ws`。这条路上不存在中继那一层，
    // 所以不握手 `relay.hello`、不等 `relay.ready`、也不包 `relay.frame`。
    this.relayed = Boolean(target.room && target.roomKey)
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(target.relayUrl)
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
      try {
        this.sendBusiness({ type: 'ping', t: Date.now() })
      } catch {
        // 心跳失败由 close / 下一次请求暴露。
      }
    }, HEARTBEAT_MS)
    this.heartbeat.unref?.()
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
  const keyPair = createKeyPair()
  const phoneId = randomSecret(12)
  const channel = await RelayPhoneChannel.open(target)
  try {
    const result = channel.waitFor(
      (frame) => frame['type'] === 'pair.accepted' || frame['type'] === 'pair.rejected',
      HANDSHAKE_TIMEOUT_MS,
      '等待电脑确认配对超时',
    )
    channel.sendBusiness({
      type: 'pair.join',
      lookup: target.lookup,
      phoneId,
      name: options.name?.trim() || 'Pilot 桌面端',
      phonePub: keyPair.publicBase64,
      platform: 'desktop',
      protocol: PROTOCOL_VERSION,
    })
    // B 端可能先把请求挂起等人在这台电脑上点确认（`pair.pending`）；
    // 那条帧不影响结果，`waitFor` 会继续等最终裁决。
    void channel
      .waitFor((frame) => frame['type'] === 'pair.pending', HANDSHAKE_TIMEOUT_MS, 'pair.pending')
      .catch(() => undefined)
    const frame = await result
    if (frame['type'] === 'pair.rejected') {
      throw new Error(
        typeof frame['reason'] === 'string' ? frame['reason'] : '电脑拒绝了这次配对',
      )
    }
    const keys = derivePairKeys(keyPair.privateKey, target.hostPublicKey, target.secret)
    const opened = decryptPayload(keys.pcToPhone, frame['payload'])
    const value = opened.value as Record<string, unknown>
    const token = value['token']
    if (typeof token !== 'string' || !token) throw new Error('配对回应缺少令牌')
    const deviceId = typeof value['deviceId'] === 'string' ? value['deviceId'] : target.deviceId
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
    }
  } finally {
    await channel.close()
  }
}

/** 已配对之后的常连通道：握手一次，之后按 `method` 收发。 */
export class RemotePilotLink {
  private channel: RelayPhoneChannel | null = null
  private outSeq = 1
  private inSeq = 0
  private counter = 0
  /** 收到了几条加密业务帧、其中多少条解不开；只用于失败诊断。 */
  private messageFrames = 0
  private decryptFailed = 0
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()

  constructor(private readonly credentials: RemoteCredentials) {}

  get connected(): boolean {
    return Boolean(this.channel)
  }

  async connect(): Promise<void> {
    if (this.channel) return
    const channel = await RelayPhoneChannel.open({
      relayUrl: this.credentials.relayUrl,
      access: this.credentials.access,
      room: this.credentials.room,
      roomKey: this.credentials.roomKey,
      deviceId: this.credentials.deviceId,
      deviceName: this.credentials.deviceName,
      lookup: '',
      secret: '',
      hostPublicKey: '',
    })
    this.channel = channel
    channel.onFrame((frame) => this.handleFrame(frame))
    try {
      const challengePromise = channel.waitFor(
        (frame) =>
          frame['type'] === 'hello.challenge' ||
          frame['type'] === 'hello.legacy' ||
          frame['type'] === 'error',
        HANDSHAKE_TIMEOUT_MS,
        '等待电脑握手超时',
      )
      channel.sendBusiness({
        type: 'hello',
        role: 'phone',
        deviceId: this.credentials.deviceId,
        phoneId: this.credentials.phoneId,
        protocol: PROTOCOL_VERSION,
      })
      const challenge = await challengePromise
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
    const channel = this.channel
    this.channel = null
    for (const entry of this.pending.values()) entry.reject(new Error('连接已关闭'))
    this.pending.clear()
    await channel?.close()
  }
}
