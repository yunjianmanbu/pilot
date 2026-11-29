import { describe, expect, it } from 'vitest'
import { defaults } from '../src/main/store-schema'
import {
  DEFAULT_NOTIFY_EMAIL_EVENTS,
  EVOLUTION_NOTIFY_EVENT_IDS,
  NOTIFY_EVENT_IDS,
  NOTIFY_EVENTS,
  countSelectedEvents,
  normalizeNotifyEmailEvents,
  notifyEventHint,
  notifyEventLabel,
  notifyEventsFor,
  withNotifyEvent,
} from '../src/shared/notify-events'

describe('邮件通知事件目录', () => {
  it('顺序就是推荐优先级：priority 从 1 起严格递增且与数组顺序一致', () => {
    expect(NOTIFY_EVENTS.length).toBeGreaterThanOrEqual(8)
    NOTIFY_EVENTS.forEach((entry, index) => {
      expect(entry.priority).toBe(index + 1)
    })
    expect(new Set(NOTIFY_EVENT_IDS).size).toBe(NOTIFY_EVENTS.length)
  })

  it('每个事件都有中英文名与提示，格式化后不残留占位符', () => {
    for (const entry of NOTIFY_EVENTS) {
      expect(entry.zh.length).toBeGreaterThan(0)
      expect(entry.en.length).toBeGreaterThan(0)
      expect(entry.zhHint.length).toBeGreaterThan(0)
      expect(entry.enHint.length).toBeGreaterThan(0)
      expect(entry.en).not.toMatch(/[\u4e00-\u9fff]/)
      expect(entry.enHint).not.toMatch(/[\u4e00-\u9fff]/)
    }
  })

  it('出厂默认只勾选 defaultOn 的事件，并且仍然有序', () => {
    expect(DEFAULT_NOTIFY_EMAIL_EVENTS).toEqual(
      NOTIFY_EVENTS.filter((entry) => entry.defaultOn).map((entry) => entry.id),
    )
    // 最需要当场知道的几条默认打开，纯告知类的默认关闭。
    expect(DEFAULT_NOTIFY_EMAIL_EVENTS).toContain('run.failed')
    expect(DEFAULT_NOTIFY_EMAIL_EVENTS).toContain('approval.required')
    expect(DEFAULT_NOTIFY_EMAIL_EVENTS).not.toContain('schedule.started')
    expect(DEFAULT_NOTIFY_EMAIL_EVENTS).not.toContain('quality.better')
  })

  it('归一化丢掉未知 id 与重复项，并按推荐优先级排序', () => {
    const shuffled = ['quality.better', 'run.failed', 'run.failed', 'nope', 'reflect.report']
    expect(normalizeNotifyEmailEvents(shuffled)).toEqual([
      'run.failed',
      'reflect.report',
      'quality.better',
    ])
    expect(normalizeNotifyEmailEvents(undefined)).toEqual([])
    expect(normalizeNotifyEmailEvents('run.failed')).toEqual([])
    expect(normalizeNotifyEmailEvents([42, null, {}])).toEqual([])
  })

  it('打开与关闭单个事件后结果依然有序，且不修改入参', () => {
    const base = ['run.failed', 'reflect.report'] as const
    expect(withNotifyEvent(base, 'quality.better', true)).toEqual([
      'run.failed',
      'reflect.report',
      'quality.better',
    ])
    expect(withNotifyEvent(base, 'run.failed', false)).toEqual(['reflect.report'])
    expect(base).toEqual(['run.failed', 'reflect.report'])
    // 幂等：重复打开/关闭不产生重复项。
    expect(withNotifyEvent(base, 'run.failed', true)).toEqual([...base])
    expect(withNotifyEvent(base, 'update.ready', false)).toEqual([...base])
  })

  it('标签与提示按语言切换，未知 id 退化为 id 本身', () => {
    expect(notifyEventLabel('run.failed', false)).toBe('运行失败')
    expect(notifyEventLabel('run.failed', true)).toBe('Run failed')
    expect(notifyEventHint('run.failed', true)).toMatch(/errors out/)
    expect(notifyEventLabel('nope' as never, false)).toBe('nope')
    expect(notifyEventHint('nope' as never, true)).toBe('')
  })

  it('产品版不列进化体系的发信事件，开发版一件不少', () => {
    const product = notifyEventsFor(false).map((entry) => entry.id)
    const dev = notifyEventsFor(true).map((entry) => entry.id)
    // 开发版必须就是完整目录：漏掉的后果是用户以为某事件不该发信。
    expect(dev).toEqual([...NOTIFY_EVENT_IDS])
    // 产品版只是少列，未勾选记录与顺序都不动。
    expect(product).toEqual(NOTIFY_EVENT_IDS.filter((id) => !EVOLUTION_NOTIFY_EVENT_IDS.includes(id)))
    for (const id of EVOLUTION_NOTIFY_EVENT_IDS) expect(product).not.toContain(id)
    // 日常运行 / 审批 / 定时 / 配对 / 升级这些跟通道无关的事件不能被一起拿掉。
    for (const id of ['run.failed', 'approval.required', 'schedule.started', 'update.ready'] as const) {
      expect(product).toContain(id)
    }
  })

  it('「已选 N 类」只数列表里看得见的项，不会超过「共 N 类」', () => {
    // 实测过的文案 bug：产品版列出 7 项却写着「已选 8 类」——草稿是跨通道共用的，
    // 里面还留着进化类的勾选记录，直接取数组长度就会自相矛盾。
    // 实测场景：草稿里 8 项被勾选，其中 1 项是进化类，产品版只列 7 项却写「已选 8 类」。
    const draft = normalizeNotifyEmailEvents([...NOTIFY_EVENT_IDS])
    const product = notifyEventsFor(false)
    const dev = notifyEventsFor(true)
    expect(countSelectedEvents(product, draft)).toBe(product.length)
    expect(countSelectedEvents(dev, draft)).toBe(draft.length)
    expect(countSelectedEvents(product, draft)).toBeLessThanOrEqual(product.length)
    // 只勾了进化类时，产品版不会写出「已选 1 / 7」这种看不见的勾选。
    expect(countSelectedEvents(product, [...EVOLUTION_NOTIFY_EVENT_IDS])).toBe(0)
  })

  it('进化事件标记与进化主题名单对得上', () => {
    // 两边各写一份名单（渲染层事件目录 / 主进程通知主题），少一处就会“广播拦了、开关还列着”。
    expect([...EVOLUTION_NOTIFY_EVENT_IDS].sort()).toEqual(
      ['evolve.ready', 'module-check.completed', 'quality.better', 'reflect.failed', 'reflect.report', 'supervisor.applied'].sort(),
    )
  })
})

describe('通知配置的出厂状态', () => {
  it('总开关默认关着，事件清单已按优先级预勾选，打开即可生效', () => {
    const settings = defaults().settings
    expect(settings.notifyEmailEnabled).toBe(false)
    expect(settings.notifyEmailEvents).toEqual(DEFAULT_NOTIFY_EMAIL_EVENTS)
    expect(normalizeNotifyEmailEvents(settings.notifyEmailEvents)).toEqual(settings.notifyEmailEvents)
  })

  it('出厂不预置任何邮箱地址或 SMTP 主机', () => {
    const settings = defaults().settings
    expect(settings.reflectEmailTo).toBe('')
    expect(settings.reflectSmtpHost).toBe('')
  })
})
