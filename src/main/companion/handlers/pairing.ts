// 配对与中继房间：配对二维码的生成与批准、待批准配对的下发、中继房间的建立与关闭，以及中继地址推导。
// 由 server.ts 的同名方法机械搬出：方法体逐字保留，this 换成 host 参数。
import QRCode from 'qrcode'
import type { CompanionPairRequest, CompanionPairing } from '../../../shared/types'
import { splitRelayUrl, relayLaneUrl } from '../../../shared/relay'
import { createKeyPair, randomId, randomLookup, randomSecret } from '../crypto'
import { RelayHostChannel, type RelayChannelState } from '../relay'
import {
  APP_DOWNLOAD_URL,
  PAIRING_TTL_MS,
  PAIR_APPROVAL_TTL_MS,
  PAIR_BUSY_REASON,
  TRANSFER_PAIRING_TTL_MS,
} from '../constants'
import { nowIso, wsEndpoint } from '../helpers'
import { ensureCodeIdentity } from '../unique-code'
import { RelaySocket } from '../relay-socket'
import type { ClientConnection, PairingOffer } from '../types'
import type { CompanionServer } from '../server'

export async function createPairing(
  server: CompanionServer,
): Promise<CompanionPairing> {
  return server.buildPairingOffer(false)
}

/**
 * 配对二维码的静区宽度（模块数）。
 *
 * 规范要求 4 模块，但屏幕对屏幕扫码没有纸张边缘，二维码四周的白底卡片本身
 * （`.companion-qr` 的 padding + 背景）就补足了静区；省下的两圈全部让给模块
 * 尺寸，同样显示宽度下每个模块大 5%。
 */
export const PAIRING_QR_MARGIN = 2

/** 源图像素：每个模块多少像素。转给另一台手机的那张显示更大，多给一档。 */
export function pairingQrScale(autoApprove: boolean): number {
  return autoApprove ? 16 : 12
}

export async function createTransferPairing(
  server: CompanionServer,
): Promise<CompanionPairing> {
  return server.buildPairingOffer(true)
}

