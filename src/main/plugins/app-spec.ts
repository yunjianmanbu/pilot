// 应用描述（app.json）的解析。
//
// 一个插件可以用 `app.json` 声明「我在手机端长什么样」：首页取哪个路由、
// 有哪些操作、每个操作要填什么字段。页面定义因此留在电脑端的插件目录里，
// 手机端只负责按这份声明渲染原生组件——不加载远端 HTML，也不需要 WebView。
//
// 这里刻意做成「窄协议」：只认文本 / 多行 / 数字 / 金额 / 下拉 / 日期 / 时刻 /
// 开关 / 隐藏九种字段，不支持条件显示、嵌套表单和表达式。业务呈现全在插件的 home 路由里决定（汇总卡片、
// 列表行文案都由插件返回），所以加一个新应用不需要改手机端，也不需要给这里
// 加特性——真需要更复杂的界面时，说明该拆成两个应用而不是把这里做厚。
import type { Dirent } from 'node:fs'
import { copyFile, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { APPS_DIR } from './manifest'
import { pilotAppsRoot } from '../pilot-home'

export const APP_SPEC_FILE = 'app.json'
export const MAX_APP_SPEC_BYTES = 32 * 1024
export const MAX_APP_ACTIONS = 8
export const MAX_APP_FIELDS = 10
export const MAX_APP_OPTIONS = 40
/**
 * 「加载更多」一次最多取多少条。
 *
 * 上限写成 100 而不是放开：手机小程序的宿主是插件进程，一次拿 1000 条
 * 等于把分页又变回「全量下载」，而页面本来就滚不到那么多。
 */
export const MAX_APP_PAGE_SIZE = 100
/**
 * 自动刷新的下限：写 1 秒等于每个页面每秒都去戳插件，插件多半还在查库。
 * 小阈值在这里就直接收敛，不留给两端各写一份钳制逻辑——两边钳得不一样，
 * 同一份 app.json 在电脑和手机上就会是两个刷新节奏。
 */
export const MIN_REFRESH_SECONDS = 5
/** logo 用文字时最多几个字符（emoji 常占两个码元，按字符数算而不是字节数）。 */
export const MAX_APP_ICON_TEXT = 4
/** logo 用图片时单个文件的上限：手机端要把它塞进一次 apps.list 的响应里。 */
export const MAX_APP_ICON_BYTES = 64 * 1024

/** 与 manifest 的 ROUTE_PATH_PATTERN 保持一致：单段小写。 */
const ROUTE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/
/**
 * logo 写成文件名时按这个认：带图片扩展名的当成图片，其余当文字。
 * 故意只认单层文件名——`../x.png` 这种能跳出应用目录的写法直接不匹配。
 */
const ICON_FILE_PATTERN = /^[A-Za-z0-9._-]{1,64}\.(png|jpe?g|svg|webp)$/i
/** 能当 logo 的图片扩展名，与 ICON_FILE_PATTERN 同一份清单。 */
const ICON_EXTENSIONS = ['png', 'jpg', 'jpeg', 'svg', 'webp'] as const
const ICON_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  webp: 'image/webp'
} as const
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
/**
 * 日期上下界写 `today` 时按「填写当天」算。
 *
 * 随访、登记这类字段九成是「不许填未来」，让插件自己算今天既要不准又会
 * 跨时区出错——电脑端和手机端各按本地日历换算，协议里只写这个关键字。
 */
const BOUND_TODAY = 'today'
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
/**
 * 时间只收 24 小时制的 `HH:mm`。
 *
 * 为什么不收 `9:5` 或 `09:05:00`：同一个时刻只能有一种写法，插件才能直接按字符串
 * 比较与排序（`09:05` < `10:00` 的字典序就是时间序），不用两端各写一套解析。
 */
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/
/**
 * 日期时间只收 `YYYY-MM-DD HH:mm`：本地时间、空格分隔、不带时区。
 *
 * 为什么不收 ISO 的 `T` 与秒、也不收时区偏移：同一个「约在 14:30」在插件里只是一串
 * 可比较的字符，带上时区就得在每次展示前再换算一遍，换算错一次就是「约了 14:30
 * 显示成 22:30」。真要跨时区排期，插件该自己声明一个 timezone 字段，而不是让
 * 协议替它猜。空格分隔还有个实际好处：与 date 的 `YYYY-MM-DD`、time 的 `HH:mm`
 * 直接拼接同形，两端不用各写一套格式化和解析。
 */
const DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) ([01]\d|2[0-3]):([0-5]\d)$/
/**
 * 字段类型。date 收 `YYYY-MM-DD`，switch 收 true/false——两者都是「手机上有原生控件、
 * 而自由文本做不到」的最小集合；再往上（级联、条件显示）就该拆成两个应用了。
 */
