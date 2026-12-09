import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：考勤打卡。
 *
 * 门店、工地、护理站、小厂都要回答两件事：今天谁来了、这个月做了多少小时。
 * 看起来只是「记一个上下班时间」，真正难的地方在**一天一人只有一段**：
 *
 * 1. **重复上班卡不新增一段**：早上打过一次又打一次，多半是手滑或不确定自己有没有
 *     打上。这里返回 409 并带上第一次的时间，而不是默默记成两段——两段会让工时
 *     翻倍，而这个错误在月底算钱时才被发现。
 * 2. **没上班不能下班**：只有下班时间算不出工时。缺上班卡就直接拒绝，并说清先补
 *     哪一步，而不是存一条工时为空的行。
 * 3. **下班只写一次**：重复点「下班」返回第一次的时间，不覆盖成更晚的时刻——否则
 *     工时会被越改越长，账上看不出任何异常。
 * 4. **跨天夜班算在一段里**：22:00 上班、次日 06:00 下班，按「下班时刻早于上班
 *     时刻就是次日」折算成 8 小时，而不是负数或 0。记录挂在上班那一天，月底按
 *     那一天所属月份统计。
 *
 * 它和排班的分工：排班是「计划谁上什么班」，判据是时段撞车；考勤是「实际几点到
 * 几点走」，判据是同一天的一段记录。也不同于巡检打卡——巡检记「这件事做没做」，
 * 考勤记「这个人来了多久」。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 考勤打卡。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息；本文件实现 activate / request，
 * 帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一条考勤记录的一个版本，同 id 后写覆盖
 * 先写。一天一人只有一条：打下班卡是对同一行再写一版，而不是追加一行。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 30
const MAX_LIMIT = 100
// 名单是示例：每家店的人不一样，改设置就行，不用改代码。
const DEFAULT_STAFF = ['张三', '李四', '王五']
let STAFF = DEFAULT_STAFF.slice()
const DIRECTIONS = ['in', 'out']

let stateDir = '.'

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  await mkdir(stateDir, { recursive: true })
  STAFF = DEFAULT_STAFF.slice()
  const configured = text(params && params.config && params.config.staff, 600)
  if (configured) {
    const list = configured
      .split(/[,，、;；\n]+/)
      .map((item) => text(item, 20))
      .filter(Boolean)
    if (list.length) STAFF = [...new Set(list)].slice(0, 40)
  }
  return { ok: true, plugin: params && params.plugin ? params.plugin.id : null }
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function pad(n) {
  return String(n).padStart(2, '0')
}

function dayOf(date) {
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

function clockOf(date) {
  return pad(date.getHours()) + ':' + pad(date.getMinutes())
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

/** 日期必须是真实存在的一天：2026-02-30 不能被静默进位成 3 月 2 日。 */
function isValidDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parts = value.split('-').map(Number)
  const date = new Date(parts[0], parts[1] - 1, parts[2])
  return (
    date.getFullYear() === parts[0] && date.getMonth() === parts[1] - 1 && date.getDate() === parts[2]
  )
}

function validClock(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
}

function clockMinutes(clock) {
  const parts = String(clock || '').split(':').map(Number)
  if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return null
  return parts[0] * 60 + parts[1]
}

/**
 * 两个时刻之间的分钟数；结束不晚于开始时按「次日下班」折算。
 *
 * 22:00 上班、06:00 下班就是 480 分钟。按普通减法会得到 -960 或 0，
 * 月底统计出来的工时毫无意义。
 */
function spanMinutes(fromClock, toClock) {
  const from = clockMinutes(fromClock)
  const to = clockMinutes(toClock)
  if (from === null || to === null) return 0
  return to > from ? to - from : to - from + 1440
}

function workLabel(minutes) {
  const value = Math.max(0, Math.trunc(Number(minutes) || 0))
  const hours = Math.floor(value / 60)
  const rest = value % 60
  if (!hours) return rest + ' 分钟'
  return rest ? hours + ' 小时 ' + rest + ' 分' : hours + ' 小时'
}

async function readLog() {
  let raw = ''
  try {
    raw = await readFile(join(stateDir, FILE), 'utf8')
  } catch (error) {
    return []
  }
  const out = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch (error) {
      continue
    }
  }
  return out
}

function foldRows(log) {
  const map = new Map()
  for (const row of log) {
    if (!row || typeof row !== 'object' || !row.id) continue
    if (row.deleted) map.delete(row.id)
    else map.set(row.id, row)
  }
  return [...map.values()]
}

async function readRows() {
  return foldRows(await readLog())
}

async function writeRow(row) {
  await appendFile(join(stateDir, FILE), JSON.stringify(row) + '\n', 'utf8')
}

/** 在岗分钟数：上班时刻到现在，跨天自动加一天。 */
function pendingMinutes(inClock, nowClock) {
  return spanMinutes(inClock, nowClock)
}

