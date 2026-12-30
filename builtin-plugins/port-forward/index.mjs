#!/usr/bin/env node
/**
 * 内网穿透插件：本机这一侧的内网穿透客户端（frpc 的角色）。
 *
 * 它自己连中继器的穿透通道（`<中继器>/tunnel`），把「中继器公网端口 →
 * 本机端口」的映射注册上去。中继器是 frps 的角色：新端口先记成待授权，
 * 控制台点过「授权」才真的监听，之后外部 TCP 连接会以 `tunnel.open` 通知
 * 本插件，本插件连本机端口并把两边的字节来回搬运。全程只依赖 Node 自带的
 * `net` 与全局 `WebSocket`（Node 22+ / Electron 自带的 Node 运行时都有），
 * 用户本机不需要安装 frpc、frps 或任何别的程序。
 *
 * 一条 WebSocket 是一条「穿透通道」：
 *   - 默认通道：这台设备上所有没标 @独立 的端口合用一条连接；
 *   - 独立通道：一个端口单开一条连接，流量预算单独算（中继限制一条独立
 *     通道只能注册一个端口，所以这里每个独立端口建一条通道）。
 *
 * 协议（与 pilot/pilot-connector/tunnel.mjs 一一对应；控制帧是 JSON，流数据在双方都报了
 * bin1 时走二进制帧，否则退回 JSON + base64）：
 *   client -> tunnel.hello       { access?, caps?, clientId, deviceName?, ports:[{publicPort, localPort, localHost?, mode?, tls?}] }
 *   relay  -> tunnel.ready       { channelId, scope, caps?, ports:[{publicPort, state, mode, tls, note?}], policy }
 *
 * 每个端口还有一个 `tls`（`https` / `http`）：`https` 表示中继器在这个公网端口上用 TLS
 * 终结，证书默认由中继器首次用时自动生成并复用一张自签名证书（不用用户准备证书）；
 * `http` 就是原样的明文 TCP（中继器不解析 HTTP，SSH、数据库这类裸 TCP 服务用同一个公网端口即可）。全局开关是设置里的「开启 https」，单个端口可用 @https / @http 覆盖。
 *   both    flow: tunnel.pause { sid } / tunnel.resume { sid }（只暂停/放行这一条流，不丢字节）
 *   both    bin1 数据帧：1 字节类型(1) + 8 字节 sid + 原始字节
 *   relay  -> tunnel.approved    { publicPort }
 *   relay  -> tunnel.revoked     { publicPort }
 *   relay  -> tunnel.open        { sid, publicPort }
 *   client -> tunnel.open.result { sid, ok, error? }
 *   both    flow: tunnel.data { sid, d }、tunnel.eof { sid }、tunnel.close { sid }
 *   relay  -> tunnel.error       { message, fatal? }
 *
 * 本文件同时被 vitest（tests/port-forward-plugin.test.ts）直接 import，用来在
 * 真实中继器上跑端到端用例，所以对外导出 parsePortSpec / tunnelUrl /
 * TunnelChannel / TunnelRuntime；只有被当作入口启动时才接管 stdin。
 */
import net from 'node:net'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

export const CHUNK_BYTES = 48 * 1024
// 中继器在 tunnel.ready.caps 里报了 bin1 时，数据帧改走二进制（1 字节类型 + 8 字节 sid + 原始字节）：
// 省掉 base64 的 33% 膨胀和每帧的 JSON 编解码，吞吐与首字节延迟才对得上 frp。
export const BINARY_CHUNK_BYTES = 64 * 1024
const BIN_HEADER_BYTES = 9
const BIN_TYPE_DATA = 1
const CLIENT_CAPS = ['bin1', 'flow1']
const HIGH_WATER_BYTES = 1024 * 1024
const STREAM_BUFFER_LIMIT = 4 * 1024 * 1024
// flow1：写本机连接的缓冲过了 LOCAL_PAUSE_BYTES 就通知中继器暂停读那条公网连接，
// 降到 LOCAL_RESUME_BYTES 再放行。慢的下游只让这一条流慢下来，不丢字节、不堵同通道的其他请求。
const LOCAL_PAUSE_BYTES = 512 * 1024
const LOCAL_RESUME_BYTES = 256 * 1024
const RECONNECT_MIN_MS = 1000
const RECONNECT_MAX_MS = 15_000
const HELLO_TIMEOUT_MS = 10_000
// 中继器每 25 秒发一次 tunnel.ping（应用层心跳）。连着却这么久一个帧都收不到，
// 说明这条 WebSocket 已经半开（休眠唤醒、换网、NAT 表项超时），ws 的 close 事件要等
// TCP 保活才发现，可能几十分钟都收不到。frp 靠心跳超时先断先重连，这里对齐同样行为。
const LIVENESS_TIMEOUT_MS = 70_000
const LIVENESS_CHECK_MS = 5_000
// 本机端口探活：已授权的端口每 10 秒试连一次本机服务。公网能不能打开最终取决于本机
// 那一端有没有在听，只报「已授权 + 连上中继器」会让用户以为穿透坏了。
const UPSTREAM_PROBE_MS = 10_000
const UPSTREAM_PROBE_TIMEOUT_MS = 3_000
const LOCAL_CONNECT_TIMEOUT_MS = 8000
const MAX_PORTS_PER_CHANNEL = 16
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,80}$/
const HOST_RE = /^[A-Za-z0-9._:-]{1,64}$/

