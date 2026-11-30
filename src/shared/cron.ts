/**
 * 五段式 cron 表达式（分 时 日 月 周，本地时间）。
 *
 * 为什么自己写而不是引一个库：调度只发生在主进程，需求就三条——校验、算下一次、
 * 给人看懂。一个几十行的纯函数比多一个依赖更好核对，也不用担心第三方库对
 * 「日与周同时限定时取并集」这类语义差异的理解。这里遵循 Vixie cron 的约定：
 * 日与周两个字段都受限时按「或」匹配，只受限一个时按那个字段匹配。
 *
 * 支持写法：星号、单个数字、`1-5` 区间、斜杠步长、逗号枚举，以及 `@daily` 这类宏。
 * 周字段 0 和 7 都表示周日。
 */

export type CronLocale = 'zh' | 'en'

export interface CronSpec {
  /** 规范化之后的表达式（步长写法保持紧凑形式）。 */
  expression: string
  minutes: number[]
  hours: number[]
  daysOfMonth: number[]
  months: number[]
  /** 0=周日 … 6=周六（写入时 7 已折算成 0）。 */
  daysOfWeek: number[]
  /** 日字段是否被限定（不是 `*`）。 */
  domRestricted: boolean
  /** 周字段是否被限定（不是 `*`）。 */
  dowRestricted: boolean
}

export type CronParseResult = { ok: true; spec: CronSpec } | { ok: false; error: string }

const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

const FIELD_RANGES: Array<{ min: number; max: number; label: string }> = [
  { min: 0, max: 59, label: '分' },
  { min: 0, max: 23, label: '时' },
  { min: 1, max: 31, label: '日' },
  { min: 1, max: 12, label: '月' },
  { min: 0, max: 7, label: '周' },
]

/** 展开一个字段，非法返回 null。 */
function expandField(raw: string, min: number, max: number): number[] | null {
  const values = new Set<number>()
  for (const piece of raw.split(',')) {
    const text = piece.trim()
    if (!text) return null
    const [rangeText, stepText, ...extra] = text.split('/')
    if (extra.length > 0 || rangeText === undefined) return null
    let step = 1
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText)) return null
      step = Number(stepText)
      if (step < 1) return null
    }
    let low: number
    let high: number
    if (rangeText === '*') {
      low = min
      high = max
    } else if (/^\d+$/.test(rangeText)) {
      low = Number(rangeText)
      // `5/10` 这种写法在 Vixie cron 里表示「从 5 起每 10 个单位到上限」。
      high = stepText !== undefined ? max : low
    } else if (/^\d+-\d+$/.test(rangeText)) {
      const [start, end] = rangeText.split('-').map((part) => Number(part))
      low = start ?? Number.NaN
      high = end ?? Number.NaN
    } else {
      return null
    }
    if (!Number.isFinite(low) || !Number.isFinite(high)) return null
    if (low < min || high > max || low > high) return null
    for (let value = low; value <= high; value += step) values.add(value)
  }
  return [...values].sort((left, right) => left - right)
}

/** 把一组数字写成最紧凑的字段文本：全量写星号，等步长写步长写法，其余压缩连续段。 */
function serializeField(values: number[], min: number, max: number): string {
  const sorted = [...values].sort((left, right) => left - right)
  if (sorted.length === max - min + 1) return '*'
  const step = sorted.length > 1 ? (sorted[1] ?? 0) - (sorted[0] ?? 0) : 0
  if (step > 1 && sorted[0] === min) {
    const even = sorted.every((value, index) => value === min + index * step)
    // 最后一项再加上一个步长就越界，说明这就是 `*/step` 的完整形态。
    if (even && min + sorted.length * step > max) return `*/${step}`
  }
  const parts: string[] = []
  let index = 0
  while (index < sorted.length) {
    let end = index
    while (end + 1 < sorted.length && sorted[end + 1] === (sorted[end] ?? 0) + 1) end += 1
    if (end - index >= 2) parts.push(`${sorted[index]}-${sorted[end]}`)
    else for (let cursor = index; cursor <= end; cursor += 1) parts.push(String(sorted[cursor]))
    index = end + 1
  }
  return parts.join(',')
}

