// 明暗切换的圆形展开：以点击处（太阳/月亮图标中心）为圆心，让新主题铺满窗口。
//
// 为什么用 View Transitions 而不是自己叠一层遮罩：遮罩只能铺一个纯色背景，
// 卡片、文字、边框还是瞬间切换，看起来像背景在动、内容没动；View Transitions
// 由渲染器把「切换前」和「切换后」各拍一帧，一条 clip-path 关键帧就能让整张新
// 界面从圆心展开。
//
// 降级：没有该 API、窗口尺寸为 0、或用户要求减少动效时直接切换主题，绝不留下
// 半截动画。减少动效的判断复用 a11y/reduced-motion 的唯一入口，不另写 matchMedia。

import { prefersReducedMotion } from './a11y/reduced-motion'

/** 展开动画的默认时长，与样式表 `--theme-reveal-duration` 的默认值保持一致。 */
export const THEME_REVEAL_MS = 420

/**
 * 展开的缓动曲线，与样式表里的 `--ease-reveal` 完全一致。
 *
 * 脚本要按同一条曲线反算「上一次的圆此刻长到多大了」，连点才能从那里接着长；
 * 两边一旦不同步，续接处就会跳一下。所以曲线以这里为唯一真相，
 * `tests/theme-reveal.test.ts` 断言样式表里写的就是这一组数。
 *
 * 相比原来的 `--ease-out`（`cubic-bezier(0.2, 0, 0, 1)`），这条两头都有速度：
 * 半程走 60.2%（旧曲线 87.8%，读起来是「呼一下满屏、然后干等」），九成时间
 * 95.4%，末端斜率 (1-y2)/(1-x2)=0.34 而不是 0——最后 10% 的时间里圆仍在往外
 * 推，不是停在那里等快照松手。
 *
 * 中段不能太前重：候选 `(0.22, 0.61, 0.24, 1)` 半程就到 90.4%，实测看起来像动画
 * 早早结束、后面只是等它走完。曲线要看的是半径随时间，不是透明度渐入。
 */
export const REVEAL_EASE = { x1: 0.15, y1: 0.14, x2: 0.62, y2: 0.87 } as const

/**
 * 展开时长按半径自适应。
 *
 * 原来一律 420ms：小窗口里圆只要走 600px，420ms 慢得像卡了一下；大窗口里要走
 * 1500px，同样 420ms 又像闪一下。圆走过的距离差三倍、时长却一样，快慢感就
 * 全乱了。区间按 1442×816 的窗口标定：标题栏图标到左下角约 1444px，留 1.5%
 * 余量后是 1466px。
 *
 * 两端都比上一版（340/560）短 20/40ms：曲线改成末段也有速度后，圆不再像旧版
 * 那样六成时间就盖满，整段动画都看得见，时长必须跟着收一点，否则「点一下要等
 * 半秒多」又会冒出来。实测大窗口从点击到铺满约 530ms（含 View Transitions 约
 * 45ms 的快照开销）。
 */
export const REVEAL_MS_SMALL = 320
export const REVEAL_MS_LARGE = 520
/** 半径小于 / 大于这两个值时都取两端时长，不再线性外推。 */
export const REVEAL_MS_RADIUS_SMALL = 500
export const REVEAL_MS_RADIUS_LARGE = 1600
/** 连点续接时剩不下多少距离，给个下限，否则动画会在两三帧里瞬间铺满。 */
export const REVEAL_MS_FLOOR = 180

/**
 * 上一个圆刚起步就又被点了一下（双击级别的间隔）。
 *
 * 此时再演一遍并不能平滑：View Transitions 会在新的 transition 启动时把旧
 * 动画跳到终态，瞬间先闪一下全窗，然后才轮到新圆展开。两段叠在一起反而比
 * 一次硬切更花。所以这个窗口内直接换主题、不放动画。
 */
export const REVEAL_DOUBLE_TAP_MS = 120