function errorMessage(error) {
  if (!error) return '未知错误'
  if (typeof error === 'string') return error
  return error.message || String(error)
}

/**
 * 解析「端口映射」设置。每项写成下面几种，多项用逗号、分号或换行隔开：
 *   21081=3000                     → 公网 21081 转到本机 127.0.0.1:3000（默认通道）
 *   21082=192.168.1.10:3389         → 转到同一局域网的另一台机器
 *   21083=22@独立                   → 这个端口走独立穿透通道
 *   21081=3000@https               → 这个端口以 https 提供（self-signed 证书由中继器自动生成）
 *   21083=22@独立 https             → 标记可叠加：独立通道 + https
 * options.https 是设置里的全局开关，条目里写了 @https / @http 就以条目为准。
 * 解析失败的行不丢弃，而是进 errors 让设置页原样报给用户。
 */
export function parsePortSpec(text, options = {}) {
  const source = String(text ?? '')
  const ports = []
  const errors = []
  const seen = new Set()
  // 全局「开启 https」开关：条目自己写了 @https / @http 时以条目的为准。
  const defaultTls = options.https === true || options.https === 'true' ? 'https' : 'http'
  const entries = source
    .split(/[,;\n\r]+/)
    .map((item) => item.trim())
    .filter((item) => item && !item.startsWith('#'))
  for (const entry of entries) {
    const at = entry.lastIndexOf('@')
    const main = (at >= 0 ? entry.slice(0, at) : entry).trim()
    const rawFlags = at >= 0 ? entry.slice(at + 1).trim().toLowerCase() : ''
    let mode = 'default'
    let tls = defaultTls
    let badFlag = ''
    for (const flag of rawFlags ? rawFlags.split(/[\s+]+/).filter(Boolean) : []) {
      if (flag === '独立' || flag === 'dedicated') mode = 'dedicated'
      else if (flag === '默认' || flag === 'default') mode = 'default'
      else if (flag === 'https' || flag === 'tls') tls = 'https'
      else if (flag === 'http' || flag === 'plain') tls = 'http'
      else {
        badFlag = flag
        break
      }
    }
    if (badFlag) {
      errors.push(`${entry}：@ 后面只能写「独立」「https」「http」，多个用空格分开，例如 21083=22@独立 https`)
      continue
    }
    const eq = main.indexOf('=')
    if (eq <= 0 || eq === main.length - 1) {
      errors.push(`${entry}：应写成 公网端口=本地端口 或 公网端口=本地主机:本地端口`)
      continue
    }
    const publicPort = Number(main.slice(0, eq).trim())
    const target = main.slice(eq + 1).trim()
    let localHost = '127.0.0.1'
    let localPortText = target
    const colon = target.lastIndexOf(':')
    if (colon > 0 && !target.includes('::') && !/^\d+$/.test(target)) {
      localHost = target.slice(0, colon).trim()
      localPortText = target.slice(colon + 1).trim()
    }
    const localPort = Number(localPortText)
    if (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535) {
      errors.push(`${entry}：公网端口需在 1-65535 之间`)
      continue
    }
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
      errors.push(`${entry}：本地端口需在 1-65535 之间`)
      continue
    }
    if (!HOST_RE.test(localHost)) {
      errors.push(`${entry}：本地主机名不合法`)
      continue
    }
    if (seen.has(publicPort)) {
      errors.push(`${entry}：公网端口 ${publicPort} 重复`)
      continue
    }
    seen.add(publicPort)
    ports.push({ publicPort, localHost, localPort, mode, tls })
  }
  return { ports, errors }
}

