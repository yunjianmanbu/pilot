/**
 * 明暗切换的圆形展开（`src/renderer/src/theme-reveal.ts`）。
 *
 * 这段逻辑只有三条容易悄悄坏掉的地方，全部钉在这里：
 *
 * 1. 半径必须盖住整个窗口——取「圆心到最远那个角」，漏了半个像素，动画结束时
 *    就有一圈旧主题露在边上；窗口很窄、圆心在角落时最容易露。
 * 2. 不能动画时必须「直接切换」，不能既不动画也不换主题（点了没反应），也
 *    不能在 `startViewTransition` 抛错时换两次（同一帧抖动）。
 * 3. 三个 CSS 变量用完必须清掉，否则下一次展开会先按上一次的圆心闪一下。
 *
 * 测试环境是 node：这里手工挂一套最小的 `document` / `innerWidth`，不引 jsdom。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readStylesSource } from './helpers/styles-source'
import {
  REVEAL_DURATION_VAR,
  REVEAL_EASE,
  REVEAL_FROM_RADIUS_VAR,
  REVEAL_ICON_DELAY_VAR,
  REVEAL_MS_FLOOR,
  REVEAL_MS_LARGE,
  REVEAL_MS_RADIUS_LARGE,
  REVEAL_MS_RADIUS_SMALL,
  REVEAL_MS_SMALL,
  REVEAL_RADIUS_MARGIN,
  REVEAL_RADIUS_VAR,
  REVEAL_X_VAR,
  REVEAL_Y_VAR,
  THEME_REVEAL_MS,
  THEME_TOGGLE_SELECTOR,
  revealDuration,
  revealEaseAt,
  revealOriginFrom,
  revealRadius,
  revealResumeRadius,
  startThemeReveal,
  titlebarThemeOrigin,
} from '../src/renderer/src/theme-reveal'

interface Host {
  document?: unknown
  innerWidth?: number
  innerHeight?: number
}

const host = globalThis as unknown as Host

interface FakeStyle {
  values: Map<string, string>
  setProperty(name: string, value: string): void
  removeProperty(name: string): void
}

interface FakeRig {
  style: FakeStyle
  /** 到目前一共开过几次 view transition。 */
  count(): number
  /** 让第 `index` 次（默认最新一次）动画结束；传 Error 则模拟回调抛错后 reject。 */
  finish(error?: unknown, index?: number): Promise<void>
}

/**
 * 挂一套假的渲染环境。`animate: false` 表示这个窗口没有 View Transitions。
 */
function install(options: {
  animate?: boolean
  width?: number
  height?: number
  throws?: Error
  /** 标题栏切换图标的 rect；不传就不挂 `querySelector`（等价于窗口里没有这颗图标）。 */
  icon?: { left: number; top: number; width: number; height: number } | null
} = {}): FakeRig {
  const values = new Map<string, string>()
  const style: FakeStyle = {
    values,
    setProperty(name, value) {
      values.set(name, value)
    },
    removeProperty(name) {
      values.delete(name)
    },
  }
  let settle: Array<{ resolve: () => void; reject: (error: unknown) => void }> = []
  const doc: Record<string, unknown> = { documentElement: { style } }
  if (options.icon) {
    const icon = options.icon
    doc['querySelector'] = (selector: string) =>
      selector === THEME_TOGGLE_SELECTOR
        ? { getBoundingClientRect: () => icon }
        : null
  }
  if (options.animate !== false) {
    doc['startViewTransition'] = (run: () => void) => {
      if (options.throws) throw options.throws
      run()
      const finished = new Promise<unknown>((resolve, reject) => {
        settle.push({ resolve: () => resolve(undefined), reject })
      })
      return { finished }
    }
  }
  host.document = doc
  host.innerWidth = options.width ?? 1000
  host.innerHeight = options.height ?? 800
  return {
    style,
    count: () => settle.length,
    async finish(error?: unknown, index?: number) {
      const pending = settle[index ?? settle.length - 1]
      if (!pending) throw new Error('没有挂上 startViewTransition')
      if (error === undefined) pending.resolve()
      else pending.reject(error)
      // 让 `.then(cleanup, cleanup)` 跑完。
      await Promise.resolve()
      await Promise.resolve()
    },
  }
}

