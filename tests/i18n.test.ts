import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { isLocaleSetting, normalizeLocaleTag, resolveLocale } from '../src/shared/i18n'
import { applyLocaleSetting, getLocale, setLocale, t } from '../src/renderer/src/i18n'
import { en } from '../src/renderer/src/locale-en'
import { findScript } from './helpers/find-script'

describe('locale resolution', () => {
  it('maps every Chinese tag to zh-CN and everything else to en', () => {
    expect(normalizeLocaleTag('zh')).toBe('zh-CN')
    expect(normalizeLocaleTag('zh-CN')).toBe('zh-CN')
    expect(normalizeLocaleTag('zh-Hans-CN')).toBe('zh-CN')
    expect(normalizeLocaleTag('zh_TW')).toBe('zh-CN')
    expect(normalizeLocaleTag('en-US')).toBe('en')
    expect(normalizeLocaleTag('de-DE')).toBe('en')
    expect(normalizeLocaleTag('')).toBe('en')
    expect(normalizeLocaleTag(null)).toBe('en')
  })

  it('follows the OS list when the setting is auto', () => {
    expect(resolveLocale('auto', ['zh-Hans-CN', 'en-US'])).toBe('zh-CN')
    expect(resolveLocale('auto', ['en-US', 'zh-Hans-CN'])).toBe('en')
    expect(resolveLocale('auto', 'ja-JP')).toBe('en')
  })

  it('honors a pinned setting over the OS', () => {
    expect(resolveLocale('en', ['zh-CN'])).toBe('en')
    expect(resolveLocale('zh-CN', ['en-US'])).toBe('zh-CN')
  })

  it('falls back to zh-CN when no OS locale is available', () => {
    expect(resolveLocale('auto', [])).toBe('zh-CN')
    expect(resolveLocale(undefined, undefined)).toBe('zh-CN')
  })

  it('validates persisted settings', () => {
    expect(isLocaleSetting('auto')).toBe(true)
    expect(isLocaleSetting('zh-CN')).toBe(true)
    expect(isLocaleSetting('en')).toBe(true)
    expect(isLocaleSetting('fr')).toBe(false)
    expect(isLocaleSetting(null)).toBe(false)
  })
})

describe('renderer translation', () => {
  it('applies the setting and reports whether the language changed', () => {
    const before = getLocale()
    expect(applyLocaleSetting('en', ['zh-CN'])).toBe(before !== 'en')
    expect(getLocale()).toBe('en')
    expect(setLocale('en')).toBe(false)
  })

  it('translates and interpolates placeholders', () => {
    setLocale('en')
    expect(t('剩余 {v1}', { v1: 3 })).toBe('3 left')
    expect(t('{v1} 个会话', { v1: 2 })).toBe('2 sessions')
    expect(t('命中 {v1} 条 · 来自 {v2} 个会话{v3}', { v1: 5, v2: 2, v3: '' })).toBe(
      '5 hits · from 2 sessions',
    )
  })

  it('falls back to Chinese for untranslated copy and keeps unknown vars', () => {
    setLocale('en')
    expect(t('这段文案还没有英文')).toBe('这段文案还没有英文')
    expect(t('剩余 {v1}', {})).toBe('{v1} left')
    setLocale('zh-CN')
    expect(t('剩余 {v1}', { v1: 3 })).toBe('剩余 3')
  })
})

const SCRIPT = findScript('verify-i18n.mjs')

interface Coverage {
  literalKeys: number
  translated: number
  missing: { key: string; where: string }[]
  unused: string[]
}

/**
 * 扫描逻辑只有一处：`pilot/scripts/verify-i18n.mjs`（`pnpm test` 前置与 CI 都跑它）。
 * 这里直接用同一个脚本算一遍，断言缺译与多余译文都为空 —— 测试与本仓 CI 不会因为
 * 两套 TS 遍历实现而给出不同结论。
 */
let cached: Coverage | null = null

function coverage(): Coverage {
  // 三个用例共用一次扫描：一次要读近三百个源文件，跑三遍纯属浪费。
  if (cached) return cached
  const output = execFileSync(process.execPath, [SCRIPT, '--json'], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  })
  cached = JSON.parse(output) as Coverage
  return cached
}

describe('English dictionary coverage', () => {
  it('translates every string wrapped by t()', () => {
    const report = coverage()
    expect(report.literalKeys).toBeGreaterThan(500)
    // 失败时直接把「缺的 key + 首次使用位置」贴到断言里，不用再翻日志。
    expect(report.missing.map((entry) => `${entry.key} @ ${entry.where}`)).toEqual([])
  })

  it('has no entries that no component uses', () => {
    expect(coverage().unused).toEqual([])
  })

  it('keeps the English table in sync with the imported one', () => {
    expect(coverage().translated).toBe(Object.keys(en).length)
  })
})