async function home(params) {
  const body = (params && params.body) || {}
  const keyword = text(body.keyword, 40).toLowerCase()
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const now = new Date()
  const today = dayOf(now)
  const month = today.slice(0, 7)
  const nowClock = clockOf(now)
  const rows = await readRows()
  const matched = keyword
    ? rows.filter((row) =>
        [row.staff, row.day, row.inClock, row.outClock, row.note].join(' ').toLowerCase().includes(keyword),
      )
    : rows
  // 在岗的排最前（谁还没走是唯一要立刻处理的事），其余按日期倒序。
  const orderOf = (row) => {
    if (row.day === today && !row.outClock) return 0
    if (row.day === today) return 1
    return 2
  }
  const seen = matched.slice().sort((a, b) => {
    const left = orderOf(a)
    const right = orderOf(b)
    if (left !== right) return left - right
    if (left === 0) return String(a.inClock || '').localeCompare(String(b.inClock || ''))
    return (
      String(b.day || '').localeCompare(String(a.day || '')) ||
      String(b.inClock || '').localeCompare(String(a.inClock || ''))
    )
  })
  const page = seen.slice(offset, offset + limit)
  const todayRows = rows.filter((row) => row.day === today)
  const onDuty = todayRows.filter((row) => !row.outClock)
  const monthMinutes = rows
    .filter((row) => String(row.day || '').startsWith(month))
    .reduce((sum, row) => sum + Math.max(0, Math.trunc(Number(row.minutes) || 0)), 0)
  const lateOnes = onDuty.filter((row) => pendingMinutes(row.inClock, nowClock) >= 12 * 60)

  return {
    status: 200,
    body: {
      summary: [
        { label: '在岗', value: String(onDuty.length), tone: onDuty.length ? 'out' : 'in' },
        { label: '今日到岗', value: String(todayRows.length) },
        { label: '本月工时', value: (monthMinutes / 60).toFixed(1) + ' 小时' },
      ],
      items: page.map((row) => {
        const open = !row.outClock
        const minutes = open
          ? pendingMinutes(row.inClock, nowClock)
          : Math.trunc(Number(row.minutes) || 0)
        return {
          group:
            row.day !== today ? String(row.day || '更早') : open ? '在岗' : '今日已下班',
          tone: open ? 'out' : 'in',
          title: row.staff + (open ? ' · 在岗中' : ''),
          sub:
            '上班 ' +
            (row.inClock || '—') +
            (open ? ' · 已 ' + workLabel(minutes) : ' · 下班 ' + (row.outClock || '—')) +
            (open ? '' : ' · 工时 ' + workLabel(minutes)),
          fields: [
            { label: '员工', value: row.staff },
            { label: '考勤日', value: row.day },
            { label: '上班', value: row.inClock || '—' },
            { label: '下班', value: row.outClock || (open ? '未打卡' : '—') },
            { label: open ? '在岗时长' : '工时', value: workLabel(minutes) },
            { label: '备注', value: row.note || '—' },
          ],
          actions: [
            {
              action: 'undo',
              label: '删除',
              confirm: '删除这条考勤？工时统计会一起减掉，不能恢复。',
              values: { id: row.id },
            },
          ],
        }
      }),
      options: { staff: STAFF.map((name) => ({ value: name, label: name })) },
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的考勤' : '今天还没有人打卡',
        hint: keyword
          ? '换个员工名或日期试试，或清空搜索。'
          : '点「打卡」选员工和上班 / 下班，工时由插件按两次打卡时刻算出来。',
      },
      hint: lateOnes.length
        ? lateOnes.map((row) => row.staff).join('、') + ' 在岗已超过 12 小时，可能忘了打下班卡。'
        : onDuty.length
          ? '还没打下班卡：' +
            onDuty
              .map((row) => row.staff + '（' + workLabel(pendingMinutes(row.inClock, nowClock)) + '）')
              .join('、')
          : todayRows.length
            ? '今天的人都打完下班卡了。'
            : '',
    },
  }
}