/**
 * 清理之后应该消失的变量。
 *
 * 图标弹入的延迟故意留在行内样式上：动画正在播放时删它会让浏览器按新延迟
 * 重算时间轴，跳过前半段（见 `REVEAL_ICON_DELAY_VAR` 注释）。所以「清干净」的
 * 断言要把它排除在外。
 */
function clearedKeys(rig: FakeRig): string[] {
  return [...rig.style.values.keys()].filter((name) => name !== REVEAL_ICON_DELAY_VAR)
}

afterEach(() => {
  // 续接记录是模块级状态（上一次展开跑到哪儿了）：每个用例都要从「没有
  // 上一段展开」开始，否则同一个圆心的相邻用例会意外续接，时长断言飘。
  startThemeReveal(null, () => undefined, { reduced: true })
  delete host.document
  delete host.innerWidth
  delete host.innerHeight
})

describe('revealOriginFrom', () => {
  it('takes the centre of the clicked icon, not its corner', () => {
    const origin = revealOriginFrom({
      getBoundingClientRect: () => ({ left: 300, top: 10, width: 24, height: 20 }),
    })
    expect(origin).toEqual({ x: 312, y: 20 })
  })
})

describe('titlebarThemeOrigin', () => {
  it('returns the centre of the titlebar toggle icon', () => {
    const origin = titlebarThemeOrigin({
      querySelector: (selector) =>
        selector === THEME_TOGGLE_SELECTOR
          ? { getBoundingClientRect: () => ({ left: 728, top: 6, width: 26, height: 26 }) }
          : null,
    })
    expect(origin).toEqual({ x: 741, y: 19 })
  })

  it('ignores a collapsed icon so the circle does not start in the corner', () => {
    const origin = titlebarThemeOrigin({
      querySelector: () => ({
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
      }),
    })
    expect(origin).toBeNull()
  })

  it('returns null when the window has no titlebar at all', () => {
    expect(titlebarThemeOrigin({})).toBeNull()
  })
})

describe('revealRadius', () => {
  it('reaches the farthest corner from a top-right icon', () => {
    // 1000x800 的窗口、圆心在 (960, 20)：最远是左下角，距离 hypot(960, 780)。
    expect(revealRadius({ x: 960, y: 20 }, 1000, 800)).toBe(1237)
  })

  it('matches the diagonal from the exact centre', () => {
    expect(revealRadius({ x: 500, y: 400 }, 1000, 800)).toBe(641)
  })

  it('rounds up so the last pixel column is covered', () => {
    // 不向上取整会得到 5：`circle(5px)` 盖不住到边的那 5 像素。
    expect(revealRadius({ x: 0, y: 0 }, 3, 4)).toBe(5)
  })

  it('never goes negative when the origin sits outside the window', () => {
    // 圆心在窗口外时半径会比窗口更大，这是对的：从外面画圆盖住整窗要走更远。
    // hypot(840, 610) = 1038.4 → 1039。
    expect(revealRadius({ x: -40, y: -10 }, 800, 600)).toBe(1039)
    expect(revealRadius({ x: 900, y: 700 }, 800, 600)).toBe(1141)
  })

  it('falls back to 0 instead of NaN for a broken measurement', () => {
    expect(revealRadius({ x: Number.NaN, y: 0 }, 800, 600)).toBe(0)
    expect(revealRadius({ x: 10, y: 10 }, Number.POSITIVE_INFINITY, 600)).toBe(0)
  })
})

/**
 * 时长按半径自适应：小窗口的圆小，走完同样的百分比该更快；大窗口的圆大，
 * 同样的百分比要走更远，该更慢。一律 420ms 时小窗口像卡了一下、大窗口像闪一下。
 */
