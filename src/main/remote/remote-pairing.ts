/**
 * 把「远程接入码」解析成连中继 + 配对所需的全部参数。
 *
 * A 端（只当界面的那台机器）拿到的接入码就是 B 端（执行机）已经生成的
 * 配对链接：`pilot://pair#p=<base64url JSON>`。它与手机扫码得到的是同一份
 * 载荷（`companion/handlers/pairing.ts:92-114` 组装），因此 B 端不需要为
 * 「另一台 Pilot 接入」新增任何生成逻辑——用户在 B 上照常生成配对码，
 * 把链接粘进 A 即可。
 *
 * 这里刻意做成纯函数：解析失败要在动网络之前就说清楚，而不是连上中继
 * 之后收到一条 `auth_failed` 让人猜是哪一段错了。
 */
import { LOOKUP_RE, UNIQUE_CODE_PASSWORD_LENGTH, UNIQUE_CODE_RE } from '../companion/constants'
import { fromBase64url } from '../companion/crypto'
import { codePairSecret, normalizeCodePassword } from '../companion/unique-code'
import { OFFICIAL_RELAY_URL, splitRelayUrl } from '../../shared/relay'

const ROOM_RE = /^[A-Za-z0-9_-]{16,64}$/
const SECRET_RE = /^[A-Za-z0-9_-]{16,128}$/
const RELAY_URL_RE = /^wss?:\/\/[^\s]+$/i
const PUBLIC_KEY_BYTES = 64
const MAX_TEXT = 4096

export interface RemotePairingTarget {
  /** 中继 WebSocket 地址，已去掉准入码片段。 */
  relayUrl: string
  /** L1 准入码 `id:secret`；中继没开 STRICT 时为空。 */
  access: string
  room: string
  roomKey: string
  /** B 端自己声明的设备标识，后续 `hello` 必须与之一致。 */
  deviceId: string
  deviceName: string
  /** 配对 offer 的查找键。 */
  lookup: string
  /** 一次性配对密钥，与 ECDH 共享密钥一起派生两把 AES 密钥。 */
  secret: string
  /** B 端的 P-256 公钥（base64url，原始 64 字节）。 */
  hostPublicKey: string
  /**
   * 局域网直连回退地址（载荷里的 `l`，形如 `ws://192.168.0.105:PORT/ws`）。
   * 同网段时先连它，连不上（跨网段或地址过期）再走中继房间。
   */
  lanHint?: string
}

function decodePayload(raw: string): Record<string, unknown> {
  let text: string
  try {
    text = fromBase64url(raw, '接入码').toString('utf8')
  } catch {
    throw new Error('接入码格式不正确')
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('接入码内容无法解析')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('接入码内容无法解析')
  }
  return value as Record<string, unknown>
}

function requireText(
  source: Record<string, unknown>,
  key: string,
  label: string,
  pattern?: RegExp,
): string {
  const value = source[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`接入码缺少${label}`)
  }
  if (pattern && !pattern.test(value)) throw new Error(`接入码的${label}不正确`)
  return value
}

/**
 * 接受三种写法：完整链接、`#p=` 之后的片段、以及裸载荷本身
 * （与手机端 `lib/pairing.js:123-130` 的入口保持一致）。
 */
