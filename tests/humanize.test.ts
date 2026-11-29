import { describe, expect, it } from 'vitest'
import {
  approachPoint,
  clickPointIn,
  createHumanizer,
  DEFAULT_TYPING_BUDGET_MS,
  graphemeClusters,
  holdMs,
  humanizeEnabled,
  isHumanizableTarget,
  keyHoldMs,
  mousePath,
  parseHumanizeMode,
  preKeyPauseMs,
  seededRng,
  typingSchedule,
} from '../src/main/browser/humanize'

describe('isHumanizableTarget', () => {
  it('treats real creator consoles and shops as external sites', () => {
    expect(isHumanizableTarget('https://creator.xiaohongshu.com/publish/publish')).toBe(true)
    expect(isHumanizableTarget('https://www.taobao.com/')).toBe(true)
    expect(isHumanizableTarget('http://example.com/form')).toBe(true)
  })

  it('leaves local pages alone so verifying a UI stays fast', () => {
    expect(isHumanizableTarget('http://localhost:3000/')).toBe(false)
    expect(isHumanizableTarget('http://localhost:5173/dashboard')).toBe(false)
    expect(isHumanizableTarget('http://127.0.0.1:9336/')).toBe(false)
    expect(isHumanizableTarget('http://[::1]:8080/')).toBe(false)
    expect(isHumanizableTarget('http://192.168.31.7/')).toBe(false)
    expect(isHumanizableTarget('http://172.20.0.4/')).toBe(false)
    expect(isHumanizableTarget('http://169.254.169.254/latest/meta-data')).toBe(false)
    expect(isHumanizableTarget('file:///app/index.html')).toBe(false)
    expect(isHumanizableTarget('about:blank')).toBe(false)
    expect(isHumanizableTarget('devtools://devtools/bundled/inspector.html')).toBe(false)
    expect(isHumanizableTarget('')).toBe(false)
    expect(isHumanizableTarget('not a url')).toBe(false)
  })
})

describe('humanizeEnabled', () => {
  const external = 'https://creator.xiaohongshu.com/publish'
  const local = 'http://localhost:3000/'

  it('defaults to on for external sites and off for local pages', () => {
    expect(humanizeEnabled(undefined, external, {})).toBe(true)
    expect(humanizeEnabled(undefined, local, {})).toBe(false)
  })

  it('lets the caller force either way', () => {
    expect(humanizeEnabled(true, local, {})).toBe(true)
    expect(humanizeEnabled(false, external, {})).toBe(false)
    expect(humanizeEnabled('on', local, {})).toBe(true)
    expect(humanizeEnabled('off', external, {})).toBe(false)
  })

  it('honours the PILOT_HUMANIZE killswitch', () => {
    expect(humanizeEnabled(undefined, external, { PILOT_HUMANIZE: '0' })).toBe(false)
    expect(humanizeEnabled(undefined, external, { PILOT_HUMANIZE: 'off' })).toBe(false)
    expect(humanizeEnabled(undefined, external, { PILOT_HUMANIZE: '1' })).toBe(true)
  })

  it('parses three modes, defaulting to auto', () => {
    expect(parseHumanizeMode(undefined)).toBe('auto')
    expect(parseHumanizeMode(true)).toBe('on')
    expect(parseHumanizeMode(false)).toBe('off')
  })
})

describe('createHumanizer', () => {
  it('returns null when disabled', () => {
    expect(createHumanizer(false, 'https://www.taobao.com/', 7)).toBeNull()
    expect(createHumanizer(undefined, 'http://localhost:3000/', 7)).toBeNull()
  })

  it('keeps the same seed in the label and produces a repeatable stream', () => {
    const first = createHumanizer(true, 'https://www.taobao.com/', 42)
    const second = createHumanizer(true, 'https://www.taobao.com/', 42)
    expect(first?.label).toBe('seed 42')
    expect([first?.rng(), first?.rng(), first?.rng()]).toEqual([
      second?.rng(),
      second?.rng(),
      second?.rng(),
    ])
  })
})

describe('seededRng', () => {
  it('is deterministic and stays inside [0, 1)', () => {
    const a = seededRng(1234)
    const b = seededRng(1234)
    for (let index = 0; index < 500; index += 1) {
      const value = a()
      expect(value).toBe(b())
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1)
    }
  })

  it('differs across seeds', () => {
    expect(seededRng(1)()).not.toBe(seededRng(2)())
  })
})

describe('clickPointIn', () => {
  const box = { left: 100, top: 200, width: 200, height: 80 }

  it('lands inside the middle 40% of the element, never on the geometric edge', () => {
    const rng = seededRng(99)
    for (let index = 0; index < 200; index += 1) {
      const point = clickPointIn(box, rng)
      expect(point.x).toBeGreaterThanOrEqual(box.left + box.width * 0.3)
      expect(point.x).toBeLessThanOrEqual(box.left + box.width * 0.7)
      expect(point.y).toBeGreaterThanOrEqual(box.top + box.height * 0.3)
      expect(point.y).toBeLessThanOrEqual(box.top + box.height * 0.7)
    }
  })

  it('is not always the exact centre', () => {
    const rng = seededRng(5)
    const centre = { x: 200, y: 240 }
    const points = Array.from({ length: 20 }, () => clickPointIn(box, rng))
    expect(points.some((point) => point.x !== centre.x || point.y !== centre.y)).toBe(true)
  })

  it('falls back to the centre when the element is too small for an inner area', () => {
    const rng = seededRng(3)
    expect(clickPointIn({ left: 10, top: 10, width: 3, height: 3 }, rng)).toEqual({ x: 11.5, y: 11.5 })
  })
})

