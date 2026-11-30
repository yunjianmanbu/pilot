/**
 * 账号登录态探针：打开着的那个窗口里，这个号到底还是不是登录状态。
 *
 * 为什么需要它：`profileDir` 存在只说明「这个号被打开过一次」，不代表 cookie 还在。
 * 登录过期、被平台踢下线、用户在别的机器改了密码，磁盘上的目录都照样在。营销场景
 * 下一个跑批次的账号掉登录，最常见的表现是「前面十条都发成功，第十一条卡在登录弹窗
 * 上等一个人来扫码」，如果不提前检查，这个卡点要等到用户发现没发出去才知道。
 *
 * 判定只用页面本身能读到的东西（地址、cookie 名、localStorage 键），按顺序取第一个
 * 说得通的证据，并且把依据一起返回：宁可报 `unknown` 并说明原因，也不猜。平台将来换
 * 了凭据名，最坏的结果也只是回到 `unknown`，不会把掉登录的号误判成可用。
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserAccount, BrowserAuthProbe } from '../../shared/browser-accounts'
import { listAppTargets, runAppAction } from '../agent/app-control'
import { isCdpAlive, listCdpCookieNames } from './launcher'

/** 地址里出现这些片段，说明页面把我们送到了登录入口。 */
const LOGIN_URL_PATTERN = /(^|[/.?#=&_-])(log[-_]?in|sign[-_]?in|passport|sso|auth(?:entication)?|verify|qrlogin)([/.?#=&_-]|$)/i

/** cookie 名里出现这些片段，基本就是会话凭据（各平台命名不同，只取共同语义）。 */
const SESSION_COOKIE_PATTERN =
  /(session|sess|token|auth|ticket|passport|sso|sid|uid|userid|user_id|login|remember)/i

/** localStorage 键里出现这些片段，说明前端把登录态也存了一份。 */
const SESSION_STORAGE_PATTERN = /(token|ticket|session|auth|login|user|account)/i

interface PageSignals {
  url: string
  title: string
  cookies: string[]
  storageKeys: string[]
  hasPasswordInput: boolean
  /** 页面上读到的账号名（昵称）；识别不出时为空串。 */
  accountName: string
  /** localStorage 里像是登录信息的键值对，交给 Node 侧解析昵称。 */
  nameCandidates: Array<[string, string]>
}

/**
 * 登录信息里可能装昵称的字段名，按可信度从高到低。
 *
 * 用白名单精确匹配而不是模糊匹配：`name` 太常见，先让它排最后，只有当整个对象
 * 里没有更专的字段时才用它，避免把笔记标题、商品名当成账号名。
 */
const NAME_FIELDS = [
  'userName',
  'user_name',
  'nickname',
  'nickName',
  'nick_name',
  'accountName',
  'account_name',
  'displayName',
  'display_name',
  'screenName',
  'screen_name',
  'authorName',
  'author_name',
  'name',
]

/** 明显不是账号名的短文本。 */
const NAME_NOISE = /^(登录|退出|注册|设置|首页|关闭|确定|取消|重试|加载中|loading|creator|创作服务平台)$/i

function validName(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  if (text.length < 2 || text.length > 40) return ''
  if (NAME_NOISE.test(text)) return ''
  return text
}

/** 取一个地址的 host，取不到回空串（登录地址可能是手填的）。 */
export function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return ''
  }
}

/** `a.example.com` 与 `.example.com` 算同一站点；不是后缀关系就不算。 */
export function cookieMatchesHost(domain: string, host: string): boolean {
  if (!domain || !host) return false
  const bare = domain.replace(/^\./, '').toLowerCase()
  if (!bare) return false
  return host === bare || host.endsWith(`.${bare}`) || bare.endsWith(`.${host}`)
}