/** 半径（已含余量）对应的展开时长，取整到 10ms，便于读数与断言。 */
export function revealDuration(radius: number): number {
  if (!Number.isFinite(radius) || radius <= 0) return THEME_REVEAL_MS
  const span = REVEAL_MS_RADIUS_LARGE - REVEAL_MS_RADIUS_SMALL
  const ratio = Math.min(1, Math.max(0, (radius - REVEAL_MS_RADIUS_SMALL) / span))
  const ms = REVEAL_MS_SMALL + ratio * (REVEAL_MS_LARGE - REVEAL_MS_SMALL)
  return Math.round(ms / 10) * 10
}

/**
 * 半径在「到最远那个角」之外多留的比例。
 *
 * 这一点余量只为盖住抗锯齿：圆的边缘在角点处有一个像素级的软边，正好取到
 * 最远角时边上会渗一丝旧主题。1.5% 在 1442×816 的窗口里是 22px，铺满发生在
 * 动画 96% 的时刻（`REVEAL_EASE` 的末端速度保证最后一帧仍在往外推），所以
 * 既有「圆一直长到动画结束」的手感，也不会在最后一帧补边。
 *
 * 上一版留 5%（`1.05`）是曲线还不成熟时的补偿：旧曲线末段几乎停住，只能靠
 * 提前铺满、让多出来的那截落在窗口外来避免「啪」地补一下。代价是圆在六成
 * 时间就到头，剩下四成只剩旧帧在放大，读起来像动画提前结束了。
 */
export const REVEAL_RADIUS_MARGIN = 1.015

/** 圆心与半径写进这三个变量，由 styles 的 clip-path 关键帧读取。 */
export const REVEAL_X_VAR = '--theme-reveal-x'
export const REVEAL_Y_VAR = '--theme-reveal-y'
export const REVEAL_RADIUS_VAR = '--theme-reveal-r'
/** 起点半径：连点时从上一段圆已经长到的地方接着长，而不是缩回圆心重播。 */
export const REVEAL_FROM_RADIUS_VAR = '--theme-reveal-from-r'
/** 本次展开的时长（按半径算出来的那个），覆盖样式表里的默认 420ms。 */
export const REVEAL_DURATION_VAR = '--theme-reveal-duration'
/**
 * 图标弹入的等待时长：与本次展开时长同值写入，但清理时**不**移除。
 *
 * 展开期间新帧是一张静态快照，快照拍的就是图标的第 0 帧，所以弹入只能等快照
 * 撕掉之后才开始。它不能直接读 `REVEAL_DURATION_VAR`：那个变量在展开结束时被
 * 清掉，而 `animation-delay` 一旦变化，浏览器会按新延迟重算正在播放的动画的
 * 时间轴，直接跳到中后段——实测快照撕掉后的第一帧就已经是放大态（scale
 * 1.052），从 0.82 起手的那半段看不见，收尾反而像“弹一下就定住”。
 *
 * 因此它在每次切换时被重写（展开路径写本次时长，降级路径写 0ms），但不参与
 * 清理：留在行内样式上既不影响其他元素，也不会被下一次展开读到过期值。
 */
export const REVEAL_ICON_DELAY_VAR = '--theme-icon-delay'

export interface RevealOrigin {
  x: number
  y: number
}

/**
 * 进行中的展开编号。
 *
 * 浏览器同时只允许一个 view transition：第二次点击会把上一次的 transition
 * 标记为「跳过」，它的 `finished` 随即 resolve。若那次的清理无条件删变量，
 * 就会把本次刚写好的圆心一起删掉——第二次展开忽然退回窗口中心，而且动画
 * 中途变量失效会让 clip-path 整条失效，看起来是「一闪就全亮」。所以每次
 * 展开领一个号，只有仍然是最新的那一次才允许清理。
 */
let revealSerial = 0