const FIELD_TYPES = new Set([
  'text',
  'textarea',
  'number',
  'money',
  'select',
  'date',
  // time 与 date 成对出现：预约、排班、提醒时间这类场景，缺了它只能在备注里
  // 手写「下午三点」，插件拿不到可比较的时刻，也就排不了冲突。
  'time',
  // datetime 是 date + time 的合体（`YYYY-MM-DD HH:mm`）：预约、上门时间、
  // 截止时间这类「哪天的几点」是一个值，拆成两个字段用户就会只填一边。
  'datetime',
  'switch',
  // hidden 不是「给用户填的字段」，而是行内动作的载体：它的值只来自行级预填
  // （或 default），两端都不画控件。没有它，「改一条记录」就只能让用户在下拉里
  // 重新选一次自己刚点的那条记录，而超过候选上限的记录永远改不到。
  'hidden',
  // image 是唯一「值不由用户手打」的字段：页面把选中的图片压成 jpeg data URL
  // 交给插件，插件可以再交给宿主的 host.ai.vision 识别（报告单、票据、名片），
  // 也可以原样存下来。放成字段类型而不是另一套上传通道，是因为它的必填、
  // 提交时机、行级预填与其它字段完全一样，不同的只有那个控件。
  'image',
])

/**
 * text 字段的输入方式，只决定「弹什么键盘」，不改变提交的值。
 *
 * 为什么单独一个键而不是多加几种字段类型：电话、身份证、邮箱在协议里都是字符串，
 * 校验、落盘、展示完全一样，唯一不同的是手机上该出哪个键盘。把它们拆成字段类型
 * 会让插件为「号码要不要写正则」这种与键盘无关的问题多写一遍分支。
 */
const INPUT_MODES = new Set(['text', 'tel', 'email', 'idcard', 'digit'])

export type AppSpecInput = 'text' | 'tel' | 'email' | 'idcard' | 'digit'

export class AppSpecError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AppSpecError'
  }
}

/**
 * 应用的两种形态：
 * - `mini` 由 app.json 声明页面，手机端与内置浏览器都按同一份声明渲染原生表单；
 * - `web` 自带 HTML（`<dir>/web/<entry>`），在电脑浏览器或内置浏览器里打开。
 * 缺省 `mini`：这次改成显式类型之前装的应用都是声明式的，不能因为没写 type 就消失。
 */
export type AppSpecType = 'mini' | 'web'

const APP_TYPES = new Set<AppSpecType>(['mini', 'web'])
const WEB_ENTRY_PATTERN = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/

export interface AppSpecOption {
  value: string
  label: string
}

export interface AppSpecField {
  key: string
  label: string
  type:
    | 'text'
    | 'textarea'
    | 'number'
    | 'money'
    | 'select'
    | 'date'
    | 'time'
    | 'datetime'
    | 'switch'
    | 'hidden'
    | 'image'
  required: boolean
  hint: string
  /**
   * 输入方式：`tel` 电话、`email` 邮件、`idcard` 身份证、`digit` 纯数字（可带小数点）。
   * 只允许写在 text 字段上——number/money 的键盘由类型本身定，date/time 有自己的
   * 选择器，select/switch 没有文本框；写在别的类型上直接报错，因为「声明了却不生效」
   * 会让作者以为是键盘没适配，而不是自己写错了位置。不写等于 `text`（全键盘）。
   */
  input?: AppSpecInput
  /** 金额字段允许负数（调账用）。 */
  signed: boolean
  options: AppSpecOption[]
  /**
   * 下界／上界，只有 number、money、date、datetime 认：
   * - number：整数下界（如年龄 `0`）；money：按元（可带两位小数）；
   * - date：`YYYY-MM-DD`，或 `today`（禁止未来日期）；
   * - datetime：`YYYY-MM-DD HH:mm`，与 date 不同，这里不收 `today`——
   *   「今天零点之后」几乎不是作者想说的意思，写成完整时刻才不会误解。
   * 不写就没有限制。写在别的字段类型上直接报错——声明了却不生效，比拒绝更难查。
   */
  min?: number | string
  max?: number | string
  /**
   * 打开表单时的预填值，按字段类型收窄：
   * - number 整数、money 元（可两位小数）、text/textarea/select 字符串、switch 布尔；
   * - date 写 `YYYY-MM-DD` 或 `today`（预填当天），time 写 `HH:mm`（如 `09:30`），
   *   datetime 写 `YYYY-MM-DD HH:mm`（如 `2026-01-31 14:30`）。
   * - hidden 只能写字符串（通常是 `''`：它的值本该由行级预填给）。
   * 不写时沿用页面自己的拟合：date = 今天、time = 不预填、select = 首项、switch = 关。
   * 写了就必须与 min/max 不矛盾，否则安装时就报错——预填一个提交必被拒的值，
   * 比不预填更糟。
   */
  default?: string | number | boolean
}

export interface AppSpecAction {
  id: string
  label: string
  route: string
  method: string
  confirm: string
  /** 提交时自动带一个幂等键，网络重试不会重复记账。 */
  requestId: boolean
  /**
   * `row` = 只作列表行内动作，不出现在页面底部的动作按钮条。
   *
   * 为什么需要：靠行级预填补上的字段（如隐藏的记录 id）在底部按钮条上是空的，
   * 从那里打开只会得到一句「缺少记录标识」。把这种动作从按钮条移除，
   * 比让用户点开一次再失败要诚实。
   */
  scope: 'all' | 'row'
  fields: AppSpecField[]
}