describe('mousePath', () => {
  it('ends exactly on the target and never teleports', () => {
    const rng = seededRng(11)
    const from = { x: 40, y: 60 }
    const to = { x: 640, y: 480 }
    const path = mousePath(from, to, rng)
    expect(path.length).toBeGreaterThanOrEqual(8)
    expect(path.length).toBeLessThanOrEqual(22)
    expect(path[path.length - 1]?.point).toEqual(to)
    for (const step of path) expect(step.delayMs).toBeGreaterThan(0)
    // 相邻两点必须真的移动过，不能出现原地重复点击序列。
    const first = path[0]?.point
    expect(first && (first.x !== from.x || first.y !== from.y)).toBe(true)
  })

  it('is reproducible for a fixed seed', () => {
    const build = (): unknown => mousePath({ x: 0, y: 0 }, { x: 300, y: 200 }, seededRng(2026))
    expect(build()).toEqual(build())
  })
})

describe('approachPoint', () => {
  it('starts away from the target instead of on it', () => {
    const rng = seededRng(77)
    const to = { x: 500, y: 400 }
    for (let index = 0; index < 50; index += 1) {
      const from = approachPoint(to, rng, { width: 1440, height: 900 })
      expect(Math.hypot(from.x - to.x, from.y - to.y)).toBeGreaterThanOrEqual(12)
      expect(from.x).toBeGreaterThanOrEqual(1)
      expect(from.y).toBeGreaterThanOrEqual(1)
      expect(from.x).toBeLessThanOrEqual(1439)
      expect(from.y).toBeLessThanOrEqual(899)
    }
  })

  it('stays non-negative without a known viewport', () => {
    const rng = seededRng(8)
    const from = approachPoint({ x: 2, y: 2 }, rng)
    expect(from.x).toBeGreaterThanOrEqual(1)
    expect(from.y).toBeGreaterThanOrEqual(1)
  })
})

describe('press and hold timing', () => {
  it('never reports a zero-length press', () => {
    const rng = seededRng(4)
    for (let index = 0; index < 100; index += 1) {
      expect(holdMs(rng)).toBeGreaterThanOrEqual(45)
      expect(holdMs(rng)).toBeLessThanOrEqual(135)
      expect(keyHoldMs(rng)).toBeGreaterThanOrEqual(55)
      expect(keyHoldMs(rng)).toBeLessThanOrEqual(125)
      expect(preKeyPauseMs(rng)).toBeGreaterThanOrEqual(60)
      expect(preKeyPauseMs(rng)).toBeLessThanOrEqual(220)
    }
  })
})

describe('graphemeClusters', () => {
  it('keeps one visual character per cluster', () => {
    expect(graphemeClusters('abc')).toEqual(['a', 'b', 'c'])
    expect(graphemeClusters('发布笔记')).toEqual(['发', '布', '笔', '记'])
    // 代理对
    expect(graphemeClusters('😀')).toEqual(['😀'])
    // 肤色修饰符不能单独成簇
    expect(graphemeClusters('👍🏽')).toEqual(['👍🏽'])
    // ZWJ 家庭序列 + 变体选择符
    expect(graphemeClusters('👨‍👩‍👧\uFE0F')).toHaveLength(1)
    // 组合音标
    expect(graphemeClusters('e\u0301')).toEqual(['e\u0301'])
  })
})

describe('typingSchedule', () => {
  it('emits one delay per cluster and is reproducible', () => {
    const text = 'hi 你好'
    const a = typingSchedule(text, seededRng(31))
    const b = typingSchedule(text, seededRng(31))
    expect(a.clusters).toEqual(graphemeClusters(text))
    expect(a.delays).toHaveLength(a.clusters.length)
    expect(a).toEqual(b)
    expect(a.totalMs).toBe(a.delays.reduce((sum, value) => sum + value, 0))
  })

  it('gives every keystroke a human gap', () => {
    const plan = typingSchedule('hello world', seededRng(12))
    for (const delay of plan.delays) {
      expect(delay).toBeGreaterThanOrEqual(38)
      expect(delay).toBeLessThanOrEqual(600)
    }
  })

  it('compresses a long text into the budget instead of stalling the publish', () => {
    const text = '把这段很长的笔记正文一次性发出去'.repeat(40)
    const plan = typingSchedule(text, seededRng(6))
    expect(plan.clusters).toHaveLength(text.length)
    expect(plan.totalMs).toBeLessThanOrEqual(DEFAULT_TYPING_BUDGET_MS)
    for (const delay of plan.delays) expect(delay).toBeGreaterThanOrEqual(6)
  })

  it('honours a custom budget', () => {
    const plan = typingSchedule('x'.repeat(300), seededRng(1), 1_000)
    expect(plan.totalMs).toBeLessThanOrEqual(1_000)
  })

  it('handles an empty string without producing delays', () => {
    const plan = typingSchedule('', seededRng(1))
    expect(plan.clusters).toEqual([])
    expect(plan.delays).toEqual([])
    expect(plan.totalMs).toBe(0)
  })
})
