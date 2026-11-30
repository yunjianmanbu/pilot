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
const cdpCookies = vi.fn<() => Promise<Array<{ name: string; domain: string; httpOnly: boolean }>>>()

vi.mock('../src/main/browser/launcher', () => ({
  isCdpAlive: (port: number) => cdpAlive(port),
  listCdpCookieNames: () => cdpCookies(),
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

const { probeAccountAuth, authReady, pickStoredAccountName, cookieMatchesHost, hostOf } = await import(
  '../src/main/browser/auth-probe'
)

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
    authAccountName: '',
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
  cdpCookies.mockReset()
  cdpCookies.mockResolvedValue([])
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
    withPage(page({ url: 'https://creator.xiaohongshu.com/' }))
    const probe = await probeAccountAuth(account())
    expect(probe.state).toBe('unknown')
    expect(probe.reason).toContain('找不到已知的会话凭据')
  })

  /*
   * 真机上最容易被误判的两类，靠 CDP 的 cookie 名单与域名对齐才能分开：
   * 1. 真正的会话凭据是 HttpOnly，`document.cookie` 根本读不到（微信公众平台
   *    的 `slave_sid`、小红书的 `x-user-id-creator.*`），于是“明明登着的号”
   *    被判成读不出信号；
   * 2. 同一个浏览器里也躺着几十个别的站点的 cookie，不按域名过滤的话随便一个
   *    `session` 就能把没登录的号判成已登录。
   */
  it('页面上读不到 cookie，但浏览器数据里有本平台的会话 cookie（HttpOnly）时判 signed-in', async () => {
    withPage(page({ url: 'https://mp.weixin.qq.com/', cookies: [] }))
    cdpCookies.mockResolvedValue([
      { name: 'ua_id', domain: '.qq.com', httpOnly: true },
      { name: 'slave_sid', domain: 'mp.weixin.qq.com', httpOnly: true },
    ])
    const probe = await probeAccountAuth(account({ loginUrl: 'https://mp.weixin.qq.com/' }))
    expect(probe.state).toBe('signed-in')
    expect(probe.reason).toContain('slave_sid')
    expect(probe.reason).toContain('HttpOnly')
  })

  it('浏览器里只有别的站点的会话 cookie 时，不能判成已登录', async () => {
    withPage(page({ url: 'https://mp.weixin.qq.com/', cookies: [] }))
    cdpCookies.mockResolvedValue([
      { name: 'web_session', domain: '.xiaohongshu.com', httpOnly: true },
      { name: 'sid', domain: '.taobao.com', httpOnly: true },
    ])
    const probe = await probeAccountAuth(account({ loginUrl: 'https://mp.weixin.qq.com/' }))
    expect(probe.state).toBe('unknown')
  })

  it('窗口停在别的站点时说清「不在这个平台上」，而不是「读不出凭据」', async () => {
    withPage(page({ url: 'https://www.example.com/some/article', cookies: [] }))
    const probe = await probeAccountAuth(account())
    expect(probe.state).toBe('unknown')
    expect(probe.reason).toContain('不在这个平台的站点')
    expect(probe.reason).toContain('切回平台页')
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

  it('页面读到昵称就带上，用来回答「这个窗口里是谁」', async () => {
    withPage(page({ cookies: ['web_session'], accountName: '耀懒的嘿' }))
    const probe = await probeAccountAuth(account())
    expect(probe.state).toBe('signed-in')
    expect(probe.accountName).toBe('耀懒的嘿')
  })

  it('存储里的登录信息优先于 DOM 抓到的文本', async () => {
    withPage(
      page({
        cookies: ['web_session'],
        // DOM 上抓到的是页面标题这类文本，登录信息里才是真的昵称。
        accountName: '创作服务平台',
        nameCandidates: [
          ['USER_INFO_FOR_BIZ', JSON.stringify({ userId: '1', userName: '爪爪宠记｜宠物店经营笔记' })],
        ],
      }),
    )
    const probe = await probeAccountAuth(account())
    expect(probe.accountName).toBe('爪爪宠记｜宠物店经营笔记')
  })

  it('存储里没有用户信息时退回 DOM 里抓到的昵称', async () => {
    withPage(
      page({
        cookies: ['web_session'],
        accountName: '爪爪宠记',
        nameCandidates: [['some-config', JSON.stringify({ theme: 'dark' })]],
      }),
    )
    expect((await probeAccountAuth(account())).accountName).toBe('爪爪宠记')
  })

  it('读不到昵称时不影响登录态判定，也不伪造名字', async () => {
    withPage(page({ cookies: ['web_session'] }))
    const probe = await probeAccountAuth(account())
    expect(probe.state).toBe('signed-in')
    expect(probe.accountName).toBeUndefined()
  })
})

describe('从存储里挑账号名', () => {
  const userInfo = JSON.stringify({
    userId: '6a8669870000000013002c00',
    userName: '爪爪宠记｜宠物店经营笔记',
    userDesc: '爪爪宠记主理人',
    redId: '63616856667',
    role: 'creator',
  })

  it('小红书创作平台的 USER_INFO_FOR_BIZ 能读出昵称', () => {
    expect(pickStoredAccountName([['USER_INFO_FOR_BIZ', userInfo]])).toBe(
      '爪爪宠记｜宠物店经营笔记',
    )
  })

  it('昵称在嵌套对象里也能找到', () => {
    const nested = JSON.stringify({ data: { profile: { nickname: '耀懒的嘿' } } })
    expect(pickStoredAccountName([['account-cache', nested]])).toBe('耀懒的嘿')
  })

  it('userName 优先级高于泛泛的 name 字段', () => {
    const both = JSON.stringify({ name: '某篇笔记标题', userName: '爪爪宠记' })
    expect(pickStoredAccountName([['login-cache', both]])).toBe('爪爪宠记')
  })

  it('只有 name 时才用它，且过滤掉「登录」「创作服务平台」这类不是账号的文本', () => {
    expect(pickStoredAccountName([['k', JSON.stringify({ name: '爪爪宠记' })]])).toBe('爪爪宠记')
    expect(pickStoredAccountName([['k', JSON.stringify({ name: '登录' })]])).toBe('')
    expect(pickStoredAccountName([['k', JSON.stringify({ name: '创作服务平台' })]])).toBe('')
  })

  it('超长文本、非 JSON、空候选都不当成昵称', () => {
    expect(pickStoredAccountName([['k', JSON.stringify({ userName: '名'.repeat(41) })]])).toBe('')
    expect(pickStoredAccountName([['k', 'not-json']])).toBe('')
    expect(pickStoredAccountName([])).toBe('')
  })

  it('多个候选取字段更专的那个', () => {
    const picked = pickStoredAccountName([
      ['other', JSON.stringify({ name: '随便什么' })],
      ['user-cache', JSON.stringify({ nickName: '耀懒的嘿' })],
    ])
    expect(picked).toBe('耀懒的嘿')
  })
})

/**
 * cookie 域名对齐：判错一个方向都很贵——漏了会把登着的号说成“读不出信号”，
 * 松了会把别的站点的 cookie 当成本账号的登录凭据。
 */
describe('cookie 与平台域名是否对得上', () => {
  it('前导点的父域匹配子域，也匹配自己', () => {
    expect(cookieMatchesHost('.xiaohongshu.com', 'creator.xiaohongshu.com')).toBe(true)
    expect(cookieMatchesHost('.xiaohongshu.com', 'xiaohongshu.com')).toBe(true)
    expect(cookieMatchesHost('mp.weixin.qq.com', 'mp.weixin.qq.com')).toBe(true)
  })

  it('不同站点、同尾缀的山寨域都不算', () => {
    expect(cookieMatchesHost('.taobao.com', 'mp.weixin.qq.com')).toBe(false)
    expect(cookieMatchesHost('.xiaohongshu.com.evil.test', 'creator.xiaohongshu.com')).toBe(false)
    expect(cookieMatchesHost('', 'mp.weixin.qq.com')).toBe(false)
  })

  it('hostOf 对不是 URL 的输入回空串，不抛错', () => {
    expect(hostOf('https://Creator.XiaoHongShu.com/publish')).toBe('creator.xiaohongshu.com')
    expect(hostOf('creator.xiaohongshu.com')).toBe('')
    expect(hostOf('')).toBe('')
  })
})
