import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：预约登记（按时段排，撞时段就拦）。
 *
 * 这套模板演示三件别的模板都没做的事：
 *
 * 1. **时段冲突由服务器判，不由界面判**：两个人在两台手机上同时约 10:00，
 *    界面各自看起来都是空的。只有服务器在写入前把已有区间读一遍，才能拦住第二笔，
 *    并说清楚「撞了 10:00-10:30 张女士」——比干巴巴的「时间已占用」有用得多。
 * 2. **组合键当业务主键**：一天里同一时刻可以有不同工位/不同人，所以冲突只在
 *    「同一天 + 区间重叠」时成立，不是简单的「同一时间不能有两条」。
 * 3. **状态靠行内动作流转**：到店/未到/取消都是对已有那条记录的修改，不需要
 *    另开一张表，也不必让用户重新填一遍。取消写墓碑行，历史还能查。
 *
 * 时长用下拉（30/45/60/90 分钟）而不是自由分钟数：真实门店的时段都是这么切的，
 * 放开自由值只会让「14:07 到 14:52」这种时段把整张表切碎。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 预约登记。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一条预约（或一次改状态/取消），只追加，
 * 同 id 后写覆盖先写——改了状态还能从文件里看出先后。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 30
const MAX_LIMIT = 100
// 一家 45 分钟一档的小店和一家按小时排班的诊所，能选的时长不一样；
// 默认四档只是开头，用户在插件设置里按分钟填（例如 20,40,60）。
const DEFAULT_DURATIONS = [30, 45, 60, 90]
let DURATIONS = DEFAULT_DURATIONS.slice()
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/

let stateDir = '.'

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  await mkdir(stateDir, { recursive: true })
  const configured = text(params && params.config && params.config.durations, 80)
  // 先回默认再按配置覆盖：用户把设置清空后，下一次激活要回到四档，
  // 而不是沿用上一轮留在内存里的值。
  DURATIONS = DEFAULT_DURATIONS.slice()
  if (configured) {
    const list = configured
      .split(/[,，、;；\s]+/)
      .map((item) => Math.trunc(Number(item)))
      .filter((item) => Number.isFinite(item) && item >= 5 && item <= 480)
    if (list.length) DURATIONS = [...new Set(list)].slice(0, 8)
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

function timeOf(iso) {
  return String(iso || '').slice(11, 16)
}

function isValidDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parts = value.split('-').map((item) => Number(item))
  const probe = new Date(parts[0], parts[1] - 1, parts[2])
  return dayOf(probe) === value
}

function toMinutes(clock) {
  const match = CLOCK.exec(clock)
  if (!match) return -1
  return Number(match[1]) * 60 + Number(match[2])
}

function clockOf(minutes) {
  return pad(Math.floor(minutes / 60)) + ':' + pad(minutes % 60)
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
    else if (map.has(row.id)) map.set(row.id, Object.assign({}, map.get(row.id), row))
    else map.set(row.id, row)
  }
  return [...map.values()]
}

async function writeRow(row) {
  await appendFile(join(stateDir, FILE), JSON.stringify(row) + '\n', 'utf8')
}

// 同一时段永远只有一条在路上：区间按 [start, start+minutes) 半开，
// 这样 10:00-10:30 与 10:30-11:00 首尾相接不算撞。
function overlaps(a, b) {
  const aStart = toMinutes(a.start)
  const bStart = toMinutes(b.start)
  if (aStart < 0 || bStart < 0) return false
  return aStart < bStart + Number(b.minutes) && bStart < aStart + Number(a.minutes)
}

function statusOf(row) {
  if (row.status === 'arrived') return '已到店'
  if (row.status === 'noshow') return '未到店'
  return '待确认'
}

function toneOf(row, today) {
  if (row.status === 'noshow') return 'out'
  if (row.status === 'arrived') return 'in'
  // 今天的待确认也算「要盯着」的：漏掉一单比多看一条代价大。
  return row.day === today ? 'out' : undefined
}

