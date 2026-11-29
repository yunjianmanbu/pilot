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
import { isCdpAlive } from './launcher'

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
    return {
      url: location.href,
      title: document.title,
      cookies,
      storageKeys,
      hasPasswordInput: !!document.querySelector('input[type="password"]'),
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
  if (LOGIN_URL_PATTERN.test(signals.url)) {
    return {
      ...base,
      state: 'signed-out',
      reason: `页面停在登录入口 ${url}，需要重新登录`,
      url,
    }
  }
  const sessionCookie = signals.cookies.find((name) => SESSION_COOKIE_PATTERN.test(name))
  if (sessionCookie) {
    return {
      ...base,
      state: 'signed-in',
      reason: `页面 ${url} 上有会话 cookie ${sessionCookie}`,
      url,
    }
  }
  const storageKey = signals.storageKeys.find((key) => SESSION_STORAGE_PATTERN.test(key))
  if (storageKey) {
    return {
      ...base,
      state: 'signed-in',
      reason: `页面 ${url} 的 localStorage 里有 ${storageKey}`,
      url,
    }
  }
  if (signals.hasPasswordInput) {
    return {
      ...base,
      state: 'signed-out',
      reason: `页面 ${url} 上是密码输入框且没有会话 cookie，看起来还没有登录`,
      url,
    }
  }
  if (!/^https?:/i.test(signals.url)) {
    return {
      ...base,
      state: 'unknown',
      reason: `页面停在 ${url}，还没有进入平台站点`,
      url,
    }
  }
  return {
    ...base,
    state: 'unknown',
    reason: `页面 ${url} 上找不到已知的会话凭据，无法判断；打开一次该平台首页再看`,
    url,
  }
}

/** 供测试与工具输出复用：状态是否说明「这个号现在能直接发文」。 */
export function authReady(probe: BrowserAuthProbe): boolean {
  return probe.state === 'signed-in'
}
