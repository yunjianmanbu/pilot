import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：巡检打卡（每天每项一次）。
 *
 * 这套模板演示的是**服务器自己判重**：同一天同一个项目只算一次，用户第二遍点
 * 不会变成两条记录，也不会报错吓人——返回「今天已经打过」并且数据不变。
 * 日期字段允许补录，但不允许补到未来：未来的打卡记录没有任何解释空间。
 *
 * 它也不开启服务端搜索（app.json 不写 `home.search`）：一天几条的数据，
 * 手机上滑两下就到底，多一个搜索框只会占地方。协议能力不是越多越好。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 巡检打卡。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一次打卡（或一次撤销），只追加。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 30
const MAX_LIMIT = 100
// 巡检项目不是写死的三项：门店要巡的是消防通道还是冷藏柜，只有用的人知道。
// 生成后到「插件设置」里填一行「项目A,项目B」，activate 时读进内存，
// app.json 的下拉候选用首页返回的 options.project（与库存模板同一套机制）。
const DEFAULT_PROJECTS = ['门店卫生', '设备巡检', '安全通道']
let PROJECTS = DEFAULT_PROJECTS.slice()

let stateDir = '.'

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  await mkdir(stateDir, { recursive: true })
  // 逗号、顿号、换行都当分隔符：用户在设置里怎么敲都能用。
  const configured = text(params && params.config && params.config.projects, 300)
  // 先回默认再按配置覆盖，避免清空设置后沿用上一轮的项目清单。
  PROJECTS = DEFAULT_PROJECTS.slice()
  if (configured) {
    const list = configured
      .split(/[,，、;；\n]+/)
      .map((item) => text(item, 20))
      .filter(Boolean)
    if (list.length) PROJECTS = [...new Set(list)].slice(0, 12)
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

async function readRecords() {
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
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const today = dayOf(new Date())
  const month = today.slice(0, 7)
  const keyword = text(body.keyword, 40).toLowerCase()
  const rows = (await readRecords()).sort((a, b) => String(b.at).localeCompare(String(a.at)))
  const todayRows = rows.filter((row) => row.day === today)
  // 搜索在插件里做：按项目、备注或日期找一条旧打卡。
  const seen = keyword
    ? rows.filter((row) => [row.project, row.note, row.day].join(' ').toLowerCase().includes(keyword))
    : rows
  const page = seen.slice(offset, offset + limit)
  const missing = PROJECTS.filter((name) => !todayRows.some((row) => row.project === name))
  return {
    status: 200,
    body: {
      summary: [
        { label: '今日已打卡', value: todayRows.length + ' / ' + PROJECTS.length, tone: missing.length ? 'out' : 'in' },
        { label: '本月', value: String(rows.filter((row) => String(row.day).slice(0, 7) === month).length) },
        { label: '全部记录', value: String(rows.length) },
      ],
      items: page.map((row) => ({
        group: row.day,
        title: row.project,
        sub: timeOf(row.at) + (row.note ? ' · ' + row.note : ''),
        fields: [
          { label: '巡检项目', value: row.project },
          { label: '日期', value: row.day },
          { label: '时间', value: timeOf(row.at) },
          { label: '备注', value: row.note || '—' },
        ],
        actions: [
          {
            action: 'undo',
            label: '撤销',
            confirm: '撤销这条打卡记录？',
            values: { id: row.id },
          },
        ],
      })),
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的打卡记录' : '今天还没有打卡',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点下面的「打卡」，选一项巡检内容即可；同一天同一项只记一次。',
      },
      // 项目下拉的候选也由这里给：用户在设置里改了项目，表单不用重装应用就变了。
      options: { project: PROJECTS.map((name) => ({ value: name, label: name })) },
      hint: missing.length ? '今天还差 ' + missing.join('、') + ' 没有打卡。' : '今天的 ' + PROJECTS.length + ' 项都打完了。',
    },
  }
}

async function check(body) {
  const project = text(body.project, 20)
  if (!PROJECTS.includes(project)) {
    return { status: 400, body: { error: '巡检项目只能是：' + PROJECTS.join('、') } }
  }
  const today = dayOf(new Date())
  const day = text(body.day, 10) || today
  if (!isValidDay(day)) return { status: 400, body: { error: '日期格式应是 YYYY-MM-DD' } }
  if (day > today) return { status: 400, body: { error: '不能给未来的日期打卡' } }
  const rows = await readRecords()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = rows.find((row) => row.requestId === requestId)
    if (seen) return { status: 200, body: { row: seen, duplicated: true } }
  }
  // 同一天同一项只算一次：重复点不是错误，返回已有那条即可。
  const same = rows.find((row) => row.day === day && row.project === project)
  if (same) {
    return { status: 200, body: { row: same, duplicated: true, reason: '这一天已经打过这一项' } }
  }
  const at = new Date().toISOString()
  const row = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    project: project,
    day: day,
    note: text(body.note, 200),
    requestId: requestId,
    at: at,
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
}

async function undo(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  await writeRow({ id: id, deleted: true, at: new Date().toISOString() })
  return { status: 200, body: { removed: id } }
}

async function request(params) {
  const route = String((params && params.route && params.route.path) || '')
  const body = (params && params.body) || {}
  if (route === 'home') return home(params)
  if (route === 'check') return check(body)
  if (route === 'undo') return undo(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '巡检打卡',
  description: '每天按项目打卡，同一天同一项只记一次，可补录、可撤销',
  icon: '🕘',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 30 },
  actions: [
    {
      id: 'check',
      label: '打卡',
      route: 'check',
      method: 'POST',
      requestId: true,
      fields: [
        {
          key: 'project',
          label: '巡检项目',
          type: 'select',
          required: true,
          hint: '候选项来自插件设置里的「巡检项目」，默认三项',
        },
        { key: 'day', label: '日期', type: 'date', hint: '不填就是今天；不能选未来' },
        { key: 'note', label: '备注', type: 'textarea', hint: '发现的问题、处理方式' },
      ],
    },
    {
      id: 'undo',
      label: '撤销',
      route: 'undo',
      method: 'POST',
      scope: 'row',
      confirm: '撤销这条打卡记录？',
      requestId: true,
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
  ],
}

export const checkinTemplate: PluginTemplate = {
  id: 'app-checkin',
  kind: 'app',
  name: '应用：巡检打卡',
  summary: '每天按项目打卡，同一天同一项只记一次，缺哪项在首页提示。',
  about:
    '适合门店卫生、设备巡检、安全通道这类每天要过一遍的事：打卡时选项目、' +
    '写备注，同一天重复点不会记两条；首页提示今天还差哪项没做，点一行可撤销。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '打卡首页：今日进度、本月次数、最近记录（分页）',
    },
    {
      method: 'POST',
      path: 'check',
      auth: 'required',
      permission: 'app:write',
      description: '打一次卡，同一天同一项重复提交返回已有记录',
    },
    {
      method: 'POST',
      path: 'undo',
      auth: 'required',
      permission: 'app:write',
      description: '撤销一条打卡（写墓碑行）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  // 项目清单不改代码就能换：门店、仓库、后厨要巡的东西完全不一样。
  settings: [
    {
      key: 'projects',
      label: '巡检项目',
      type: 'text',
      placeholder: '门店卫生,设备巡检,安全通道',
      description: '用逗号或换行分隔，最多 12 项；留空用默认三项。保存后立即生效。',
    },
  ],
}
