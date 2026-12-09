import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：排班值班。
 *
 * 它和预约模板最容易被混为一谈，但管的是两件事：预约是**客户**占住一段钟点，
 * 排班是**员工**被指派到某个班次。差别落在三条规则上，也都是这套模板存在的理由：
 *
 * 1. **冲突的判据是「同一个人 + 同一天 + 班次重叠」**，不是「同一时段只能有一条」：
 *    同一天三个人都上早班是对的，一个人同时上早班和中班才是排错了。所以冲突检测
 *    必须带上 person 这个维度——只看时段会把正确的排班拦下来。
 * 2. **班次的起止时间由设置给，不写死在代码里**：一家店三班倒、一家只上一班，
 *    差别只在设置里的一行字。跨天夜班（22:00-06:00）不支持，要求拆成两段：
 *    否则「区间重叠」这套判据会把跨天班当成空区间，永远判不出冲突。
 * 3. **出勤是排班的下一站，不是另一张表**：没到日期只给「删除」，到了当天才出现
 *    「改出勤」，避免把还没发生的事提前标成缺勤。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 排班值班。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一条排班的一个版本，同 id 后写覆盖先写。
 * 删除写墓碑行：谁被排过、哪一班，事后要查得到。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 20
const MAX_LIMIT = 100
const MAX_SHIFTS = 8
const STATUSES = ['present', 'absent', 'leave']
// 默认三班倒。解析失败的那一项会被跳过，而不是让整个设置变空。
const DEFAULT_SHIFTS = '早班 08:00-16:00,中班 12:00-20:00,晚班 16:00-23:00'
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/
let SHIFTS = parseShifts(DEFAULT_SHIFTS)

let stateDir = '.'

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  await mkdir(stateDir, { recursive: true })
  // 先回默认再按配置覆盖：清空设置后下一次激活要回到默认三班。
  SHIFTS = parseShifts(DEFAULT_SHIFTS)
  const configured = text(params && params.config && params.config.shifts, 400)
  if (configured) {
    const list = parseShifts(configured)
    // 全写错时不能把班次表清空——那会让首页下拉和已有记录都失去对照。
    if (list.length) SHIFTS = list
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

function addDays(day, days) {
  const parts = String(day).split('-')
  const base = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]))
  base.setDate(base.getDate() + days)
  return dayOf(base)
}

function isValidDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parts = value.split('-').map((item) => Number(item))
  return dayOf(new Date(parts[0], parts[1] - 1, parts[2])) === value
}

function toMinutes(clock) {
  const match = CLOCK.exec(String(clock || ''))
  if (!match) return -1
  return Number(match[1]) * 60 + Number(match[2])
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

/** 一行设置 → 班次表。写法是「名称 08:00-16:00」，分隔符跟用户手写习惯一致。 */
function parseShifts(raw) {
  const out = []
  for (const part of String(raw || '').split(/[,，、;；\n]+/)) {
    const item = part.trim()
    if (!item) continue
    const match = /^(.{1,10}?)\s+(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})$/.exec(item)
    if (!match) continue
    const name = match[1].trim()
    const start = match[2]
    const end = match[3]
    const from = toMinutes(start)
    const to = toMinutes(end)
    if (from < 0 || to < 0) continue
    // 结束不晚于开始的一律跳过：跨天夜班请拆成两段，否则区间判据会把它当成空区间。
    if (to <= from) continue
    if (out.some((shift) => shift.name === name)) continue
    out.push({ name: name, start: start, end: end })
    if (out.length >= MAX_SHIFTS) break
  }
  return out
}

function shiftOf(name) {
  for (const shift of SHIFTS) {
    if (shift.name === name) return shift
  }
  return null
}

function spanOf(name) {
  const shift = shiftOf(name)
  return shift ? shift.start + '-' + shift.end : '—'
}

function startOf(name) {
  const shift = shiftOf(name)
  return shift ? toMinutes(shift.start) : 9999
}

function overlaps(a, b) {
  const aFrom = toMinutes(a.start)
  const aTo = toMinutes(a.end)
  const bFrom = toMinutes(b.start)
  const bTo = toMinutes(b.end)
  if (aFrom < 0 || aTo < 0 || bFrom < 0 || bTo < 0) return false
  return aFrom < bTo && bFrom < aTo
}