export function parseRemotePairingText(text: unknown): RemotePairingTarget {
  const value = typeof text === 'string' ? text.trim() : ''
  if (!value) throw new Error('请粘贴 B 端生成的配对链接')
  if (value.length > MAX_TEXT) throw new Error('接入码过长')

  const marker = value.indexOf('#p=')
  const payloadText =
    marker >= 0 ? value.slice(marker + 3) : /^[A-Za-z0-9_-]{40,}$/.test(value) ? value : ''
  if (!payloadText) throw new Error('这看起来不是有效的配对链接')

  const payload = decodePayload(payloadText)

  const relayUrl = requireText(payload, 'r', '中继地址', RELAY_URL_RE)
  const deviceId = requireText(payload, 'd', '电脑标识')
  const lookup = requireText(payload, 'k', '配对查找键', LOOKUP_RE)
  const secret = requireText(payload, 's', '配对密钥', SECRET_RE)

  const hostPublicKeyRaw = requireText(payload, 'p', '电脑公钥')
  const hostPublicKeyBytes = fromBase64url(hostPublicKeyRaw, '电脑公钥')
  if (hostPublicKeyBytes.length !== PUBLIC_KEY_BYTES) throw new Error('接入码的电脑公钥不正确')

  const access = typeof payload['a'] === 'string' ? payload['a'] : ''
  const deviceName = typeof payload['n'] === 'string' && payload['n'].trim() ? payload['n'] : '远程电脑'

  // 房间号与房间密钥只有「走中继」的接入码才有：`pairing.ts:109` 在没有
  // relayUrl 时只写局域网地址 `r`，不写 `x`/`h`。两台桌面端在同一局域网里
  // 互相接入走的就是这条路（`/ws` 上直接 `pair.join`，没有 relay.hello 那一层），
  // 所以这里不能把它当成坏码——否则「让对方控制本机」在没有中继时永远失败。
  const room = typeof payload['x'] === 'string' ? payload['x'] : ''
  const roomKey = typeof payload['h'] === 'string' ? payload['h'] : ''
  // `l`（局域网回退地址）只在「对方配了中继」时才会写，和 `x`/`h` 是同一分支
  // （`pairing.ts:109-114`）。所以「有 l 却没房间」才是真坏码；两者都没有
  // 就是纯局域网接入码，`r` 直接就是被控端自己的 `/ws`。
  const lanHint = typeof payload['l'] === 'string' ? payload['l'] : ''
  if (lanHint && (!room || !roomKey)) throw new Error('接入码缺少中继房间信息')
  if (room && !ROOM_RE.test(room)) throw new Error('接入码的中继房间号不正确')
  if (roomKey && !SECRET_RE.test(roomKey)) throw new Error('接入码的中继房间密钥不正确')
  if (room && !roomKey) throw new Error('接入码缺少中继房间密钥')

  return {
    relayUrl,
    access,
    room,
    roomKey,
    deviceId,
    deviceName,
    lookup,
    secret,
    hostPublicKey: hostPublicKeyRaw,
    ...(lanHint ? { lanHint } : {}),
  }
}

/** 唯一码直连的规范化输入：唯一码只留数字，密码去空格/连字符并转大写。 */
export interface RemoteCodeInput {
  code: string
  password: string
}

export function normalizeRemoteCodeInput(rawCode: unknown, rawPassword: unknown): RemoteCodeInput {
  const code = String(rawCode ?? '').replace(/\D+/g, '')
  if (!UNIQUE_CODE_RE.test(code)) throw new Error('唯一码应为 9 位数字')
  const password = normalizeCodePassword(typeof rawPassword === 'string' ? rawPassword : '')
  if (password.length !== UNIQUE_CODE_PASSWORD_LENGTH || !/^[A-Z0-9]+$/.test(password)) {
    throw new Error('动态密码应为 6 位字母或数字')
  }
  return { code, password }
}

export interface RemoteCodePairing {
  target: RemotePairingTarget
  code: string
  password: string
}

/**
 * 唯一码直连：A 端不需要粘贴接入码，只要 9 位唯一码 + 当前 5 分钟动态密码。
 * 与手机端 `pilot-link/lib/pairing.js: codePairingPayload` 同一条路：房间名与
 * 房间密钥都用唯一码，配对盐由双方各自现算；中继地址沿用本机设置里那条。
 */
export function parseRemoteCodePairing(input: {
  code: unknown
  password: unknown
  relayUrl?: unknown
}): RemoteCodePairing {
  const { code, password } = normalizeRemoteCodeInput(input.code, input.password)
  const rawRelay = String(input.relayUrl ?? '').trim() || OFFICIAL_RELAY_URL
  const { url: relayUrl, access } = splitRelayUrl(rawRelay)
  if (!relayUrl || !RELAY_URL_RE.test(relayUrl)) {
    throw new Error('唯一码直连需要一个可用的中继地址，请先在设置里检查中继地址')
  }
  return {
    code,
    password,
    target: {
      relayUrl,
      access,
      room: code,
      roomKey: code,
      deviceId: '',
      deviceName: '',
      lookup: '',
      secret: codePairSecret(code, password),
      hostPublicKey: '',
    },
  }
}
