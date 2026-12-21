/**
 * macOS 本机文件密钥：升级换签名后不再向系统钥匙串要授权。
 *
 * 钉住四件事：
 *   1. `createFileSecretBox` 自己就能往返加解密，密文带 `pilot-ns1:` 前缀，篡改报错；
 *   2. 密钥文件跨实例可读（重启后仍能解开旧密文）；
 *   3. macOS 分支下 `encryptSecret` 产出文件密钥密文，不再经过 `safeStorage`；
 *   4. 旧版钥匙串密文（`safeStorage.encryptString` 产物、`s1:` 前缀值）能读懂并被重封。
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({ userDataDir: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => hoisted.userDataDir,
    getLocale: () => 'zh-CN',
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.concat([Buffer.from('legacy:'), Buffer.from(value, 'utf8')]),
    decryptString: (buffer: Buffer) => {
      if (!buffer.subarray(0, 7).equals(Buffer.from('legacy:'))) {
        throw new Error('not a keychain ciphertext')
      }
      return buffer.subarray(7).toString('utf8')
    },
  },
}))

import {
  createFileSecretBox,
  decryptSecret,
  encryptSecret,
  resealLegacyPrefixedSecret,
  resealLegacySecret,
  secretStorageAvailable,
} from '../src/main/local-secret'

const MAGIC = Buffer.from('pilot-ns1:', 'utf8')
const root = join(tmpdir(), `pilot-local-secret-${process.pid}-${Date.now()}`)
const originalPlatform = process.platform

beforeAll(async () => {
  hoisted.userDataDir = join(root, 'user-data')
})

afterAll(async () => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  await rm(root, { recursive: true, force: true })
})

describe('createFileSecretBox', () => {
  it('往返加解密，密文带前缀且每次不同', async () => {
    const box = createFileSecretBox(join(root, 'box-a'))
    const first = box.encrypt('sk-secret-value')
    const second = box.encrypt('sk-secret-value')
    expect(first.subarray(0, MAGIC.length).equals(MAGIC)).toBe(true)
    expect(first.equals(second)).toBe(false)
    expect(first.toString('utf8')).not.toContain('sk-secret-value')
    expect(box.decrypt(first)).toBe('sk-secret-value')
    expect(box.decrypt(second)).toBe('sk-secret-value')
  })

  it('密钥文件 0600，新实例能解开旧密文', async () => {
    const dir = join(root, 'box-b')
    const cipher = createFileSecretBox(dir).encrypt('across-restart')
    const keyFile = join(dir, 'secure-storage.key')
    const info = await stat(keyFile)
    // Windows 不认 POSIX 权限位；macOS / Linux 上必须是 0600。
    if (originalPlatform !== 'win32') expect(info.mode & 0o777).toBe(0o600)
    expect(createFileSecretBox(dir).decrypt(cipher)).toBe('across-restart')
  })

  it('篡改密文会报错', async () => {
    const box = createFileSecretBox(join(root, 'box-c'))
    const cipher = Buffer.from(box.encrypt('tamper-me'))
    cipher[cipher.length - 1] = (cipher[cipher.length - 1] ?? 0) ^ 0xff
    expect(() => box.decrypt(cipher)).toThrow()
  })
})

describe('macOS 分支', () => {
  it('切到 darwin 后写出的就是文件密钥密文，不调用 safeStorage', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    expect(secretStorageAvailable()).toBe(true)
    const cipher = encryptSecret('darwin-secret')
    expect(cipher.subarray(0, MAGIC.length).equals(MAGIC)).toBe(true)
    expect(decryptSecret(cipher)).toBe('darwin-secret')
    // 旧的原式密文仍交给 safeStorage 解，旧数据不会读不出来
    expect(decryptSecret(Buffer.from('legacy:old-value'))).toBe('old-value')
  })

  it('重封旧的裸 base64 密文；已是新格式时返回 null', () => {
    const legacy = Buffer.from('legacy:sk-legacy').toString('base64')
    const resealed = resealLegacySecret(legacy)
    expect(resealed).toBeTruthy()
    expect(decryptSecret(Buffer.from(resealed as string, 'base64'))).toBe('sk-legacy')
    expect(resealLegacySecret(resealed as string)).toBeNull()
    expect(resealLegacySecret(Buffer.from('not-legacy').toString('base64'))).toBeNull()
  })

  it('重封旧的 s1: 值并保留前缀；p1: 与新格式返回 null', () => {
    const legacy = `s1:${Buffer.from('legacy:token-1').toString('base64')}`
    const resealed = resealLegacyPrefixedSecret(legacy)
    expect(resealed?.startsWith('s1:')).toBe(true)
    const raw = Buffer.from((resealed as string).slice(3), 'base64')
    expect(raw.subarray(0, MAGIC.length).equals(MAGIC)).toBe(true)
    expect(decryptSecret(raw)).toBe('token-1')
    expect(resealLegacyPrefixedSecret(resealed as string)).toBeNull()
    expect(resealLegacyPrefixedSecret(`p1:${Buffer.from('plain').toString('base64')}`)).toBeNull()
  })
})
