import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  DEV_MINOR_LEAD,
  DEFAULT_MIN_MINOR_GAP,
  EXEMPT_OPEN_VERSIONS,
  MIN_MINOR_GAP_BY_REPO,
  checkOpenSourceVersion,
  deriveDevVersion,
  deriveOpenSourceVersion,
  isExemptOpenVersion,
  minMinorGapFor,
  parseVersion,
} from '../scripts/lib/open-source-version.mjs'

/**
 * 三条版本线的落差判据。这套规则一旦算错，代价是「把产品版源码当开源版发出去」，
 * 或者「开源仓反而比产品版还新」——两种都不报错，只是悄悄发生。所以正反两个方向
 * 都钉住：合规版本必须放行，差一个 minor 必须拦下。
 *
 * 口径：开发版 = 产品 minor + 2；开源版 = 产品 minor − 2；落差都算在中间那位。
 */
describe('parseVersion', () => {
  it('接受带不带 v 的 x.y.z', () => {
    expect(parseVersion('1.5.4')).toEqual({ major: 1, minor: 5, patch: 4 })
    expect(parseVersion('v1.5.4')).toEqual({ major: 1, minor: 5, patch: 4 })
  })

  it('拒绝预发布后缀与不完整版本', () => {
    expect(parseVersion('1.5.4-dev.20261130')).toBeNull()
    expect(parseVersion('1.5')).toBeNull()
    expect(parseVersion(undefined)).toBeNull()
  })
})

describe('deriveDevVersion', () => {
  it('开发版主干比产品版高两个 minor', () => {
    expect(deriveDevVersion('1.5.4')).toBe('1.7.4')
    expect(deriveDevVersion('1.10.0')).toBe('1.12.0')
  })

  it('跨 major 也按 minor 相加，不进位', () => {
    expect(deriveDevVersion('1.99.2')).toBe('1.101.2')
  })

  it('默认落差就是常量 DEV_MINOR_LEAD', () => {
    expect(DEV_MINOR_LEAD).toBe(2)
    expect(deriveDevVersion('2.0.0', 0)).toBe('2.0.0')
  })
})

describe('deriveOpenSourceVersion', () => {
  it('开源版比产品版低两个 minor，patch 跟随产品版', () => {
    expect(deriveOpenSourceVersion('1.5.4')).toBe('1.3.4')
    expect(deriveOpenSourceVersion('1.5.0')).toBe('1.3.0')
  })

  it('minor 不足两个时不猜，直接报错让人显式指定', () => {
    expect(() => deriveOpenSourceVersion('1.0.0')).toThrow(/显式指定/)
    expect(() => deriveOpenSourceVersion('2.1.3')).toThrow(/显式指定/)
  })

  it('默认落差就是常量 DEFAULT_MIN_MINOR_GAP', () => {
    expect(DEFAULT_MIN_MINOR_GAP).toBe(2)
  })
})

describe('checkOpenSourceVersion', () => {
  const verdict = (openSourceVersion: string, productVersion = '1.5.4') =>
    checkOpenSourceVersion({ productVersion, openSourceVersion, minMinorGap: 2 })

  it('落后正好两个 minor 放行', () => {
    expect(verdict('1.3.4').ok).toBe(true)
  })

  it('落后更多也放行', () => {
    expect(verdict('1.0.9').ok).toBe(true)
  })

  it('只落后一个 minor 拦下，并给出上限', () => {
    const result = verdict('1.4.4')
    expect(result.ok).toBe(false)
    expect(result.gap).toBe(1)
    expect(result.allowedMax).toBe('1.3.999')
    expect(result.reason).toContain('至少 2 个')
  })

  it('开源版与产品版同号同样拦下（gap 为 0）', () => {
    const result = verdict('1.5.4')
    expect(result.ok).toBe(false)
    expect(result.gap).toBe(0)
    expect(result.reason).toContain('不比产品版')
  })

  it('开源版比产品版新也拦下（gap 为负）', () => {
    const result = verdict('1.7.0')
    expect(result.ok).toBe(false)
    expect(result.gap).toBe(-2)
    expect(result.reason).toContain('不比产品版')
  })

  it('版本号读不出来时不误判为合规', () => {
    expect(verdict('').ok).toBe(false)
    expect(checkOpenSourceVersion({ productVersion: 'x', openSourceVersion: '1.3.4' }).ok).toBe(false)
  })
})

describe('各仓库落差与豁免', () => {
  it('只有桌面端设落差，手机端与中继器源码即产品', () => {
    expect(minMinorGapFor('pilot')).toBe(2)
    expect(minMinorGapFor('pilot-link')).toBe(0)
    expect(minMinorGapFor('pilot-connector')).toBe(0)
    expect(MIN_MINOR_GAP_BY_REPO['pilot-connector']).toBe(0)
  })

  it('落差为 0 的仓库不做版本判定', () => {
    expect(checkOpenSourceVersion({ productVersion: '1.2.2', openSourceVersion: '1.1.35', minMinorGap: 0 }).ok).toBe(
      true,
    )
  })

  it('已开源的 1.5.3 在豁免清单里，且按 minor 比对不受 patch 影响', () => {
    expect(EXEMPT_OPEN_VERSIONS.pilot).toContain('1.5.3')
    expect(isExemptOpenVersion('pilot', '1.5.3')).toBe(true)
    expect(isExemptOpenVersion('pilot', '1.5.2')).toBe(false)
    expect(isExemptOpenVersion('pilot-link', '1.5.3')).toBe(false)
  })
})

describe('README 必须写明三条版本线', () => {
  // 规则改了而 README 没改，读文档的人就会以为开源版只差一个 minor。
  // 断言文档里点名常量而不是断言具体数字：数字改了只改常量，文档自动仍然成立，
  // 但「文档还在讲这条规则」不能悄悄丢掉。
  const readme = readFileSync(new URL('../README.zh-CN.md', import.meta.url), 'utf8')
  const readmeEn = readFileSync(new URL('../README.md', import.meta.url), 'utf8')

  it('中文 README 讲清开发版领先两个迭代、开源版落后两个大版本', () => {
    expect(readme).toContain('DEV_MINOR_LEAD')
    expect(readme).toContain('MIN_MINOR_GAP_BY_REPO')
    expect(readme).toMatch(/领先/)
    expect(readme).toMatch(/落后/)
  })

  it('英文 README 同一条规则不能缺', () => {
    expect(readmeEn).toContain('DEV_MINOR_LEAD')
    expect(readmeEn).toContain('MIN_MINOR_GAP_BY_REPO')
    expect(readmeEn).toMatch(/leads? the product build/i)
    expect(readmeEn).toMatch(/leads? the open-source build/i)
  })
})