/** 上一次真正跑起来的展开：连点时要靠它算出「圆现在到哪儿了」。 */
export interface RevealInFlight {
  x: number
  y: number
  radius: number
  /** 开始时刻（`Date.now()`）与那一次实际用的时长。 */
  startedAt: number
  duration: number
}

let lastReveal: RevealInFlight | null = null

interface RevealStyle {
  setProperty(name: string, value: string): void
  removeProperty(name: string): void
}

interface RevealDocument {
  documentElement?: { style?: RevealStyle }
  querySelector?: (selector: string) => RevealElement | null
  startViewTransition?: (callback: () => void) => { finished: Promise<unknown> }
}

interface RevealElement {
  getBoundingClientRect(): { left: number; top: number; width: number; height: number }
}

/** 只取用得到的字段，避免让 node 侧的 tsconfig 依赖 DOM lib。 */
interface RevealHost {
  document?: RevealDocument
  innerWidth?: number
  innerHeight?: number
}

function revealHost(): RevealHost | null {
  const host = globalThis as unknown as RevealHost
  return host.document && typeof host.document === 'object' ? host : null
}

/** 元素中心点：图标按钮的圆心就是展开的圆心。 */
export function revealOriginFrom(element: RevealElement): RevealOrigin {
  const rect = element.getBoundingClientRect()
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
}

/**
 * 标题栏那颗太阳/月亮按钮的选择器。
 *
 * 所有切换入口（标题栏点击、设置里的「深色 / 浅色」、命令面板）都以它的中心
 * 为圆心：用户认的「切换图标」就是它。拿窗口中心当默认点的问题是那个点会随
 * 窗口尺寸漂到别处，同一个开关有时从右上角长出来、有时从窗口中间长出来，看
 * 起来像起点随机。
 */
export const THEME_TOGGLE_SELECTOR = '.titlebar-theme'

/** 当前窗口里标题栏切换图标的中心；图标不在（其它窗口形态）或不可见时返回 null。 */
export function titlebarThemeOrigin(
  doc?: RevealDocument | null,
): RevealOrigin | null {
  const target = (doc ?? revealHost()?.document)?.querySelector?.(THEME_TOGGLE_SELECTOR)
  if (!target) return null
  const rect = target.getBoundingClientRect()
  // 图标被折叠、隐藏或还没布局时 rect 全是 0：那种圆心会落到窗口左上角，
  // 比退回窗口中心更难解释。
  if (!(rect.width > 0) || !(rect.height > 0)) return null
  if (!Number.isFinite(rect.left) || !Number.isFinite(rect.top)) return null
  return revealOriginFrom(target)
}

/**
 * 圆心到四个角里最远的那一个：半径取它，圆才能把窗口铺满。
 *
 * 取整向上而不是保留小数：`clip-path: circle()` 在结束帧差半个像素就会露出
 * 一圈没用新主题盖住的旧边框。
 */
export function revealRadius(origin: RevealOrigin, width: number, height: number): number {
  const right = Math.max(0, width - origin.x)
  const bottom = Math.max(0, height - origin.y)
  const distance = Math.hypot(Math.max(origin.x, right), Math.max(origin.y, bottom))
  return Number.isFinite(distance) ? Math.ceil(distance) : 0
}

/**
 * `REVEAL_EASE` 这条三次贝塞尔在时间进度 `progress` 处输出到多少（0..1）。
 *
 * 先二分反解参数 `t` 让 `x(t)` 等于时间进度（x1/x2 都在 0..1，`x(t)` 单调），
 * 再取 `y(t)`。24 次二分精度约 1e-7，远小于一帧的位移。
 */
export function revealEaseAt(progress: number): number {
  const time = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0))
  if (time === 0 || time === 1) return time
  const { x1, y1, x2, y2 } = REVEAL_EASE
  const curve = (p: number, first: number, second: number): number =>
    3 * first * p * (1 - p) * (1 - p) + 3 * second * p * p * (1 - p) + p * p * p
  let low = 0
  let high = 1
  for (let step = 0; step < 24; step += 1) {
    const mid = (low + high) / 2
    if (curve(mid, x1, x2) < time) low = mid
    else high = mid
  }
  return curve((low + high) / 2, y1, y2)
}