export interface AppSpecHome {
  route: string
  method: string
  body: Record<string, unknown>
  /**
   * 这个 home 认 `keyword` 参数：客户端把搜索词发给插件过滤，而不是只在已经
   * 取回的那一页里过滤。写了 true 之后，插件必须自己在 home 里读 `keyword`，
   * 否则用户搜不到第二页以后的记录（这正是本字段存在的原因）。
   */
  search: boolean
  /**
   * 搜索框的占位文案。不写就用宿主默认的那句（记账语境：姓名、备注、金额），
   * 患者登记、库存这类应用自己换说法，比让用户对着不相干的词猜要清楚。
   */
  searchHint?: string
  /**
   * 首页一次取多少条。0 = 不声明，客户端用默认页大小。
   * 插件返回 `more: true` 时客户端才能「加载更多」；两端的页大小必须同值，
   * 见 pilot/scripts/check-app-parity.mjs。
   */
  pageSize: number
}

export interface AppSpec {
  id: string
  title: string
  description: string
  /** `mini` = 声明式页面；`web` = 自带 HTML。缺省 mini。 */
  type: AppSpecType
  /** 仅 web：入口 HTML，相对 `<dir>/web/`，默认 index.html。 */
  webEntry: string
  /**
   * 绑定的链接地址：手机端应用入口直接打开它，桌面端「打开」也优先走它。
   * 空串表示没绑定（网页应用仍按本地 `web/` 目录提供）。
   *
   * 这正是「不做小程序、直接做一个 H5」的落地方式：H5 部署在任意 http(s)
   * 地址上，把地址写进这里即可，不必把页面搬进应用目录。
   */
  url: string
  /**
   * logo：`"🩺"` 这样的短文字，或应用目录里的图片文件名（`icon.png`）。
   * 空串表示没设，界面按「名字首字 + 稳定配色」画一个。
   */
  icon: string
  /** icon 是图片文件时，`readAppSpec` 会把它读成 data URL 放在这里；文字 icon 恒为空串。 */
  iconData: string
  version: number
  home: AppSpecHome
  refreshSeconds: number
  actions: AppSpecAction[]
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppSpecError(`${what} must be an object`)
  }
  return value as Record<string, unknown>
}

