/**
 * 本机密文的加解密入口（API Key、配对令牌、配对密钥、验证码、SMTP 密码）。
 *
 * macOS 上 `electron.safeStorage` 加密用的主密钥存在系统钥匙串的
 * 「<App> Safe Storage」条目里，而钥匙串条目是按「哪个程序签的名」授权的。
 * Pilot 每次升级都会换一次签名（本机签名身份重建 / 开发者证书轮换），于是
 * 升级后第一次读写就可能弹「…想使用钥匙串，请输入钥匙串密码」，点「始终
 * 允许」也只对这一版签名有效 —— 这就是每次升级都要重新授权的原因。
 *
 * 所以 macOS 改用数据目录里的一把 32 字节密钥文件做 AES-256-GCM，格式与
 * `pilot serve` 模式的 electron-shim 一致：`pilot-ns1:` 前缀 + 12 字节 iv +
 * 16 字节 tag + 密文。密钥文件 `secure-storage.key`（0600）跟着数据目录走，
 * 升级只换 app 不动数据目录，读回时不再触发任何系统授权。
 *
 * Windows（DPAPI）与 Linux 的系统凭据不按签名授权、也不弹确认框，保持原样。
 * 解密两种格式都认：带 `pilot-ns1:` 前缀的新密文走文件密钥，其余仍交给
 * `safeStorage`，旧数据不会因为这次切换变成读不出来。
 */
import { app, safeStorage } from 'electron'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SEAL_MAGIC = Buffer.from('pilot-ns1:', 'utf8')
const KEY_FILE = 'secure-storage.key'
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16

export interface SecretBox {
  /** 读取或首次生成密钥；目录不可写时抛错。 */
  ensureKey(): Buffer
  encrypt(value: string): Buffer
  decrypt(value: Buffer): string
}

/** 纯文件实现，单独导出方便测试；生产走 `fileSecretBox()`。 */
export function createFileSecretBox(dir: string): SecretBox {
  let cachedKey: Buffer | null = null

  const ensureKey = (): Buffer => {
    if (cachedKey) return cachedKey
    mkdirSync(dir, { recursive: true })
    const file = join(dir, KEY_FILE)
    if (existsSync(file)) {
      const parsed = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64')
      if (parsed.length === KEY_BYTES) {
        cachedKey = parsed
        return cachedKey
      }
    }
    const created = randomBytes(KEY_BYTES)
    writeFileSync(file, created.toString('base64'), { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(file, 0o600)
    } catch {
      // 文件系统不支持 POSIX 权限时忽略；文件仍在用户数据目录里。
    }
    cachedKey = created
    return cachedKey
  }

  return {
    ensureKey,
    encrypt(value: string): Buffer {
      const key = ensureKey()
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return Buffer.concat([SEAL_MAGIC, iv, cipher.getAuthTag(), body])
    },
    decrypt(value: Buffer): string {
      if (!isFileBoxCipher(value)) throw new Error('不是本机文件密钥密文')
      const key = ensureKey()
      const body = value.subarray(SEAL_MAGIC.length)
      if (body.length < IV_BYTES + TAG_BYTES) throw new Error('本机密文长度不正确')
      const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, IV_BYTES))
      decipher.setAuthTag(body.subarray(IV_BYTES, IV_BYTES + TAG_BYTES))
      return Buffer.concat([
        decipher.update(body.subarray(IV_BYTES + TAG_BYTES)),
        decipher.final(),
      ]).toString('utf8')
    },
  }
}

function isFileBoxCipher(value: Buffer): boolean {
  return value.length >= SEAL_MAGIC.length && value.subarray(0, SEAL_MAGIC.length).equals(SEAL_MAGIC)
}

let fileBox: SecretBox | null | undefined

/** macOS 用数据目录里的文件密钥；其它平台返回 null（沿用 safeStorage）。 */
function activeFileBox(): SecretBox | null {
  if (process.platform !== 'darwin') return null
  if (fileBox === undefined) {
    try {
      fileBox = createFileSecretBox(app.getPath('userData'))
    } catch {
      fileBox = null
    }
  }
  return fileBox
}

/** 当前平台是否正在使用文件密钥（不是系统钥匙串）。 */
export function fileSecretBoxActive(): boolean {
  return process.platform === 'darwin' && activeFileBox() !== null
}

export function secretStorageAvailable(): boolean {
  const box = activeFileBox()
  if (box) {
    try {
      box.ensureKey()
      return true
    } catch {
      // 密钥文件写不了（目录只读等）：退回系统凭据，不影响可用性。
    }
  }
  return safeStorage.isEncryptionAvailable()
}

export function encryptSecret(value: string): Buffer {
  const box = activeFileBox()
  if (box) {
    try {
      return box.encrypt(value)
    } catch {
      // 文件密钥失败时退回系统凭据，不要让保存直接失败。
    }
  }
  return safeStorage.encryptString(value)
}

export function decryptSecret(value: Buffer): string {
  if (isFileBoxCipher(value)) {
    const box = activeFileBox()
    if (box) return box.decrypt(value)
    // 非 macOS 桌面端没有文件密钥，但 `pilot run`（服务器模式）的 electron-shim
    // 用同一格式与数据目录里的密钥文件封存；交给它的 safeStorage 解。
    // 桌面端 Windows 的 DPAPI 密文不带这个前缀，不会走到这里。
    return safeStorage.decryptString(value)
  }
  return safeStorage.decryptString(value)
}

/**
 * 旧密文（系统钥匙串封的、裸 base64）就地换成文件密钥格式的 base64。
 * 已经是新格式、或解不开（钥匙串条目已丢 / 授权被拒 / 不是密文）时返回
 * null，调用方保持原值不动。
 */
export function resealLegacySecret(storedBase64: string): string | null {
  if (!activeFileBox()) return null
  const raw = Buffer.from(storedBase64, 'base64')
  if (raw.length === 0 || isFileBoxCipher(raw)) return null
  try {
    const legacy = safeStorage.decryptString(raw)
    if (!legacy) return null
    return encryptSecret(legacy).toString('base64')
  } catch {
    return null
  }
}

/**
 * 旧版 `s1:<base64 系统钥匙串密文>`（companion.json / 远程主机记录里的
 * `tokenSealed`、`keysSealed` 等）重封为 `s1:<base64 文件密钥密文>`。
 * 已经是新格式或解不开时返回 null。
 */
export function resealLegacyPrefixedSecret(value: string): string | null {
  if (!value.startsWith('s1:')) return null
  if (!activeFileBox()) return null
  const raw = Buffer.from(value.slice(3), 'base64')
  if (raw.length === 0 || isFileBoxCipher(raw)) return null
  try {
    const legacy = safeStorage.decryptString(raw)
    if (!legacy) return null
    const next = encryptSecret(legacy)
    return `s1:${next.toString('base64')}`
  } catch {
    return null
  }
}