/**
 * 连点时圆该从哪个半径接着长：上一次展开此刻已经长到的大小。
 *
 * 不续接的话第二次动画从 0 重新长出来——画面上是圆「缩回去、再长一遍」，也就是
 * 连点时的抖动。圆心挪了位置（命令面板与标题栏图标不是同一个点）时不续接：
 * 那样会从一个不是本次点击处的地方开始，看起来像走错了方向。
 */
export function revealResumeRadius(
  previous: RevealInFlight | null,
  x: number,
  y: number,
  now: number,
): number {
  if (!previous) return 0
  if (Math.abs(previous.x - x) > 2 || Math.abs(previous.y - y) > 2) return 0
  if (!(previous.duration > 0)) return 0
  const elapsed = now - previous.startedAt
  if (!(elapsed >= 0) || elapsed >= previous.duration) return 0
  return Math.max(0, Math.ceil(previous.radius * revealEaseAt(elapsed / previous.duration)))
}

/** 上一次展开是否刚起步（双击场景），是就不应该再演一遍。 */
export function revealDoubleTap(
  previous: RevealInFlight | null,
  x: number,
  y: number,
  now: number,
): boolean {
  if (!previous) return false
  if (Math.abs(previous.x - x) > 2 || Math.abs(previous.y - y) > 2) return false
  const elapsed = now - previous.startedAt
  if (!(elapsed >= 0)) return false
  return elapsed < Math.min(REVEAL_DOUBLE_TAP_MS, previous.duration)
}

/**
 * 换主题并在能动画时从 `origin` 圆形展开。
 *
 * `apply` 必须同步改完 DOM：View Transitions 在调用回调前拍旧帧、回调返回后
 * 立刻拍新帧，任何延后到下一帧的更新都会落在动画之外。
 *
 * 返回是否真的启动了动画。没启动时 `apply` 也会被调用一次，调用方不需要
 * 再判断。
 */
