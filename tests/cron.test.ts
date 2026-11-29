import { describe, expect, it } from 'vitest'
import {
  cleanCron,
  cronFromPreset,
  describeCron,
  nextCronRun,
  parseCron,
  presetFromCron,
  requireCron,
} from '../src/shared/cron'

const at = (year: number, month: number, day: number, hour: number, minute: number): Date =>
  new Date(year, month - 1, day, hour, minute, 0, 0)

const local = (date: Date | null): string =>
  date
    ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
        date.getDate(),
      ).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(
        date.getMinutes(),
      ).padStart(2, '0')}`
    : 'none'

describe('cron parsing', () => {
  it('normalizes the common shorthands', () => {
    expect(cleanCron('*/15 * * * *')).toBe('*/15 * * * *')
    expect(cleanCron('0 9 * * 1-5')).toBe('0 9 * * 1-5')
    expect(cleanCron('0,30 * * * *')).toBe('*/30 * * * *')
    expect(cleanCron('@daily')).toBe('0 0 * * *')
    expect(cleanCron('  0   9  *  *  *  ')).toBe('0 9 * * *')
    // 7 与 0 都是周日。
    expect(cleanCron('0 9 * * 7')).toBe('0 9 * * 0')
    // 全量字段写成 *，等步长写成 */n。
    expect(cleanCron('0-59 0-23 * * *')).toBe('* * * * *')
    expect(cleanCron('0-59/20 * * * *')).toBe('*/20 * * * *')
  })

  it('rejects malformed expressions with a reason', () => {
    const errorOf = (expression: string): string => {
      const parsed = parseCron(expression)
      return parsed.ok ? '' : parsed.error
    }
    expect(errorOf('')).toContain('不能为空')
    expect(errorOf('0 9 * *')).toContain('5 段')
    expect(errorOf('60 * * * *')).toContain('第 1 段')
    expect(errorOf('0 24 * * *')).toContain('第 2 段')
    expect(errorOf('0 9 0 * *')).toContain('第 3 段')
    expect(errorOf('0 9 * 13 *')).toContain('第 4 段')
    expect(errorOf('0 9 * * 8')).toContain('第 5 段')
    expect(errorOf('*/ * * * *')).toContain('第 1 段')
    expect(errorOf('1-5-7 * * * *')).toContain('第 1 段')
    expect(() => requireCron('nope')).toThrow('cron 要 5 段')
    expect(() => requireCron('')).toThrow('请填写 cron 表达式')
  })
})

describe('nextCronRun', () => {
  it('finds the next daily time', () => {
    expect(local(nextCronRun('0 9 * * *', at(2026, 3, 1, 8, 0)))).toBe('2026-03-01 09:00')
    expect(local(nextCronRun('0 9 * * *', at(2026, 3, 1, 9, 0)))).toBe('2026-03-02 09:00')
    expect(local(nextCronRun('30 9 * * *', at(2026, 3, 1, 9, 29)))).toBe('2026-03-01 09:30')
  })

  it('never returns the instant it was given', () => {
    const from = at(2026, 3, 1, 9, 0)
    const next = nextCronRun('0 9 * * *', from)
    expect(next?.getTime()).toBeGreaterThan(from.getTime())
  })

  it('skips weekends for a weekday expression', () => {
    // 2026-03-06 是周五。
    expect(local(nextCronRun('0 9 * * 1-5', at(2026, 3, 6, 10, 0)))).toBe('2026-03-09 09:00')
  })

  it('rolls into the next month and year', () => {
    expect(local(nextCronRun('0 9 1 * *', at(2026, 3, 2, 0, 0)))).toBe('2026-04-01 09:00')
    expect(local(nextCronRun('0 0 1 1 *', at(2026, 3, 2, 0, 0)))).toBe('2027-01-01 00:00')
  })

  it('handles stepped expressions', () => {
    expect(local(nextCronRun('*/15 * * * *', at(2026, 3, 1, 8, 7)))).toBe('2026-03-01 08:15')
    expect(local(nextCronRun('*/15 * * * *', at(2026, 3, 1, 8, 45)))).toBe('2026-03-01 09:00')
    expect(local(nextCronRun('0 */2 * * *', at(2026, 3, 1, 9, 0)))).toBe('2026-03-01 10:00')
    expect(local(nextCronRun('0 0 */10 * *', at(2026, 3, 2, 0, 0)))).toBe('2026-03-11 00:00')
  })

  it('returns null when the date can never happen', () => {
    // 2 月 30 日：5 年内都没有。
    expect(nextCronRun('0 0 30 2 *', at(2026, 3, 1, 0, 0))).toBeNull()
  })
})

describe('describeCron', () => {
  it('explains the shapes the presets produce', () => {
    expect(describeCron('0 9 * * *')).toBe('每天 09:00')
    expect(describeCron('30 8 * * 1-5')).toBe('工作日（周一至周五）08:30')
    expect(describeCron('0 20 * * 3')).toBe('每周三 20:00')
    expect(describeCron('0 6 15 * *')).toBe('每月 15 号 06:00')
    expect(describeCron('*/15 * * * *')).toBe('每 15 分钟')
    expect(describeCron('5 * * * *')).toBe('每小时第 5 分钟')
    expect(describeCron('0 * * * *')).toBe('每小时整点')
    expect(describeCron('0 */3 * * *')).toBe('每 3 小时整点')
  })

  it('falls back to the raw expression when it is too exotic', () => {
    expect(describeCron('0 9,18 * * *')).toBe('cron「0 9,18 * * *」')
    expect(describeCron('not a cron')).toBe('cron「not a cron」')
  })

  it('speaks English when asked', () => {
    expect(describeCron('0 9 * * *', 'en')).toBe('every day at 09:00')
    expect(describeCron('0 9 * * 1-5', 'en')).toBe('weekdays at 09:00')
    expect(describeCron('*/15 * * * *', 'en')).toBe('every 15 minutes')
  })
})

describe('presets', () => {
  it('turns a preset into cron and back', () => {
    const presets = [
      { every: 'minutes', minutes: 20 },
      { every: 'hourly', minute: 10 },
      { every: 'hours', hours: 6, minute: 0 },
      { every: 'daily', hour: 9, minute: 30 },
      { every: 'weekdays', hour: 8, minute: 0 },
      { every: 'weekly', weekday: 5, hour: 18, minute: 0 },
      { every: 'monthly', day: 1, hour: 7, minute: 15 },
    ] as const
    for (const preset of presets) {
      const expression = cronFromPreset(preset)
      expect(cleanCron(expression)).toBe(expression)
      expect(presetFromCron(expression)).toEqual(preset)
    }
  })

  it('falls back to safe values instead of throwing', () => {
    expect(cronFromPreset({ every: 'daily', hour: 99, minute: -3 })).toBe('0 9 * * *')
    expect(cronFromPreset({ every: 'weekly', weekday: 9, hour: 8, minute: 0 })).toBe('0 8 * * 1')
    expect(cronFromPreset({ every: 'minutes', minutes: 0 })).toBe('*/15 * * * *')
    expect(cronFromPreset({ every: 'hours', hours: 0, minute: 0 })).toBe('0 */2 * * *')
  })

  it('returns null for an expression no preset can express', () => {
    expect(presetFromCron('0 9,18 * * *')).toBeNull()
    expect(presetFromCron('0 9 1-5 * *')).toBeNull()
    expect(presetFromCron('nope')).toBeNull()
  })
})
