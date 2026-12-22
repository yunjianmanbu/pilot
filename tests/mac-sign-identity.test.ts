// mac-sign-identity.cjs：解析本机签名身份，固定自签身份优先、没有才退回 ad-hoc。
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const {
  LOCAL_SIGN_IDENTITY_NAME,
  parseSigningIdentities,
  resolveMacSignIdentity,
  codesignSignArgs,
} = require('../scripts/mac-sign-identity.cjs')

const SECURITY_OUTPUT = [
  '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Someone (ABC)"',
  `  2) AABBCCDDEEFF00112233445566778899AABBCCDD "${LOCAL_SIGN_IDENTITY_NAME}"`,
  '     2 valid identities found',
].join('\n')

describe('mac-sign-identity', () => {
  it('从 security find-identity 输出里解析出 hash 与名字', () => {
    expect(parseSigningIdentities(SECURITY_OUTPUT)).toEqual([
      { hash: '0123456789ABCDEF0123456789ABCDEF01234567', name: 'Apple Development: Someone (ABC)' },
      { hash: 'AABBCCDDEEFF00112233445566778899AABBCCDD', name: LOCAL_SIGN_IDENTITY_NAME },
    ])
    expect(parseSigningIdentities('')).toEqual([])
    expect(parseSigningIdentities(undefined)).toEqual([])
  })

  it('本机有 Pilot Local Sign 身份时优先用它', () => {
    const run = () => SECURITY_OUTPUT
    expect(resolveMacSignIdentity({ env: {}, run })).toEqual({
      identity: LOCAL_SIGN_IDENTITY_NAME,
      kind: 'local',
    })
  })

  it('没有任何代码签名身份时退回 ad-hoc', () => {
    const run = () => '     0 valid identities found\n'
    expect(resolveMacSignIdentity({ env: {}, run })).toEqual({ identity: '-', kind: 'adhoc' })
  })

  it('环境变量显式指定时直接用，且不再查钥匙串', () => {
    let queried = false
    const run = () => {
      queried = true
      return SECURITY_OUTPUT
    }
    expect(
      resolveMacSignIdentity({ env: { PILOT_MAC_SIGN_IDENTITY: 'My Sign ID' }, run }),
    ).toEqual({ identity: 'My Sign ID', kind: 'explicit' })
    expect(queried).toBe(false)
  })

  it('codesign 参数带固定身份、不盖时间戳', () => {
    expect(codesignSignArgs(LOCAL_SIGN_IDENTITY_NAME, '/Applications/Pilot.app')).toEqual([
      '--force',
      '--deep',
      '--sign',
      LOCAL_SIGN_IDENTITY_NAME,
      '--timestamp=none',
      '/Applications/Pilot.app',
    ])
  })
})

describe('after-pack-adhoc-sign：固定身份签名失败不静默退回 ad-hoc', () => {
  const afterPack = require('../scripts/after-pack-adhoc-sign.cjs') as {
    (context: unknown): Promise<void>
    ALLOW_ADHOC_FALLBACK_ENV: string
    planSignFailure: (env: Record<string, string | undefined>) => { action: string }
    signFailureMessage: (identity: string, detail: string) => string
  }

  it('默认中止打包，只有显式设 PILOT_MAC_ALLOW_ADHOC_FALLBACK=1 才允许退回', () => {
    expect(afterPack.planSignFailure({})).toEqual({ action: 'fail' })
    expect(afterPack.planSignFailure({ PILOT_MAC_ALLOW_ADHOC_FALLBACK: '0' })).toEqual({
      action: 'fail',
    })
    expect(afterPack.planSignFailure({ PILOT_MAC_ALLOW_ADHOC_FALLBACK: '1' })).toEqual({
      action: 'adhoc-fallback',
    })
    expect(afterPack.ALLOW_ADHOC_FALLBACK_ENV).toBe('PILOT_MAC_ALLOW_ADHOC_FALLBACK')
  })

  it('报错文案指出原因、修复方式与强退开关', () => {
    const msg = afterPack.signFailureMessage('Pilot Local Sign', 'errSecInternalComponent')
    expect(msg).toContain('Pilot Local Sign')
    expect(msg).toContain('errSecInternalComponent')
    expect(msg).toContain('钥匙串')
    expect(msg).toContain('PILOT_MAC_ALLOW_ADHOC_FALLBACK=1')
    expect(msg).toContain('重新申请')
  })
})
