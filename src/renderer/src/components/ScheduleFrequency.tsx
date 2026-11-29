import { useEffect, useMemo, useState } from 'react'
import { cronFromPreset, describeCron, parseCron } from '../../../shared/cron'
import { getLocale, t } from '../i18n'
import { SelectMenu } from './SelectMenu'

/**
 * 「什么时候跑」的控件。
 *
 * 用户不该为了设个每天 9 点的任务去背 cron，所以主路径是选项 + 时间框；真正提交给
 * store 的仍然是一条 cron 表达式，面板底部一直显示这条表达式和它的人话翻译，看得见
 * 就不会有「界面设的和实际跑的不一样」的疑问。想写复杂节奏时切到「自定义」。
 */
export type FrequencyMode =
  | 'once'
  | 'minutes'
  | 'hourly'
  | 'hours'
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'monthly'
  | 'custom'

export interface FrequencyValue {
  mode: FrequencyMode
  /** mode=once：多少分钟后跑一次。 */
  delayMinutes: number
  /** 周期任务的 cron 表达式；自定义输入非法时为空串。 */
  cron: string
  /** mode=daily 时的时间点 "HH:mm"，给「从某天起」那条老路径用。 */
  timeOfDay: string
  /** 可选起始日期 "YYYY-MM-DD"，只对 daily 有意义。 */
  startDate: string
  /** 自定义输入非法时的提示。 */
  error: string
}

const MODE_OPTIONS: Array<{ value: FrequencyMode; label: string }> = [
  { value: 'once', label: t('稍后一次') },
  { value: 'minutes', label: t('每隔几分钟') },
  { value: 'hourly', label: t('每小时') },
  { value: 'hours', label: t('每隔几小时') },
  { value: 'daily', label: t('每天') },
  { value: 'weekdays', label: t('工作日') },
  { value: 'weekly', label: t('每周') },
  { value: 'monthly', label: t('每月') },
  { value: 'custom', label: t('自定义 cron') },
]

const WEEKDAY_OPTIONS = [
  { value: '1', label: t('周一') },
  { value: '2', label: t('周二') },
  { value: '3', label: t('周三') },
  { value: '4', label: t('周四') },
  { value: '5', label: t('周五') },
  { value: '6', label: t('周六') },
  { value: '0', label: t('周日') },
]

function clampInt(text: string, min: number, max: number, fallback: number): number {
  const value = Number(text)
  if (!Number.isFinite(value)) return fallback
  const rounded = Math.round(value)
  return rounded < min || rounded > max ? fallback : rounded
}

/** "HH:mm" → [hour, minute]；非法退回 9:00。 */
function splitClock(text: string): [number, number] {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim())
  if (!match) return [9, 0]
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return [9, 0]
  return [hour, minute]
}