function asString(value: unknown, what: string, max: number): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new AppSpecError(`${what} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length > max) throw new AppSpecError(`${what} is longer than ${max} characters`)
  return trimmed
}

/**
 * `YYYY-MM-DD` 是否是真实存在的一天。
 *
 * 与手机端 isDateString 同一判据：不用 `new Date(text)` 直接信，
 * 因为它会把 `2026-02-30` 静默进位成 3 月 2 日。
 */
function isCalendarDate(text: string): boolean {
  const match = DATE_PATTERN.exec(text)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1900 || year > 2999) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  )
}

/**
 * `HH:mm` 是否是合法时刻。
 *
 * 与手机端 isTimeString 同一判据：`24:00`、`9:5`、`23:60` 都不认——
 * 时间控件给不出这些值，出现了就说明是手写进 app.json 的笔误。
 */
function isClockTime(text: string): boolean {
  return TIME_PATTERN.test(text)
}

/** `YYYY-MM-DD HH:mm` 是否是合法时刻：日期部分要真日历存在（4 月 31 日不接受）。 */
function isDateTimeStamp(text: string): boolean {
  const match = DATETIME_PATTERN.exec(text)
  if (!match) return false
  return isCalendarDate(`${match[1]}-${match[2]}-${match[3]}`)
}

function asInt(value: unknown, what: string, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) throw new AppSpecError(`${what} must be a number`)
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

/**
 * logo 的校验与归一：图片文件名原样返回，文字去掉首尾空白并限长。
 * 写错时抛错而不是静默忽略——否则要等打开应用才发现 logo 没了，比安装时
 * 报错难查得多。
 */
/** 绑定链接的长度上限：够放一条带查询串的网关地址，又不至于塞进一整个页面。 */
export const MAX_APP_URL_CHARS = 500

/**
 * 解析 `url`：只收绝对的 http(s) 地址。
 *
 * 手机端会把它交给内置浏览器加载，`javascript:` / `file:` / `data:` 这类
 * scheme 一律拒掉——app.json 是可能从别处导入的文件，不能让它指向本机文件。
 */
export function parseAppUrl(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new AppSpecError('url must be a string')
  const text = value.trim()
  if (!text) return ''
  if (text.length > MAX_APP_URL_CHARS) {
    throw new AppSpecError(`url is longer than ${MAX_APP_URL_CHARS} characters`)
  }
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    throw new AppSpecError('url must be an absolute address such as "https://example.com/app"')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppSpecError('url must start with http:// or https://')
  }
  return text
}

export function parseIcon(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new AppSpecError('icon must be a string')
  const text = value.trim()
  if (!text) return ''
  if (ICON_FILE_PATTERN.test(text)) return text
  // 带目录分隔符又不是合法图片名：这是想指外层文件，不接。
  if (/[\\/]/.test(text)) {
    throw new AppSpecError('icon must be a bare file name such as "icon.png"')
  }
  if ([...text].length > MAX_APP_ICON_TEXT) {
    throw new AppSpecError(`icon must be text of at most ${MAX_APP_ICON_TEXT} characters, or an image file name`)
  }
  return text
}

/** 应用目录里的 logo 图片 → data URL。读不出或超限就当没设 logo，不让整个应用因此消失。 */
async function readIconData(file: string, name: string): Promise<string> {
  try {
    const info = await stat(file)
    if (!info.isFile() || info.size > MAX_APP_ICON_BYTES) return ''
    const bytes = await readFile(file)
    const ext = (name.split('.').pop() ?? '').toLowerCase()
    const mime = (ICON_MIME as Record<string, string>)[ext] ?? 'application/octet-stream'
    return `data:${mime};base64,${bytes.toString('base64')}`
  } catch {
    return ''
  }
}

function parseRoute(value: unknown, what: string): { route: string; method: string } {
  const record = asRecord(value, what)
  const route = asString(record.route, `${what}.route`, 64)
  if (!ROUTE_PATTERN.test(route)) {
    throw new AppSpecError(`${what}.route must be a single lowercase segment such as "home"`)
  }
  const rawMethod = asString(record.method, `${what}.method`, 8) || 'POST'
  const method = rawMethod.toUpperCase()
  if (method !== 'POST' && method !== 'GET') {
    throw new AppSpecError(`${what}.method must be POST or GET`)
  }
  return { route, method }
}

function parseOptions(value: unknown, what: string): AppSpecOption[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new AppSpecError(`${what} must be an array`)
  if (value.length > MAX_APP_OPTIONS) {
    throw new AppSpecError(`${what} has more than ${MAX_APP_OPTIONS} entries`)
  }
  return value.map((item, index) => {
    const record = asRecord(item, `${what}[${index}]`)
    const optionValue = asString(record.value, `${what}[${index}].value`, 64)
    if (!optionValue) throw new AppSpecError(`${what}[${index}].value is required`)
    return {
      value: optionValue,
      label: asString(record.label, `${what}[${index}].label`, 80) || optionValue,
    }
  })
}

function parseField(value: unknown, what: string): AppSpecField {
  const record = asRecord(value, what)
  const key = asString(record.key, `${what}.key`, 64)
  if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)) {
    throw new AppSpecError(`${what}.key must look like "cardId"`)
  }
  const rawType = asString(record.type, `${what}.type`, 16) || 'text'
  if (!FIELD_TYPES.has(rawType)) {
    throw new AppSpecError(`${what}.type must be one of ${[...FIELD_TYPES].join(', ')}`)
  }
  const field: AppSpecField = {
    key,
    label: asString(record.label, `${what}.label`, 60) || key,
    type: rawType as AppSpecField['type'],
    required: record.required === true,
    hint: asString(record.hint, `${what}.hint`, 200),
    signed: record.signed === true,
    options: parseOptions(record.options, `${what}.options`),
  }
  const rawInput =
    record.input === undefined || record.input === null || record.input === ''
      ? 'text'
      : asString(record.input, `${what}.input`, 16)
  if (!INPUT_MODES.has(rawInput)) {
    throw new AppSpecError(`${what}.input must be one of ${[...INPUT_MODES].join(', ')}`)
  }
  if (rawInput !== 'text') {
    if (rawType !== 'text') {
      throw new AppSpecError(`${what}.input is only supported on text fields`)
    }
    field.input = rawInput as AppSpecInput
  }
  const min = parseBound(record.min, `${what}.min`, rawType)
  const max = parseBound(record.max, `${what}.max`, rawType)
  if (min !== undefined) field.min = min
  if (max !== undefined) field.max = max
  if (rawType === 'hidden') {
    // hidden 没有控件，候选与正负号都无处生效：写了就是作者的笔误，
    // 装得上但行为不符，比装不上更难查。
    if (field.options.length) {
      throw new AppSpecError(`${what}.options is not supported on hidden fields`)
    }
    if (field.signed) {
      throw new AppSpecError(`${what}.signed is not supported on hidden fields`)
    }
  }
  if (min !== undefined && max !== undefined) {
    // 'today' 要到运行时才知道是哪天，这里只比较两边都写死的情况。
    if (typeof min === 'number' && typeof max === 'number') {
      if (min > max) throw new AppSpecError(`${what}.max must not be smaller than ${what}.min`)
    } else if (typeof min === 'string' && typeof max === 'string') {
      const fixedBoth = min !== BOUND_TODAY && max !== BOUND_TODAY
      if (fixedBoth && min > max) {
        throw new AppSpecError(`${what}.max must not be earlier than ${what}.min`)
      }
    }
  }
  const fallback = parseDefault(record.default, `${what}.default`, field, min, max)
  if (fallback !== undefined) field.default = fallback
  return field
}

/**
 * 预填值的解析：只接受与该字段类型同形、且不违反上下界/候选的值。
 *
 * 为什么安装时就拒绝而不是运行时纠正：上游写错的默认值会变成「用户以为填了 X，
 * 提交上去是 Y」。一个装不上的 app.json 至少当场可现。
 */
function parseDefault(
  value: unknown,
  what: string,
  field: AppSpecField,
  min: number | string | undefined,
  max: number | string | undefined
): string | number | boolean | undefined {
  if (value === undefined || value === null) return undefined
  const type = field.type
  if (type === 'switch') {
    if (typeof value !== 'boolean') throw new AppSpecError(`${what} must be true or false`)
    return value
  }
  if (type === 'number' || type === 'money') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new AppSpecError(`${what} must be a number`)
    }
    if (type === 'number' && !Number.isInteger(value)) {
      throw new AppSpecError(`${what} must be an integer for a number field`)
    }
    const normalized = type === 'money' ? Math.round(value * 100) / 100 : value
    if (typeof min === 'number' && normalized < min) throw new AppSpecError(`${what} is below min`)
    if (typeof max === 'number' && normalized > max) throw new AppSpecError(`${what} is above max`)
    return normalized
  }
  if (type === 'date') {
    if (typeof value !== 'string') throw new AppSpecError(`${what} must be a date string`)
    const day = value.trim()
    if (day !== BOUND_TODAY && !isCalendarDate(day)) {
      throw new AppSpecError(`${what} must be a date like "2026-01-31" or "today"`)
    }
    // 边界写死 'today' 时无法比较，交给运行时收敛。
    if (day !== BOUND_TODAY) {
      if (typeof min === 'string' && min !== BOUND_TODAY && day < min) {
        throw new AppSpecError(`${what} is earlier than min`)
      }
      if (typeof max === 'string' && max !== BOUND_TODAY && day > max) {
        throw new AppSpecError(`${what} is later than max`)
      }
    }
    return day
  }
  if (type === 'datetime') {
    if (typeof value !== 'string') throw new AppSpecError(`${what} must be a date-time string`)
    const stamp = value.trim()
    // 空串等于没写：与 time 同理，不替用户猜这一笔发生在哪一刻。
    if (!stamp) return undefined
    if (!isDateTimeStamp(stamp)) {
      throw new AppSpecError(`${what} must be a date-time like "2026-01-31 14:30"`)
    }
    // 两串格式一致时字典序就是时间序，不用解析成 Date（也就不踩时区）。
    if (typeof min === 'string' && stamp < min) throw new AppSpecError(`${what} is earlier than min`)
    if (typeof max === 'string' && stamp > max) throw new AppSpecError(`${what} is later than max`)
    return stamp
  }
  if (type === 'time') {
    if (typeof value !== 'string') throw new AppSpecError(`${what} must be a time string`)
    const clock = value.trim()
    // 空串等于没写：默认不预填时间，让用户自己选这一笔发生的时刻。
    if (!clock) return undefined
    if (!isClockTime(clock)) throw new AppSpecError(`${what} must be a time like "09:30"`)
    return clock
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new AppSpecError(`${what} must be a string`)
  }
  const text = String(value).trim()
  if (!text) {
    // 空串在 select 上是「刻意不预选首项」（如性别不该被猜），在其它字段上等于没写。
    return type === 'select' ? '' : undefined
  }
  if (text.length > 200) throw new AppSpecError(`${what} is longer than 200 characters`)
  if (type === 'select' && field.options.length && !field.options.some((item) => item.value === text)) {
    // 候选写死时能校；运行时才给的候选（如卡的列表）只能交给页面去兜。
    throw new AppSpecError(`${what} must match one of options`)
  }
  return text
}

/**
 * 上下界的解析。
 *
 * 只在声明了该键时才校验类型：`min: null` 与没写等价，插件模板里常这样留空。
 */
function parseBound(value: unknown, what: string, type: string): number | string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (type === 'datetime') {
    const stamp = asString(value, what, 16)
    if (!isDateTimeStamp(stamp)) {
      throw new AppSpecError(`${what} must be a date-time like "2026-01-31 14:30"`)
    }
    return stamp
  }
  if (type === 'date') {
    const text = asString(value, what, 16)
    if (text === BOUND_TODAY) return text
    if (!isCalendarDate(text)) {
      throw new AppSpecError(`${what} must be a date like "2026-01-31" or "today"`)
    }
    return text
  }
  if (type === 'number' || type === 'money') {
    const number = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(number)) throw new AppSpecError(`${what} must be a number`)
    if (type === 'number') {
      if (!Number.isInteger(number)) {
        throw new AppSpecError(`${what} must be an integer for a number field`)
      }
      return number
    }
    // 金额按元写，最多两位小数：多写的位是插件笔误，归一而不是拒绝。
    return Math.round(number * 100) / 100
  }
  throw new AppSpecError(`${what} is only supported on number, money, date and datetime fields`)
}

function parseAction(value: unknown, index: number): AppSpecAction {
  const what = `actions[${index}]`
  const record = asRecord(value, what)
  const id = asString(record.id, `${what}.id`, 32)
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(id)) {
    throw new AppSpecError(`${what}.id must look like "consume"`)
  }
  const { route, method } = parseRoute(record, what)
  const rawFields = record.fields === undefined ? [] : record.fields
  if (!Array.isArray(rawFields)) throw new AppSpecError(`${what}.fields must be an array`)
  if (rawFields.length > MAX_APP_FIELDS) {
    throw new AppSpecError(`${what}.fields has more than ${MAX_APP_FIELDS} entries`)
  }
  const fields = rawFields.map((field, fieldIndex) => parseField(field, `${what}.fields[${fieldIndex}]`))
  const seen = new Set<string>()
  for (const field of fields) {
    if (seen.has(field.key)) throw new AppSpecError(`${what}.fields has duplicate key "${field.key}"`)
    seen.add(field.key)
  }
  const rawScope = asString(record.scope, `${what}.scope`, 8)
  if (rawScope && rawScope !== 'all' && rawScope !== 'row') {
    throw new AppSpecError(`${what}.scope must be "all" or "row"`)
  }
  const scope: AppSpecAction['scope'] = rawScope === 'row' ? 'row' : 'all'
  // 行内动作只能靠行级预填拿到记录标识，而预填只会落在声明过的字段上：
  // 没有 hidden 字段的 row 动作点下去必然「缺少标识」，不如安装时就拒。
  if (scope === 'row' && !fields.some((field) => field.type === 'hidden')) {
    throw new AppSpecError(`${what} with scope "row" needs at least one hidden field`)
  }
  return {
    id,
    label: asString(record.label, `${what}.label`, 40) || id,
    route,
    method,
    confirm: asString(record.confirm, `${what}.confirm`, 200),
    requestId: record.requestId === true,
    scope,
    fields,
  }
}

/**
 * 解析一份 app.json。`expectedId` 给了就要求两边一致：插件目录名、plugin.json
 * 的 id、app.json 的 id 三者不同时，说明有人改错了文件，直接拒绝比渲染出
 * 一个对不上插件的页面安全。
 */
export function parseAppSpec(raw: unknown, expectedId?: string): AppSpec {
  const record = asRecord(raw, 'app.json')
  const id = asString(record.id, 'id', 64)
  if (!ID_PATTERN.test(id)) throw new AppSpecError('id must be a lowercase slug')
  if (expectedId && id !== expectedId) {
    throw new AppSpecError(`id "${id}" does not match plugin "${expectedId}"`)
  }
  const title = asString(record.title, 'title', 40)
  if (!title) throw new AppSpecError('title is required')
  const rawType = asString(record.type, 'type', 8) || 'mini'
  if (!APP_TYPES.has(rawType as AppSpecType)) {
    throw new AppSpecError('type must be "mini" or "web"')
  }
  const icon = parseIcon(record.icon)
  const webRecord = record.web === undefined || record.web === null ? {} : asRecord(record.web, 'web')
  const webEntry = asString(webRecord.entry, 'web.entry', 120) || 'index.html'
  if (!WEB_ENTRY_PATTERN.test(webEntry) || webEntry.split('/').includes('..')) {
    throw new AppSpecError('web.entry must be a relative path such as "index.html"')
  }
  // 绑定了链接就是「网页应用」：手机端与桌面端都直接打开那个地址，
  // 页面不再由 app.json 描述。这样一份声明只表达一种形态，不需要两处判断。
  const url = parseAppUrl(record.url)
  const type: AppSpecType = url ? 'web' : (rawType as AppSpecType)
  // 只有链接的应用没有 home 路由，留一份空壳给读它的代码（它们按 type 分流）。
  const home =
    url && (record.home === undefined || record.home === null)
      ? { route: 'home', method: 'POST' }
      : parseRoute(record.home, 'home')
  const homeRecord = record.home === undefined || record.home === null ? {} : asRecord(record.home, 'home')
  // 非布尔一律报错，而不是当 false：写 "yes" 的那只手以为搜索开了，
  // 而界面会一直只在第一页里过滤，这种静默降级最难查。
  if (homeRecord.search !== undefined && typeof homeRecord.search !== 'boolean') {
    throw new AppSpecError('home.search must be true or false')
  }
  const homePageSize = asInt(homeRecord.pageSize, 'home.pageSize', 0, MAX_APP_PAGE_SIZE, 0)
  const rawBody = homeRecord.body
  const body =
    rawBody === undefined || rawBody === null ? {} : (asRecord(rawBody, 'home.body') as Record<string, unknown>)
  const rawActions = record.actions === undefined ? [] : record.actions
  if (!Array.isArray(rawActions)) throw new AppSpecError('actions must be an array')
  if (rawActions.length > MAX_APP_ACTIONS) {
    throw new AppSpecError(`actions has more than ${MAX_APP_ACTIONS} entries`)
  }
  const actions = rawActions.map((action, index) => parseAction(action, index))
  const seen = new Set<string>()
  for (const action of actions) {
    if (seen.has(action.id)) throw new AppSpecError(`duplicate action "${action.id}"`)
    seen.add(action.id)
  }
  return {
    id,
    title,
    description: asString(record.description, 'description', 200),
    type,
    webEntry,
    url,
    icon: icon,
    iconData: '',
    version: asInt(record.version, 'version', 1, 1_000_000, 1),
    home: {
      ...home,
      body,
      search: homeRecord.search === true,
      pageSize: homePageSize,
      ...(asString(homeRecord.searchHint, 'home.searchHint', 40)
        ? { searchHint: asString(homeRecord.searchHint, 'home.searchHint', 40) }
        : {}),
    },
    refreshSeconds: snapRefreshSeconds(asInt(record.refreshSeconds, 'refreshSeconds', 0, 3600, 0)),
    actions,
  }
}

/**
 * `refreshSeconds: 0` 表示不自动刷新；写了 1~4 秒按 5 秒执行，见 MIN_REFRESH_SECONDS。
 * 注意只能放宽到「更慢」，不能把 0 变成 5：0 是「这个页面我自己点刷新」。
 */
function snapRefreshSeconds(value: number): number {
  if (value <= 0) return 0
  return Math.max(MIN_REFRESH_SECONDS, value)
}

/**
 * 只改 app.json 里的 `icon`，其余键与它们的顺序原样保留：设个 logo 不该顺手
 * 重排别人的声明文件，否则一次改图标会变成整页 diff。
 * 传空串表示删掉这个键，界面回到「名字首字 + 稳定配色」的兜底。
 */
export async function writeAppIcon(dir: string, icon: string): Promise<void> {
  const file = join(dir, APP_SPEC_FILE)
  // 先用读侧同一套规则校验：写进去的值必须能被 readAppSpec 原样读回来。
  const next = parseIcon(icon)
  const info = await stat(file).catch(() => null)
  if (!info || !info.isFile()) throw new AppSpecError('这个应用没有 app.json，不能设置 logo')
  if (info.size > MAX_APP_SPEC_BYTES) throw new AppSpecError('app.json 超过大小上限')
  const raw = await readFile(file, 'utf8')
  try {
    JSON.parse(raw)
  } catch {
    throw new AppSpecError('app.json 不是合法 JSON，先修好它再设置 logo')
  }
  const patched = patchIconKey(raw, next)
  // 写完前再读一次：手写的文本编辑不能把别的内容弄坏，否则宁可不写。
  const check = parseAppSpec(JSON.parse(patched))
  if (check.icon !== next) throw new AppSpecError('logo 写入失败，app.json 没有改动')
  await writeFile(file, patched, 'utf8')
}

/**
 * 只改 app.json 里的 `url`，其余键与它们的顺序原样保留（同 writeAppIcon）。
 *
 * 传空串表示解除绑定，应用回到「网页应用按本地 web/ 目录打开」；
 * 传地址则表示这个应用以后就是一个链接入口——手机端与桌面端都直接打开它。
 */
export async function writeAppUrl(dir: string, url: string): Promise<void> {
  const file = join(dir, APP_SPEC_FILE)
  // 同一条校验先跑在写入值上：写进去的地址必须能被 readAppSpec 原样读回来。
  const next = parseAppUrl(url)
  const info = await stat(file).catch(() => null)
  if (!info || !info.isFile()) throw new AppSpecError('这个应用没有 app.json，不能绑定链接')
  if (info.size > MAX_APP_SPEC_BYTES) throw new AppSpecError('app.json 超过大小上限')
  const raw = await readFile(file, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new AppSpecError('app.json 不是合法 JSON，先修好它再绑定链接')
  }
  // 写之前先确认这份声明读得动：一个已经坏了的 app.json 不该因为改链接而「看起来好了」。
  parseAppSpec(parsed)
  const patched = patchStringKey(raw, 'url', next)
  const check = parseAppSpec(JSON.parse(patched))
  if (check.url !== next) throw new AppSpecError('链接写入失败，app.json 没有改动')
  await writeFile(file, patched, 'utf8')
}

/**
 * 在 app.json 的文本上只动 `icon` 这一行：有就换值，没有就插在 `title` 后面，
 * 传值就不写。这样 diff 只有一行，不必为了一个 emoji 把整个文件重新格式化。
 */
function patchIconKey(raw: string, next: string): string {
  return patchStringKey(raw, 'icon', next)
}

/**
 * 在 app.json 的文本上只动一个顶层字符串键：有就换值，没有就插在 `title`
 * 后面，传空串就删键。`icon` 与 `url` 都用它，diff 永远只有一行。
 */
function patchStringKey(raw: string, key: string, next: string): string {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const trimmedTail = raw.replace(/\s+$/, '')
  const lines = trimmedTail.split(/\r?\n/)
  const keyLine = new RegExp(`^(\\s*)"${key}"\\s*:`)
  const index = lines.findIndex((line) => keyLine.test(line))
  if (index >= 0) {
    if (next) {
      // 保留原行的尾逗号：icon 是第一/最后一个键时本来就没有。
      lines[index] = (lines[index] ?? '').replace(
        new RegExp(`^(\\s*)"${key}"\\s*:\\s*(?:"(?:[^"\\\\]|\\\\.)*"|null)`),
        `$1"${key}": ${JSON.stringify(next)}`,
      )
      return `${lines.join(eol)}${eol}`
    }
    // 删键：整行拿掉；只有它原本是最后一个键（下行就是闭合括号）时，
    // 才要去掉上一行末尾的逗号，否则留下的那个逗号就非法了。
    const tail = lines[index + 1]
    lines.splice(index, 1)
    if (tail === undefined || /^\s*[}\]]/.test(tail)) {
      for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
        const line = lines[cursor] ?? ''
        if (!line.trim()) continue
        lines[cursor] = line.replace(/,(\s*)$/, '$1')
        break
      }
    }
    return `${lines.join(eol)}${eol}`
  }
  if (!next) return `${trimmedTail}${eol}`
  // 没有这个键：插在 title 行后面；连 title 都没有（非法的 app.json）就接在 `{` 后。
  const titleAt = lines.findIndex((line) => /^\s*"title"\s*:/.test(line))
  const indent = titleAt >= 0 ? ((lines[titleAt] ?? '').match(/^\s*/)?.[0] ?? '  ') : '  '
  // 插入点前面那一行必须有逗号；title 若是最后一个键就没有，先补上。
  const titleLine = titleAt >= 0 ? lines[titleAt] : ''
  if (titleLine && !/,\s*$/.test(titleLine)) lines[titleAt] = `${titleLine},`
  const at = titleAt >= 0 ? titleAt + 1 : lines.findIndex((line) => /^\s*\{/.test(line)) + 1
  lines.splice(at, 0, `${indent}"${key}": ${JSON.stringify(next)},`)
  return `${lines.join(eol)}${eol}`
}