async function home(params) {
  const body = (params && params.body) || {}
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const today = dayOf(new Date())
  const keyword = text(body.keyword, 40).toLowerCase()
  const rows = (await readRows()).sort((a, b) =>
    a.day === b.day ? String(a.start).localeCompare(String(b.start)) : String(b.day).localeCompare(String(a.day)),
  )
  // 搜索在插件里做，不只过滤当前页：翻页之外的老预约也要搜得到。
  const seen = keyword
    ? rows.filter((row) =>
        [row.day, row.start, row.name, row.phone, row.item, row.note]
          .join(' ')
          .toLowerCase()
          .includes(keyword),
      )
    : rows
  const todayRows = rows.filter((row) => row.day === today)
  const waiting = todayRows.filter((row) => !row.status)
  const page = seen.slice(offset, offset + limit)
  const next = waiting[0]
  return {
    status: 200,
    body: {
      summary: [
        { label: '今日预约', value: String(todayRows.length), tone: todayRows.length ? 'in' : undefined },
        { label: '待确认', value: String(waiting.length), tone: waiting.length ? 'out' : 'in' },
        { label: '全部记录', value: String(rows.length) },
      ],
      items: page.map((row) => ({
        group: row.day,
        title: row.start + '-' + clockOf(toMinutes(row.start) + Number(row.minutes)) + ' ' + row.name,
        sub: row.item + ' · ' + statusOf(row) + (row.note ? ' · ' + row.note : ''),
        tone: toneOf(row, today),
        fields: [
          { label: '日期', value: row.day },
          { label: '时段', value: row.start + '-' + clockOf(toMinutes(row.start) + Number(row.minutes)) },
          { label: '客户', value: row.name },
          { label: '联系方式', value: row.phone || '—' },
          { label: '事由', value: row.item },
          { label: '状态', value: statusOf(row) },
          { label: '登记时间', value: timeOf(row.at) },
          { label: '备注', value: row.note || '—' },
        ],
        actions: [
          {
            action: 'status',
            label: '改状态',
            values: { id: row.id },
          },
          {
            action: 'cancel',
            label: '取消',
            confirm: '取消这条预约？取消后时段会空出来给别人。',
            values: { id: row.id },
          },
        ],
      })),
      more: offset + page.length < seen.length,
      total: seen.length,
      // 时长下拉的候选由这里给：设置里改了几档，表单立刻跟着变。
      options: {
        minutes: DURATIONS.map((value) => ({
          value: String(value),
          label: value % 60 === 0 && value >= 60 ? value / 60 + ' 小时' : value + ' 分钟',
        })),
      },
      empty: {
        title: keyword ? '没有匹配的预约' : '还没有预约',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点「新增预约」，选日期和时间段；同一时段撞车时会提示撞了哪一条。',
      },
      hint: next
        ? '今天 ' + next.start + ' 还有 ' + next.name + ' 没确认。'
        : todayRows.length
          ? '今天的预约都已确认。'
          : '今天没有预约。',
    },
  }
}

async function book(body) {
  const day = text(body.day, 10) || dayOf(new Date())
  if (!isValidDay(day)) return { status: 400, body: { error: '日期格式应是 YYYY-MM-DD' } }
  const today = dayOf(new Date())
  if (day < today) return { status: 400, body: { error: '不能给过去的日期新增预约' } }
  const start = text(body.start, 5)
  if (toMinutes(start) < 0) return { status: 400, body: { error: '时间要写成 HH:mm，例如 09:30' } }
  // 不传时长就用第一档：表单默认值可能被旧版客户端忽略，插件不能因此整单报错。
  const minutes = Number(body.minutes) || DURATIONS[0]
  if (!DURATIONS.includes(minutes)) {
    return { status: 400, body: { error: '时长只能是 ' + DURATIONS.join(' / ') + ' 分钟' } }
  }
  const name = text(body.name, 40)
  if (!name) return { status: 400, body: { error: '请填写客户姓名' } }
  const item = text(body.item, 60)
  if (!item) return { status: 400, body: { error: '请填写预约事由' } }
  const rows = await readRows()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = rows.find((row) => row.requestId === requestId)
    if (seen) return { status: 200, body: { row: seen, duplicated: true } }
  }
  const candidate = { day: day, start: start, minutes: minutes }
  const clash = rows.find((row) => row.day === day && overlaps(candidate, row))
  if (clash) {
    // 把撞上的那一条原样回报：用户要的是「和谁撞了」，不是一个布尔值。
    return {
      status: 409,
      body: {
        error:
          '这个时段已经排了 ' +
          clash.start +
          '-' +
          clockOf(toMinutes(clash.start) + Number(clash.minutes)) +
          ' ' +
          clash.name,
        conflict: clash,
      },
    }
  }
  const row = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    day: day,
    start: start,
    minutes: minutes,
    name: name,
    phone: text(body.phone, 40),
    item: item,
    note: text(body.note, 200),
    status: '',
    requestId: requestId,
    at: new Date().toISOString(),
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
}