function statusLabel(value) {
  if (value === 'present') return '已到岗'
  if (value === 'absent') return '缺勤'
  if (value === 'leave') return '请假'
  return '未确认'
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

async function readRows() {
  const map = new Map()
  for (const row of await readLog()) {
    if (!row || typeof row !== 'object' || !row.id) continue
    if (row.deleted) map.delete(row.id)
    else map.set(row.id, row)
  }
  return [...map.values()]
}

async function writeRow(row) {
  await appendFile(join(stateDir, FILE), JSON.stringify(row) + '\n', 'utf8')
}

async function home(params) {
  const body = (params && params.body) || {}
  const keyword = text(body.keyword, 40).toLowerCase()
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const today = dayOf(new Date())
  const tomorrow = addDays(today, 1)
  const rows = await readRows()
  const matched = keyword
    ? rows.filter((row) => [row.person, row.note, row.shift].join(' ').toLowerCase().includes(keyword))
    : rows
  // 今天及以后按日期升序（接下来要上的班在前），历史按日期倒序跟在后面。
  const live = matched
    .filter((row) => String(row.day) >= today)
    .sort(
      (a, b) =>
        String(a.day).localeCompare(String(b.day)) || startOf(a.shift) - startOf(b.shift),
    )
  const past = matched
    .filter((row) => String(row.day) < today)
    .sort((a, b) => String(b.day).localeCompare(String(a.day)) || startOf(b.shift) - startOf(a.shift))
  const seen = live.concat(past)
  const page = seen.slice(offset, offset + limit)
  const todayRows = rows.filter((row) => row.day === today)
  const unconfirmed = todayRows.filter((row) => !row.status)
  const nextRow = live[0] || null
  return {
    status: 200,
    body: {
      summary: [
        { label: '今日排班', value: String(todayRows.length) },
        {
          label: '未确认',
          value: String(unconfirmed.length),
          tone: unconfirmed.length ? 'out' : 'in',
        },
        {
          label: '已到岗',
          value: String(todayRows.filter((row) => row.status === 'present').length),
        },
      ],
      items: page.map((row) => {
        const acts = []
        // 只给今天的班出「改出勤」：把明天的人标成缺勤是纯粹的误操作。
        if (row.day === today) {
          acts.push({ action: 'mark', label: '改出勤', values: { id: row.id, state: 'present' } })
        }
        acts.push({
          action: 'remove',
          label: '删除',
          confirm: '删除这条排班？删除后不能恢复。',
          values: { id: row.id },
        })
        return {
          group: row.day === today ? '今天' : row.day === tomorrow ? '明天' : String(row.day),
          tone: row.status === 'absent' ? 'out' : row.status === 'present' ? 'in' : '',
          title: row.shift + ' ' + row.person,
          sub: [spanOf(row.shift), statusLabel(row.status), row.phone]
            .filter(Boolean)
            .join(' · '),
          fields: [
            { label: '日期', value: String(row.day) },
            { label: '班次', value: row.shift },
            { label: '时段', value: spanOf(row.shift) },
            { label: '值班人', value: row.person },
            { label: '联系方式', value: row.phone || '—' },
            { label: '出勤', value: statusLabel(row.status) },
            { label: '备注', value: row.note || '—' },
            { label: '登记时间', value: String(row.at).slice(0, 16).replace('T', ' ') },
          ],
          actions: acts,
        }
      }),
      options: {
        shift: SHIFTS.map((shift) => ({
          value: shift.name,
          label: shift.name + ' ' + shift.start + '-' + shift.end,
        })),
      },
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的排班' : '还没有排班',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点下面的「排班」给谁排一班；同一天同一个人排两个重叠的班会直接被拦下。',
      },
      hint: nextRow
        ? '接下来：' +
          String(nextRow.day) +
          ' ' +
          nextRow.shift +
          ' ' +
          nextRow.person
        : '',
    },
  }
}

async function assign(body) {
  const rows = await readRows()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = rows.find((row) => row.requestId === requestId)
    if (seen) return { status: 200, body: { row: seen, duplicated: true } }
  }
  const today = dayOf(new Date())
  const day = text(body.day, 10) || today
  if (!isValidDay(day)) return { status: 400, body: { error: '日期格式应是 YYYY-MM-DD' } }
  // 过去的日期不给补排：排班是给人看的「接下来谁上」，补历史只会让首页第一屏变旧。
  if (day < today) return { status: 400, body: { error: '不能给过去的日期排班' } }
  const name = text(body.shift, 20)
  const shift = shiftOf(name)
  if (!shift) {
    return {
      status: 400,
      body: { error: '班次只能是 ' + SHIFTS.map((item) => item.name).join(' / ') },
    }
  }
  const person = text(body.person, 20)
  if (!person) return { status: 400, body: { error: '请填写值班人' } }
  // 冲突只在「同一天 + 同一个人 + 班次区间重叠」时成立：同一天多人上同一班是正常的。
  const clash = rows.find(
    (row) =>
      row.day === day &&
      String(row.person) === person &&
      shiftOf(row.shift) &&
      overlaps(shift, shiftOf(row.shift)),
  )
  if (clash) {
    return {
      status: 409,
      body: {
        error:
          person +
          ' 在 ' +
          day +
          ' 已经有' +
          clash.shift +
          '（' +
          spanOf(clash.shift) +
          '），与' +
          shift.name +
          '（' +
          shift.start +
          '-' +
          shift.end +
          '）重叠',
      },
    }
  }
  const at = new Date().toISOString()
  const row = {
    id: newId(),
    day: day,
    shift: shift.name,
    person: person,
    phone: text(body.phone, 20),
    note: text(body.note, 500),
    status: '',
    requestId: requestId,
    at: at,
    updatedAt: at,
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
}