export async function buildPairingOffer(
  server: CompanionServer,
  autoApprove: boolean,
  enrollOnly = false,
  /**
   * 覆盖默认有效期。默认按「换机码 2 分钟 / 扫码码 5 分钟」取，而 CLI 被控端
   * 的接入码要熬过「被控端提交 → 控制端的人批准 → 控制端反连」这一段，
   * 所以由调用方传 `ENROLL_NODE_LINK_TTL_MS`。
   */
  ttlOverrideMs?: number,
): Promise<CompanionPairing> {
  if (!server.state.enabled) {
    server.state.enabled = true
    await server.saveNow()
  }
  await server.start()
  const port = server.listeningPort()
  if (!port) throw new Error('手机连接服务启动失败')
  server.clearOffer()
  const ttl = ttlOverrideMs && ttlOverrideMs > 0 ? ttlOverrideMs : autoApprove ? TRANSFER_PAIRING_TTL_MS : PAIRING_TTL_MS
  const keyPair = createKeyPair()
  const offer: PairingOffer = {
    lookup: randomLookup(),
    secret: randomSecret(16),
    keys: keyPair,
    expiresAt: Date.now() + ttl,
    room: randomId(24),
    roomKey: randomSecret(24),
    autoApprove,
    ...(enrollOnly ? { enrollOnly: true } : {}),
  }
  server.offer = offer
  server.offerTimer = setTimeout(() => {
    if (server.offer === offer) {
      server.offer = null
      if (!server.roomInUse(offer.room)) server.closeRelayRoom(offer.room)
      if (server.pendingPair) {
        server.settlePairing(
          server.pendingPair.request.requestId,
          false,
          '配对二维码已失效，请在电脑上重新生成',
        )
      }
      server.emitStatus()
    }
  }, ttl)
  server.offerTimer.unref?.()
  const host = server.addressHost()
  const publicBase = server.publicBaseUrl()
  const localAddress = publicBase || `http://${host}:${port}/`
  const lanRelay = publicBase ? wsEndpoint(publicBase) : `ws://${host}:${port}/ws`
  const relayUrl = server.relayUrl()
  const baseUrl = server.appBaseUrl() || localAddress
  if (relayUrl) server.ensureRelayRoom(offer.room, offer.roomKey)
  const payload: Record<string, unknown> = {
    v: 1,
    r: relayUrl || lanRelay,
    d: server.state.deviceId,
    k: offer.lookup,
    s: offer.secret,
    p: keyPair.publicBase64,
    n: server.options.deviceName,
  }
  if (relayUrl) {
    // The phone prefers the direct LAN address when both devices share a
    // network and falls back to the cloud connector otherwise.
    payload['l'] = lanRelay
    payload['x'] = offer.room
    payload['h'] = offer.roomKey
    // L1 admission code. The relay checks it before it will put the phone
    // in a room, so the pairing payload is how it reaches the phone without
    // the user typing anything. It is no more sensitive than `h`.
    const access = server.relayAccess()
    if (access) payload['a'] = access
  }
  const url = new URL(baseUrl)
  url.hash = `p=${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
  // 扫码失败的主因是载荷太密：约 530 字符，即使 L 级也要 v16（81×81 模块）。
  // 所以做了两件事：一是把二维码本身简化（静区 4 → 2 模块，纠错 M → L），
  // 二是源图按 12 倍模块生成、CSS 侧用 image-rendering: pixelated 最近邻缩放，
  // 避免浏览器缩小后把模块边缘插值成灰边。
  // 显示尺寸保持原来的 208px（见 .companion-pair-grid）：载荷已经简化，不再
  // 靠加宽容器换模块尺寸；要多看到一些细节就点二维码开全屏那层。
  const qrText = url.toString()
  const errorCorrectionLevel = 'L' as const
  const qrDataUrl = await QRCode.toDataURL(qrText, {
    errorCorrectionLevel,
    margin: PAIRING_QR_MARGIN,
    // 转交给另一台手机扫的那张在手机上显示，多给一档源像素。
    scale: pairingQrScale(autoApprove),
    color: { dark: '#000000', light: '#ffffff' },
  })
  server.emitStatus()
  return {
    url: url.toString(),
    qrDataUrl,
    address: baseUrl,
    expiresAt: new Date(offer.expiresAt).toISOString(),
    mode: relayUrl ? 'cloud' : 'lan',
  }
}

export function resolvePairing(
  server: CompanionServer,
  requestId: string,
  approved: boolean,
  role?: 'host' | 'client',
): boolean {
  return server.settlePairing(
    requestId,
    approved,
    approved ? undefined : '电脑端拒绝了本次配对',
    role,
  )
}

export function pendingPairing(
  server: CompanionServer,
): CompanionPairRequest | null {
  return server.pendingPair?.request ?? null
}

export function requestPairApproval(
  server: CompanionServer,
  /**
   * 申请人。`connection` 传带 socket 的连接对象（扫码/握手）；网页服务的 ticket
   * 申请只有来源地址，传 `{ address, via: 'lan' }` 即可。
   */
  connection: Pick<ClientConnection, 'address' | 'via'> & Partial<ClientConnection>,
  input: {
    phoneId: string
    name: string
    platform: string
    mode?: 'qr' | 'browser'
    /** 浏览器申请时页面自报的期望身份；审批时本机可以改。 */
    role?: 'host' | 'client'
  },
): Promise<{ approved: boolean; reason?: string; role?: 'host' | 'client' }> {
  if (server.pendingPair) {
    // Checked before `pair.pending` so the phone never sees "waiting" and then
    // an immediate rejection for the same attempt.
    return Promise.resolve({ approved: false, reason: PAIR_BUSY_REASON })
  }
  const ttl = server.options.pairApprovalTtlMs ?? PAIR_APPROVAL_TTL_MS
  const request: CompanionPairRequest = {
    requestId: randomId(12),
    phoneId: input.phoneId,
    name: input.name,
    platform: input.platform,
    address: connection.address,
    via: connection.via,
    mode: input.mode ?? 'qr',
    ...(input.role ? { role: input.role } : {}),
    requestedAt: nowIso(),
    expiresAt: new Date(Date.now() + ttl).toISOString(),
  }
  return new Promise((resolvePromise) => {
    server.pendingPair = {
      request,
      ...(connection.socket ? { connection: connection as ClientConnection } : {}),
      resolve: resolvePromise,
    }
    server.pairApprovalTimer = setTimeout(() => {
      server.settlePairing(
        request.requestId,
        false,
        '电脑端没有在限定时间内确认，请在电脑上重新生成二维码',
      )
    }, ttl)
    server.pairApprovalTimer.unref?.()
    server.emitStatus()
    try {
      // Every host shows the request the same way: one run event. A host that
      // offers no prompt (headless without a console) leaves it pending, so
      // an unwired deployment fails closed instead of pairing silently.
      server.options.onEvent?.({ type: 'companion.pair_request', request })
    } catch {
      // A broken prompt must not strand the phone without an answer.
      server.settlePairing(request.requestId, false, '电脑端无法显示配对确认')
    }
  })
}

export function settlePairing(
  server: CompanionServer,
  requestId: string,
  approved: boolean,
  reason?: string,
  role?: 'host' | 'client',
): boolean {
  const pending = server.pendingPair
  if (!pending || pending.request.requestId !== requestId) return false
  server.pendingPair = null
  if (server.pairApprovalTimer) {
    clearTimeout(server.pairApprovalTimer)
    server.pairApprovalTimer = null
  }
  // 角色只对「浏览器直连申请」有意义：扫码配对是本机手机，走的是 paired。
  const granted = pending.request.mode === 'browser' && role ? role : undefined
  pending.resolve({ approved, reason, ...(granted ? { role: granted } : {}) })
  try {
    server.options.onEvent?.({
      type: 'companion.pair_resolved',
      requestId,
      approved,
      reason,
      ...(granted ? { role: granted } : {}),
    })
  } catch {
    // The desktop mirror is best-effort.
  }
  server.emitStatus()
  return true
}

export async function appQr(
  server: CompanionServer,
): Promise<{ url: string; qrDataUrl: string }> {
  const configured = (server.options.appDownloadUrl ?? APP_DOWNLOAD_URL).trim()
  const url = configured || server.appBaseUrl() || server.status().address || server.localUrl()
  if (!url) throw new Error('手机 App 地址尚未配置')
  if (server.appQrCache?.url === url) return server.appQrCache
  const qrDataUrl = await QRCode.toDataURL(url, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 360,
    color: { dark: '#0b1118', light: '#ffffff' },
  })
  server.appQrCache = { url, qrDataUrl }
  return server.appQrCache
}

export function roomInUse(
  server: CompanionServer,
  room: string,
): boolean {
  return Object.values(server.state.phones).some((phone) => phone.relayRoom === room)
}

export function ensureRelayRoom(
  server: CompanionServer,
  room: string,
  key: string,
): void {
  const url = server.relayUrl()
  if (!url || !room || !key) return
  openRelayRoom(server, room, key, url, 'relay')
  // 远程桌面不借手机的房间通道：同一个房间在 /desktop 上再开一份双生房间，
  // 被控端的远程桌面连接（remote-client.ts）走那条通道进来。
  openRelayRoom(server, room, key, relayLaneUrl(url, 'desktop'), 'desktop')
}

/** 两条通道在 relayRooms 里各用各的 key，避免同号房间互相覆盖。 */
function relayRoomKey(lane: 'relay' | 'desktop', room: string): string {
  return lane === 'desktop' ? `desktop:${room}` : room
}

function openRelayRoom(
  server: CompanionServer,
  room: string,
  key: string,
  url: string,
  lane: 'relay' | 'desktop',
): void {
  if (!url) return
  const storeKey = relayRoomKey(lane, room)
  if (server.relayRooms.has(storeKey)) return
  const sockets = new Map<string, RelaySocket>()
  let channel: RelayHostChannel
  channel = new RelayHostChannel(
    url,
    room,
    key,
    {
      onPeerOpen: (cid) => {
        const socket = new RelaySocket(channel, cid)
        sockets.set(cid, socket)
        server.handleConnection(socket, { via: 'relay' })
      },
      onPeerClose: (cid) => {
        const socket = sockets.get(cid)
        sockets.delete(cid)
        socket?.closeFromPeer()
      },
      onFrame: (cid, frame) => {
        sockets.get(cid)?.deliver(frame)
      },
      onState: (state: RelayChannelState) => {
        server.relayError = state.error
        server.emitStatus()
      },
    },
    server.relayAccess(),
  )
  server.relayRooms.set(storeKey, { channel, sockets, lane, room })
  channel.start()
}

export function startRelay(
  server: CompanionServer,
): void {
  if (!server.relayUrl()) return
  for (const phone of Object.values(server.state.phones)) {
    if (phone.relayRoom && phone.relayKey) server.ensureRelayRoom(phone.relayRoom, phone.relayKey)
  }
  if (server.offer) server.ensureRelayRoom(server.offer.room, server.offer.roomKey)
  // 唯一码房间常驻：手机凭 9 位唯一码就能在中继里寻址到本机。
  const { identity, changed } = ensureCodeIdentity(server)
  if (changed) server.blankSave()
  server.ensureRelayRoom(identity.code, identity.roomKey)
}

export function closeRelayRoom(
  server: CompanionServer,
  room: string,
): void {
  // 同一个房间在两条通道上各有一份，关的时候两个都关。
  const keys = [...server.relayRooms.entries()]
    .filter(([storeKey, state]) => state.room === room || storeKey === room)
    .map(([storeKey]) => storeKey)
  if (keys.length === 0) return
  for (const key of keys) {
    const state = server.relayRooms.get(key)
    if (!state) continue
    server.relayRooms.delete(key)
    // This is an explicit room shutdown (companion disabled or relay address
    // changed), so tell phones immediately instead of waiting for the relay's
    // host grace period.
    for (const socket of state.sockets.values()) socket.close(1000, 'room closed')
    state.sockets.clear()
    state.channel.stop()
  }
  server.emitStatus()
}

export function stopRelay(
  server: CompanionServer,
): void {
  for (const state of [...server.relayRooms.values()]) {
    if (state.room) server.closeRelayRoom(state.room)
  }
  // 兜底：没记 room 的条目直接摘掉对应通道。
  for (const [key, state] of [...server.relayRooms.entries()]) {
    server.relayRooms.delete(key)
    state.channel.stop()
  }
  server.relayError = null
}

export function activeOffer(
  server: CompanionServer,
): PairingOffer | null {
  if (!server.offer) return null
  if (server.offer.expiresAt <= Date.now()) {
    server.clearOffer()
    return null
  }
  return server.offer
}

export function clearOffer(
  server: CompanionServer,
): void {
  const room = server.offer?.room
  server.offer = null
  if (server.offerTimer) {
    clearTimeout(server.offerTimer)
    server.offerTimer = null
  }
  if (room && !server.roomInUse(room)) server.closeRelayRoom(room)
  // A new QR code invalidates any phone still waiting on the old one.
  if (server.pendingPair) {
    server.settlePairing(
      server.pendingPair.request.requestId,
      false,
      '配对二维码已更换，请重新扫码',
    )
  }
}

export function relayEndpoint(
  server: CompanionServer,
): { url: string; access: string } {
  const override = (server.options.relayUrl ?? '').trim()
  const raw = override || server.options.store.settingsView().relayUrl
  return splitRelayUrl(raw)
}

export function relayUrl(
  server: CompanionServer,
): string {
  return server.relayEndpoint().url
}

export function relayAccess(
  server: CompanionServer,
): string {
  return server.relayEndpoint().access
}

export function relaySource(
  server: CompanionServer,
): 'env' | 'settings' | 'none' {
  if ((server.options.relayUrl ?? '').trim()) return 'env'
  return server.options.store.settingsView().relayUrl.trim() ? 'settings' : 'none'
}

export function localUrl(
  server: CompanionServer,
): string {
  const port = server.listeningPort()
  return port ? `http://127.0.0.1:${port}/` : ''
}
