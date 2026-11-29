/**
 * 风控信号识别与自动退避。
 *
 * 为什么需要它：拟人化（`humanize.ts`）只降低「被判定为自动化」的概率，它并不能
 * 保证不触发；也不能回答「已经被拦了，接下来该怎么办」。真正把损失放大的从来
 * 不是第一次被拦，而是**被拦之后还在继续点击、继续提交、继续换着选择器重试**——
 * 平台看到的是「一个明显在自动重试的会话」，风险等级只会一路升高。
 *
 * 所以这一层的语义只有两条：
 * 1. **识别**：每次动作之后看一次页面，找出验证码/滑块/封禁提示/异常流量的证据。
 * 2. **退避**：一旦命中强信号，立刻停止该窗口的自动化并进入冷却，冷却期内任何动作
 *    都直接拒绝（除非调用方显式 `detectRisk: false`）。
 *
 * 边界：
 * - **不绕过，不识别**：这里只判断「出现了验证」，不做任何自动求解。遇到验证码的正
 *   确动作是把控制权交回人，而不是让代码继续试。
 * - **宁可漏判，不要误判**：误判会让用户的正常操作被自己的工具拦住。因此只把
 *   「页面文字 + 可见元素 + 页面地址 + iframe 地址」这四类证据当输入，并且
 *   「验证码」这种在正常页面也会出现的词只降级成 `warn`，不阻断。
 * - **纯函数可测**：判定逻辑不碰网络、不碰 CDP，只有采集表达式是字符串。
 */

/** 断层级：`blocked` 会中止自动化并进入冷却，`warn` 只提示。 */
export type RiskSeverity = 'blocked' | 'warn'

/** 一次页面巡检采到的原始证据。 */
export interface RiskSnapshot {
  url: string
  title: string
  /** `document.body.innerText`（可见文字），已截断。 */
  text: string
  /** 可见 iframe 的地址（前若干个）。 */
  frames: string[]
  /** 命中了风控关键字白名单、且**有可见尺寸**的元素签名，例如 `#nc_1_wrapper`。 */
  hits: string[]
  /** 页面上有密码框，通常意味着被送回了登录入口。 */
  passwordInput: boolean
}

export interface RiskSignal {
  id: string
  /** 给人看的一句话，会出现在工具输出和通知里。 */
  label: string
  severity: RiskSeverity
  /** 证据原文（截断），便于人工判断是不是误报。 */
  evidence: string
}

/** 采集用的元素签名白名单：只查这些关键词，避免遍历整棵 DOM。 */
const ELEMENT_PROBE_SELECTORS = [
  '[id*="nc_1"]',
  '[class*="nc_1"]',
  '[class*="nc-container"]',
  '[class*="nc_wrapper"]',
  '[id*="nocaptcha"]',
  '[class*="nocaptcha"]',
  '[class*="baxia"]',
  '[id*="baxia"]',
  '[class*="captcha"]',
  '[id*="captcha"]',
  '[class*="slide-verify"]',
  '[class*="slider-verify"]',
  '[class*="verify-slider"]',
  '[class*="geetest"]',
  '[id*="geetest"]',
  '[class*="yidun"]',
  '[id*="yidun"]',
  '[class*="J_MIDDLEWARE_FRAME"]',
  'iframe[src*="punish"]',
  'iframe[src*="captcha"]',
].join(',')

const MAX_TEXT_CHARS = 4_000
const MAX_FRAMES = 30
const MAX_HITS = 12

/**
 * 在页面里跑的巡检表达式。
 *
 * 只回传四类证据，且全部做了上限：文本 4000 字、iframe 30 条、元素签名 12 条。
 * 元素签名要求「可见」（宽高都大于 4px），因为很多前端 SDK 会把验证容器常驻挂载，
 * 平时隐藏着，只按存在性判断会天天误报。
 */
export function riskProbeExpression(): string {
  return `(() => {
    const text = ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').slice(0, ${MAX_TEXT_CHARS});
    const frames = [];
    const frameNodes = document.querySelectorAll('iframe');
    for (let i = 0; i < frameNodes.length && frames.length < ${MAX_FRAMES}; i += 1) {
      const src = frameNodes[i].getAttribute('src') || '';
      if (src) frames.push(src.slice(0, 300));
    }
    const hits = [];
    const matcher = ${JSON.stringify(ELEMENT_PROBE_SELECTORS)};
    const nodes = document.querySelectorAll(matcher);
    for (let i = 0; i < nodes.length && hits.length < ${MAX_HITS}; i += 1) {
      const el = nodes[i];
      const rect = el.getBoundingClientRect();
      if (!(rect.width > 4 && rect.height > 4)) continue;
      const id = el.id ? '#' + el.id : '';
      const cls = typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.') : '';
      const name = (id + cls) || el.tagName.toLowerCase();
      hits.push(name.slice(0, 80));
    }
    return {
      url: location.href,
      title: document.title,
      text,
      frames,
      hits,
      passwordInput: !!document.querySelector('input[type="password"]'),
    };
  })()`
}

