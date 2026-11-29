// 登录态探针：只靠页面能读到的信号判断「这个号现在还登录着吗」。
//
// 这套用例把每个分支都钉住，因为探针出错的两个方向都很贵：把掉登录的号判成
// signed-in，跑批次会卡在登录弹窗上等一个人来扫码；把登录着的号判成 signed-out，
// 用户每发一篇都要重新登录一次，等于白做了「只登录一次」。
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { BrowserAccount } from '../src/shared/browser-accounts'

const cdpAlive = vi.fn<(port: number) => Promise<boolean>>()
const listTargets = vi.fn()
const runAction = vi.fn()

vi.mock('../src/main/browser/launcher', () => ({
  isCdpAlive: (port: number) => cdpAlive(port),
  detectBrowsers: async () => [],
  launchAccount: async () => {
    throw new Error('not used')
  },
  closeAccount: async () => false,
}))

vi.mock('../src/main/agent/app-control', () => ({
  listAppTargets: (port: number) => listTargets(port),
  runAppAction: (request: unknown) => runAction(request),
}))

const { probeAccountAuth, authReady } = await import('../src/main/browser/auth-probe')

function account(over: Partial<BrowserAccount> = {}): BrowserAccount {
  return {
    id: 'xhs-a1',
    platform: 'xiaohongshu',
    platformLabel: '小红书',
    label: '号A',
    browser: 'edge',
    profileDir: 'E:/tmp/profiles/xhs-a1',
    port: 9335,
    loginUrl: 'https://creator.xiaohongshu.com/publish/publish',
    notes: '',
    sessions: ['s1'],
    createdAt: '2026-03-01T00:00:00.000Z',
    lastOpenedAt: '',
    authState: 'unknown',
    authCheckedAt: '',
    lease: null,
    ...over,
  }
}

/** 页面上的信号：url / 标题 / cookie 名单 / localStorage 键 / 有没有密码框。 */
function page(over: Record<string, unknown> = {}) {
  return {
    url: 'https://creator.xiaohongshu.com/publish/publish',
    title: '创作中心',
    cookies: [],
    storageKeys: [],
    hasPasswordInput: false,
    ...over,
  }
}

function withPage(signals: Record<string, unknown>): void {
  cdpAlive.mockResolvedValue(true)
  listTargets.mockResolvedValue([
    { id: 'devtools', type: 'other', title: 'DevTools', url: '' },
    { id: 'page-1', type: 'page', title: '创作中心', url: String(signals['url']) },
  ])
  // runAppAction 的 evaluate 把对象序列化成 JSON 文本放回 output。
  runAction.mockResolvedValue({ ok: true, output: JSON.stringify(signals) })
}

beforeEach(() => {
  cdpAlive.mockReset()
  listTargets.mockReset()
  runAction.mockReset()
})

describe('登录态探针', () => {
  it('端口没开时给 unknown 并说清下一步，而不是判成掉登录', async () => {
    cdpAlive.mockResolvedValue(false)
    const probe = await probeAccountAuth(account())
    expect(probe.state).toBe('unknown')
    expect(probe.reason).toContain('9335')
    expect(probe.reason).toContain('先打开')
    expect(runAction).not.toHaveBeenCalled()
  })

  it('端口活着但没有可读页面时给 unknown', async () => {
    cdpAlive.mockResolvedValue(true)
    listTargets.mockResolvedValue([])
    const probe = await probeAccountAuth(account())
    expect(probe.state).toBe('unknown')
    expect(probe.reason).toContain('没有可读的页面')
  })

  it('页面停在登录入口时判 signed-out', async () => {
    withPage(page({ url: 'https://passport.xiaohongshu.com/login?redirect=%2Fpublish' }))
    const probe = await probeAccountAuth(account())
    expect(probe.state).toBe('signed-out')
    // 查询串里可能带一次性票据：给模型看的地址只留 origin + 路径。
    expect(probe.url).toBe('https://passport.xiaohongshu.com/login')
    expect(probe.reason).not.toContain('redirect=')
  })

  it('有会话 cookie 就判 signed-in，并把依据写进 reason', async () => {
    withPage(page({ cookies: ['webId', 'web_session', 'a1'] }))
    const probe = await probeAccountAuth(account())
    expect(probe.state).toBe('signed-in')
    expect(probe.reason).toContain('web_session')
  })

  it('没有 cookie 但 localStorage 有 token 时也判 signed-in', async () => {
    withPage(page({ storageKeys: ['theme', 'access_token'] }))
    const probe = await probeAccountAuth(account())
    expect(probe.state).toBe('signed-in')
    expect(probe.reason).toContain('access_token')
  })

  it('只有密码框、没有任何会话凭据时判 signed-out', async () => {
    withPage(page({ url: 'https://creator.douyin.com/', hasPasswordInput: true }))
    const probe = await probeAccountAuth(account({ port: 9336 }))
    expect(probe.state).toBe('signed-out')
    expect(probe.reason).toContain('密码输入框')
  })

  it('什么都没找到时报 unknown 并提示去打开首页，不猜', async () => {
    withPage(page({ url: 'https://creator.douyin.com/' }))
    const probe = await probeAccountAuth(account({ port: 9336 }))
    expect(probe.state).toBe('unknown')
    expect(probe.reason).toContain('找不到已知的会话凭据')
  })

  it('还停在 about:blank 时不说「没登录」', async () => {
    withPage(page({ url: 'about:blank', title: '' }))
    const probe = await probeAccountAuth(account())
    expect(probe.state).toBe('unknown')
    expect(probe.reason).toContain('还没有进入平台站点')
  })

  it('页面读不出信号（正在导航）时报 unknown，不当成掉登录', async () => {
    cdpAlive.mockResolvedValue(true)
    listTargets.mockResolvedValue([
      { id: 'page-1', type: 'page', title: '加载中', url: 'https://creator.xiaohongshu.com/' },
    ])
    runAction.mockRejectedValue(new Error('Target closed'))
    const probe = await probeAccountAuth(account())
    expect(probe.state).toBe('unknown')
    expect(probe.reason).toContain('读不出登录信号')
  })

  it('authReady 只认 signed-in', async () => {
    withPage(page({ cookies: ['web_session'] }))
    expect(authReady(await probeAccountAuth(account()))).toBe(true)
    withPage(page({ url: 'https://passport.xiaohongshu.com/login' }))
    expect(authReady(await probeAccountAuth(account()))).toBe(false)
    cdpAlive.mockResolvedValue(false)
    expect(authReady(await probeAccountAuth(account()))).toBe(false)
  })
})