/**
 * 把用户选的图片复制进应用目录当 logo：文件名统一成 `icon.<ext>`，并删掉上一张
 * 换了扩展名的旧图，免得目录里越堆越多后备图。返回写进 app.json 的文件名。
 */
export async function importAppIconImage(dir: string, source: string): Promise<string> {
  const file = String(source ?? '').trim()
  if (!file) throw new AppSpecError('没有选择图片')
  const info = await stat(file).catch(() => null)
  if (!info || !info.isFile()) throw new AppSpecError('选择的图片读不到')
  if (info.size === 0) throw new AppSpecError('选择的图片是空文件')
  if (info.size > MAX_APP_ICON_BYTES) {
    throw new AppSpecError(`logo 图片不能超过 ${Math.round(MAX_APP_ICON_BYTES / 1024)} KB`)
  }
  const ext = (file.split('.').pop() ?? '').toLowerCase()
  if (!(ICON_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new AppSpecError('logo 只支持 png / jpg / jpeg / svg / webp 图片')
  }
  const target = `icon.${ext}`
  for (const entry of await readdir(dir).catch(() => [] as string[])) {
    if (entry === target) continue
    if (!ICON_FILE_PATTERN.test(entry) || !entry.startsWith('icon.')) continue
    await rm(join(dir, entry), { force: true })
  }
  await copyFile(file, join(dir, target))
  await writeAppIcon(dir, target)
  return target
}

/** 读 `<dir>/app.json`。没有这个文件就返回 null（普通插件，不进应用列表）。 */
export async function readAppSpec(dir: string, expectedId: string): Promise<AppSpec | null> {
  const file = join(dir, APP_SPEC_FILE)
  try {
    const info = await stat(file)
    if (!info.isFile() || info.size > MAX_APP_SPEC_BYTES) return null
  } catch {
    return null
  }
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return null
  }
  let parsed: unknown = null
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new AppSpecError(`${expectedId}/${APP_SPEC_FILE} is not valid JSON`)
  }
  const spec = parseAppSpec(parsed, expectedId)
  // logo 写成图片文件名时才真的去读；读不出来就留空，界面会退回文字方块。
  if (ICON_FILE_PATTERN.test(spec.icon)) {
    spec.iconData = await readIconData(join(dir, spec.icon), spec.icon)
  }
  return spec
}

/** 应用安装根：`~/.pilot/apps`；主目录缺失时退回工作区里的旧位置。 */
function appsDirFor(root: string): string {
  return pilotAppsRoot() || (root ? join(root, APPS_DIR) : '')
}

/** 已安装的那批应用目录（`~/.pilot/apps/<id>`）。
 *
 * 应用的根现在与工作区无关；`root` 只在拿不到用户主目录时作为旧位置的兼容回退。
 * 只扫应用目录：`.pilot/plugins` 里的东西是客户端扩展，即使目录里有
 * `app.json` 也不算应用，否则「装上插件就多一个应用」又把两者混了回去。
 */
export async function listAppDirs(root: string): Promise<string[]> {
  const base = appsDirFor(root)
  if (!base) return []
  let entries: Dirent[] = []
  try {
    entries = await readdir(base, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    // `.state` 是运行期目录，不是插件。
    if (entry.name.startsWith('.')) continue
    out.push(join(base, entry.name))
  }
  return out.sort()
}