/**
 * 页面地址本身就是「被拦」的强证据。
 *
 * 阿里的惩罚页会带 `_____tmd_____`，滑块验证常落在 `/punish`、`nocaptcha` 上；
 * 这些片段出现在正常页面地址里的可能性极低。
 */
const PUNISH_URL = /(punish|_____tmd_____|nocaptcha|captcha|verify\.taobao\.com)/i

/** 被送回登录入口：不是风控，但对自动化同样是「必须停下」的信号。 */
const LOGIN_URL = /(^|[/.?#=&_-])(log[-_]?in|sign[-_]?in|passport|qrlogin)([/.?#=&_-]|$)/i

/**
 * iframe 地址里的验证码平台特征。
 *
 * 故意不含裸 `verify`（正常业务页里 `verify.html` 太常见），但必须包含 `ncpc`：
 * 阿里的滑动验证 SDK 就挂在 `g.alicdn.com/sd/ncpc/verify.html` 上，地址里除了
 * `ncpc` 没有别的特征词。
 */
const RISK_FRAME =
  /(punish|captcha|nocaptcha|baxia|geetest|yidun|hcaptcha|recaptcha|nc_1|ncpc|slide-?verify|verify-slider)/i

/** 文案：命中即判定「正在被验证」，可以让自动化停下。 */
const BLOCKED_PHRASES: Array<{ id: string; label: string; phrase: string }> = [
  { id: 'text-slider', label: '页面要求拖动滑块完成验证', phrase: '拖动滑块' },
  { id: 'text-slide-verify', label: '页面要求滑动验证', phrase: '滑动验证' },
  { id: 'text-human-verify', label: '页面要求人机验证', phrase: '人机验证' },
  { id: 'text-security-verify', label: '页面要求完成安全验证', phrase: '请完成安全验证' },
  { id: 'text-access-limited', label: '页面提示访问受限', phrase: '访问受限' },
  { id: 'text-anomaly', label: '页面提示检测到异常', phrase: '检测到异常' },
  { id: 'text-risk-visit', label: '页面提示当前访问存在风险', phrase: '存在风险' },
  { id: 'text-unusual-traffic', label: '页面提示异常流量', phrase: 'unusual traffic' },
  { id: 'text-access-denied', label: '页面返回 Access Denied', phrase: 'access denied' },
  { id: 'text-verify-human', label: '页面要求证明不是机器人', phrase: 'verify you are human' },
  { id: 'text-robot', label: '页面要求证明不是机器人', phrase: 'are you a robot' },
]

/**
 * 文案：只提示、不阻断。
 *
 * 「验证码」在正常页面上也会出现（短信验证码输入、找回密码说明），所以不能单独
 * 当作被拦的证据；「系统繁忙」「操作过于频繁」更可能是平台限流而不是自动化判定。
 */
const WARN_PHRASES: Array<{ id: string; label: string; phrase: string }> = [
  { id: 'text-captcha-word', label: '页面出现「验证码」字样', phrase: '验证码' },
  { id: 'text-too-frequent', label: '页面提示操作过于频繁', phrase: '操作过于频繁' },
  { id: 'text-too-many', label: '页面提示请求过多', phrase: 'too many requests' },
  { id: 'text-busy', label: '页面提示系统繁忙', phrase: '系统繁忙' },
  { id: 'text-crowded', label: '页面提示当前人数较多', phrase: '当前人数较多' },
  { id: 'text-retry-later', label: '页面提示稍后重试', phrase: '请稍后重试' },
]

function clip(value: string, max = 160): string {
  const text = value.trim().replace(/\s+/g, ' ')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function firstFrameMatch(frames: string[], pattern: RegExp): string | null {
  for (const frame of frames) if (pattern.test(frame)) return frame
  return null
}

function firstHitMatch(hits: string[]): string | null {
  for (const hit of hits) {
    if (/(nc_1|nc-container|nc_wrapper|captcha|baxia|slide-?verify|slider-?verify|verify-slider|geetest|yidun|middleware_frame)/i.test(hit)) {
      return hit
    }
  }
  return null
}

function findPhrase(text: string, phrases: typeof BLOCKED_PHRASES): { entry: (typeof BLOCKED_PHRASES)[number]; at: number } | null {
  const lower = text.toLowerCase()
  for (const entry of phrases) {
    const at = lower.indexOf(entry.phrase.toLowerCase())
    if (at >= 0) return { entry, at }
  }
  return null
}

/**
 * 从一次巡检结果里判定信号。
 *
 * 同一类证据只报一条，避免「滑块容器 + 滑块文案 + punish iframe」在输出里刷三遍。
 */
export function detectRiskSignals(snapshot: RiskSnapshot): RiskSignal[] {
  const signals: RiskSignal[] = []
  const url = snapshot.url || ''
  const text = snapshot.text || ''
  const frames = snapshot.frames ?? []
  const hits = snapshot.hits ?? []

  if (PUNISH_URL.test(url)) {
    signals.push({
      id: 'url-punish',
      label: '页面已跳转到平台的风控验证页',
      severity: 'blocked',
      evidence: clip(url),
    })
  }

  const frame = firstFrameMatch(frames, RISK_FRAME)
  if (frame) {
    signals.push({
      id: 'frame-captcha',
      label: '页面内嵌了验证码 / 滑块 iframe',
      severity: 'blocked',
      evidence: clip(frame),
    })
  }

  const hit = firstHitMatch(hits)
  if (hit) {
    signals.push({
      id: 'element-captcha',
      label: '页面上出现了可见的验证码 / 滑块容器',
      severity: 'blocked',
      evidence: clip(hit),
    })
  }

  const blockedPhrase = findPhrase(text, BLOCKED_PHRASES)
  if (blockedPhrase) {
    signals.push({
      id: blockedPhrase.entry.id,
      label: blockedPhrase.entry.label,
      severity: 'blocked',
      evidence: clip(text.slice(Math.max(0, blockedPhrase.at - 40), blockedPhrase.at + 80)),
    })
  }

  const warnPhrase = findPhrase(text, WARN_PHRASES)
  if (warnPhrase) {
    signals.push({
      id: warnPhrase.entry.id,
      label: warnPhrase.entry.label,
      severity: 'warn',
      evidence: clip(text.slice(Math.max(0, warnPhrase.at - 40), warnPhrase.at + 80)),
    })
  }

  if (LOGIN_URL.test(url) || (snapshot.passwordInput && LOGIN_URL.test(url + ' ' + snapshot.title))) {
    signals.push({
      id: 'login-required',
      label: '页面处在登录入口，需要人工登录后才能继续',
      severity: 'warn',
      evidence: clip(url || snapshot.title),
    })
  }

  return signals
}

export function blockedSignals(signals: RiskSignal[]): RiskSignal[] {
  return signals.filter((signal) => signal.severity === 'blocked')
}

export function describeRiskSignals(signals: RiskSignal[]): string {
  return signals.map((signal) => `${signal.id}: ${signal.label}（${signal.evidence}）`).join('；')
}

/** 冷却时长：命中强信号后这段时间内不再对该窗口做自动化。 */
export const RISK_COOLDOWN_MS = 30 * 60_000

interface CooldownEntry {
  until: number
  ids: string[]
}

/**
 * 冷却表按 DevTools 端口记：一个端口就是一个账号窗口（见 `launcher.ts` 的
 * 「每条账号一个固定端口」），所以端口等价于账号身份。只放内存：进程重启后
 * 用户已经看过提示，再拦一次只会让人困惑。
 */
const cooldowns = new Map<number, CooldownEntry>()

export function noteRiskBlock(port: number, signals: RiskSignal[], now = Date.now()): number {
  const until = now + RISK_COOLDOWN_MS
  cooldowns.set(port, { until, ids: signals.map((signal) => signal.id) })
  return until
}

export function riskCooldown(
  port: number,
  now = Date.now(),
): { until: number; remainingMs: number; ids: string[] } | null {
  const entry = cooldowns.get(port)
  if (!entry) return null
  if (entry.until <= now) {
    cooldowns.delete(port)
    return null
  }
  return { until: entry.until, remainingMs: entry.until - now, ids: [...entry.ids] }
}

/** 传 port 只清一个窗口；不传清全部（测试与「人工处理完验证」后的复位）。 */
export function clearRiskCooldown(port?: number): void {
  if (port === undefined) cooldowns.clear()
  else cooldowns.delete(port)
}

export function formatCooldownRemaining(remainingMs: number): string {
  const minutes = Math.max(1, Math.ceil(remainingMs / 60_000))
  return `${minutes} 分钟`
}
