/**
 * 远程连接直连码：9 位数字唯一码 + 每 5 分钟轮换的 6 位字母数字密码。
 *
 * - 唯一码是这台电脑的长期身份，首次启动生成后写进 `companion.json`；
 *   它同时是中继房间名，手机/另一台 Pilot 只凭它就能寻址到本机。
 * - 密码不进任何存储：由 `codeSecret` 对 5 分钟时间片做 HMAC 现算，
 *   电脑端显示、手机端输入、电脑端校验（接受前后各 1 片，容忍时钟偏差）。
 * - 配对确认用的 ECDH 密钥与配对盐（`codeSecret`）同样持久化，这样每次输入
 *   唯一码+密码都会派生出同一对方向密钥，旧连接与重连路径保持不变。
 */
import { createHmac, createPrivateKey, randomInt, type KeyObject } from 'node:crypto'
import type { CompanionUniqueCode } from '../../shared/types'
import {
  UNIQUE_CODE_PASSWORD_ALPHABET,
  UNIQUE_CODE_PASSWORD_LENGTH,
  UNIQUE_CODE_PASSWORD_PERIOD_MS,
  UNIQUE_CODE_PASSWORD_SKEW,
  UNIQUE_CODE_RE,
} from './constants'
import { base64url, createKeyPair, randomSecret, safeEqualText } from './crypto'
import { seal, unseal } from './helpers'
import type { CompanionServer } from './server'

const PASSWORD_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
const PASSWORD_DIGITS = '23456789'
const SLOT_INFO = 'pilot-unique-code-password:v1:'

export interface StoredCodeKeys {
  publicBase64: string
  privateSealed: string
}

export interface CodeIdentity {
  code: string
  secret: string
  roomKey: string
  publicBase64: string
  privateKey: KeyObject
}

export function generateUniqueCode(): string {
  // 首位非 0，保证始终是 9 位数字；randomInt 上界不含。
  return String(randomInt(100_000_000, 1_000_000_000))
}

export function codeSlotAt(now: number): number {
  return Math.floor(now / UNIQUE_CODE_PASSWORD_PERIOD_MS)
}

export function codeSlotExpiresAt(now: number): number {
  return (codeSlotAt(now) + 1) * UNIQUE_CODE_PASSWORD_PERIOD_MS
}

/** 用户输入里的空格、连字符不参与比较，大小写不敏感。 */
export function normalizeCodePassword(input: unknown): string {
  if (typeof input !== 'string') return ''
  return input.replace(/[\s-]+/g, '').toUpperCase()
}

/**
 * 唯一码配对时双方的配对盐：只由唯一码与用户输入的明文密码派算，
 * 手机端用同一段字符串各自计算，因此不需要额外传递盐。
 */
export function codePairSecret(code: string, password: unknown): string {
  const normalized = normalizeCodePassword(password)
  return Buffer.from(`pilot-code-pair-v1:${code}:${normalized}`, 'utf8').toString('base64url')
}

export function codePasswordForSlot(secretBase64: string, slot: number): string {
  const key = Buffer.from(secretBase64, 'base64url')
  const digest = createHmac('sha256', key).update(`${SLOT_INFO}${slot}`).digest()
  let out = ''
  for (let i = 0; i < digest.length && out.length < UNIQUE_CODE_PASSWORD_LENGTH; i += 1) {
    out += UNIQUE_CODE_PASSWORD_ALPHABET[digest[i]! % UNIQUE_CODE_PASSWORD_ALPHABET.length]
  }
  // 口令必须同时包含字母和数字：全字母/全数字时把最后一位换成另一类。
  const tail = digest[digest.length - 1]!
  if (!/[0-9]/.test(out)) {
    out = out.slice(0, -1) + PASSWORD_DIGITS[tail % PASSWORD_DIGITS.length]
  } else if (!/[A-Z]/.test(out)) {
    out = out.slice(0, -1) + PASSWORD_LETTERS[tail % PASSWORD_LETTERS.length]
  }
  return out
}

export function verifyCodePassword(
  secretBase64: string,
  input: unknown,
  now = Date.now(),
): boolean {
  const supplied = normalizeCodePassword(input)
  if (supplied.length !== UNIQUE_CODE_PASSWORD_LENGTH) return false
  const slot = codeSlotAt(now)
  for (let offset = -UNIQUE_CODE_PASSWORD_SKEW; offset <= UNIQUE_CODE_PASSWORD_SKEW; offset += 1) {
    if (safeEqualText(supplied, codePasswordForSlot(secretBase64, slot + offset))) return true
  }
  return false
}