export function parseCron(expression: string): CronParseResult {
  const raw = expression.trim()
  if (!raw) return { ok: false, error: 'cron 表达式不能为空' }
  const expanded = MACROS[raw.toLowerCase()] ?? raw
  const fields = expanded.split(/\s+/)
  if (fields.length !== 5) {
    return {
      ok: false,
      error: 'cron 要 5 段：分 时 日 月 周，例如「0 9 * * 1-5」',
    }
  }
  const sets: number[][] = []
  for (let index = 0; index < 5; index += 1) {
    const range = FIELD_RANGES[index]!
    const values = expandField(fields[index]!, range.min, range.max)
    if (!values || values.length === 0) {
      return {
        ok: false,
        error: `cron 第 ${index + 1} 段（${range.label}）要落在 ${range.min}-${range.max}，写法如 5、1-5、*/15、0,30`,
      }
    }
    sets.push(values)
  }
  const daysOfWeek = [...new Set(sets[4]!.map((value) => (value === 7 ? 0 : value)))].sort(
    (left, right) => left - right,
  )
  const normalized: number[][] = [...sets.slice(0, 4), daysOfWeek]
  const text = normalized
    .map((values, index) => {
      const range = FIELD_RANGES[index]!
      return serializeField(values, range.min, index === 4 ? 6 : range.max)
    })
    .join(' ')
  const domRestricted = sets[2]!.length !== 31
  const dowRestricted = daysOfWeek.length !== 7
  return {
    ok: true,
    spec: {
      expression: text,
      minutes: sets[0]!,
      hours: sets[1]!,
      daysOfMonth: sets[2]!,
      months: sets[3]!,
      daysOfWeek,
      domRestricted,
      dowRestricted,
    },
  }
}

/** 校验并规范化；非法返回 null（给「有或没有」这类调用方用）。 */
export function cleanCron(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const parsed = parseCron(value)
  return parsed.ok ? parsed.spec.expression : null
}

/** 校验并规范化；非法抛出带原因的错误（给 store / 工具用）。 */
export function requireCron(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw new Error('请填写 cron 表达式，例如「0 9 * * 1-5」')
  const parsed = parseCron(text)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.spec.expression
}

function dayMatches(spec: CronSpec, date: Date): boolean {
  if (!spec.months.includes(date.getMonth() + 1)) return false
  const domOk = spec.daysOfMonth.includes(date.getDate())
  const dowOk = spec.daysOfWeek.includes(date.getDay())
  // 日与周都限定时取「或」，只限定一个时按那个字段判断（Vixie cron 语义）。
  if (spec.domRestricted && spec.dowRestricted) return domOk || dowOk
  if (spec.domRestricted) return domOk
  if (spec.dowRestricted) return dowOk
  return true
}

function firstTimeOnDay(spec: CronSpec, day: Date, notBefore: Date): Date | null {
  for (const hour of spec.hours) {
    for (const minute of spec.minutes) {
      const candidate = new Date(day)
      candidate.setHours(hour, minute, 0, 0)
      if (candidate.getTime() >= notBefore.getTime()) return candidate
    }
  }
  return null
}

const MAX_DAYS_AHEAD = 366 * 5