/**
 * 在浏览器全部 cookie 里找「属于这个平台」的会话凭据。
 *
 * 看两个域名：登录地址的域名（平台自己）与当前页面域名（用户可能正停在平台页上）。
 * 两者都没有匹配就返回空串，不说“也许登着”。失败静默：多信号叠加的一层，
 * 连不上 CDP 不该把探测整体变成错误。
 */
async function findPlatformSessionCookie(account: BrowserAccount, pageUrl: string): Promise<string> {
  const hosts = [hostOf(account.loginUrl), hostOf(pageUrl)].filter(Boolean)
  if (!hosts.length) return ''
  const cookies = await listCdpCookieNames(account.port)
  const hit = cookies.find(
    (cookie) =>
      SESSION_COOKIE_PATTERN.test(cookie.name) && hosts.some((host) => cookieMatchesHost(cookie.domain, host)),
  )
  return hit?.name ?? ''
}

/**
 * 从平台自己存在 localStorage 的登录信息里读出昵称。
 *
 * 为什么优先它而不是 DOM：昵称在页面上的位置每个平台都不同（小红书今天的容器是
 * `.name-box`，下一次改版就可能变），而 `USER_INFO_FOR_BIZ` 这种用户信息缓存是
 * 平台自己的数据源，字段名稳定得多。DOM 扫描留作兜底。
 *
 * 纯函数、在 Node 侧解析：页面只负责把候选键值对带回来，挑选逻辑可被单测钉住。
 */
export function pickStoredAccountName(candidates: Array<[string, string]>): string {
  const found: Array<{ rank: number; name: string }> = []
  const walk = (value: unknown, depth: number): void => {
    if (depth > 4 || !value || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 8)) walk(item, depth + 1)
      return
    }
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const rank = NAME_FIELDS.indexOf(key)
      if (rank >= 0) {
        const name = validName(item)
        if (name) found.push({ rank, name })
      }
      if (item && typeof item === 'object') walk(item, depth + 1)
    }
  }
  for (const [, raw] of candidates) {
    try {
      walk(JSON.parse(raw), 0)
    } catch {
      // 不是 JSON 就跳过，不猜。
    }
  }
  if (!found.length) return ''
  found.sort((a, b) => a.rank - b.rank)
  return found[0]?.name ?? ''
}

function probeExpression(): string {
  return `(() => {
    const cookies = document.cookie
      ? document.cookie.split(';').map((part) => part.split('=')[0].trim()).filter(Boolean).slice(0, 400)
      : [];
    let storageKeys = [];
    try {
      storageKeys = Object.keys(window.localStorage || {}).slice(0, 200);
    } catch {
      storageKeys = [];
    }
    // 账号名：只取可见、短、且不像操作文案的文本；取不到交空串，不猜。
    const nameSelectors = [
      '[class*="nickname"]', '[class*="nickName"]', '[class*="nick-name"]', '[class*="nick"]',
      '[class*="user-name"]', '[class*="userName"]', '[class*="username"]',
      '[class*="account-name"]', '[class*="accountName"]', '[class*="name-box"]',
      '[data-testid*="nickname"]', '[data-testid*="user-name"]',
      '#nickname', '.account_name', '.weui-desktop-account__nickname',
    ];
    const NAME_NOISE = /^(登录|退出|注册|设置|首页|关闭|确定|取消|重试|加载中|loading)$/i;
    let accountName = '';
    for (const selector of nameSelectors) {
      let nodes = [];
      try {
        nodes = Array.from(document.querySelectorAll(selector)).slice(0, 6);
      } catch {
        nodes = [];
      }
      for (const node of nodes) {
        const text = (node.textContent || '').replace(/\\s+/g, ' ').trim();
        if (text.length < 2 || text.length > 40 || NAME_NOISE.test(text)) continue;
        const rect = node.getBoundingClientRect();
        if (!rect || rect.width < 4 || rect.height < 4) continue;
        accountName = text;
        break;
      }
      if (accountName) break;
    }
    // 登录信息候选：带用户语义的键、值是 JSON、长度可控。只带回键值，解析在 Node 侧。
    const nameCandidates = [];
    try {
      for (const key of Object.keys(window.localStorage || {}).slice(0, 200)) {
        if (!/(user|account|profile|login|session|creator|member|author)/i.test(key)) continue;
        let value = '';
        try { value = window.localStorage.getItem(key) || ''; } catch (err) { continue; }
        if (!value || value.length > 4000) continue;
        const head = value.charAt(0);
        if (head !== '{' && head !== '[') continue;
        nameCandidates.push([key, value]);
        if (nameCandidates.length >= 8) break;
      }
    } catch (err) {
      // 存储被限制时只少一个线索，不影响登录态判定。
    }
    return {
      url: location.href,
      title: document.title,
      cookies,
      storageKeys,
      hasPasswordInput: !!document.querySelector('input[type="password"]'),
      accountName,
      nameCandidates,
    };
  })()`
}