function createStoredCodeKeys(): StoredCodeKeys {
  const pair = createKeyPair()
  const der = pair.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer
  return { publicBase64: pair.publicBase64, privateSealed: seal(base64url(der)) }
}

function openCodeKeys(stored: StoredCodeKeys): { privateKey: KeyObject; publicBase64: string } | null {
  try {
    const der = Buffer.from(unseal(stored.privateSealed), 'base64url')
    return {
      privateKey: createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }),
      publicBase64: stored.publicBase64,
    }
  } catch {
    return null
  }
}

/**
 * 读取本机唯一码身份；缺任一字段就补齐（写回 `state`）。
 * `changed=true` 时调用方应尽快 `saveNow()` 落盘。
 */
export function ensureCodeIdentity(server: CompanionServer): {
  identity: CodeIdentity
  changed: boolean
} {
  const state = server.state
  let changed = false
  if (typeof state.uniqueCode !== 'string' || !UNIQUE_CODE_RE.test(state.uniqueCode)) {
    state.uniqueCode = generateUniqueCode()
    changed = true
  }
  if (typeof state.codeSecret !== 'string' || state.codeSecret.length < 20) {
    state.codeSecret = randomSecret(32)
    changed = true
  }
  if (typeof state.codeRoomKey !== 'string' || state.codeRoomKey.length < 20) {
    state.codeRoomKey = randomSecret(24)
    changed = true
  }
  let opened = state.codeKeys ? openCodeKeys(state.codeKeys) : null
  if (!opened) {
    state.codeKeys = createStoredCodeKeys()
    opened = openCodeKeys(state.codeKeys)
    changed = true
  }
  if (!opened) throw new Error('唯一码密钥初始化失败')
  return {
    identity: {
      code: state.uniqueCode!,
      secret: state.codeSecret!,
      roomKey: state.codeRoomKey!,
      publicBase64: opened.publicBase64,
      privateKey: opened.privateKey,
    },
    changed,
  }
}

/**
 * 读侧白名单：`companion.json` 里属于本机唯一码身份的字段。
 *
 * 这些字段只写不读就等于每次重启换一个新唯一码、新密钥与新盐：唯一码不再是
 * 这台电脑的长期身份，已配对手机用旧码也连不上。格式不合法的字段直接丢弃，
 * 交给 `ensureCodeIdentity` 重新生成。
 */
export function readCodeIdentity(raw: unknown): {
  uniqueCode?: string
  codeSecret?: string
  codeRoomKey?: string
  codeKeys?: StoredCodeKeys
} {
  if (!raw || typeof raw !== 'object') return {}
  const value = raw as Record<string, unknown>
  const out: {
    uniqueCode?: string
    codeSecret?: string
    codeRoomKey?: string
    codeKeys?: StoredCodeKeys
  } = {}
  if (typeof value['uniqueCode'] === 'string' && UNIQUE_CODE_RE.test(value['uniqueCode'])) {
    out.uniqueCode = value['uniqueCode']
  }
  if (typeof value['codeSecret'] === 'string' && value['codeSecret'].length >= 20) {
    out.codeSecret = value['codeSecret']
  }
  if (typeof value['codeRoomKey'] === 'string' && value['codeRoomKey'].length >= 20) {
    out.codeRoomKey = value['codeRoomKey']
  }
  const keys = value['codeKeys']
  if (keys && typeof keys === 'object') {
    const pair = keys as Record<string, unknown>
    if (typeof pair['publicBase64'] === 'string' && typeof pair['privateSealed'] === 'string') {
      out.codeKeys = { publicBase64: pair['publicBase64'], privateSealed: pair['privateSealed'] }
    }
  }
  return out
}

/** 给本机界面展示的唯一码与当前时间片密码（绝不放进发给手机的状态里）。 */
export function uniqueCodeInfo(server: CompanionServer): CompanionUniqueCode {
  const { identity, changed } = ensureCodeIdentity(server)
  if (changed) server.blankSave()
  const now = Date.now()
  const expiresAt = codeSlotExpiresAt(now)
  return {
    code: identity.code,
    password: codePasswordForSlot(identity.secret, codeSlotAt(now)),
    expiresAt: new Date(expiresAt).toISOString(),
    remainingMs: Math.max(0, expiresAt - now),
  }
}