/** 严格晚于 from 的下一次触发；5 年内不会有触发时返回 null。 */
export function nextCronRun(expression: string, from: Date = new Date()): Date | null {
  const parsed = parseCron(expression)
  if (!parsed.ok) return null
  const spec = parsed.spec
  const notBefore = new Date(from.getTime())
  notBefore.setSeconds(0, 0)
  notBefore.setMinutes(notBefore.getMinutes() + 1)
  const cursor = new Date(notBefore.getTime())
  for (let day = 0; day < MAX_DAYS_AHEAD; day += 1) {
    if (dayMatches(spec, cursor)) {
      const found = firstTimeOnDay(spec, cursor, notBefore)
      if (found) return found
    }
    cursor.setDate(cursor.getDate() + 1)
    cursor.setHours(0, 0, 0, 0)
  }
  return null
}

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const WEEKDAY_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 一组数是不是「从 min 起、固定步长、且下一个步长会越界」的等差序列。 */
function evenStep(values: number[], min: number, max: number): number | null {
  if (values.length < 2) return null
  const step = (values[1] ?? 0) - (values[0] ?? 0)
  if (step < 2 || values[0] !== min) return null
  const even = values.every((value, index) => value === min + index * step)
  if (!even) return null
  return min + values.length * step > max ? step : null
}

/**
 * 把 cron 翻成人话。只覆盖常见形态（界面上预设能生成的都在内），其余退回原表达式，
 * 免得给出一句似是而非的描述。
 */
export function describeCron(expression: string, locale: CronLocale = 'zh'): string {
  const en = locale === 'en'
  const parsed = parseCron(expression)
  if (!parsed.ok) return en ? `cron "${expression}"` : `cron「${expression}」`
  const spec = parsed.spec
  const quoted = en ? `cron "${spec.expression}"` : `cron「${spec.expression}」`
  const minute = spec.minutes.length === 1 ? (spec.minutes[0] ?? 0) : null
  const hour = spec.hours.length === 1 ? (spec.hours[0] ?? 0) : null
  const timeText = hour !== null && minute !== null ? `${pad(hour)}:${pad(minute)}` : ''
  const allMonths = spec.months.length === 12
  const allDom = !spec.domRestricted
  const allDow = !spec.dowRestricted
  if (!allMonths) return quoted

  // 每 N 分钟的形态：小时、日、周都不限定。
  if (minute === null && allDom && allDow && spec.hours.length === 24) {
    const step = evenStep(spec.minutes, 0, 59)
    if (step) return en ? `every ${step} minutes` : `每 ${step} 分钟`
  }
  if (minute !== null && allDom && allDow) {
    // 每小时第 M 分钟 / 每 N 小时。
    if (spec.hours.length === 24) {
      if (minute === 0) return en ? 'every hour on the hour' : '每小时整点'
      return en ? `every hour at minute ${minute}` : `每小时第 ${minute} 分钟`
    }
    const hourStep = evenStep(spec.hours, 0, 23)
    if (hourStep) {
      if (minute === 0) return en ? `every ${hourStep} hours on the hour` : `每 ${hourStep} 小时整点`
      return en
        ? `every ${hourStep} hours at minute ${minute}`
        : `每 ${hourStep} 小时的第 ${minute} 分钟`
    }
  }
  if (minute !== null && timeText && allDom) {
    if (allDow) return en ? `every day at ${timeText}` : `每天 ${timeText}`
    const weekdays = spec.daysOfWeek
    if (
      weekdays.length === 5 &&
      weekdays.every((value, index) => value === index + 1)
    ) {
      return en ? `weekdays at ${timeText}` : `工作日（周一至周五）${timeText}`
    }
    if (weekdays.length === 1 && hour !== null) {
      const weekday = weekdays[0] ?? 0
      return en
        ? `every ${WEEKDAY_EN[weekday]} at ${timeText}`
        : `每${WEEKDAY_ZH[weekday]} ${timeText}`
    }
  }
  if (minute !== null && timeText && allDow && spec.daysOfMonth.length === 1 && hour !== null) {
    const day = spec.daysOfMonth[0] ?? 1
    return en ? `day ${day} of every month at ${timeText}` : `每月 ${day} 号 ${timeText}`
  }
  return quoted
}

