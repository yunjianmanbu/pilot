// 「打开账号页就自动认一遍」的节流判据。
//
// 这条判据决定两件相反的事：漏判会让用户打开页面仍然看到一堆分不清的目录名
// （就是本用例要防的回归）；判太松则每进一次页面都去连十几个 CDP 端口，把页面拖卡。
// 所以两条边界都要钉住：够新且认得出是谁才跳过；除此之外一律重探。
import { describe, expect, it, vi } from 'vitest'
import type { BrowserAccount } from '../src/shared/browser-accounts'

vi.mock('../src/main/browser/launcher', () => ({
  isCdpAlive: async () => false,
  listCdpCookieNames: async () => [],
  detectBrowsers: () => [],
  launchAccount: async () => {
    throw new Error('not used')
  },
  closeAccount: async () => false,
  portOwnedByAccount: async () => true,
  writeAccountMarker: async () => undefined,
}))

vi.mock('../src/main/browser/auth-probe', () => ({
  probeAccountAuth: async () => {
    throw new Error('not used')
  },
}))

const { shouldSkipAuthCheck } = await import('../src/main/browser/service')

const NOW = Date.parse('2026-11-30T12:00:00.000Z')
const TEN_MIN = 10 * 60_000

function account(over: Partial<BrowserAccount> = {}): BrowserAccount {
  return {
    id: 'xhs-a1',
    platform: 'xiaohongshu',
    platformLabel: '小红书',
    label: 'xhs-profile-b',
    browser: 'edge',
    profileDir: 'E:/tmp/profiles/xhs-a1',
    port: 9335,
    loginUrl: 'https://creator.xiaohongshu.com/publish/publish',
    notes: '',
    sessions: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    lastOpenedAt: '',
    authState: 'signed-in',
    authCheckedAt: new Date(NOW - 60_000).toISOString(),
    authAccountName: '爪爪宠记',
    lease: null,
    ...over,
  }
}

describe('自动认号的节流判据', () => {
  it('刚查过、且已经认出昵称的号跳过，省掉每次进页面都连一遍 CDP', () => {
    expect(shouldSkipAuthCheck(account(), TEN_MIN, NOW)).toBe(true)
  })

  it('没给节流窗（手动点「检查已打开的号」）时永远重探', () => {
    expect(shouldSkipAuthCheck(account(), 0, NOW)).toBe(false)
  })

  it('结论过旧就重探：昨天的「已登录」不能当成今天还能用', () => {
    const stale = account({ authCheckedAt: new Date(NOW - 5 * 60 * 60_000).toISOString() })
    expect(shouldSkipAuthCheck(stale, TEN_MIN, NOW)).toBe(false)
  })

  it('认不出昵称的号一定重探——那正是用户看不懂「这是谁」的情形', () => {
    expect(shouldSkipAuthCheck(account({ authAccountName: '' }), TEN_MIN, NOW)).toBe(false)
  })

  it('上次判不出结果（unknown）也重探，别把没查过当成查过了', () => {
    expect(shouldSkipAuthCheck(account({ authState: 'unknown' }), TEN_MIN, NOW)).toBe(false)
  })

  it('时间戳坏了按「没查过」处理，宁可多探一次', () => {
    expect(shouldSkipAuthCheck(account({ authCheckedAt: 'not-a-date' }), TEN_MIN, NOW)).toBe(false)
  })
})