describe('revealDuration', () => {
  it('uses the short end for a small window', () => {
    expect(revealDuration(REVEAL_MS_RADIUS_SMALL)).toBe(REVEAL_MS_SMALL)
    expect(revealDuration(320)).toBe(REVEAL_MS_SMALL)
  })

  it('uses the long end for a big window', () => {
    expect(revealDuration(REVEAL_MS_RADIUS_LARGE)).toBe(REVEAL_MS_LARGE)
    expect(revealDuration(2400)).toBe(REVEAL_MS_LARGE)
  })

  it('grows with the radius instead of stepping', () => {
    const values = [600, 800, 1000, 1200, 1400].map((radius) => revealDuration(radius))
    for (let index = 1; index < values.length; index += 1) {
      expect(values[index] as number).toBeGreaterThan(values[index - 1] as number)
    }
    // 1442x816 窗口里那颗图标到左下角：半径留 5% 余量后约 1516px。
    expect(revealDuration(1516)).toBeGreaterThan(REVEAL_MS_SMALL)
    expect(revealDuration(1516)).toBeLessThan(REVEAL_MS_LARGE)
  })

  it('falls back to the stylesheet default for a broken radius', () => {
    expect(revealDuration(Number.NaN)).toBe(THEME_REVEAL_MS)
    expect(revealDuration(0)).toBe(THEME_REVEAL_MS)
    expect(revealDuration(-10)).toBe(THEME_REVEAL_MS)
  })
})

/**
 * 曲线以脚本里的 REVEAL_EASE 为唯一真相，样式表必须写同一组数；连点续接要
 * 按它反算「圆现在到哪儿了」，两边不同步就会在续接处跳一下。
 */
describe('revealEaseAt', () => {
  it('pins the ends', () => {
    expect(revealEaseAt(0)).toBe(0)
    expect(revealEaseAt(1)).toBe(1)
    expect(revealEaseAt(-1)).toBe(0)
    expect(revealEaseAt(2)).toBe(1)
  })

  it('is monotonic', () => {
    let previous = 0
    for (let step = 1; step <= 20; step += 1) {
      const value = revealEaseAt(step / 20)
      expect(value).toBeGreaterThanOrEqual(previous)
      previous = value
    }
  })

  it('runs ahead of linear in the middle, so the circle starts moving at once', () => {
    expect(revealEaseAt(0.25)).toBeGreaterThan(0.25)
    expect(revealEaseAt(0.5)).toBeGreaterThan(0.5)
  })

  /**
   * 旧曲线 `cubic-bezier(0.2, 0, 0, 1)` 在 85% 到 95% 之间只涨 2 个百分点，
   * 圆看着像停在原地等快照松手；新曲线同一段还有 0.3 以上的斜率。
   */
  it('still has speed at the end, unlike the old ease-out', () => {
    const at90 = revealEaseAt(0.9)
    expect(at90).toBeGreaterThan(0.9)
    expect(revealEaseAt(0.99)).toBeLessThan(1)

    // 末段每 1% 时间至少再走 0.3% 的半径（按 1516px 是 4.5px），
    // 边界就不会在最后几十毫秒里停住。旧曲线这里是 0.08。
    const tail = (revealEaseAt(0.95) - revealEaseAt(0.85)) / 0.1
    expect(tail).toBeGreaterThan(0.3)
  })

  /**
   * 铺满时刻要贴着动画结束：太早（旧版在 62% 就盖满）会让后面四成时间只剩
   * 旧帧在放大，读起来像动画提前结束了；太晚则会在最后一帧「啪」地补角。
   */
  it('covers the farthest corner only near the end of the animation', () => {
    const need = 1 / REVEAL_RADIUS_MARGIN
    let low = 0
    let high = 1
    for (let step = 0; step < 30; step += 1) {
      const mid = (low + high) / 2
      if (revealEaseAt(mid) < need) low = mid
      else high = mid
    }
    expect(high).toBeGreaterThan(0.9)
    expect(high).toBeLessThan(1)
  })
})