/** 中继器地址 → 穿透通道的 WebSocket 地址（路径换成 /tunnel，不再走房间通道）。 */
export function tunnelUrl(relayInput) {
  const raw = String(relayInput ?? '').trim()
  if (!raw) return null
  let text = raw
  if (/^https:\/\//i.test(text)) text = `wss://${text.slice(8)}`
  else if (/^http:\/\//i.test(text)) text = `ws://${text.slice(7)}`
  else if (!/^wss?:\/\//i.test(text)) text = `wss://${text}`
  let url
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return null
  if (!url.hostname) return null
  // 穿透是独立通道：用户按文档填的 `/connector`（房间通道）一律换成 `/tunnel`，
  // 只有自己显式写了别的路径（自建中继改了 TUNNEL_WS_PATH）才原样保留。
  if (!url.pathname || url.pathname === '/' || url.pathname === '/connector') {
    url.pathname = '/tunnel'
  }
  url.searchParams.delete('role')
  return url.toString()
}

/** 一条穿透通道：一条 WebSocket + 它上面多路复用的若干本机 TCP 连接。 */
export class TunnelChannel {
  constructor(options) {
    this.key = String(options.key ?? options.scope ?? 'default')
    this.scope = options.scope === 'dedicated' ? 'dedicated' : 'default'
    this.url = options.url
    this.access = options.access || ''
    this.clientId = options.clientId
    this.deviceName = options.deviceName || ''
    this.ports = options.ports.map((port) => ({ ...port }))
    this.onChange = typeof options.onChange === 'function' ? options.onChange : () => {}
    this.state = 'idle'
    this.channelId = null
    this.policy = null
    this.serverCaps = new Set()
    this.lastError = null
    this.connectedAt = null
    this.attempts = 0
    this.socket = null
    this.stopped = false
    this.reconnectTimer = null
    this.helloTimer = null
    this.livenessTimer = null
    this.lastSeenAt = 0
    this.livenessTimeoutMs =
      Number(options.livenessTimeoutMs) > 0 ? Number(options.livenessTimeoutMs) : LIVENESS_TIMEOUT_MS
    this.livenessCheckMs =
      Number(options.livenessCheckMs) > 0 ? Number(options.livenessCheckMs) : LIVENESS_CHECK_MS
    this.portStates = new Map()
    /** 声明了 https、但中继器 ready 里没确认 https 的公网端口（老中继器不认 tls 字段）。 */
    this.tlsMismatch = new Set()
    // publicPort -> { up, note }：本机端口探活结果。与 portStates（中继授权状态）分开，
    // 状态面板里「已授权」+「本机没有服务在监听」同时成立时，后者才是打不开的原因。
    this.upstream = new Map()
    this.upstreamTimer = null
    this.upstreamProbeMs =
      Number(options.upstreamProbeMs) > 0 ? Number(options.upstreamProbeMs) : UPSTREAM_PROBE_MS
    this.streams = new Map()
    this.byPublicPort = new Map(this.ports.map((port) => [port.publicPort, port]))
  }

  start() {
    this.stopped = false
    this.connect()
  }

  stop() {
    this.stopped = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.helloTimer) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }
    this.clearLiveness()
    this.clearUpstreamProbe()
    this.upstream = new Map()
    for (const sid of [...this.streams.keys()]) this.dropStream(sid, false)
    this.closeSocket('插件停止')
    this.state = 'closed'
    this.notify()
  }

  /** 「立即重连」：清掉退避计时直接拨号。 */
  reconnectNow() {
    if (this.stopped) return
    this.attempts = 0
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.closeSocket('重新连接')
    this.connect()
  }

  summary() {
    return {
      key: this.key,
      scope: this.scope,
      state: this.state,
      channelId: this.channelId,
      lastError: this.lastError,
      ports: this.ports.map((port) => port.publicPort),
      connectedAt: this.connectedAt,
      attempts: this.attempts,
      activeStreams: this.streams.size,
    }
  }

  portState(publicPort) {
    const known = this.portStates.get(publicPort)
    const base = known || (this.state === 'ready' ? { state: 'pending', note: '' } : { state: 'idle', note: '' })
    const upstream = this.upstream.get(publicPort)
    if (upstream && upstream.up === false && base.state === 'approved') {
      return { state: 'upstream-down', note: upstream.note }
    }
    return base
  }

  /** 记下本机端口探活结果；只有结论变了才通知宿主刷新状态。 */
  markUpstream(publicPort, up, note) {
    const next = { up, note: up ? '' : note || '本机端口没有服务在监听' }
    const prev = this.upstream.get(publicPort)
    this.upstream.set(publicPort, next)
    if (prev && prev.up === next.up && prev.note === next.note) return
    this.notify()
  }

  upstreamNote(spec, error) {
    const host = spec.localHost || '127.0.0.1'
    const code = error && error.code ? String(error.code) : errorMessage(error)
    if (code === 'ECONNREFUSED') return `本机 ${host}:${spec.localPort} 没有服务在监听`
    return `本机 ${host}:${spec.localPort} 连不上（${code}）`
  }

  armUpstreamProbe() {
    if (this.upstreamTimer) return
    this.upstreamTimer = setInterval(() => this.probeUpstream(), this.upstreamProbeMs)
    this.upstreamTimer.unref?.()
    this.probeUpstream()
  }

  clearUpstreamProbe() {
    if (!this.upstreamTimer) return
    clearInterval(this.upstreamTimer)
    this.upstreamTimer = null
  }

  probeUpstream() {
    if (this.stopped || this.state !== 'ready') return
    for (const port of this.ports) {
      const known = this.portStates.get(port.publicPort)
      if (known && known.state === 'approved') this.probeLocalPort(port)
    }
  }

  /** 试连一次本机服务，连上就立刻断开：只问「有没有在听」，不往对端发任何字节。 */
  probeLocalPort(spec) {
    const host = spec.localHost || '127.0.0.1'
    const socket = net.createConnection({ host, port: spec.localPort })
    let settled = false
    let timer = null
    const finish = (error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        socket.destroy()
      } catch {
        // ignore
      }
      if (error) this.markUpstream(spec.publicPort, false, this.upstreamNote(spec, error))
      else this.markUpstream(spec.publicPort, true)
    }
    timer = setTimeout(() => finish({ code: 'ETIMEDOUT' }), UPSTREAM_PROBE_TIMEOUT_MS)
    timer.unref?.()
    socket.once('connect', () => finish(null))
    socket.once('error', (error) => finish(error))
  }

  notify() {
    try {
      this.onChange()
    } catch {
      // 状态回调不能反过来打断隧道。
    }
  }

  setState(state) {
    if (this.state === state) return
    this.state = state
    this.notify()
  }

  connect() {
    if (this.stopped) return
    if (this.socket && (this.socket.readyState === 0 || this.socket.readyState === 1)) return
    this.setState('connecting')
    let ws
    try {
      ws = new WebSocket(this.url)
    } catch (error) {
      this.lastError = `无法打开中继连接：${errorMessage(error)}`
      this.scheduleReconnect()
      return
    }
    this.socket = ws
    this.serverCaps = new Set()
    try {
      ws.binaryType = 'arraybuffer'
    } catch {
      // 老运行时没有这个属性，退回文本帧也能用
    }
    ws.addEventListener('open', () => {
      if (this.socket !== ws) return
      this.lastSeenAt = Date.now()
      this.armLiveness()
      this.send({
        type: 'tunnel.hello',
        ...(this.access ? { access: this.access } : {}),
        caps: CLIENT_CAPS,
        clientId: this.clientId,
        deviceName: this.deviceName,
        ports: this.ports.map((port) => ({
          publicPort: port.publicPort,
          localPort: port.localPort,
          localHost: port.localHost,
          mode: port.mode,
          tls: port.tls === 'https' ? 'https' : 'http',
        })),
      })
      if (this.helloTimer) clearTimeout(this.helloTimer)
      this.helloTimer = setTimeout(() => {
        this.helloTimer = null
        if (this.state === 'ready') return
        this.lastError = '中继器没有应答穿透握手'
        this.closeSocket('握手超时')
        this.scheduleReconnect()
      }, HELLO_TIMEOUT_MS)
      this.helloTimer.unref?.()
    })
    ws.addEventListener('message', (event) => {
      if (this.socket !== ws) return
      this.lastSeenAt = Date.now()
      if (typeof event.data !== 'string') {
        try {
          this.handleBinary(event.data)
        } catch (error) {
          this.lastError = `处理中继数据帧失败：${errorMessage(error)}`
          this.notify()
        }
        return
      }
      const text = event.data
      if (!text) return
      let frame = null
      try {
        frame = JSON.parse(text)
      } catch {
        return
      }
      if (!frame || typeof frame !== 'object') return
      try {
        this.handleFrame(frame)
      } catch (error) {
        this.lastError = `处理中继消息失败：${errorMessage(error)}`
        this.notify()
      }
    })
    ws.addEventListener('close', (event) => {
      if (this.socket !== ws) return
      this.socket = null
      if (this.helloTimer) {
        clearTimeout(this.helloTimer)
        this.helloTimer = null
      }
      this.clearLiveness()
      this.clearUpstreamProbe()
      this.upstream = new Map()
      this.connectedAt = null
      for (const sid of [...this.streams.keys()]) this.dropStream(sid, false)
      if (this.stopped) {
        this.setState('closed')
        return
      }
      const code = Number(event?.code ?? 0)
      const reason = typeof event?.reason === 'string' ? event.reason.trim() : ''
      if (reason) this.lastError = reason
      else if (code && code !== 1000 && code !== 1006) this.lastError = `中继连接被关闭（${code}）`
      else if (code === 1006 && !this.lastError) this.lastError = '与中继的连接中断'
      this.setState('reconnecting')
      this.scheduleReconnect()
    })
    ws.addEventListener('error', () => {
      // close 紧跟其后，由 close 统一重连与报错。
    })
  }

  /** 心跳看门狗：只对已经 ready 的连接生效，握手期由 helloTimer 管。 */
  armLiveness() {
    if (this.livenessTimer) return
    this.livenessTimer = setInterval(() => {
      if (this.stopped || !this.socket || this.state !== 'ready') return
      if (Date.now() - this.lastSeenAt <= this.livenessTimeoutMs) return
      this.lastError = '与中继器的连接已失联（心跳超时），正在重连'
      this.notify()
      this.reconnectNow()
    }, this.livenessCheckMs)
    this.livenessTimer.unref?.()
  }

  clearLiveness() {
    if (!this.livenessTimer) return
    clearInterval(this.livenessTimer)
    this.livenessTimer = null
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(this.attempts, 4))
    this.attempts += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay + Math.floor(Math.random() * 250))
    this.reconnectTimer.unref?.()
  }

  closeSocket(reason) {
    const ws = this.socket
    this.socket = null
    if (!ws) return
    try {
      if (ws.readyState === 1) ws.close(1000, reason)
      else if (ws.readyState === 0) ws.close()
    } catch {
      // 已经断了
    }
  }

  send(frame) {
    const ws = this.socket
    if (!ws || ws.readyState !== 1) return false
    try {
      ws.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  /** 二进制数据帧（中继器报了 bin1 才收）：1 字节类型 + 8 字节 sid + 原始字节。 */
  handleBinary(data) {
    let buffer
    if (Buffer.isBuffer(data)) buffer = data
    else if (data instanceof ArrayBuffer) buffer = Buffer.from(data)
    else if (ArrayBuffer.isView(data)) buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    else return
    if (buffer.length <= BIN_HEADER_BYTES || buffer[0] !== BIN_TYPE_DATA) return
    const sid = buffer.subarray(1, BIN_HEADER_BYTES).toString('hex')
    const stream = this.streams.get(sid)
    if (!stream) return
    this.deliverLocal(stream, buffer.subarray(BIN_HEADER_BYTES))
  }

  /** 往中继器发一块流数据：报过 bin1 走二进制帧，否则退回 JSON + base64。 */
  sendStreamData(sid, chunk) {
    const ws = this.socket
    if (!ws || ws.readyState !== 1) return false
    try {
      if (this.serverCaps.has('bin1')) {
        const frame = Buffer.allocUnsafe(BIN_HEADER_BYTES + chunk.length)
        frame[0] = BIN_TYPE_DATA
        Buffer.from(sid, 'hex').copy(frame, 1, 0, 8)
        chunk.copy(frame, BIN_HEADER_BYTES)
        ws.send(frame)
        return true
      }
      ws.send(JSON.stringify({ type: 'tunnel.data', sid, d: chunk.toString('base64') }))
      return true
    } catch {
      return false
    }
  }

  /** 中继器 → 本机端口：写到本机连接的缓冲里；堵了就按 flow1 让中继器暂停读那条公网连接。 */
  deliverLocal(stream, buffer) {
    if (!buffer || buffer.length === 0 || stream.finished) return
    const socket = stream.socket
    if (socket.writableLength >= STREAM_BUFFER_LIMIT) {
      this.dropStream(stream.sid, true)
      return
    }
    try {
      socket.write(buffer)
    } catch {
      this.dropStream(stream.sid, true)
      return
    }
    if (!stream.localPauseSent && socket.writableLength >= LOCAL_PAUSE_BYTES) {
      stream.localPauseSent = true
      if (this.serverCaps.has('flow1')) this.send({ type: 'tunnel.pause', sid: stream.sid })
    }
  }

  forEachPortState(publicPort, state, note) {
    const known = this.portStates.get(publicPort) || {}
    this.portStates.set(publicPort, { ...known, publicPort, state, note: note || '' })
  }

  handleFrame(frame) {
    if (frame.type === 'tunnel.ping') {
      // 中继器的应用层心跳：回一帧让它那边的 alive 保持为真，也证明这条连接还活着。
      this.send({ type: 'tunnel.pong', t: frame.t })
      return
    }
    if (frame.type === 'tunnel.ready') {
      if (this.helloTimer) {
        clearTimeout(this.helloTimer)
        this.helloTimer = null
      }
      this.channelId = typeof frame.channelId === 'string' ? frame.channelId : null
      if (frame.scope === 'dedicated' || frame.scope === 'default') this.scope = frame.scope
      this.policy = frame.policy && typeof frame.policy === 'object' ? frame.policy : null
      this.serverCaps = new Set(
        Array.isArray(frame.caps) ? frame.caps.filter((cap) => typeof cap === 'string') : [],
      )
      this.portStates = new Map()
      // 老中继器不认识 hello 里的 tls 字段：会照旧按明文监听。这里把不匹配的端口记下来，
      // status 里挑明，别让用户勾了 https 却以为已经是加密的。
      this.tlsMismatch = new Set()
      for (const item of Array.isArray(frame.ports) ? frame.ports : []) {
        if (!item || !Number.isInteger(item.publicPort)) continue
        const spec = this.byPublicPort.get(item.publicPort)
        if (spec && spec.tls === 'https' && item.tls !== 'https') this.tlsMismatch.add(item.publicPort)
        this.forEachPortState(item.publicPort, String(item.state || 'pending'), item.note ? String(item.note) : '')
      }
      this.lastError = null
      this.attempts = 0
      this.connectedAt = Date.now()
      this.setState('ready')
      this.armUpstreamProbe()
      return
    }
    if (frame.type === 'tunnel.approved') {
      if (Number.isInteger(frame.publicPort)) {
        this.forEachPortState(frame.publicPort, 'approved', '')
        const spec = this.byPublicPort.get(frame.publicPort)
        if (spec) this.probeLocalPort(spec)
      }
      this.notify()
      return
    }
    if (frame.type === 'tunnel.revoked') {
      if (Number.isInteger(frame.publicPort)) {
        this.forEachPortState(frame.publicPort, 'revoked', '中继控制台已撤销或拒绝了该端口的授权')
        this.upstream.delete(frame.publicPort)
      }
      this.notify()
      return
    }
    if (frame.type === 'tunnel.open') {
      if (typeof frame.sid === 'string' && Number.isInteger(frame.publicPort)) {
        this.openLocal(frame.sid, frame.publicPort)
      }
      return
    }
    if (frame.type === 'tunnel.data') {
      const stream = this.streams.get(frame.sid)
      if (!stream || typeof frame.d !== 'string') return
      let buffer
      try {
        buffer = Buffer.from(frame.d, 'base64')
      } catch {
        return
      }
      this.deliverLocal(stream, buffer)
      return
    }
    if (frame.type === 'tunnel.pause') {
      // 中继器写公网连接（浏览器读得慢）：只暂停读这一条本机连接，不丢字节。
      const stream = this.streams.get(typeof frame.sid === 'string' ? frame.sid : '')
      if (!stream || stream.relayPaused) return
      stream.relayPaused = true
      try {
        stream.socket.pause()
      } catch {
        // 流已经关了
      }
      return
    }
    if (frame.type === 'tunnel.resume') {
      const stream = this.streams.get(typeof frame.sid === 'string' ? frame.sid : '')
      if (!stream || !stream.relayPaused) return
      stream.relayPaused = false
      if (stream.pendingUp && stream.pendingUp.length > 0) this.pumpUplink(stream)
      else {
        try {
          if (stream.socket.isPaused()) stream.socket.resume()
        } catch {
          // 流已经关了
        }
      }
      return
    }
    if (frame.type === 'tunnel.eof') {
      const stream = this.streams.get(frame.sid)
      if (!stream) return
      try {
        stream.socket.end()
      } catch {
        this.dropStream(frame.sid, false)
      }
      return
    }
    if (frame.type === 'tunnel.close') {
      this.dropStream(frame.sid, false)
      return
    }
    if (frame.type === 'tunnel.error') {
      this.lastError = typeof frame.message === 'string' ? frame.message : '中继报告了穿透错误'
      this.notify()
    }
  }

  openLocal(sid, publicPort) {
    const spec = this.byPublicPort.get(publicPort)
    if (!spec) {
      this.send({ type: 'tunnel.open.result', sid, ok: false, error: '没有这个公网端口的映射' })
      return
    }
    const socket = net.createConnection({ host: spec.localHost || '127.0.0.1', port: spec.localPort })
    const stream = {
      sid,
      socket,
      opened: false,
      finished: false,
      timer: null,
      drainTimer: null,
      relayPaused: false,
      localPauseSent: false,
      eofFromLocal: false,
      eofSent: false,
    }
    this.streams.set(sid, stream)
    stream.timer = setTimeout(() => {
      if (stream.opened || stream.finished) return
      stream.finished = true
      this.send({ type: 'tunnel.open.result', sid, ok: false, error: '连接本机端口超时' })
      this.dropStream(sid, false)
    }, LOCAL_CONNECT_TIMEOUT_MS)
    stream.timer.unref?.()
    socket.setNoDelay(true)
    socket.once('connect', () => {
      if (stream.finished) return
      if (stream.timer) {
        clearTimeout(stream.timer)
        stream.timer = null
      }
      stream.opened = true
      this.markUpstream(publicPort, true)
      this.send({ type: 'tunnel.open.result', sid, ok: true })
    })
    socket.on('data', (chunk) => {
      if (stream.finished) return
      stream.pendingUp = stream.pendingUp ? Buffer.concat([stream.pendingUp, chunk]) : chunk
      this.pumpUplink(stream)
    })
    socket.on('drain', () => {
      if (!stream.localPauseSent || stream.finished) return
      if (socket.writableLength > LOCAL_RESUME_BYTES) return
      stream.localPauseSent = false
      if (this.serverCaps.has('flow1')) this.send({ type: 'tunnel.resume', sid })
    })
    socket.on('end', () => {
      if (stream.finished) return
      // 本机连接读到头了：等 pendingUp 里还没发出去的字节发完再送 eof，
      // 否则 eof 会插到数据前面，浏览器收到半截响应。
      stream.eofFromLocal = true
      this.maybeSendEof(stream)
    })
    socket.on('error', (error) => {
      if (stream.timer) {
        clearTimeout(stream.timer)
        stream.timer = null
      }
      if (!stream.opened && !stream.finished) {
        stream.finished = true
        this.send({
          type: 'tunnel.open.result',
          sid,
          ok: false,
          error: `连接本机端口失败：${errorMessage(error)}`,
        })
        this.markUpstream(publicPort, false, this.upstreamNote(spec, error))
      }
    })
    socket.on('close', () => {
      if (stream.timer) {
        clearTimeout(stream.timer)
        stream.timer = null
      }
      if (stream.finished) return
      // 本机端口回完响应就主动断连接（Connection: close 很常见），这时 pendingUp 里可能还攒着
      // 没发完的字节。以前这里直接 dropStream 把它们丢掉，浏览器收到半截内容 / ECONNRESET。
      stream.eofFromLocal = true
      if (stream.pendingUp && stream.pendingUp.length > 0) {
        this.pumpUplink(stream)
        return
      }
      this.finishUplink(stream)
    })
  }

  /**
   * 本机端口 → 中继器：把回包切成 48 KiB 帧发给穿透通道。
   * 通道发不动时只暂停读这条本机连接，已经读到但没发出去的字节留在 stream.pendingUp 里，
   * 缓冲降下来接着发；以前是 break 把这一块剩下的字节直接丢掉，浏览器收到缺尾巴的
   * 响应会一直等 Content-Length 满足（表现为页面卡住、请求超时）。
   */
  pumpUplink(stream) {
    const ws = this.socket
    if (!stream.pendingUp || stream.finished || !ws) return
    if (stream.relayPaused) return
    const chunkLimit = this.serverCaps.has('bin1') ? BINARY_CHUNK_BYTES : CHUNK_BYTES
    while (stream.pendingUp.length > 0) {
      if (ws.bufferedAmount >= HIGH_WATER_BYTES) {
        this.pauseUntilDrained(stream)
        return
      }
      const piece = stream.pendingUp.subarray(0, chunkLimit)
      stream.pendingUp = stream.pendingUp.subarray(piece.length)
      this.sendStreamData(stream.sid, piece)
    }
    stream.pendingUp = null
    try {
      if (stream.socket.isPaused()) stream.socket.resume()
    } catch {
      // 流已经关了
    }
    if (stream.eofFromLocal) {
      if (stream.drainTimer) {
        clearInterval(stream.drainTimer)
        stream.drainTimer = null
      }
      this.maybeSendEof(stream)
      if (stream.socket?.destroyed || stream.socket?.closed) this.dropStream(stream.sid, false)
    }
  }

  /** pendingUp 发完后送 eof 并把流本地收尾；本机 socket 已经关了也照样把尾巴发完。 */
  finishUplink(stream) {
    if (stream.finished) return
    if (stream.pendingUp && stream.pendingUp.length > 0) {
      stream.eofFromLocal = true
      this.pumpUplink(stream)
      return
    }
    this.maybeSendEof(stream)
    this.dropStream(stream.sid, false)
  }

  maybeSendEof(stream) {
    if (stream.finished || stream.eofSent) return
    if (stream.pendingUp && stream.pendingUp.length > 0) return
    stream.eofSent = true
    this.send({ type: 'tunnel.eof', sid: stream.sid })
  }

  /** 发不动时暂停读本机连接，等 ws 缓冲降下来再接着 pump（不会丢字节）。 */
  pauseUntilDrained(stream) {
    try {
      stream.socket.pause()
    } catch {
      // 本机 socket 已经关了，照样要靠 drainTimer 接着发 pendingUp
    }
    if (stream.drainTimer) return
    stream.drainTimer = setInterval(() => {
      const ws = this.socket
      const buffered = ws ? ws.bufferedAmount : 0
      if (!ws || buffered < HIGH_WATER_BYTES / 2) {
        clearInterval(stream.drainTimer)
        stream.drainTimer = null
        if (!stream.finished) this.pumpUplink(stream)
      }
    }, 20)
    stream.drainTimer.unref?.()
  }

  dropStream(sid, notify) {
    const stream = this.streams.get(sid)
    if (!stream) return
    this.streams.delete(sid)
    stream.finished = true
    stream.pendingUp = null
    if (stream.timer) clearTimeout(stream.timer)
    if (stream.drainTimer) clearInterval(stream.drainTimer)
    try {
      stream.socket.destroy()
    } catch {
      // 已关闭
    }
    if (notify) this.send({ type: 'tunnel.close', sid })
  }
}

/** 插件的一张配置对应的全部穿透通道：一条默认通道 + 每个独立端口各一条。 */
export class TunnelRuntime {
  constructor(options = {}) {
    this.stateDir = options.stateDir || ''
    this.onChange = typeof options.onChange === 'function' ? options.onChange : () => {}
    this.channels = new Map()
    this.specs = []
    this.errors = []
    this.config = { relayUrl: '', accessKey: '', deviceName: '', clientId: '', ports: '', https: false }
    this.relayUrl = null
    this.clientId = ''
    this.deviceName = ''
    this.running = false
    this.startedAt = null
    this.updatedAt = Date.now()
  }

  async apply(config = {}) {
    this.stopChannels()
    this.config = {
      relayUrl: String(config.relayUrl ?? '').trim(),
      accessKey: String(config.accessKey ?? '').trim(),
      deviceName: String(config.deviceName ?? '').trim(),
      clientId: String(config.clientId ?? '').trim(),
      ports: String(config.ports ?? ''),
      https: config.https === true || config.https === 'true',
    }
    this.errors = []
    this.specs = []
    this.relayUrl = null
    this.clientId = ''
    this.deviceName = this.config.deviceName
    this.running = false
    this.startedAt = null
    this.updatedAt = Date.now()

    const parsed = parsePortSpec(this.config.ports, { https: this.config.https })
    this.specs = parsed.ports
    this.errors.push(...parsed.errors)
    const url = tunnelUrl(this.config.relayUrl)
    if (!this.config.relayUrl) this.errors.push('还没有填写中继器地址')
    else if (!url) this.errors.push('中继器地址不合法：需要 ws:// 或 wss:// 地址')
    this.relayUrl = url
    this.clientId = await this.resolveClientId()
    if (!parsed.ports.length && parsed.errors.length === 0) {
      this.errors.push('还没有填写端口映射')
    }
    if (this.errors.length || !url) {
      this.notify()
      return this.status()
    }

    this.running = true
    this.startedAt = Date.now()
    const defaults = this.specs.filter((port) => port.mode !== 'dedicated')
    if (defaults.length > MAX_PORTS_PER_CHANNEL) {
      this.errors.push(`默认穿透通道最多注册 ${MAX_PORTS_PER_CHANNEL} 个端口，其余请标成 @独立`)
      this.running = false
      this.notify()
      return this.status()
    }
    if (defaults.length > 0) this.addChannel('default', 'default', defaults)
    for (const spec of this.specs.filter((port) => port.mode === 'dedicated')) {
      this.addChannel(`dedicated:${spec.publicPort}`, 'dedicated', [spec])
    }
    this.notify()
    return this.status()
  }

  async resolveClientId() {
    const explicit = this.config.clientId
    if (explicit) {
      if (CLIENT_ID_RE.test(explicit)) return explicit
      this.errors.push('设备标识需为 8-80 位字母、数字、下划线或连字符')
      return ''
    }
    if (this.stateDir) {
      const file = path.join(this.stateDir, 'client-id')
      try {
        const saved = (await readFile(file, 'utf8')).trim()
        if (CLIENT_ID_RE.test(saved)) return saved
      } catch {
        // 第一次运行，下面生成一个
      }
      const generated = randomUUID()
      try {
        await mkdir(this.stateDir, { recursive: true })
        await writeFile(file, `${generated}\n`, 'utf8')
      } catch {
        // 写不进去也照常用本次生成的标识，只是下次会换一个
      }
      return generated
    }
    return randomUUID()
  }

  addChannel(key, scope, ports) {
    const channel = new TunnelChannel({
      key,
      scope,
      url: this.relayUrl,
      access: this.config.accessKey,
      clientId: this.clientId,
      deviceName: this.deviceName,
      ports,
      onChange: () => this.notify(),
    })
    this.channels.set(key, channel)
    channel.start()
    return channel
  }

  channelFor(spec) {
    return this.channels.get(spec.mode === 'dedicated' ? `dedicated:${spec.publicPort}` : 'default') ?? null
  }

  reconnect() {
    for (const channel of this.channels.values()) channel.reconnectNow()
  }

  stopChannels() {
    for (const channel of [...this.channels.values()]) channel.stop()
    this.channels.clear()
  }

  stop() {
    this.stopChannels()
    this.running = false
    this.notify()
  }

  notify() {
    this.updatedAt = Date.now()
    try {
      this.onChange()
    } catch {
      // 同上：回调失败不影响隧道
    }
  }

  status() {
    const channels = [...this.channels.values()].map((channel) => channel.summary())
    const ports = this.specs.map((spec) => {
      const channel = this.channelFor(spec)
      const state = channel ? channel.portState(spec.publicPort) : { state: 'idle', note: '' }
      const tlsUnsupported = Boolean(channel && channel.tlsMismatch && channel.tlsMismatch.has(spec.publicPort))
      return {
        publicPort: spec.publicPort,
        localHost: spec.localHost,
        localPort: spec.localPort,
        mode: spec.mode,
        tls: spec.tls === 'https' ? 'https' : 'http',
        state: state.state,
        note: tlsUnsupported ? '中继器不支持 https（需要升级中继器），这个端口目前仍是明文' : state.note || '',
        channel: channel ? channel.key : null,
      }
    })
    let policy = null
    for (const channel of this.channels.values()) {
      if (channel.policy) {
        policy = channel.policy
        break
      }
    }
    return {
      configured: this.running,
      running: this.running,
      relayUrl: this.relayUrl,
      deviceName: this.deviceName,
      clientId: this.clientId,
      errors: [...this.errors],
      ports,
      channels,
      policy,
      updatedAt: this.updatedAt,
    }
  }
}

// ---------------------------------------------------------------------------
// 插件进程入口：stdin/stdout 每行一个 JSON（宿主协议见 runtime.ts）。
// 只有被当作入口启动时才接管 stdin，被 vitest import 时保持安静。
// ---------------------------------------------------------------------------

function isEntry() {
  const argv1 = process.argv[1] ? path.resolve(process.argv[1]) : ''
  return argv1 !== '' && argv1 === path.resolve(fileURLToPath(import.meta.url))
}

if (isEntry()) startPluginProcess()

function startPluginProcess() {
  let runtime = null
  let readyAt = null

  function reply(id, result) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  }

  function replyError(id, code, message) {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`,
    )
  }

  function emptyStatus() {
    return {
      configured: false,
      running: false,
      relayUrl: null,
      deviceName: '',
      clientId: '',
      errors: ['插件还没完成初始化'],
      ports: [],
      channels: [],
      policy: null,
      updatedAt: Date.now(),
    }
  }

  async function activate(params) {
    const config = params && typeof params.config === 'object' && params.config ? params.config : {}
    const stateDir =
      (params && typeof params.stateDir === 'string' && params.stateDir) ||
      process.env.PILOT_PLUGIN_STATE_DIR ||
      ''
    if (runtime) runtime.stop()
    runtime = new TunnelRuntime({ stateDir })
    await runtime.apply(config)
    readyAt = Date.now()
    return { ok: true, plugin: params && params.plugin ? params.plugin.id : null, readyAt }
  }

  async function request(params) {
    const route = params && params.route && typeof params.route === 'object' ? params.route : {}
    const method = String(route.method || '').toUpperCase()
    const routePath = String(route.path || '')
    if (routePath === 'status' && method === 'GET') {
      return { status: 200, body: runtime ? runtime.status() : emptyStatus() }
    }
    if (routePath === 'reconnect' && method === 'POST') {
      if (!runtime) return { status: 503, body: { ok: false, error: '插件还没完成初始化' } }
      runtime.reconnect()
      return { status: 200, body: runtime.status() }
    }
    if (routePath === 'health' && method === 'GET') {
      return { status: 200, body: { ok: true, readyAt } }
    }
    return { status: 404, body: { error: `unknown route ${method} ${routePath}` } }
  }

  async function handleMessage(message) {
    const id = message.id
    const params = message.params && typeof message.params === 'object' ? message.params : {}
    try {
      if (message.method === 'plugin.activate') return reply(id, await activate(params))
      if (message.method === 'plugin.request') return reply(id, await request(params))
      if (message.method === 'plugin.event') return reply(id, { ok: true, ignored: true })
      if (message.method === 'plugin.deactivate') {
        if (runtime) runtime.stop()
        return reply(id, { ok: true })
      }
      return replyError(id, 400, `unknown method ${String(message.method)}`)
    } catch (error) {
      return replyError(id, 500, errorMessage(error))
    }
  }

  let buffer = ''
  let queue = Promise.resolve()
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line) {
        let parsed = null
        try {
          parsed = JSON.parse(line)
        } catch {
          parsed = null
        }
        if (parsed && typeof parsed === 'object') {
          queue = queue.then(() => handleMessage(parsed))
        }
      }
      index = buffer.indexOf('\n')
    }
  })
  process.stdin.on('end', () => {
    // stdout 是管道，直接 process.exit() 会丢掉还没刷出去的回复。
    queue.then(() => {
      if (runtime) runtime.stop()
      process.exitCode = 0
    })
  })
}