function readSignals(value: unknown): PageSignals | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const url = typeof record['url'] === 'string' ? record['url'] : ''
  if (!url) return null
  return {
    url,
    title: typeof record['title'] === 'string' ? record['title'] : '',
    cookies: Array.isArray(record['cookies']) ? record['cookies'].map((item) => String(item)) : [],
    storageKeys: Array.isArray(record['storageKeys'])
      ? record['storageKeys'].map((item) => String(item))
      : [],
    hasPasswordInput: record['hasPasswordInput'] === true,
    accountName: typeof record['accountName'] === 'string' ? record['accountName'].slice(0, 40) : '',
    nameCandidates: Array.isArray(record['nameCandidates'])
      ? record['nameCandidates']
          .filter((item): item is [unknown, unknown] => Array.isArray(item) && item.length === 2)
          .map((item) => [String(item[0]), String(item[1]).slice(0, 4000)] as [string, string])
          .slice(0, 8)
      : [],
  }
}

/** 脱敏：地址里的查询串常带一次性票据，给模型看时只留路径。 */
function safeUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return url.slice(0, 200)
  }
}

export interface ProbeOptions {
  /** 探测时用哪个页面；默认取该端口上第一个 page 类型的 target。 */
  targetId?: string
  timeoutMs?: number
}

/**
 * 探测一个账号的登录态。浏览器没开不算失败，返回 `unknown` 并说明原因。
 */
