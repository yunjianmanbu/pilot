import { useEffect, useMemo, useState } from 'react'
import type { ScheduledTask } from '../../../shared/types'
import { cronFromPreset, describeCron, parseCron, presetFromCron } from '../../../shared/cron'
import { getLocale, t } from '../i18n'
import { SelectMenu } from './SelectMenu'

/**
 * 「什么时候跑」的控件。
 *
 * 用户不该为了设个每天 9 点的任务去背 cron，所以主路径是选项 + 时间框；真正提交给
 * store 的仍然是一条 cron 表达式，面板底部一直显示这条表达式和它的人话翻译，看得见
 * 就不会有「界面设的和实际跑的不一样」的疑问。想写复杂节奏时切到「自定义」。
 *
 * 改已有任务的时间时传 `initial`（`frequencyFromTask` 生成）：组件只在挂载时读一次，
 * 所以父组件换任务必须换 `key`，否则输入框还是上一条任务的值。
 */
export type FrequencyMode =
  | 'at'
  | 'once'
  | 'interval'
  | 'watch'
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
  /** mode=at：一次性任务的绝对时间，datetime-local 的形状 "YYYY-MM-DDTHH:mm"。 */
  runAt: string
  /** mode=interval：从保存时刻起每隔多少分钟执行一次。 */
  intervalMinutes: number
  /** 周期任务的 cron 表达式；自定义输入非法时为空串。 */
  cron: string
  /** mode=daily 时的时间点 "HH:mm"，给「从某天起」那条老路径用。 */
  timeOfDay: string
  /** 可选起始日期 "YYYY-MM-DD"，只对 daily 有意义。 */
  startDate: string
  /** mode=watch：工作区内的相对路径（文件或目录）。 */
  watchPath: string
  /** mode=watch：去抖秒数，面板上按秒输入，交给 store 时乘 1000。 */
  watchDebounceMs: number
  /** 自定义输入非法时的提示。 */
  error: string
}

