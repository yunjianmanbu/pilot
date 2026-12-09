import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：报修工单。
 *
 * 待办模板也能记「修空调」，但一旦这件事有三个人接力、还要算响应时限，光有
 * 「完成 / 未完成」就不够用了。这套模板管的是**一张工单从报修到关单的全过程**：
 *
 * 1. **单号由插件生成，不是让用户填**：`20261203-01` 这种「日期 + 当天序号」在
 *    电话里能直接念出来。序号从日志里取最大值，删过的单也占号，不会重号。
 * 2. **状态只能往前走，而且必须先领单再关单**：待处理直跳已完成会被拒绝——
 *    跳过处理阶段就没有「怎么修好的」，这张单以后没法追溯。关单必须写处理说明，
 *    这是这套模板最值钱的一条约束。
 * 3. **超时由插件算，不靠人盯**：报修时间加上设置里的响应时限（默认 4 小时），
 *    超时未处理的单在列表里标红，首页 summary 也给出「超时未处理」的条数。
 *
 * 它和待办模板的分工：一个人做完就算完的事用待办；需要「先接单、再修、写清楚
 * 怎么修的」用这里。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 报修工单。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一张工单的一个版本，同 id 后写覆盖先写。
 * 状态是数据而不是删除：关掉的单留着，返修时还能接着用它。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 20
const MAX_LIMIT = 100
const MAX_TYPES = 12
const STATUSES = ['pending', 'doing', 'done']
const DEFAULT_TYPES = ['水电', '空调', '门锁', '电脑', '其他']
const DEFAULT_SLA = 4
const MAX_SLA = 240
const URGENCIES = [
  { value: 'high', label: '高' },
  { value: 'medium', label: '中' },
  { value: 'low', label: '低' },
]
let TYPES = DEFAULT_TYPES.slice()

let stateDir = '.'
let SLA = DEFAULT_SLA

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  await mkdir(stateDir, { recursive: true })
  // 先回默认再按配置覆盖：清空设置后下一次激活要回到默认类型与时限。
  TYPES = DEFAULT_TYPES.slice()
  SLA = DEFAULT_SLA
  const config = (params && params.config) || {}
  const rawTypes = text(config.types, 400)
  if (rawTypes) {
    const list = []
    for (const part of rawTypes.split(/[,，、;；\n]+/)) {
      const item = text(part, 12)
      if (!item || list.includes(item)) continue
      list.push(item)
      if (list.length >= MAX_TYPES) break
    }
    if (list.length) TYPES = list
  }
  const rawSla = Math.trunc(Number(config.slaHours))
  if (Number.isFinite(rawSla) && rawSla >= 1 && rawSla <= MAX_SLA) SLA = rawSla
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

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

function statusLabel(value) {
  if (value === 'doing') return '处理中'
  if (value === 'done') return '已完成'
  return '待处理'
}

function urgencyLabel(value) {
  for (const item of URGENCIES) {
    if (item.value === value) return item.label
  }
  return '中'
}