async function mark(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少排班标识' } }
  const state = text(body.state, 12)
  if (!STATUSES.includes(state)) {
    return { status: 400, body: { error: '出勤状态只能是 present / absent / leave' } }
  }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  if (!found) return { status: 404, body: { error: '这条排班不在了，刷新后再试' } }
  // 整行覆盖而不是只写 id + state：读侧按 id 后者覆盖前者，缺字段的一版会把
  // 值班人、班次一起抹掉。
  const row = Object.assign({}, found, { status: state, updatedAt: new Date().toISOString() })
  await writeRow(row)
  return { status: 200, body: { row: row } }
}

async function remove(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少排班标识' } }
  await writeRow({ id: id, deleted: true, at: new Date().toISOString() })
  return { status: 200, body: { removed: id } }
}

async function request(params) {
  const route = String((params && params.route && params.route.path) || '')
  const body = (params && params.body) || {}
  if (route === 'home') return home(params)
  if (route === 'assign') return assign(body)
  if (route === 'mark') return mark(body)
  if (route === 'remove') return remove(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '排班值班',
  description: '给谁排哪一天哪一班；同一天同一个人排两个重叠的班会被拦下',
  icon: '🗓️',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 20 },
  actions: [
    {
      id: 'assign',
      label: '排班',
      route: 'assign',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'day', label: '日期', type: 'date', hint: '不填就是今天；不能排过去的日期' },
        {
          key: 'shift',
          label: '班次',
          type: 'select',
          required: true,
          hint: '候选项来自设置里的班次表',
        },
        { key: 'person', label: '值班人', type: 'text', required: true, hint: '同一天可以多人上同一班' },
        { key: 'phone', label: '联系方式', type: 'text', input: 'tel' },
        { key: 'note', label: '备注', type: 'textarea', hint: '替班、换岗等说明' },
      ],
    },
    {
      id: 'mark',
      label: '改出勤',
      route: 'mark',
      method: 'POST',
      scope: 'row',
      fields: [
        { key: 'id', label: '排班', type: 'hidden' },
        {
          key: 'state',
          label: '出勤',
          type: 'select',
          required: true,
          default: 'present',
          options: [
            { value: 'present', label: '已到岗' },
            { value: 'absent', label: '缺勤' },
            { value: 'leave', label: '请假' },
          ],
        },
      ],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '确认删除这条排班？删除后不能恢复。',
      fields: [{ key: 'id', label: '排班', type: 'hidden' }],
    },
  ],
}

export const shiftTemplate: PluginTemplate = {
  id: 'app-shift',
  kind: 'app',
  name: '应用：排班值班',
  summary: '排班值班：按班次给谁排哪天，同一个人同日班次重叠直接拦下，当天可改出勤。',
  about:
    '适合门店值班表、护士站排班、客服轮班：新增时选日期与班次、填值班人，' +
    '列表按「今天 / 明天 / 其他日期」分组；同一天同一个人排到两个重叠的班会提示撞了哪一班，' +
    '到当天可以标已到岗 / 缺勤 / 请假。班次起止时间在应用设置里改，不用改代码。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '排班首页：关键词、offset、limit；今天及以后升序在前，历史倒序在后',
    },
    {
      method: 'POST',
      path: 'assign',
      auth: 'required',
      permission: 'app:write',
      description: '排一班；同一天同一人班次区间重叠时返回 409 并说明撞了哪一班',
    },
    {
      method: 'POST',
      path: 'mark',
      auth: 'required',
      permission: 'app:write',
      description: '改当天的出勤（已到岗 / 缺勤 / 请假），整行覆盖保留其余字段',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除一条排班（写墓碑行）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  // 一家三班倒、一家只上一班：让排班的人自己在设置里填，而不是找 Agent 改代码。
  settings: [
    {
      key: 'shifts',
      label: '班次表',
      type: 'text',
      placeholder: '早班 08:00-16:00,中班 12:00-20:00,晚班 16:00-23:00',
      description:
        '每项写成「名称 开始-结束」，24 小时制，最多 8 项；结束要晚于开始，跨天夜班请拆成两段。留空用默认三班，保存后立即生效。',
    },
  ],
}