export function ScheduleFrequency({
  onChange,
  disabled,
}: {
  onChange: (value: FrequencyValue) => void
  disabled?: boolean
}) {
  const [mode, setMode] = useState<FrequencyMode>('daily')
  const [delay, setDelay] = useState('20')
  const [minutesStep, setMinutesStep] = useState('15')
  const [minutesAt, setMinutesAt] = useState('0')
  const [hoursStep, setHoursStep] = useState('2')
  const [clock, setClock] = useState('09:00')
  const [weekday, setWeekday] = useState('1')
  const [monthDay, setMonthDay] = useState('1')
  const [custom, setCustom] = useState('0 9 * * 1-5')
  const [startDate, setStartDate] = useState('')

  const value = useMemo<FrequencyValue>(() => {
    const delayMinutes = clampInt(delay, 1, 10_080, 20)
    const [hour, minute] = splitClock(clock)
    const base = {
      mode,
      delayMinutes,
      timeOfDay: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
      startDate: mode === 'daily' ? startDate.trim() : '',
    }
    if (mode === 'once') return { ...base, cron: '', error: '' }
    if (mode === 'custom') {
      const parsed = parseCron(custom)
      return {
        ...base,
        cron: parsed.ok ? parsed.spec.expression : '',
        error: parsed.ok ? '' : parsed.error,
      }
    }
    const preset = (() => {
      if (mode === 'minutes') {
        return { every: 'minutes', minutes: clampInt(minutesStep, 1, 59, 15) } as const
      }
      if (mode === 'hourly') {
        return { every: 'hourly', minute: clampInt(minutesAt, 0, 59, 0) } as const
      }
      if (mode === 'hours') {
        return { every: 'hours', hours: clampInt(hoursStep, 1, 23, 2), minute: clampInt(minutesAt, 0, 59, 0) } as const
      }
      if (mode === 'weekdays') return { every: 'weekdays', hour, minute } as const
      if (mode === 'weekly') {
        return { every: 'weekly', weekday: clampInt(weekday, 0, 6, 1), hour, minute } as const
      }
      if (mode === 'monthly') {
        return { every: 'monthly', day: clampInt(monthDay, 1, 31, 1), hour, minute } as const
      }
      return { every: 'daily', hour, minute } as const
    })()
    return { ...base, cron: cronFromPreset(preset), error: '' }
  }, [
    mode,
    delay,
    minutesStep,
    minutesAt,
    hoursStep,
    clock,
    weekday,
    monthDay,
    custom,
    startDate,
  ])

  useEffect(() => onChange(value), [onChange, value])

  const english = getLocale() === 'en'
  const hint =
    value.mode === 'once'
      ? t('{v1} 分钟后执行一次', { v1: value.delayMinutes })
      : value.error
        ? value.error
        : `${describeCron(value.cron, english ? 'en' : 'zh')}${
            value.startDate ? t('（从 {v1} 起）', { v1: value.startDate }) : ''
          }`

  return (
    <div className="schedule-frequency">
      <div className="schedule-controls">
        <SelectMenu
          value={mode}
          options={MODE_OPTIONS}
          onChange={(next) => setMode(next as FrequencyMode)}
          ariaLabel={t('频率')}
          disabled={disabled}
        />
        {mode === 'once' ? (
          <label className="schedule-param">
            <input
              className="todo-add-input"
              type="number"
              min={1}
              value={delay}
              disabled={disabled}
              onChange={(event) => setDelay(event.target.value)}
            />
            <span>{t('分钟后')}</span>
          </label>
        ) : null}
        {mode === 'minutes' ? (
          <label className="schedule-param">
            <span>{t('每')}</span>
            <input
              className="todo-add-input"
              type="number"
              min={1}
              max={59}
              value={minutesStep}
              disabled={disabled}
              onChange={(event) => setMinutesStep(event.target.value)}
            />
            <span>{t('分钟一次')}</span>
          </label>
        ) : null}
        {mode === 'hourly' ? (
          <label className="schedule-param">
            <span>{t('每小时第')}</span>
            <input
              className="todo-add-input"
              type="number"
              min={0}
              max={59}
              value={minutesAt}
              disabled={disabled}
              onChange={(event) => setMinutesAt(event.target.value)}
            />
            <span>{t('分钟')}</span>
          </label>
        ) : null}
        {mode === 'hours' ? (
          <>
            <label className="schedule-param">
              <span>{t('每')}</span>
              <input
                className="todo-add-input"
                type="number"
                min={1}
                max={23}
                value={hoursStep}
                disabled={disabled}
                onChange={(event) => setHoursStep(event.target.value)}
              />
              <span>{t('小时')}</span>
            </label>
            <label className="schedule-param">
              <span>{t('第')}</span>
              <input
                className="todo-add-input"
                type="number"
                min={0}
                max={59}
                value={minutesAt}
                disabled={disabled}
                onChange={(event) => setMinutesAt(event.target.value)}
              />
              <span>{t('分钟')}</span>
            </label>
          </>
        ) : null}
        {mode === 'weekly' ? (
          <SelectMenu
            value={weekday}
            options={WEEKDAY_OPTIONS}
            onChange={setWeekday}
            ariaLabel={t('星期几')}
            disabled={disabled}
          />
        ) : null}
        {mode === 'monthly' ? (
          <label className="schedule-param">
            <input
              className="todo-add-input"
              type="number"
              min={1}
              max={31}
              value={monthDay}
              disabled={disabled}
              onChange={(event) => setMonthDay(event.target.value)}
            />
            <span>{t('号')}</span>
          </label>
        ) : null}
        {mode === 'daily' || mode === 'weekdays' || mode === 'weekly' || mode === 'monthly' ? (
          <label className="schedule-param">
            <input
              className="todo-add-input"
              type="time"
              value={clock}
              disabled={disabled}
              onChange={(event) => setClock(event.target.value)}
            />
          </label>
        ) : null}
      </div>

      {mode === 'daily' ? (
        <div className="schedule-controls">
          <label className="schedule-param">
            <span>{t('从哪天起（可留空）')}</span>
            <input
              className="todo-add-input"
              type="date"
              value={startDate}
              disabled={disabled}
              onChange={(event) => setStartDate(event.target.value)}
            />
          </label>
        </div>
      ) : null}

      {mode === 'custom' ? (
        <div className="schedule-controls">
          <input
            className="todo-add-input schedule-cron-input"
            value={custom}
            placeholder="0 9 * * 1-5"
            spellCheck={false}
            disabled={disabled}
            onChange={(event) => setCustom(event.target.value)}
          />
        </div>
      ) : null}

      <div className={value.error ? 'schedule-cron-row is-error' : 'schedule-cron-row'}>
        {value.mode === 'once' ? null : <code className="schedule-cron-code">{value.cron || '—'}</code>}
        <span>{hint}</span>
      </div>
    </div>
  )
}
