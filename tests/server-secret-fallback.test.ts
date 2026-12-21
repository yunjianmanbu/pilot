/**
 * 非 macOS 平台（含 Windows 的 `pilot run` 服务器模式）对 `pilot-ns1:` 密文的解密回落。
 *
 * 背景：electron-shim 的 safeStorage 用 `pilot-ns1:` 前缀 + 数据目录密钥文件封存，
 * 而 `decryptSecret` 过去只在 macOS（有文件密钥）时才走本地解密，其它平台直接抛
 * 「本机密钥不可用」。结果 `pilot run` 在 Windows 上写入 API Key 后下一次读不出来，
 * 报「没有配置模型 API Key」。这里钉住：非 darwin 平台把带前缀的密文交给 safeStorage 解。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({ decryptString: null as unknown as (buffer: Buffer) => string }))

vi.mock('electron', () => ({
  app: { getPath: () => '', getLocale: () => 'zh-CN' },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.concat([Buffer.from('pilot-ns1:', 'utf8'), Buffer.from(value, 'utf8')]),
    decryptString: (buffer: Buffer) => hoisted.decryptString(buffer),
  },
}))

import { decryptSecret } from '../src/main/local-secret'

describe('非 macOS 的 pilot-ns1 密文回落', () => {
  let platformSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  })
  afterEach(() => {
    platformSpy.mockRestore()
  })

  it('带前缀的密文交给 safeStorage.decryptString，而不是抛本机密钥不可用', () => {
    const seen: Buffer[] = []
    hoisted.decryptString = (buffer) => {
      seen.push(buffer)
      return buffer.subarray('pilot-ns1:'.length).toString('utf8')
    }
    const cipher = Buffer.concat([Buffer.from('pilot-ns1:', 'utf8'), Buffer.from('sk-from-shim', 'utf8')])
    expect(decryptSecret(cipher)).toBe('sk-from-shim')
    expect(seen).toHaveLength(1)
    expect(seen[0]?.equals(cipher)).toBe(true)
  })

  it('不带前缀的旧密文仍交给 safeStorage', () => {
    hoisted.decryptString = () => 'legacy-value'
    expect(decryptSecret(Buffer.from('legacy-value'))).toBe('legacy-value')
  })
})