export function startThemeReveal(
  origin: RevealOrigin | null | undefined,
  apply: () => void,
  options: { reduced?: boolean } = {},
): boolean {
  const host = revealHost()
  const doc = host?.document
  const style = doc?.documentElement?.style
  const width = host?.innerWidth ?? 0
  const height = host?.innerHeight ?? 0
  const reduced = options.reduced ?? prefersReducedMotion()
  const canAnimate =
    Boolean(doc && typeof doc.startViewTransition === 'function' && style) &&
    width > 0 &&
    height > 0 &&
    !reduced

  // 只放行一次：动画不可用、或 startViewTransition 自己抛错时，调用方都会
  // 得到「主题已经换过」，不会出现同一帧换两次主题的抖动。
  let applied = false
  const run = () => {
    if (applied) return
    applied = true
    apply()
  }

  // 每一次调用都领一个号：上一次动画的清理从此失效（它已经被浏览器跳过了）。
  const serial = (revealSerial += 1)
  const clearVars = () => {
    if (!style) return
    style.removeProperty(REVEAL_X_VAR)
    style.removeProperty(REVEAL_Y_VAR)
    style.removeProperty(REVEAL_RADIUS_VAR)
    style.removeProperty(REVEAL_FROM_RADIUS_VAR)
    style.removeProperty(REVEAL_DURATION_VAR)
    // REVEAL_ICON_DELAY_VAR 故意不删：删它会让正在播放的图标弹入按新延迟
    // 重算时间轴，跳过前半段。下次切换时两条路径都会重写它。
  }
  const setIconDelay = (value: string) => {
    if (style) style.setProperty(REVEAL_ICON_DELAY_VAR, value)
  }

  if (!canAnimate) {
    // 上一次动画此刻已被跳过，没人会再帮它清变量：这里收拾干净，否则
    // 下一帧残留的圆心会让新一次展开先按旧坐标闪一下。这次没有圆，也就
    // 没有「圆长到哪儿」可续的，一起作废。
    lastReveal = null
    clearVars()
    // 没有快照层，图标不该等：主题已经瞬切完了，再等一段就是「图标愣一下才动」。
    setIconDelay('0ms')
    run()
    return false
  }

  // 没有显式原点时优先用标题栏那颗切换图标：用户认的「起点」是它，而窗口
  // 中心会随窗口尺寸漂到别处。图标不在 DOM（其它窗口形态）才退回窗口中心，
  // 保证任何时候都有动画，不会出现「这个入口不动」的不一致。
  const point =
    (origin && Number.isFinite(origin.x) && Number.isFinite(origin.y)
      ? origin
      : null) ??
    titlebarThemeOrigin(doc) ?? { x: width / 2, y: height / 2 }
  // 圆心写进样式前取整，半径也必须用取整后的圆心算：否则圆心被挪开零点几
  // 像素、半径却按原坐标算，最远那个角会差出不到一个像素——收尾时正好沿边
  // 露一条旧主题。
  const centerX = Math.round(point.x)
  const centerY = Math.round(point.y)
  const radius = Math.ceil(
    revealRadius({ x: centerX, y: centerY }, width, height) * REVEAL_RADIUS_MARGIN,
  )
  const target = style as RevealStyle
  const now = Date.now()

  // 双击级别的连点：View Transitions 会把正在跑的那段跳到终态（全窗闪一下），
  // 再展开就是两段叠在一起。这种情况直接换主题，不放动画。
  if (revealDoubleTap(lastReveal, centerX, centerY, now)) {
    lastReveal = null
    clearVars()
    // 这次不放动画：没有快照要等，图标立刻弹。
    setIconDelay('0ms')
    run()
    return false
  }

  target.setProperty(REVEAL_X_VAR, `${centerX}px`)
  target.setProperty(REVEAL_Y_VAR, `${centerY}px`)
  target.setProperty(REVEAL_RADIUS_VAR, `${radius}px`)

  // 时长跟着半径走：小窗口的圆小，走完同样的百分比用的时间该更短。
  const fullDuration = revealDuration(radius)
  const resume = Math.min(radius, revealResumeRadius(lastReveal, centerX, centerY, now))
  // 续接时剩下的路只有一小段，还按全程时长走会显得「明明快到了却磨半天」。
  const duration =
    resume > 0
      ? Math.max(
          REVEAL_MS_FLOOR,
          Math.round((fullDuration * (radius - resume)) / radius / 10) * 10,
        )
      : fullDuration
  target.setProperty(REVEAL_FROM_RADIUS_VAR, `${resume}px`)
  target.setProperty(REVEAL_DURATION_VAR, `${duration}ms`)
  // 图标弹入等快照撕掉：等的就是这次展开的时长。连点续接时时长更短，
  // 图标弹得也更早，和圆的节奏一致。
  target.setProperty(REVEAL_ICON_DELAY_VAR, `${duration}ms`)
  lastReveal = { x: centerX, y: centerY, radius, startedAt: now, duration }

  const cleanup = () => {
    if (serial !== revealSerial) return
    clearVars()
  }

  let transition: { finished: Promise<unknown> } | undefined
  try {
    transition = doc?.startViewTransition?.(run)
  } catch {
    // 展开根本没跑起来：图标不该再等那段不存在的时长。
    setIconDelay('0ms')
    cleanup()
    run()
    return false
  }
  // 动画被跳过（同一时刻连点两次）时 finished 同样 resolve，清理照常执行；
  // 回调抛错时 finished reject，也要清掉变量，否则下一次展开会读到旧圆心。
  void Promise.resolve(transition?.finished).then(cleanup, cleanup)
  return true
}