async function punch(body) {
  const staff = text(body.staff, 20)
  if (!staff) return { status: 400, body: { error: '请选择打卡的员工' } }
  if (!STAFF.includes(staff)) {
    return { status: 400, body: { error: '员工名单里没有「' + staff + '」，请先在设置里加上' } }
  }
  const direction = text(body.direction, 4) || 'in'
  if (!DIRECTIONS.includes(direction)) {
    return { status: 400, body: { error: '打卡方向只有上班、下班' } }
  }
  const today = dayOf(new Date())
  const day = text(body.day, 10) || today
  if (!isValidDay(day)) return { status: 400, body: { error: '考勤日要写成 2026-12-03' } }
  // 未来的考勤没有任何解释空间：人还没上班。
  if (day > today) return { status: 400, body: { error: '不能给未来的日期打卡' } }
  let clock = text(body.time, 5)
  if (clock && !validClock(clock)) {
    return { status: 400, body: { error: '时间要写成 HH:mm，例如 09:30' } }
  }
  if (!clock) {
    if (day !== today) {
      return { status: 400, body: { error: '补录过去的日期要填打卡时间（HH:mm）' } }
    }
    clock = clockOf(new Date())
  }

  const rows = await readRows()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const twin = rows.find((row) => row.requestId === requestId)
    if (twin) return { status: 200, body: { row: twin, duplicated: true } }
  }
  // 一天一人只有一段：同一个人同一天再打上班卡不是新的一段，而是重复操作。
  const same = rows.find((row) => row.day === day && row.staff === staff)
  const at = new Date().toISOString()
  if (direction === 'in') {
    if (same && !same.outClock) {
      return {
        status: 409,
        body: { error: staff + ' 今天已经在 ' + same.inClock + ' 打过上班卡，还没打下班卡' },
      }
    }
    if (same) {
      return {
        status: 409,
        body: {
          error:
            staff +
            ' 在 ' +
            day +
            ' 这段已经打完了（' +
            same.inClock +
            ' 上班，' +
            same.outClock +
            ' 下班），一天只记一段',
        },
      }
    }
    const row = {
      id: newId(),
      staff: staff,
      day: day,
      inClock: clock,
      outClock: '',
      minutes: 0,
      note: text(body.note, 2000),
      requestId: requestId,
      createdAt: at,
      updatedAt: at,
    }
    await writeRow(row)
    return { status: 201, body: { row: row } }
  }

  // 下班：没有上班卡就没有工时，宁可拒绝也不要存一条空行。
  if (!same) {
    return {
      status: 409,
      body: { error: '请先给 ' + staff + ' 打上班卡；没有上班时间算不出工时' },
    }
  }
  // 已经下过班：返回第一次的时间，不把下班越改越晚。
  if (same.outClock) return { status: 200, body: { row: same, alreadyOut: true } }
  const minutes = spanMinutes(same.inClock, clock)
  const row = Object.assign({}, same, { outClock: clock, minutes: minutes, updatedAt: at })
  await writeRow(row)
  return { status: 200, body: { row: row, minutes: minutes, workLabel: workLabel(minutes) } }
}

async function undo(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少考勤标识' } }
  await writeRow({ id: id, deleted: true, at: new Date().toISOString() })
  return { status: 200, body: { removed: id } }
}

async function request(params) {
  const route = String((params && params.route && params.route.path) || '')
  const body = (params && params.body) || {}
  if (route === 'home') return home(params)
  if (route === 'punch') return punch(body)
  if (route === 'undo') return undo(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '考勤打卡',
  description: '上班下班各打一次，工时由两次时刻算出来；一天一人一段，跨天夜班也算得对',
  icon: '🕘',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 30 },
  actions: [
    {
      id: 'punch',
      label: '打卡',
      route: 'punch',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'staff', label: '员工', type: 'select', required: true, hint: '候选来自设置里的员工名单' },
        {
          key: 'direction',
          label: '方向',
          type: 'select',
          options: [
            { value: 'in', label: '上班' },
            { value: 'out', label: '下班' },
          ],
        },
        { key: 'day', label: '考勤日', type: 'date', default: 'today', hint: '补录过去的日期要自己填打卡时间' },
        { key: 'time', label: '打卡时间', type: 'time', hint: '留空就是现在；补录必须填' },
        { key: 'note', label: '备注', type: 'textarea', hint: '迟到、外出、加班原因' },
      ],
    },
    {
      id: 'undo',
      label: '删除',
      route: 'undo',
      method: 'POST',
      scope: 'row',
      confirm: '删除这条考勤？工时统计会一起减掉，不能恢复。',
      fields: [{ key: 'id', label: '考勤', type: 'hidden' }],
    },
  ],
}

export const attendanceTemplate: PluginTemplate = {
  id: 'app-attendance',
  kind: 'app',
  name: '应用：考勤打卡',
  summary: '上班下班各打一次卡并自动算工时：一天一人一段、没上班不能下班、下班只写一次、跨天夜班折算。',
  about:
    '适合门店、工地、护理站、小厂算工时：来人点「打卡」选员工和上班 / 下班，' +
    '时间留空就是现在，补录过去要自己填时刻。首页顶部是在岗人数、今日到岗和本月工时，' +
    '还在岗的人标红排最前并显示已经待了多久；超过 12 小时没打下班卡会单独提示。' +
    '同一天同一个人重复打上班卡会被拦下并带上第一次的时间（否则工时翻倍）；' +
    '没打上班卡不能先打下班卡；重复点下班返回第一次的时刻，不会把工时越改越长；' +
    '22:00 上班、次日 06:00 下班按 8 小时算，挂在上班那一天。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '考勤首页：关键词、offset、limit；在岗在前，其余按考勤日倒序',
    },
    {
      method: 'POST',
      path: 'punch',
      auth: 'required',
      permission: 'app:write',
      description: '上班 / 下班打卡；重复上班、缺上班卡的下班、未来日期都拒绝',
    },
    {
      method: 'POST',
      path: 'undo',
      auth: 'required',
      permission: 'app:write',
      description: '删除一条考勤（写墓碑行）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  // 员工名单不改代码就能换；留空用示例名单（张三、李四、王五）。
  settings: [
    {
      key: 'staff',
      label: '员工名单',
      type: 'text',
      placeholder: '张三,李四,王五',
      description:
        '逗号 / 顿号 / 换行分隔，最多 40 人，每人不超过 20 字；留空用示例名单。保存后打卡下拉与校验同时生效。',
    },
  ],
}