async function setStatus(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  const state = text(body.state, 10)
  if (state !== 'arrived' && state !== 'noshow') {
    return { status: 400, body: { error: '状态只能是 arrived 或 noshow' } }
  }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  if (!found) return { status: 404, body: { error: '这条预约不存在或已取消' } }
  const row = Object.assign({}, found, { status: state, at: new Date().toISOString() })
  await writeRow(row)
  return { status: 200, body: { row: row } }
}

async function cancel(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  await writeRow({ id: id, deleted: true, at: new Date().toISOString() })
  return { status: 200, body: { removed: id } }
}

async function request(params) {
  const route = String((params && params.route && params.route.path) || '')
  const body = (params && params.body) || {}
  if (route === 'home') return home(params)
  if (route === 'book') return book(body)
  if (route === 'status') return setStatus(body)
  if (route === 'cancel') return cancel(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '预约登记',
  description: '按时段排预约，撞时段当场拦下，到店后一键改状态',
  icon: '📅',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 30 },
  actions: [
    {
      id: 'book',
      label: '新增预约',
      route: 'book',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'day', label: '日期', type: 'date', hint: '不填就是今天；不能选过去的日期' },
        { key: 'start', label: '开始时间', type: 'time', required: true, hint: '例如 09:30' },
        {
          key: 'minutes',
          label: '时长',
          type: 'select',
          required: true,
          hint: '候选时长来自插件设置里的「可选时长」，默认 30 / 45 / 60 / 90 分钟',
        },
        { key: 'name', label: '客户', type: 'text', required: true, hint: '姓名或称呼' },
        { key: 'phone', label: '联系方式', type: 'text', input: 'tel', hint: '手机号，可以不填' },
        { key: 'item', label: '事由', type: 'text', required: true, hint: '做什么，例如「洗牙」「空调维修」' },
        { key: 'note', label: '备注', type: 'textarea', hint: '特殊要求、来源渠道' },
      ],
    },
    {
      id: 'status',
      label: '改状态',
      route: 'status',
      method: 'POST',
      scope: 'row',
      requestId: true,
      fields: [
        { key: 'id', label: '记录', type: 'hidden' },
        {
          key: 'state',
          label: '状态',
          type: 'select',
          required: true,
          default: 'arrived',
          options: [
            { value: 'arrived', label: '已到店' },
            { value: 'noshow', label: '未到店' },
          ],
        },
      ],
    },
    {
      id: 'cancel',
      label: '取消',
      route: 'cancel',
      method: 'POST',
      scope: 'row',
      confirm: '取消这条预约？取消后时段会空出来给别人。',
      requestId: true,
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
  ],
}

export const bookingTemplate: PluginTemplate = {
  id: 'app-booking',
  kind: 'app',
  name: '应用：预约登记',
  summary: '按日期和时段排预约，撞时段当场拦下，到店/未到/取消一键改。',
  about:
    '适合门店、诊所、维修、咨询这类要按时段排单的生意：新增预约时选日期、开始时间' +
    '和时长，同一时段已有预约会被拦下并告诉你是谁；到店后点行上的「改状态」标记，' +
    '取消则把时段空出来。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '预约首页：今日预约数、待确认数、按日期分组的记录（分页）',
    },
    {
      method: 'POST',
      path: 'book',
      auth: 'required',
      permission: 'app:write',
      description: '新增预约；时段重叠返回 409 并带上冲突的那条记录',
    },
    {
      method: 'POST',
      path: 'status',
      auth: 'required',
      permission: 'app:write',
      description: '把一条预约标为已到店或未到店',
    },
    {
      method: 'POST',
      path: 'cancel',
      auth: 'required',
      permission: 'app:write',
      description: '取消一条预约（写墓碑行，时段随之空出）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  // 一家店一档时长、一家按小时：让开单的人在设置里填，而不是找 Agent 改代码。
  settings: [
    {
      key: 'durations',
      label: '可选时长',
      type: 'text',
      placeholder: '30,45,60,90',
      description: '按分钟填写，用逗号分隔（5 到 480）；留空用默认四档。保存后立即生效。',
    },
  ],
}