function urgencyRank(value) {
  if (value === 'high') return 0
  if (value === 'low') return 2
  return 1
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

/**
 * 当天序号：从日志里取出现过的最大的那个 + 1。
 *
 * 用日志而不是现存工单，是因为删掉的单也要占号——否则删一张再报一张，
 * 两张不同的工单会共用一个单号，对账时对不上。
 */
function nextNo(log) {
  const prefix = dayOf(new Date()).replace(/-/g, '')
  let max = 0
  for (const row of log) {
    const no = String((row && row.no) || '')
    if (!no.startsWith(prefix + '-')) continue
    const tail = Number(no.slice(prefix.length + 1))
    if (Number.isFinite(tail) && tail > max) max = tail
  }
  return prefix + '-' + pad(max + 1)
}

function overdue(row, now) {
  if (!row || row.status === 'done') return false
  const at = Date.parse(String(row.at || ''))
  if (!Number.isFinite(at)) return false
  if (!(SLA > 0)) return false
  return now - at > SLA * 3600 * 1000
}

async function home(params) {
  const body = (params && params.body) || {}
  const keyword = text(body.keyword, 40).toLowerCase()
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const now = Date.now()
  const rows = await readRows()
  const matched = keyword
    ? rows.filter((row) =>
        [row.no, row.place, row.issue, row.reporter, row.type]
          .join(' ')
          .toLowerCase()
          .includes(keyword),
      )
    : rows
  const open = matched.filter((row) => row.status !== 'done')
  // 未完成在前：超时最先，然后按紧急程度，再按报修时间从早到晚（先报的先修）。
  open.sort((a, b) => {
    const aLate = overdue(a, now) ? 0 : 1
    const bLate = overdue(b, now) ? 0 : 1
    if (aLate !== bLate) return aLate - bLate
    const byUrgency = urgencyRank(a.urgency) - urgencyRank(b.urgency)
    if (byUrgency !== 0) return byUrgency
    return String(a.at).localeCompare(String(b.at))
  })
  // 已完成按关单时间倒序：刚修好的在最上面，方便回看和返修。
  const done = matched
    .filter((row) => row.status === 'done')
    .sort((a, b) => String(b.closedAt || b.updatedAt || '').localeCompare(String(a.closedAt || a.updatedAt || '')))
  const seen = open.concat(done)
  const page = seen.slice(offset, offset + limit)
  const lateCount = open.filter((row) => overdue(row, now)).length
  const today = dayOf(new Date())
  return {
    status: 200,
    body: {
      summary: [
        {
          label: '待处理',
          value: String(open.filter((row) => (row.status || 'pending') === 'pending').length),
        },
        { label: '处理中', value: String(open.filter((row) => row.status === 'doing').length) },
        {
          label: '超时未处理',
          value: String(lateCount),
          tone: lateCount ? 'out' : 'in',
        },
        { label: '今日完成', value: String(done.filter((row) => String(row.closedAt || '').slice(0, 10) === today).length) },
      ],
      items: page.map((row) => {
        const status = row.status || 'pending'
        const isDone = status === 'done'
        const late = overdue(row, now)
        const acts = []
        if (status === 'pending') {
          acts.push({ action: 'claim', label: '开始处理', values: { id: row.id, status: 'doing' } })
        } else if (status === 'doing') {
          acts.push({ action: 'finish', label: '关单', values: { id: row.id, status: 'done' } })
        } else {
          acts.push({ action: 'reopen', label: '返修', values: { id: row.id, status: 'doing' } })
        }
        acts.push({
          action: 'remove',
          label: '删除',
          confirm: '删除这张工单？删除后不能恢复。',
          values: { id: row.id },
        })
        return {
          group: statusLabel(status),
          tone: late ? 'out' : isDone ? 'in' : '',
          title: row.no + ' ' + row.place,
          sub: [row.type, urgencyLabel(row.urgency) + '紧急']
            .concat(late ? ['已超时'] : [])
            .filter(Boolean)
            .join(' · '),
          fields: [
            { label: '单号', value: row.no },
            { label: '状态', value: statusLabel(status) },
            { label: '类型', value: row.type || '—' },
            { label: '设备 / 位置', value: row.place },
            { label: '故障现象', value: row.issue },
            { label: '紧急程度', value: urgencyLabel(row.urgency) },
            { label: '报修人', value: row.reporter || '—' },
            { label: '联系方式', value: row.phone || '—' },
            { label: '报修时间', value: String(row.at).slice(0, 16).replace('T', ' ') },
            { label: '处理说明', value: row.fix || '—' },
            { label: '关单时间', value: isDone ? String(row.closedAt || '').slice(0, 16).replace('T', ' ') : '—' },
          ],
          actions: acts,
        }
      }),
      options: {
        type: TYPES.map((item) => ({ value: item, label: item })),
        urgency: URGENCIES.map((item) => ({ value: item.value, label: item.label })),
      },
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的工单' : '还没有工单',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点下面的「报修」记第一张单；关单前要先点「开始处理」。',
      },
      hint: lateCount
        ? '有 ' + lateCount + ' 张工单超过 ' + SLA + ' 小时还没处理'
        : '',
    },
  }
}

async function create(body) {
  const log = await readLog()
  const rows = await readRows()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = rows.find((row) => row.requestId === requestId)
    if (seen) return { status: 200, body: { row: seen, duplicated: true } }
  }
  const type = text(body.type, 12)
  // 下拉值在插件里也要认一遍：手机端旧版本或手改请求都可能送清单外的值。
  if (type && !TYPES.includes(type)) {
    return { status: 400, body: { error: '报修类型只能是 ' + TYPES.join(' / ') } }
  }
  const place = text(body.place, 60)
  if (!place) return { status: 400, body: { error: '请填写设备或位置' } }
  const issue = text(body.issue, 1000)
  if (!issue) return { status: 400, body: { error: '请写清故障现象' } }
  const urgency = text(body.urgency, 12)
  if (!URGENCIES.some((item) => item.value === urgency)) {
    return { status: 400, body: { error: '紧急程度只能是高 / 中 / 低' } }
  }
  const at = new Date().toISOString()
  const row = {
    id: newId(),
    no: nextNo(log),
    type: type,
    place: place,
    issue: issue,
    urgency: urgency,
    reporter: text(body.reporter, 20),
    phone: text(body.phone, 20),
    status: 'pending',
    fix: '',
    requestId: requestId,
    at: at,
    updatedAt: at,
    takenAt: '',
    closedAt: '',
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
}

async function advance(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少工单标识' } }
  const next = text(body.status, 12)
  if (!STATUSES.includes(next)) {
    return { status: 400, body: { error: '状态只能是 ' + STATUSES.join(' / ') } }
  }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  if (!found) return { status: 404, body: { error: '这张工单不在了，刷新后再试' } }
  const current = found.status || 'pending'
  if (current === next) return { status: 200, body: { row: found, unchanged: true } }
  const fix = text(body.note, 1000)
  // 先领单再关单：跳过「处理中」就没有处理人和处理说明，这类单以后无法追溯。
  if (next === 'done' && current !== 'doing') {
    return { status: 400, body: { error: '先点「开始处理」再关单：待处理的工单不能直接关掉' } }
  }
  // 关单必须写处理说明，否则「修好了」只是一句话，看不出修了什么。
  if (next === 'done' && !fix) {
    return { status: 400, body: { error: '关单要写处理说明，否则以后查不到怎么修好的' } }
  }
  const at = new Date().toISOString()
  const row = Object.assign({}, found, { status: next, updatedAt: at })
  if (fix) row.fix = fix
  if (next === 'doing') {
    row.takenAt = found.takenAt || at
    row.closedAt = ''
  }
  if (next === 'done') row.closedAt = at
  await writeRow(row)
  return { status: 200, body: { row: row } }
}