/** 界面上的「常规」预设：用户选这几项，不必手写 cron。 */
export type CronPreset =
  | { every: 'minutes'; minutes: number }
  | { every: 'hourly'; minute: number }
  | { every: 'hours'; hours: number; minute: number }
  | { every: 'daily'; hour: number; minute: number }
  | { every: 'weekdays'; hour: number; minute: number }
  | { every: 'weekly'; weekday: number; hour: number; minute: number }
  | { every: 'monthly'; day: number; hour: number; minute: number }

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  const rounded = Math.round(value)
  return rounded < min || rounded > max ? fallback : rounded
}

/** 预设 → cron。非法数值退回安全默认值，不让界面卡在报错里。 */
export function cronFromPreset(preset: CronPreset): string {
  if (preset.every === 'minutes') {
    const minutes = clampInt(preset.minutes, 1, 59, 15)
    return minutes === 1 ? '* * * * *' : `*/${minutes} * * * *`
  }
  const minute = clampInt(preset.minute, 0, 59, 0)
  if (preset.every === 'hourly') return `${minute} * * * *`
  if (preset.every === 'hours') {
    const hours = clampInt(preset.hours, 1, 23, 2)
    return hours === 1 ? `${minute} * * * *` : `${minute} */${hours} * * *`
  }
  const hour = clampInt(preset.hour, 0, 23, 9)
  if (preset.every === 'daily') return `${minute} ${hour} * * *`
  if (preset.every === 'weekdays') return `${minute} ${hour} * * 1-5`
  if (preset.every === 'weekly') {
    const weekday = clampInt(preset.weekday, 0, 6, 1)
    return `${minute} ${hour} * * ${weekday}`
  }
  const day = clampInt(preset.day, 1, 31, 1)
  return `${minute} ${hour} ${day} * *`
}

/**
 * 只替换 cron 的「分 时」两段，日/月/周原样保留。
 *
 * 「把工作日 9 点改成 10 点」时模型往往只给 timeOfDay 不给完整表达式，
 * 直接重建一条 `0 10 * * *` 会把「工作日」丢掉，所以这里保留其余三段。
 */
export function replaceCronTime(expression: string, timeOfDay: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(timeOfDay.trim())
  if (!match) return expression
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) return expression
  return [match[2], match[1], ...parts.slice(2)].join(' ')
}

/** cron → 预设；不是预设能表达的形态时返回 null（让界面切到「自定义」）。 */
export function presetFromCron(expression: string): CronPreset | null {
  const parsed = parseCron(expression)
  if (!parsed.ok) return null
  const spec = parsed.spec
  if (spec.months.length !== 12) return null
  const minute = spec.minutes.length === 1 ? (spec.minutes[0] ?? 0) : null
  if (minute === null) {
    // 只有「每 N 分钟」这种步长形态能被预设表达，其余交给自定义输入。
    if (spec.domRestricted || spec.dowRestricted || spec.hours.length !== 24) return null
    const step = evenStep(spec.minutes, 0, 59)
    return step ? { every: 'minutes', minutes: step } : null
  }
  if (!spec.domRestricted && !spec.dowRestricted) {
    if (spec.hours.length === 24) return { every: 'hourly', minute }
    if (spec.hours.length === 1) return { every: 'daily', hour: spec.hours[0] ?? 0, minute }
    const step = evenStep(spec.hours, 0, 23)
    if (step) return { every: 'hours', hours: step, minute }
    return null
  }
  if (!spec.domRestricted && spec.dowRestricted) {
    if (spec.hours.length !== 1) return null
    const hour = spec.hours[0] ?? 0
    const weekdays = spec.daysOfWeek
    if (weekdays.length === 5 && weekdays.every((value, index) => value === index + 1)) {
      return { every: 'weekdays', hour, minute }
    }
    if (weekdays.length === 1) return { every: 'weekly', weekday: weekdays[0] ?? 0, hour, minute }
    return null
  }
  if (spec.domRestricted && !spec.dowRestricted) {
    if (spec.hours.length !== 1 || spec.daysOfMonth.length !== 1) return null
    return {
      every: 'monthly',
      day: spec.daysOfMonth[0] ?? 1,
      hour: spec.hours[0] ?? 0,
      minute,
    }
  }
  return null
}