const MODE_OPTIONS: Array<{ value: FrequencyMode; label: string }> = [
  { value: 'at', label: t('指定时间') },
  { value: 'once', label: t('稍后一次') },
  { value: 'interval', label: t('固定间隔') },
  { value: 'watch', label: t('文件变化时') },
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

const pad2 = (value: number): string => String(value).padStart(2, '0')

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

/** Date → datetime-local 的字符串（本地时间，不是 UTC）。 */
export function localInputValue(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`
}

/** 「指定时间」的默认值：一小时后的整 5 分钟，避免手输时出现分钟数是 47 这种值。 */
export function defaultRunAt(from: Date = new Date()): string {
  const date = new Date(from.getTime() + 60 * 60_000)
  date.setMinutes(Math.ceil(date.getMinutes() / 5) * 5, 0, 0)
  return localInputValue(date)
}

/** datetime-local 的值 → Date（本地时区），非法/空返回 null。 */
export function parseRunAtInput(text: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(text.trim())
  if (!match) return null
  const date = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    0,
    0,
  )
  return Number.isNaN(date.getTime()) ? null : date
}

/** 面板里多个输入框的初值，从 `FrequencyValue`（通常来自 `frequencyFromTask`）反解。 */
interface FrequencySeed {
  mode: FrequencyMode
  delay: string
  runAt: string
  intervalMinutes: string
  minutesStep: string
  minutesAt: string
  hoursStep: string
  clock: string
  weekday: string
  monthDay: string
  custom: string
  startDate: string
  watchPath: string
  watchSeconds: string
}

function seedFromValue(initial?: Partial<FrequencyValue>): FrequencySeed {
  const seed: FrequencySeed = {
    mode: initial?.mode ?? 'daily',
    delay: String(initial?.delayMinutes ?? 20),
    runAt: initial?.runAt || defaultRunAt(),
    intervalMinutes: String(initial?.intervalMinutes ?? 60),
    minutesStep: '15',
    minutesAt: '0',
    hoursStep: '2',
    clock: initial?.timeOfDay ?? '09:00',
    weekday: '1',
    monthDay: '1',
    custom: initial?.cron ?? '0 9 * * 1-5',
    startDate: initial?.startDate ?? '',
    watchPath: initial?.watchPath ?? '',
    watchSeconds: String(Math.round((initial?.watchDebounceMs ?? 2_000) / 1_000)),
  }
  // 编辑已有 cron 任务时把表达式拆回各个输入框，否则用户一打开编辑看到的就是默认值，
  // 保存后会把「工作日 9 点」改成「每天 9 点」。
  const cron = initial?.cron?.trim() ?? ''
  if (!cron) return seed
  const preset = presetFromCron(cron)
  if (!preset) return seed
  if (preset.every === 'minutes') seed.minutesStep = String(preset.minutes)
  else if (preset.every === 'hourly') seed.minutesAt = String(preset.minute)
  else if (preset.every === 'hours') {
    seed.hoursStep = String(preset.hours)
    seed.minutesAt = String(preset.minute)
  } else {
    seed.clock = `${pad2(preset.hour)}:${pad2(preset.minute)}`
    if (preset.every === 'weekly') seed.weekday = String(preset.weekday)
    if (preset.every === 'monthly') seed.monthDay = String(preset.day)
  }
  return seed
}

/**
 * 已有任务 → 面板初值。
 *
 * once 用「指定时间」而不是「N 分钟后」：编辑一条已经存在的任务时，相对时间每次打开
 * 都要重新算，用户说的「改到明天 9 点」必须落到一个具体时间点上。已经过期的一次性
 * 任务退回默认值（明天的一小时后），因为把过去的时间填进去只能保存失败。
 */
export function frequencyFromTask(task: ScheduledTask, now: Date = new Date()): FrequencyValue {
  const base: FrequencyValue = {
    mode: 'daily',
    delayMinutes: 20,
    runAt: defaultRunAt(now),
    intervalMinutes: task.intervalMinutes ?? 60,
    cron: '',
    timeOfDay: task.timeOfDay ?? '09:00',
    startDate: task.startDate ?? '',
    watchPath: '',
    watchDebounceMs: 2_000,
    error: '',
  }
  if (task.kind === 'watch') {
    return {
      ...base,
      mode: 'watch',
      watchPath: task.watchPath ?? '',
      watchDebounceMs: task.watchDebounceMs ?? 2_000,
    }
  }
  if (task.kind === 'once') {
    const at = new Date(task.nextRunAt)
    const future = !Number.isNaN(at.getTime()) && at.getTime() > now.getTime()
    return { ...base, mode: 'at', runAt: future ? localInputValue(at) : base.runAt }
  }
  if (task.kind === 'interval') return { ...base, mode: 'interval' }
  if (task.kind === 'daily') return { ...base, mode: 'daily' }
  const cron = task.cron ?? ''
  const preset = cron ? presetFromCron(cron) : null
  const mode: FrequencyMode = preset
    ? preset.every === 'minutes'
      ? 'minutes'
      : preset.every === 'hourly'
        ? 'hourly'
        : preset.every === 'hours'
          ? 'hours'
          : preset.every === 'daily'
            ? 'daily'
            : preset.every === 'weekdays'
              ? 'weekdays'
              : preset.every === 'weekly'
                ? 'weekly'
                : 'monthly'
    : 'custom'
  return { ...base, mode, cron }
}

export function ScheduleFrequency({
  onChange,
  disabled,
  initial,
}: {
  onChange: (value: FrequencyValue) => void
  disabled?: boolean
  initial?: Partial<FrequencyValue>
}) {
  const [seed] = useState(() => seedFromValue(initial))
  const [mode, setMode] = useState<FrequencyMode>(seed.mode)
  const [delay, setDelay] = useState(seed.delay)
  const [runAt, setRunAt] = useState(seed.runAt)
  const [intervalText, setIntervalText] = useState(seed.intervalMinutes)
  const [minutesStep, setMinutesStep] = useState(seed.minutesStep)
  const [minutesAt, setMinutesAt] = useState(seed.minutesAt)
  const [hoursStep, setHoursStep] = useState(seed.hoursStep)
  const [clock, setClock] = useState(seed.clock)
  const [weekday, setWeekday] = useState(seed.weekday)
  const [monthDay, setMonthDay] = useState(seed.monthDay)
  const [custom, setCustom] = useState(seed.custom)
  const [startDate, setStartDate] = useState(seed.startDate)
  const [watchPath, setWatchPath] = useState(seed.watchPath)
  const [watchSeconds, setWatchSeconds] = useState(seed.watchSeconds)

  const value = useMemo<FrequencyValue>(() => {
    const delayMinutes = clampInt(delay, 1, 10_080, 20)
    const intervalMinutes = clampInt(intervalText, 1, 10_080, 60)
    const [hour, minute] = splitClock(clock)
    const base = {
      mode,
      delayMinutes,
      intervalMinutes,
      runAt: runAt.trim(),
      timeOfDay: `${pad2(hour)}:${pad2(minute)}`,
      startDate: mode === 'daily' ? startDate.trim() : '',
      watchPath: mode === 'watch' ? watchPath.trim() : '',
      watchDebounceMs: mode === 'watch' ? clampInt(watchSeconds, 1, 600, 2) * 1_000 : 2_000,
    }
    if (mode === 'at') {
      const at = parseRunAtInput(runAt)
      const error = !at
        ? t('选一个执行时间')
        : at.getTime() <= Date.now()
          ? t('执行时间要晚于现在')
          : ''
      return { ...base, cron: '', error }
    }
    if (mode === 'once') return { ...base, cron: '', error: '' }
    if (mode === 'interval') return { ...base, cron: '', error: '' }
    if (mode === 'watch') {
      // 路径为空要在这里拦：否则 store 会报「需要填一个工作区内的相对路径」，
      // 而面板上看不到是哪一项没填。
      return {
        ...base,
        cron: '',
        error: base.watchPath ? '' : t('填一个工作区内的路径，例如 src 或 README.md'),
      }
    }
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
    runAt,
    intervalText,
    minutesStep,
    minutesAt,
    hoursStep,
    clock,
    weekday,
    monthDay,
    custom,
    startDate,
    watchPath,
    watchSeconds,
  ])

  useEffect(() => onChange(value), [onChange, value])

  const english = getLocale() === 'en'
  const hint =
    value.mode === 'at'
      ? value.error ||
        t('{v1} 执行一次', { v1: localLabel(value.runAt) })
      : value.mode === 'once'
        ? t('{v1} 分钟后执行一次', { v1: value.delayMinutes })
        : value.mode === 'interval'
          ? t('从保存时刻起每 {v1} 分钟执行一次', { v1: value.intervalMinutes })
          : value.mode === 'watch'
            ? value.error ||
              t('{v1} 一有改动就执行一次', { v1: value.watchPath })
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
        {mode === 'at' ? (
          <label className="schedule-param">
            <input
              className="todo-add-input"
              type="datetime-local"
              value={runAt}
              disabled={disabled}
              onChange={(event) => setRunAt(event.target.value)}
            />
          </label>
        ) : null}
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
        {mode === 'interval' ? (
          <label className="schedule-param">
            <span>{t('每')}</span>
            <input
              className="todo-add-input"
              type="number"
              min={1}
              max={10_080}
              value={intervalText}
              disabled={disabled}
              onChange={(event) => setIntervalText(event.target.value)}
            />
            <span>{t('分钟')}</span>
          </label>
        ) : null}
        {mode === 'watch' ? (
          <>
            <label className="schedule-param schedule-param-wide">
              <span>{t('监听路径')}</span>
              <input
                className="todo-add-input"
                value={watchPath}
                placeholder="src/index.ts"
                spellCheck={false}
                disabled={disabled}
                onChange={(event) => setWatchPath(event.target.value)}
              />
            </label>
            <label className="schedule-param">
              <span>{t('变化后等')}</span>
              <input
                className="todo-add-input"
                type="number"
                min={1}
                max={600}
                value={watchSeconds}
                disabled={disabled}
                onChange={(event) => setWatchSeconds(event.target.value)}
              />
              <span>{t('秒')}</span>
            </label>
          </>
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
        {value.cron ? <code className="schedule-cron-code">{value.cron}</code> : null}
        <span>{hint}</span>
      </div>
    </div>
  )
}

/** "YYYY-MM-DDTHH:mm" → 用户看得懂的本地时间；解析失败时原样返回。 */
function localLabel(text: string): string {
  const date = parseRunAtInput(text)
  if (!date) return text
  return date.toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}
