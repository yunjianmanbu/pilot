/**
 * 拟人化：给 CDP 驱动出来的鼠标与键盘行为加上人类的抖动。
 *
 * 为什么只做「输入层」：`--disable-blink-features=AutomationControlled` 这类启动参数
 * 只能抹掉静态指纹（navigator.webdriver），而站点风控真正用来判自动化的，往往是
 * 行为序列本身——点击总落在元素正中心、按住时长恒为 0 毫秒、几百个字一次性
 * 灌进输入框、鼠标从不上报移动。这三件事恰好都能在 CDP 这一层改掉：
 *
 * 1. **鼠标轨迹**：先按下点之前的 `mouseMoved` 序列走一条带弧度的贝塞尔路径，
 *    每步之间等一小段随机时间，靠近目标时减速。
 * 2. **点击落点**：落在元素中间 40% 的随机位置，而不是几何中心。
 * 3. **按住时长**：按下到松手之间留 45~135 毫秒，而不是同一毫秒内完成。
 * 4. **逐字输入**：按字素簇逐次插入，间隔 38~105 毫秒（空格、标点、汉字各加一点），
 *    并有小概率出现一次「想一下」的长停顿；总时长有上限，避免长文发布卡住。
 *
 * 边界（都很重要）：
 * - **不伪造内容**：节奏可以变，字符不能变。不做「打错再回退」，因为那需要额外发
 *   Backspace，一旦页面组件受控就会真的删掉内容。
 * - **不做无谓等待**：本地目标（localhost / file:// / Electron 自己的页面）默认
 *   不拟人化，否则每次点击都要多几百毫秒，验证 UI 会明显变慢。
 * - **可复现**：所有随机都来自注入的 `Rng`，测试用固定 seed 得到固定序列。
 */
import type { BrowserKind } from '../../shared/browser-accounts'

export type Rng = () => number

export interface Point {
  x: number
  y: number
}

/** 视口坐标系下的元素矩形（getBoundingClientRect 的值）。 */
export interface Box {
  left: number
  top: number
  width: number
  height: number
}

/** 一次拟人化动作的随机源。`null` 表示这次不拟人化。 */
export interface Humanizer {
  rng: Rng
  /** 输出里给模型/用户看的说明，例如 `seed 12345`。 */
  label: string
}

/** 逐字输入的节奏计划。`clusters[i]` 插入后等 `delays[i]` 毫秒。 */
export interface TypingPlan {
  clusters: string[]
  delays: number[]
  totalMs: number
}