describe('revealResumeRadius', () => {
  const previous = { x: 960, y: 20, radius: 1400, startedAt: 1000, duration: 500 }

  it('starts from zero without a previous reveal', () => {
    expect(revealResumeRadius(null, 960, 20, 1100)).toBe(0)
  })

  it('resumes from where the circle already got to', () => {
    const resumed = revealResumeRadius(previous, 960, 20, 1250)
    expect(resumed).toBe(Math.ceil(1400 * revealEaseAt(0.5)))
    expect(resumed).toBeGreaterThan(0)
    expect(resumed).toBeLessThan(previous.radius)
  })

  it('gets close to the end radius when the click lands late', () => {
    expect(revealResumeRadius(previous, 960, 20, 1480)).toBeGreaterThan(1300)
  })

  it('starts from zero when the circle moved to another centre', () => {
    // 命令面板与标题栏图标不是同一个点：从旧位置续接会像走错了方向。
    expect(revealResumeRadius(previous, 100, 600, 1100)).toBe(0)
    expect(revealResumeRadius(previous, 963, 20, 1100)).toBe(0)
  })

  it('starts from zero once the previous reveal has finished', () => {
    expect(revealResumeRadius(previous, 960, 20, 1500)).toBe(0)
    expect(revealResumeRadius(previous, 960, 20, 9000)).toBe(0)
  })
})