export async function probeAccountAuth(
  account: BrowserAccount,
  options: ProbeOptions = {},
): Promise<BrowserAuthProbe> {
  const checkedAt = new Date().toISOString()
  const base = { accountId: account.id, checkedAt }
  if (!(await isCdpAlive(account.port))) {
    return {
      ...base,
      state: 'unknown',
      reason: `端口 ${account.port} 上没有运行中的浏览器，先打开这个账号再检查登录态`,
    }
  }
  const targets = await listAppTargets(account.port).catch(() => [])
  const page = options.targetId
    ? targets.find((target) => target.id === options.targetId)
    : targets.find((target) => target.type === 'page')
  const target = page ?? targets.find((target) => target.type === 'page')
  if (!target) {
    return {
      ...base,
      state: 'unknown',
      reason: `端口 ${account.port} 活着，但没有可读的页面（窗口可能停在空白页）`,
    }
  }
  let signals: PageSignals | null = null
  try {
    const outcome = await runAppAction({
      action: 'evaluate',
      port: account.port,
      targetId: target.id,
      expression: probeExpression(),
      timeoutMs: options.timeoutMs ?? 8_000,
      saveDir: join(tmpdir(), 'pilot-app-screenshots'),
    })
    // evaluate 的输出是 JSON 文本（runAppAction 会把对象序列化），原样解析回来。
    signals = readSignals(JSON.parse(outcome.output))
  } catch {
    // 页面可能正在导航，读不到就先报未知，不要把它当掉登录。
    signals = null
  }
  if (!signals) {
    return {
      ...base,
      state: 'unknown',
      reason: `页面 ${safeUrl(target.url)} 读不出登录信号（可能正在加载或跨进程导航）`,
      url: safeUrl(target.url),
    }
  }
  const url = safeUrl(signals.url)
  // 昵称只当补充信息：读不到也不影响登录态判定。平台自己存的登录信息优先，
  // DOM 上抓到的只在存储里没有时使用。
  const storedName = pickStoredAccountName(signals.nameCandidates)
  const name = storedName || signals.accountName
  const named = name ? { accountName: name } : {}
  if (LOGIN_URL_PATTERN.test(signals.url)) {
    return {
      ...base,
      state: 'signed-out',
      reason: `页面停在登录入口 ${url}，需要重新登录`,
      url,
      ...named,
    }
  }
  const sessionCookie = signals.cookies.find((name) => SESSION_COOKIE_PATTERN.test(name))
  if (sessionCookie) {
    return {
      ...base,
      state: 'signed-in',
      reason: `页面 ${url} 上有会话 cookie ${sessionCookie}`,
      url,
      ...named,
    }
  }
  /*
   * 页面上读不到 cookie 时再看 CDP 那份：真正的会话凭据几乎都是 HttpOnly，
   * `document.cookie` 根本看不见。少了这一步，微信公众号（`slave_sid`）、
   * 小红书创作平台（`x-user-id-creator`）这些“明明登着”的号一律变成「读不出信号」，
   * 用户在账号页就只能看到一串目录名。
   *
   * 只认与平台域名相关的 cookie：浏览器里同时存着几十个站点的 cookie，
   * 不按域名过滤的话随便一个别的站的 cookie 都能把未登录的号判成已登录。
   */
  const httpOnlyCookie = await findPlatformSessionCookie(account, signals.url)
  if (httpOnlyCookie) {
    return {
      ...base,
      state: 'signed-in',
      reason: `平台 ${hostOf(account.loginUrl) || url} 的浏览器数据里有会话 cookie ${httpOnlyCookie}（HttpOnly，页面上读不到）`,
      url,
      ...named,
    }
  }
  const storageKey = signals.storageKeys.find((key) => SESSION_STORAGE_PATTERN.test(key))
  if (storageKey) {
    return {
      ...base,
      state: 'signed-in',
      reason: `页面 ${url} 的 localStorage 里有 ${storageKey}`,
      url,
      ...named,
    }
  }
  if (signals.hasPasswordInput) {
    return {
      ...base,
      state: 'signed-out',
      reason: `页面 ${url} 上是密码输入框且没有会话 cookie，看起来还没有登录`,
      url,
      ...named,
    }
  }
  if (!/^https?:/i.test(signals.url)) {
    return {
      ...base,
      state: 'unknown',
      reason: `页面停在 ${url}，还没有进入平台站点`,
      url,
      ...named,
    }
  }
  /*
   * 窗口停在平台以外的站点（用户拿这个浏览器去干别的事了）：这时候页面上的信号
   * 跟这个号登录没登录没关系，说「读不出凭据」会让人以为号挂了。
   */
  const platformHost = hostOf(account.loginUrl)
  const pageHost = hostOf(signals.url)
  if (platformHost && pageHost && !cookieMatchesHost(platformHost, pageHost)) {
    return {
      ...base,
      state: 'unknown',
      reason: `窗口停在 ${pageHost}，不在这个平台的站点（${platformHost}）上，看不出这个号登没登；切回平台页再检查`,
      url,
      ...named,
    }
  }
  return {
    ...base,
    state: 'unknown',
    reason: `页面 ${url} 上找不到已知的会话凭据，无法判断；打开一次该平台首页再看`,
    url,
    ...named,
  }
}

/** 供测试与工具输出复用：状态是否说明「这个号现在能直接发文」。 */
export function authReady(probe: BrowserAuthProbe): boolean {
  return probe.state === 'signed-in'
}