/** mulberry32：小、无依赖、同 seed 必得同序列。 */
export function seededRng(seed: number): Rng {
  let state = (Math.floor(seed) || 0x9e3779b9) >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

export function between(rng: Rng, min: number, max: number): number {
  if (max <= min) return min
  return min + (max - min) * rng()
}

/** 偏向区间中部的取值（三次均匀取平均近似正态），用于点击落点。 */
function centred(rng: Rng): number {
  return (rng() + rng() + rng()) / 3
}

const PRIVATE_HOST =
  /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/

/**
 * 这个目标页面是不是「真实外部站点」——只有它才值得拟人化。
 *
 * 排除项：非 http(s)（`file://` 是 Electron 自己的页面、`about:blank`、
 * `devtools://`），本机与私网地址（Pilot 自己起的预览服务、别的本地调试端口），
 * 以及云元数据地址。这些被点几下不会被任何平台记成自动化，拟人化只会拖慢验证。
 */
export function isHumanizableTarget(url: string): boolean {
  const raw = (url ?? '').trim()
  if (!raw) return false
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost')) return false
  if (host === '::1' || host === '0.0.0.0') return false
  if (PRIVATE_HOST.test(host)) return false
  return true
}

export type HumanizeMode = 'auto' | 'on' | 'off'

/** 三态解析：`humanize: true/false` 显式指定，缺省交给目标 URL 判定。 */
export function parseHumanizeMode(raw: unknown): HumanizeMode {
  if (raw === true || raw === 'on' || raw === 'true' || raw === 1) return 'on'
  if (raw === false || raw === 'off' || raw === 'false' || raw === 0) return 'off'
  return 'auto'
}

/**
 * 这次动作要不要拟人化。
 *
 * 环境变量 `PILOT_HUMANIZE=0` 是总闸：拟人化的随机节奏在排查「某次点击到底点到了
 * 哪里」时会让复现变难，关掉它就能回到完全确定的行为。
 */
export function humanizeEnabled(
  raw: unknown,
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const mode = parseHumanizeMode(raw)
  if (mode === 'on') return true
  if (mode === 'off') return false
  const flag = (env['PILOT_HUMANIZE'] ?? '').trim().toLowerCase()
  if (flag === '0' || flag === 'off' || flag === 'false') return false
  return isHumanizableTarget(url)
}

/**
 * 造一个随机源。seed 缺省时用「时间 + 进程内计数」，保证同一次运行里两次点击
 * 不会因为同一毫秒而得到同一串轨迹。
 */
let fallbackCounter = 0

export function createHumanizer(raw: unknown, url: string, seed?: number): Humanizer | null {
  if (!humanizeEnabled(raw, url)) return null
  const resolved = Number.isFinite(seed)
    ? Math.floor(seed as number)
    : (Date.now() ^ Math.imul(++fallbackCounter, 0x9e3779b9)) >>> 0
  return { rng: seededRng(resolved), label: `seed ${resolved}` }
}

/**
 * 点击落点：元素中间 40% 区域内的随机点。
 *
 * 取中间 40% 而不是整个矩形，是因为按钮的圆角、边框、内边距上的伪元素经常不接收
 * 事件；同时偏向中部（centred）保证多数点击仍在视觉中心附近，不会看起来像乱点。
 * 元素小于 4px 时没有可用的内区，直接给中心。
 */
export function clickPointIn(box: Box, rng: Rng): Point {
  const centreX = box.left + box.width / 2
  const centreY = box.top + box.height / 2
  if (!(box.width > 4) || !(box.height > 4)) return { x: centreX, y: centreY }
  const offsetX = (centred(rng) - 0.5) * box.width * 0.4
  const offsetY = (centred(rng) - 0.5) * box.height * 0.4
  return { x: centreX + offsetX, y: centreY + offsetY }
}

/**
 * 鼠标移动的起点：目标点附近一小段距离。
 *
 * CDP 每调用一次都是新连接，拿不到上一次的真实鼠标位置；从目标附近随机偏出
 * 80~260px（越界就夹进视口）比「从 (0,0) 出发」自然得多，也不会产生一条
 * 横穿整页的直线。
 */
export function approachPoint(to: Point, rng: Rng, viewport?: { width: number; height: number }): Point {
  const angle = between(rng, Math.PI * 0.75, Math.PI * 1.25) // 偏左上
  const distance = between(rng, 80, 260)
  const from = { x: to.x + Math.cos(angle) * distance, y: to.y + Math.sin(angle) * distance }
  const width = viewport?.width ?? 0
  const height = viewport?.height ?? 0
  if (width > 0 && height > 0) {
    from.x = Math.min(Math.max(from.x, 1), width - 1)
    from.y = Math.min(Math.max(from.y, 1), height - 1)
  } else {
    from.x = Math.max(from.x, 1)
    from.y = Math.max(from.y, 1)
  }
  // 起点最后仍可能和终点重合（元素贴在视口边缘），此时稍微挪开一点。
  if (Math.hypot(from.x - to.x, from.y - to.y) < 12) {
    from.x = Math.max(1, to.x - between(rng, 20, 60))
    from.y = Math.max(1, to.y - between(rng, 20, 60))
  }
  return from
}

export interface PathStep {
  point: Point
  /** 到达这一点之后等多少毫秒。 */
  delayMs: number
}

/**
 * 三次贝塞尔轨迹。两个控制点分别带一点垂直方向的弯曲和抖动，
 * 步数随距离增长（40px 一步，最少 8 步最多 22 步），末段减速。
 *
 * 返回的最后一个点严格等于 `to`：落点必须精确，只有过程可以随机。
 */
export function mousePath(from: Point, to: Point, rng: Rng): PathStep[] {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const distance = Math.hypot(dx, dy)
  const steps = Math.min(22, Math.max(8, Math.round(distance / 40) + 8))
  const nx = distance === 0 ? 0 : -dy / distance
  const ny = distance === 0 ? 0 : dx / distance
  const bow = between(rng, -0.2, 0.2) * Math.min(distance, 600)
  const c1: Point = {
    x: from.x + dx * 0.3 + nx * bow + between(rng, -6, 6),
    y: from.y + dy * 0.3 + ny * bow + between(rng, -6, 6),
  }
  const c2: Point = {
    x: from.x + dx * 0.72 + nx * bow * 0.5 + between(rng, -6, 6),
    y: from.y + dy * 0.72 + ny * bow * 0.5 + between(rng, -6, 6),
  }
  const path: PathStep[] = []
  for (let index = 1; index <= steps; index += 1) {
    const t = index / steps
    const u = 1 - t
    const x = u * u * u * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * to.x
    const y = u * u * u * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * to.y
    const point = index === steps ? to : { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 }
    // 起步慢、中段快、末段再慢：9~26ms 之间，按 t² 拉长最后几步。
    const delayMs = between(rng, 9, 18) * (1 + 1.2 * t * t)
    path.push({ point, delayMs: Math.round(delayMs) })
  }
  return path
}

/** 按下到松手的时长。人在 45~135 毫秒之间，绝不会是 0。 */
export function holdMs(rng: Rng): number {
  return Math.round(between(rng, 45, 135))
}

/** 按键前「手指还没按下」的停顿，以及 keyDown 到 keyUp 的时长。 */
export function preKeyPauseMs(rng: Rng): number {
  return Math.round(between(rng, 60, 220))
}

export function keyHoldMs(rng: Rng): number {
  return Math.round(between(rng, 55, 125))
}

const COMBINING = /[\u0300-\u036F\u1AB0-\u1AFF\u20D0-\u20F0\uFE00-\uFE0F]/
const ZWJ = '\u200D'
const SKIN_TONE = /[\u{1F3FB}-\u{1F3FF}]/u
const CJK = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/
const PAUSE_PUNCTUATION = /[，。！？；：、,.!?;:]/

/**
 * 按字素簇切分，而不是按 code unit。
 *
 * 用 `Array.from` 只会合并代理对，带肤色修饰符的 emoji、ZWJ 组合序列、带组合
 * 音标的字符仍会被拆开，逐段插入就会变成两个不同的字。这里把组合标记、ZWJ、
 * 变体选择符、肤色修饰符都并到前一个簇上。
 */
export function graphemeClusters(text: string): string[] {
  const clusters: string[] = []
  // ZWJ 既是「粘在前一个簇上」的字符，又要求下一个字符也粘过来。
  let joinNext = false
  for (const char of Array.from(text)) {
    const glue = char === ZWJ || COMBINING.test(char) || SKIN_TONE.test(char)
    if ((glue || joinNext) && clusters.length > 0) {
      clusters[clusters.length - 1] += char
    } else {
      clusters.push(char)
    }
    joinNext = char === ZWJ
  }
  return clusters
}

/** 每个字素簇要等多久：基准 38~105ms，空格/标点/汉字各加一点，偶尔停一下。 */
function delayForCluster(cluster: string, rng: Rng): number {
  let delay = between(rng, 38, 105)
  if (cluster === ' ') delay += between(rng, 30, 90)
  if (PAUSE_PUNCTUATION.test(cluster)) delay += between(rng, 45, 140)
  if (CJK.test(cluster)) delay += between(rng, 10, 60)
  if (rng() < 0.035) delay += between(rng, 180, 520)
  return Math.round(delay)
}

/** 默认总预算：一次输入最多拖 8 秒，超出就整体压缩节奏（下限 6ms/字）。 */
export const DEFAULT_TYPING_BUDGET_MS = 8_000

/**
 * 逐字输入计划。
 *
 * 总时长超过预算时按比例压缩每字间隔——一次性发 800 字的笔记不能变成 60 秒的
 * 卡顿。压缩保留相对节奏（长停顿仍然更长），只是整体变快。
 */
export function typingSchedule(
  text: string,
  rng: Rng,
  budgetMs: number = DEFAULT_TYPING_BUDGET_MS,
): TypingPlan {
  const clusters = graphemeClusters(text)
  const delays = clusters.map((cluster) => delayForCluster(cluster, rng))
  const raw = delays.reduce((sum, value) => sum + value, 0)
  const budget = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : DEFAULT_TYPING_BUDGET_MS
  if (raw > budget && raw > 0) {
    // 预算是硬上限：先给每字一个保底，再把剩下的额度按原节奏权重分配（累计取整，
    // 所以总和恰好落在预算内）。保底本身也随预算缩小，否则一两千字的长文
    // 永远压不进 8 秒。
    const floor = Math.max(1, Math.min(6, Math.floor(budget / Math.max(1, delays.length))))
    const usable = Math.max(0, budget - floor * delays.length)
    let cumulativeWeight = 0
    let assigned = 0
    for (let index = 0; index < delays.length; index += 1) {
      cumulativeWeight += delays[index] ?? 0
      const target = Math.round((cumulativeWeight / raw) * usable)
      delays[index] = floor + Math.max(0, target - assigned)
      assigned = target
    }
  }
  const totalMs = delays.reduce((sum, value) => sum + value, 0)
  return { clusters, delays, totalMs }
}

/** 浏览器偏好（Edge / Chrome）在指纹上的可见差异很小，这里只用来做输出文案。 */
export function browserLabel(kind: BrowserKind): string {
  return kind === 'edge' ? 'Microsoft Edge' : 'Google Chrome'
}