describe('startThemeReveal', () => {
  it('writes the origin and radius, then cleans them up when the frame ends', async () => {
    const rig = install()
    let applied = 0

    const animated = startThemeReveal({ x: 960, y: 20 }, () => {
      applied += 1
    })

    expect(animated).toBe(true)
    expect(applied).toBe(1)
    expect(rig.style.values.get(REVEAL_X_VAR)).toBe('960px')
    expect(rig.style.values.get(REVEAL_Y_VAR)).toBe('20px')
    expect(rig.style.values.get(REVEAL_RADIUS_VAR)).toBe(
      `${Math.ceil(revealRadius({ x: 960, y: 20 }, 1000, 800) * REVEAL_RADIUS_MARGIN)}px`,
    )

    await rig.finish()

    expect(clearedKeys(rig)).toEqual([])
  })

  /**
   * 末帧必须比「到最远角」更远一点。
   *
   * 圆边在角点处有一个像素级的软边，正好取到最远角时会渗一丝旧主题；留 1.5%
   * 就够盖住。让圆一直长到动画结束靠的不是余量而是曲线（`--ease-reveal` 末段
   * 仍有 0.34 的斜率，铺满发生在 96% 的时刻），所以余量不需要大到「提前盖满」。
   */
  it('overshoots the farthest corner just enough to cover the soft edge', () => {
    const rig = install({ width: 1442, height: 816 })
    // 标题栏右上角那颗图标：圆心 (1203, 19)，最远角是左下角。
    startThemeReveal({ x: 1203, y: 19 }, () => undefined)

    const written = Number.parseInt(rig.style.values.get(REVEAL_RADIUS_VAR) ?? '0', 10)
    // 最远角是左下角 (0, 816)：半径要够到 hypot(1203, 816 - 19)。
    const farthest = revealRadius({ x: 1203, y: 19 }, 1442, 816)
    expect(farthest).toBe(Math.ceil(Math.hypot(1203, 816 - 19)))
    expect(written).toBeGreaterThan(farthest)
    // 余量只用来盖抗锯齿：超过 3% 就是把可见的展开时长让给了一截看不见的半径。
    expect(REVEAL_RADIUS_MARGIN).toBeGreaterThan(1)
    expect(REVEAL_RADIUS_MARGIN).toBeLessThan(1.03)
  })

  /**
   * 圆心写进样式前取整；半径若仍按未取整的坐标算，圆心会被挪开零点几像素，
   * 最远那个角就差出不到一个像素，收尾时沿边露一条旧主题。
   */
  it('measures the radius from the rounded centre it actually writes', () => {
    const rig = install({ width: 1000, height: 800 })
    startThemeReveal({ x: 960.6, y: 20.4 }, () => undefined)

    expect(rig.style.values.get(REVEAL_X_VAR)).toBe('961px')
    expect(rig.style.values.get(REVEAL_Y_VAR)).toBe('20px')
    expect(rig.style.values.get(REVEAL_RADIUS_VAR)).toBe(
      `${Math.ceil(revealRadius({ x: 961, y: 20 }, 1000, 800) * REVEAL_RADIUS_MARGIN)}px`,
    )
  })

  it('cleans up even when the transition callback rejects', async () => {
    const rig = install()
    startThemeReveal({ x: 10, y: 10 }, () => undefined)
    await rig.finish(new Error('callback blew up'))
    expect(clearedKeys(rig)).toEqual([])
  })

  /**
   * 没有显式原点时圆心取标题栏那颗切换图标：命令面板的「切换主题」走这条路。
   * 取窗口中心的话起点会随窗口尺寸漂到别处，同一个开关看起来像在随机位置冒
   * 出来——用户报的就是这个。
   */
  it('starts from the titlebar toggle icon when there is no click origin', () => {
    const rig = install({ icon: { left: 1147, top: 6, width: 26, height: 26 } })
    startThemeReveal(null, () => undefined)
    expect(rig.style.values.get(REVEAL_X_VAR)).toBe('1160px')
    expect(rig.style.values.get(REVEAL_Y_VAR)).toBe('19px')
  })

  it('keeps the given origin instead of snapping to the icon', () => {
    const rig = install({ icon: { left: 1147, top: 6, width: 26, height: 26 } })
    startThemeReveal({ x: 100, y: 600 }, () => undefined)
    expect(rig.style.values.get(REVEAL_X_VAR)).toBe('100px')
    expect(rig.style.values.get(REVEAL_Y_VAR)).toBe('600px')
  })

  it('falls back to the window centre when the icon is not in the layout', () => {
    const rig = install({ icon: { left: 0, top: 0, width: 0, height: 0 } })
    startThemeReveal(null, () => undefined)
    expect(rig.style.values.get(REVEAL_X_VAR)).toBe('500px')
    expect(rig.style.values.get(REVEAL_Y_VAR)).toBe('400px')
  })

  it('switches straight away when the window has no View Transitions', () => {
    const rig = install({ animate: false })
    let applied = 0
    const animated = startThemeReveal({ x: 1, y: 1 }, () => {
      applied += 1
    })
    expect(animated).toBe(false)
    expect(applied).toBe(1)
    expect(clearedKeys(rig)).toEqual([])
  })

  it('does not animate in a zero-sized window', () => {
    install({ width: 0, height: 0 })
    let applied = 0
    expect(startThemeReveal({ x: 1, y: 1 }, () => (applied += 1))).toBe(false)
    expect(applied).toBe(1)
  })

  it('switches straight away when the user asked for reduced motion', () => {
    install()
    let applied = 0
    expect(
      startThemeReveal({ x: 1, y: 1 }, () => (applied += 1), { reduced: true }),
    ).toBe(false)
    expect(applied).toBe(1)
  })

  it('applies once and cleans up when startViewTransition itself throws', () => {
    const rig = install({ throws: new Error('unsupported') })
    let applied = 0
    expect(
      startThemeReveal({ x: 40, y: 40 }, () => (applied += 1)),
    ).toBe(false)
    expect(applied).toBe(1)
    expect(clearedKeys(rig)).toEqual([])
  })

  it('does nothing at all without a document', () => {
    let applied = 0
    expect(startThemeReveal({ x: 1, y: 1 }, () => (applied += 1))).toBe(false)
    expect(applied).toBe(1)
  })

  /**
   * 连点两次：浏览器只能有一个 view transition，第二次点击会把第一次标为跳过，
   * 第一次的 `finished` 随即 resolve 并跑清理。若那次清理不过滤，就会删掉第二次
   * 刚写好的圆心：第二次展开从窗口中心开始，甚至中途变量失效导致「一闪就全亮」。
   */
  it('keeps the second reveal’s origin when the first one is skipped', async () => {
    const rig = install()
    startThemeReveal({ x: 960, y: 20 }, () => undefined)
    startThemeReveal({ x: 100, y: 600 }, () => undefined)

    // 第一次被跳过（resolve），变量必须还在，而且是第二处的坐标。
    await rig.finish(undefined, 0)
    expect(rig.style.values.get(REVEAL_X_VAR)).toBe('100px')
    expect(rig.style.values.get(REVEAL_Y_VAR)).toBe('600px')

    // 第二次真的跑完之后才该清干净。
    await rig.finish()
    expect(clearedKeys(rig)).toEqual([])
  })

  it('clears stale variables when a switch falls back to no animation', () => {
    const rig = install()
    startThemeReveal({ x: 960, y: 20 }, () => undefined)
    // 第二次走了「不可动画」路径（比如这时系统开了减少动效）。
    expect(
      startThemeReveal({ x: 1, y: 1 }, () => undefined, { reduced: true }),
    ).toBe(false)
    expect(clearedKeys(rig)).toEqual([])
  })

  /**
   * 连点同一个图标：第二次不能让圆缩回圆心重长一遍（那就是用户看到的
   * 「连点时揌一下」），而要从第一段动画此刻的长到的地方接着长，剩下的路短，
   * 时长也相应变短。
   */
  it('resumes from the radius the previous click already reached', () => {
    // 续接靠墙钟算「已走了多少」：真实点击至少隔几十毫秒，测试得把时间往前推。
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000)
      const rig = install()
      startThemeReveal({ x: 960, y: 20 }, () => undefined)
      const far = Number(rig.style.values.get(REVEAL_RADIUS_VAR)?.replace('px', '') ?? '0')
      const fullDuration = Number(
        rig.style.values.get(REVEAL_DURATION_VAR)?.replace('ms', '') ?? '0',
      )
      expect(rig.style.values.get(REVEAL_FROM_RADIUS_VAR)).toBe('0px')

      // 动画走到一半时又点了一下，圆心没变。
      vi.setSystemTime(1_000 + Math.round(fullDuration / 2))
      startThemeReveal({ x: 960, y: 20 }, () => undefined)

      const from = Number(rig.style.values.get(REVEAL_FROM_RADIUS_VAR)?.replace('px', '') ?? '0')
      const next = Number(rig.style.values.get(REVEAL_DURATION_VAR)?.replace('ms', '') ?? '0')
      expect(from).toBeGreaterThan(far / 2)
      expect(from).toBeLessThan(far)
      expect(next).toBeLessThan(fullDuration)
      expect(next).toBeGreaterThanOrEqual(REVEAL_MS_FLOOR)
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts a relocated click from the centre again', () => {
    const rig = install()
    startThemeReveal({ x: 960, y: 20 }, () => undefined)
    // 命令面板的「切换主题」：圆心在标题栏图标上，不是上一个点。
    startThemeReveal({ x: 100, y: 600 }, () => undefined)
    expect(rig.style.values.get(REVEAL_FROM_RADIUS_VAR)).toBe('0px')
  })

  /**
   * 双击（两次点击挨得极近）：再启动一段 transition 会把正在跑的那段跳成终态，
   * 全窗先闪一下再重新展开。这种情况直接换主题、不放动画。
   */
  it('switches without a reveal when the same icon is double-tapped', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(5_000)
      const rig = install()
      const apply = vi.fn()
      expect(startThemeReveal({ x: 960, y: 20 }, apply)).toBe(true)
      const transitions = rig.count()

      vi.setSystemTime(5_040)
      const secondApply = vi.fn()
      expect(startThemeReveal({ x: 960, y: 20 }, secondApply)).toBe(false)
      // 主题必须换（调用方只在动画路径里改 DOM）：切换一次、不新增 transition。
      expect(secondApply).toHaveBeenCalledTimes(1)
      expect(rig.count()).toBe(transitions)
      // 上一条没跑的动画不能再回来把这个次清掉变量：圆心不能再留在行内样式里。
      expect(rig.style.values.has(REVEAL_X_VAR)).toBe(false)
      expect(rig.style.values.has(REVEAL_DURATION_VAR)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  /**
   * 图标弹入等的是快照撕掉，不是固定的 420ms。
   *
   * 实测过两个真问题：（1）清理时把时长变量删了，`animation-delay` 从本次时长
   * 掉回默认值，浏览器按新延迟重算正在播的动画，快照撕掉后第一帧就已经是
   * scale 1.052——从 0.82 起手那半段看不见；（2）没有快照的路径（双击、无 View
   * Transitions）也等那段时长，用户看到的是「主题已经切完，图标愣一下才弹」。
   * 所以延迟写成独立变量：展开时跟时长同值，降级时 0ms，清理不动它。
   */
  it('delays the icon pop by the reveal duration and keeps it through cleanup', async () => {
    const rig = install({ width: 1000, height: 800 })
    startThemeReveal({ x: 960, y: 20 }, () => undefined)

    const duration = rig.style.values.get(REVEAL_DURATION_VAR)
    expect(duration).toBeTruthy()
    expect(rig.style.values.get(REVEAL_ICON_DELAY_VAR)).toBe(duration)

    await rig.finish()

    // 动画正靠这个延迟值计时：清理后必须原样留着，否则时间轴被重算。
    expect(rig.style.values.get(REVEAL_ICON_DELAY_VAR)).toBe(duration)
    expect(clearedKeys(rig)).toEqual([])
  })

  it('lets the icon pop at once when there is no frame to wait for', () => {
    const reduced = install()
    expect(
      startThemeReveal({ x: 1, y: 1 }, () => undefined, { reduced: true }),
    ).toBe(false)
    expect(reduced.style.values.get(REVEAL_ICON_DELAY_VAR)).toBe('0ms')

    vi.useFakeTimers()
    try {
      vi.setSystemTime(9_000)
      const tapped = install()
      startThemeReveal({ x: 960, y: 20 }, () => undefined)
      vi.setSystemTime(9_040)
      expect(startThemeReveal({ x: 960, y: 20 }, () => undefined)).toBe(false)
      expect(tapped.style.values.get(REVEAL_ICON_DELAY_VAR)).toBe('0ms')
    } finally {
      vi.useRealTimers()
    }
  })

  it('writes a duration that follows the radius', () => {
    const small = install({ width: 520, height: 380 })
    startThemeReveal({ x: 500, y: 20 }, () => undefined)
    const smallMs = small.style.values.get(REVEAL_DURATION_VAR)

    const large = install({ width: 2560, height: 1440 })
    startThemeReveal({ x: 2540, y: 20 }, () => undefined)
    const largeMs = large.style.values.get(REVEAL_DURATION_VAR)

    expect(smallMs).toBe(`${revealDuration(
      Math.ceil(revealRadius({ x: 500, y: 20 }, 520, 380) * REVEAL_RADIUS_MARGIN),
    )}ms`)
    expect(Number(largeMs?.replace('ms', ''))).toBeGreaterThan(
      Number(smallMs?.replace('ms', '')),
    )
  })
})

/**
 * 样式表那一侧：缺了 keyframes 或写错变量名，脚本侧的一切都白做，而且界面上
 * 只会看到「没有动画」，看不出是漏了哪一条。
 */
describe('样式表里的圆形展开', () => {
  const css = readStylesSource()

  it('uses the same duration the script reports', () => {
    expect(css).toContain(`--theme-reveal-duration: ${THEME_REVEAL_MS}ms`)
  })

  it('clips the new frame with the origin and radius variables', () => {
    const keyframes = css.slice(css.indexOf('@keyframes theme-reveal'))
    // 起点半径走 from-r（连点续接），不是写死的 0。
    expect(keyframes).toContain(`var(${REVEAL_FROM_RADIUS_VAR}, 0px)`)
    expect(keyframes).toContain(`var(${REVEAL_RADIUS_VAR})`)
    expect(keyframes).toContain(`var(${REVEAL_X_VAR})`)
    expect(keyframes).toContain(`var(${REVEAL_Y_VAR})`)
    // 起点半径必须在 :root 定义，否则单人点击时 var() 整条失效。
    expect(css).toContain('--theme-reveal-from-r: 0px')
  })

  /**
   * 水波纹：展开前沿不是一条干净的圆边，而是一片「实心圆 + 前方数道同心环」
   * 的遮罩——环处被挖空、露出旧帧，才看得出水波荡开而不是单纯放大。
   * 遮罩尺寸和实心圆半径必须同一个比例：SVG viewBox 240、实心圆半径 100，
   * 所以 mask-size 是半径的 2.4 倍、左上角偏移 1.2 倍；两边改了任意一个，
   * 圆心或铺满半径就会错位。
   */
  it('reveals the new frame with a ripple mask whose rings lead the solid disc', () => {
    const start = css.indexOf('@keyframes theme-reveal {')
    const keyframes = css.slice(start, css.indexOf('@keyframes theme-reveal-back', start))
    expect(keyframes).toContain('mask-size: calc(var(--theme-reveal-from-r, 0px) * 2.4)')
    expect(keyframes).toContain('mask-size: calc(var(--theme-reveal-r) * 2.4)')
    expect(keyframes).toContain('mask-position: calc(var(--theme-reveal-x)')
    expect(keyframes).toContain('calc(var(--theme-reveal-y)')
    // 不再用 clip-path：一条硬圆边出不了波纹，两套一起留还会互相裁。
    expect(keyframes).not.toContain('clip-path')
    const newFrame = css.slice(
      css.indexOf('::view-transition-new(root) {'),
      css.indexOf('::view-transition-old(root) {', css.indexOf('::view-transition-new(root) {')),
    )
    expect(newFrame).toContain('mask-image: url("data:image/svg+xml,')
    expect(newFrame).toContain('mask-repeat: no-repeat')
    // 一个实心圆 + 至少三道环（环数少于 3 读不出波纹）。
    expect((newFrame.match(/%3Ccircle /g) ?? []).length).toBeGreaterThanOrEqual(4)
  })

  it('keeps the reveal curve in sync with the script', () => {
    // 连点续接按 REVEAL_EASE 反算当前半径，样式表用另一条曲线就会在续接处跳。
    const { x1, y1, x2, y2 } = REVEAL_EASE
    expect(css).toContain(`--ease-reveal: cubic-bezier(${x1}, ${y1}, ${x2}, ${y2})`)
  })

  it('expands the new frame with the reveal curve and duration', () => {
    expect(css).toContain(
      'animation: theme-reveal var(--theme-reveal-duration) var(--ease-reveal) forwards',
    )
    // 旧帧不再是一张完全不动的图：它需轻微放大后退，两层才分得开。
    expect(css).toContain('@keyframes theme-reveal-back')
    expect(css).toContain('animation: theme-reveal-back var(--theme-reveal-duration)')
  })

  it('stops the reveal under reduced motion', () => {
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
    const at = reduced.indexOf('::view-transition-new(root)')
    expect(at).toBeGreaterThan(-1)
    const rule = reduced.slice(at, reduced.indexOf('}', at))
    expect(rule).toContain('animation: none')
    // 动画一关，遮罩尺寸就从关键帧里掉出去、退回图片自然尺寸，把新帧裁成一小块。
    expect(rule).toContain('mask-image: none')
  })

  it('uses the script’s duration variable rather than a literal', () => {
    // 脚本会把本次时长写进 --theme-reveal-duration；关键帧读字面值就白算了。
    expect(css).toContain(`var(${REVEAL_DURATION_VAR})`)
    expect(css).not.toContain('theme-reveal 420ms')
  })

  /**
   * 图标弹入的延迟必须是一个独立变量，不能直接读展开时长。
   *
   * 实测过：展开结束脚本清掉 `--theme-reveal-duration`，`animation-delay` 跟着
   * 掉回默认值，浏览器按新延迟重算正在播的动画，快照撕掉后第一帧就已经是
   * scale 1.052——从 0.82 起手那半段永远看不见。
   *
   * fill 必须是 both（不是 forwards）：delay 期间就应用 0% 帧，快照里拍到的
   * 就是起手态，快照撕掉后从同一个值接着弹，中间没有一次突降。
   */
  it('delays the icon pop through its own variable filled from the first frame', () => {
    expect(css).toContain('--theme-icon-delay: 0ms')
    const glyph = css.slice(
      css.indexOf('.titlebar-theme-glyph {'),
      css.indexOf('@keyframes theme-icon-pop'),
    )
    expect(glyph).toContain(`var(${REVEAL_ICON_DELAY_VAR}, 0ms)`)
    expect(glyph).not.toContain(REVEAL_DURATION_VAR)
    expect(glyph).toContain('both')
  })
})
