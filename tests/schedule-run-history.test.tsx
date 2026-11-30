import { describe, expect, it } from 'vitest'
import { runTimeline, trailingFailures } from '../src/renderer/src/components/AllScheduledPanel'
import {
  EMPTY_FREQUENCY,
  frequencyToInput,
} from '../src/renderer/src/components/SessionSchedulePanel'
import { frequencyFromTask } from '../src/renderer/src/components/ScheduleFrequency'
import { setLocale } from '../src/renderer/src/i18n'
import { sanitizeScheduledTask } from '../src/main/store-schema'
import type { ScheduledTask } from '../src/shared/types'

setLocale('zh-CN')

function task(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'task-1',
    sessionId: 'session-1',
    content: '巡检部署状态',
    kind: 'interval',
    intervalMinutes: 30,
    nextRunAt: '2026-03-01T10:00:00.000Z',
    enabled: true,
    createdAt: '2026-03-01T08:00:00.000Z',
    ...overrides,
  }
}

describe('trailingFailures', () => {
  it('counts only the unbroken run of failures at the head', () => {
    expect(trailingFailures(task())).toBe(0)
    expect(
      trailingFailures(
        task({
          runs: [
            { at: '2026-03-01T09:00:00.000Z', status: 'failed' },
            { at: '2026-03-01T08:30:00.000Z', status: 'failed' },
            { at: '2026-03-01T08:00:00.000Z', status: 'queued' },
            { at: '2026-03-01T07:30:00.000Z', status: 'failed' },
          ],
        }),
      ),
    ).toBe(2)
  })

  it('stops counting at the newest success', () => {
    expect(
      trailingFailures(
        task({
          runs: [
            { at: '2026-03-01T09:00:00.000Z', status: 'queued' },
            { at: '2026-03-01T08:30:00.000Z', status: 'failed' },
          ],
        }),
      ),
    ).toBe(0)
  })
})

describe('runTimeline', () => {
  it('renders at most the four newest runs, newest first', () => {
    const runs = Array.from({ length: 6 }, (_, index) => ({
      at: `2026-03-01T0${9 - index}:00:00.000Z`,
      status: (index === 1 ? 'failed' : 'queued') as 'queued' | 'failed',
    }))
    const lines = runTimeline(task({ runs }))
    expect(lines).toHaveLength(4)
    expect(lines[0]).toContain('已触发')
    expect(lines[1]).toContain('失败')
  })

  it('is empty for a task that never fired', () => {
    expect(runTimeline(task())).toEqual([])
  })
})

describe('sanitizeScheduledTask run history', () => {
  it('drops malformed entries and caps the list', () => {
    const raw = {
      id: 'task-1',
      sessionId: 'session-1',
      content: '巡检部署状态',
      kind: 'interval',
      intervalMinutes: 30,
      nextRunAt: '2026-03-01T10:00:00.000Z',
      enabled: true,
      createdAt: '2026-03-01T08:00:00.000Z',
      runs: [
        { at: '2026-03-01T09:00:00.000Z', status: 'queued' },
        { at: 'not-a-date', status: 'queued' },
        { at: '2026-03-01T08:30:00.000Z', status: 'cancelled' },
        { status: 'failed' },
        // 12 条合法记录，用来验证上限而不是「全部照收」。
        ...Array.from({ length: 12 }, (_, index) => ({
          at: `2026-02-28T0${index % 10}:00:00.000Z`,
          status: 'failed',
          detail: 'x'.repeat(500),
        })),
      ],
    }

    const clean = sanitizeScheduledTask(raw)!
    expect(clean.runs).toBeDefined()
    expect(clean.runs!.length).toBeLessThanOrEqual(10)
    expect(clean.runs![0]!.at).toBe('2026-03-01T09:00:00.000Z')
    // 非法状态、非法时间、缺字段的条目一条都不该留下来。
    expect(clean.runs!.some((run) => run.at === 'not-a-date')).toBe(false)
    expect(clean.runs!.every((run) => run.status === 'queued' || run.status === 'failed')).toBe(true)
    // detail 也要有长度上限：失败原因可能是一整段堆栈。
    expect(clean.runs!.every((run) => (run.detail ?? '').length <= 400)).toBe(true)
  })

  it('omits the field entirely when there is no usable history', () => {
    const clean = sanitizeScheduledTask({
      id: 'task-1',
      sessionId: 'session-1',
      content: '巡检部署状态',
      kind: 'once',
      nextRunAt: '2026-03-01T10:00:00.000Z',
      runs: [{ at: 'not-a-date', status: 'queued' }],
    })!
    expect(clean.runs).toBeUndefined()
  })
})

/** 面板「改时间」两步：先把任务回填成表单值，再把新值转回 store 入参。 */
describe('改时间的表单往返', () => {
  const now = new Date('2026-03-01T08:00:00.000Z')

  it('opens a cron task on its own cadence instead of the default daily', () => {
    const opened = frequencyFromTask(task({ kind: 'cron', cron: '30 8 * * 1-5' }), now)
    expect(opened.mode).toBe('weekdays')
    expect(opened.cron).toBe('30 8 * * 1-5')
    // 只改时分时仍属同一条 cron，日/月/周保留，不会悄悄变成「每天」。
    expect(frequencyToInput('巡检部署状态', { ...opened, cron: '30 9 * * 1-5' })).toEqual({
      input: { content: '巡检部署状态', kind: 'cron', cron: '30 9 * * 1-5' },
    })
  })

  it('keeps the start date when a daily task is retimed', () => {
    const opened = frequencyFromTask(
      task({ kind: 'daily', timeOfDay: '09:00', startDate: '2026-03-05' }),
      now,
    )
    expect(opened.startDate).toBe('2026-03-05')
    const result = frequencyToInput('巡检部署状态', { ...opened, timeOfDay: '21:15' })
    expect(result).toEqual({
      input: {
        content: '巡检部署状态',
        kind: 'daily',
        timeOfDay: '21:15',
        startDate: '2026-03-05',
      },
    })
  })

  it('turns an already fired one-off into a concrete new time', () => {
    // 跑完的一次性任务 nextRunAt 在过去：回填必须给未来时间，否则一保存就报错。
    const opened = frequencyFromTask(task({ kind: 'once', nextRunAt: '2026-02-01T01:00:00.000Z' }), now)
    expect(opened.mode).toBe('at')
    expect(new Date(opened.runAt).getTime()).toBeGreaterThan(now.getTime())
    const result = frequencyToInput('巡检部署状态', { ...opened, runAt: '2026-03-02T09:00' })
    expect(result).toEqual({ input: { content: '巡检部署状态', kind: 'once', runAt: '2026-03-02 09:00' } })
  })

  it('refuses an empty content before it reaches the store', () => {
    const result = frequencyToInput('   ', EMPTY_FREQUENCY)
    expect('error' in result).toBe(true)
  })
})