async function remove(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少工单标识' } }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  // 墓碑行带上单号：删掉的单也要占号，nextNo 才不会把号发重。
  await writeRow({ id: id, no: found ? found.no : '', deleted: true, at: new Date().toISOString() })
  return { status: 200, body: { removed: id } }
}

async function request(params) {
  const route = String((params && params.route && params.route.path) || '')
  const body = (params && params.body) || {}
  if (route === 'home') return home(params)
  if (route === 'create') return create(body)
  if (route === 'advance') return advance(body)
  if (route === 'remove') return remove(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '报修工单',
  description: '报修 → 开始处理 → 关单，单号自动生成；超时未处理标红，关单必须写处理说明',
  icon: '🛠️',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 20 },
  actions: [
    {
      id: 'create',
      label: '报修',
      route: 'create',
      method: 'POST',
      requestId: true,
      fields: [
        {
          key: 'type',
          label: '报修类型',
          type: 'select',
          hint: '候选项来自设置里的报修类型',
        },
        { key: 'place', label: '设备 / 位置', type: 'text', required: true, hint: '例如「三楼男厕 2 号水龙头」' },
        { key: 'issue', label: '故障现象', type: 'textarea', required: true, hint: '漏水、无法启动、异响…' },
        {
          key: 'urgency',
          label: '紧急程度',
          type: 'select',
          required: true,
          default: 'medium',
          options: [
            { value: 'high', label: '高' },
            { value: 'medium', label: '中' },
            { value: 'low', label: '低' },
          ],
        },
        { key: 'reporter', label: '报修人', type: 'text' },
        { key: 'phone', label: '联系方式', type: 'text', input: 'tel' },
      ],
    },
    {
      id: 'claim',
      label: '开始处理',
      route: 'advance',
      method: 'POST',
      scope: 'row',
      fields: [
        { key: 'id', label: '工单', type: 'hidden' },
        { key: 'status', label: '状态', type: 'hidden', default: 'doing' },
      ],
    },
    {
      id: 'finish',
      label: '关单',
      route: 'advance',
      method: 'POST',
      scope: 'row',
      fields: [
        { key: 'id', label: '工单', type: 'hidden' },
        { key: 'status', label: '状态', type: 'hidden', default: 'done' },
        { key: 'note', label: '处理说明', type: 'textarea', required: true, hint: '换了什么件、怎么修的' },
      ],
    },
    {
      id: 'reopen',
      label: '返修',
      route: 'advance',
      method: 'POST',
      scope: 'row',
      fields: [
        { key: 'id', label: '工单', type: 'hidden' },
        { key: 'status', label: '状态', type: 'hidden', default: 'doing' },
      ],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '确认删除这张工单？删除后不能恢复。',
      fields: [{ key: 'id', label: '工单', type: 'hidden' }],
    },
  ],
}

export const ticketTemplate: PluginTemplate = {
  id: 'app-ticket',
  kind: 'app',
  name: '应用：报修工单',
  summary: '报修工单：单号自动生成，先领单再关单，超时未处理标红，关单必须写处理说明。',
  about:
    '适合设备报修、物业维修、售后上门：新增时选类型与紧急程度、写清位置和故障现象，' +
    '单号按「日期-当天序号」自动生成并可在电话里直接念；待处理的单点「开始处理」，' +
    '处理完点「关单」并写清怎么修的，超过设置响应时限还没处理的单会标红。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '工单首页：关键词、offset、limit；超时与高优先级在前，已完成按关单时间倒序',
    },
    {
      method: 'POST',
      path: 'create',
      auth: 'required',
      permission: 'app:write',
      description: '报修一张工单，单号按当天序号自动生成',
    },
    {
      method: 'POST',
      path: 'advance',
      auth: 'required',
      permission: 'app:write',
      description: '推进状态：待处理 → 处理中 → 已完成（关单必须带处理说明），已完成可返修',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除一张工单（写墓碑行，单号仍占位不重发）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  settings: [
    {
      key: 'types',
      label: '报修类型',
      type: 'text',
      placeholder: '水电,空调,门锁,电脑,其他',
      description: '用逗号分隔，最多 12 项；留空用默认五项。保存后立即生效。',
    },
    {
      key: 'slaHours',
      label: '响应时限（小时）',
      type: 'text',
      placeholder: '4',
      description: '1 到 240 之间的整数，超过这个时长还没处理完的工单标红；留空用 4 小时。',
    },
  ],
}
