import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：待办 / 工单。
 *
 * 它和「记录本」的区别不在字段多少，而在**状态流转**：一条记录会从待办走到
 * 已完成，界面必须能一行直接推进，而不是让用户点进表单重选一遍。所以这里是
 * 四个动作（新增 / 完成 / 重新打开 / 删除），其中三个是行内动作，靠 hidden 字段
 * 把 id 和要改成的状态带回去。
 *
 * 逾期用 `tone: 'out'` 标红：手机端与电脑端都只认 in / out / adjust 三个值，
 * 插件不能自己发明样式。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 待办 / 工单。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一条记录的一个版本，同 id 后写覆盖先写。
 * 「完成」不是删记录，而是写一版 status: "done"——状态是数据，删了就查不到
 * 这条工单是怎么关掉的。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 20
const MAX_LIMIT = 100
const STATUSES = ['open', 'done']
const PRIORITIES = [
  { value: 'high', label: '高' },
  { value: 'medium', label: '中' },
  { value: 'low', label: '低' },
]

let stateDir = '.'

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  await mkdir(stateDir, { recursive: true })
  return { ok: true, plugin: params && params.plugin ? params.plugin.id : null }
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

function pad(n) {
  return String(n).padStart(2, '0')
}

function dayOf(date) {
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

function isValidDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
}

function priorityLabel(value) {
  for (const item of PRIORITIES) {
    if (item.value === value) return item.label
  }
  return '中'
}

async function readRows() {
  let raw = ''
  try {
    raw = await readFile(join(stateDir, FILE), 'utf8')
  } catch (error) {
    return []
  }
  const map = new Map()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let row = null
    try {
      row = JSON.parse(line)
    } catch (error) {
      continue
    }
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
  const rows = await readRows()
  const open = rows.filter((row) => row.status !== 'done')
  const done = rows.filter((row) => row.status === 'done')
  // 未完成排在前面，同组内按截止日升序：今天最该做的事在第一屏。
  const seen = (keyword
    ? rows.filter((row) => [row.title, row.note].join(' ').toLowerCase().includes(keyword))
    : open.concat(done)
  ).sort((a, b) => {
    const aDone = a.status === 'done' ? 1 : 0
    const bDone = b.status === 'done' ? 1 : 0
    if (aDone !== bDone) return aDone - bDone
    return String(a.due || '9999').localeCompare(String(b.due || '9999'))
  })
  const page = seen.slice(offset, offset + limit)
  return {
    status: 200,
    body: {
      summary: [
        { label: '待办', value: String(open.length) },
        {
          label: '今天到期',
          value: String(open.filter((row) => row.due === today).length),
          tone: open.some((row) => row.due === today) ? 'out' : 'in',
        },
        { label: '已完成', value: String(done.length) },
      ],
      items: page.map((row) => {
        const isDone = row.status === 'done'
        const overdue = !isDone && isValidDay(row.due || '') && row.due < today
        const acts = []
        if (isDone) {
          acts.push({ action: 'reopen', label: '重新打开', values: { id: row.id, status: 'open' } })
        } else {
          acts.push({ action: 'done', label: '完成', values: { id: row.id, status: 'done' } })
        }
        acts.push({
          action: 'remove',
          label: '删除',
          confirm: '删除后不能恢复。',
          values: { id: row.id },
        })
        return {
          group: isDone ? '已完成' : '待办',
          // 逾期不放在 title 里，而是用 tone：列表里一眼看出哪条已经晚了。
          tone: overdue ? 'out' : isDone ? 'in' : '',
          title: row.title,
          sub: [priorityLabel(row.priority) + '优先', row.due ? '截止 ' + row.due : '无截止日']
            .filter(Boolean)
            .join(' · '),
          fields: [
            { label: '状态', value: isDone ? '已完成' : '待办' },
            { label: '优先级', value: priorityLabel(row.priority) },
            { label: '截止日', value: row.due || '—' },
            { label: '备注', value: row.note || '—' },
            { label: '创建时间', value: String(row.at).slice(0, 16).replace('T', ' ') },
            { label: '完成时间', value: isDone ? String(row.closedAt || '').slice(0, 16).replace('T', ' ') : '—' },
          ],
          actions: acts,
        }
      }),
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的待办' : '还没有待办',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点下面的「新增待办」记第一条；完成一条点行里的「完成」即可。',
      },
      hint: '',
    },
  }
}

async function save(body) {
  const rows = await readRows()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = rows.find((row) => row.requestId === requestId)
    if (seen) return { status: 200, body: { row: seen, duplicated: true } }
  }
  const id = text(body.id, 64)
  const existing = id ? rows.find((row) => row.id === id) : null
  if (id && !existing) return { status: 404, body: { error: '这条待办不在了，刷新后再试' } }
  // 行内「完成 / 重新打开」只传 id 与 status：标题等字段一个都不能丢。
  const status = text(body.status, 12)
  if (status && !STATUSES.includes(status)) {
    return { status: 400, body: { error: 'status 只能是 ' + STATUSES.join(' / ') } }
  }
  // 下拉框的值也要在插件里认一遍：手机端旧版本或手改请求都可能送来清单外的值，
  // 静默存成默认优先级会让用户以为选项没生效。
  const priority = text(body.priority, 12)
  if (priority && !PRIORITIES.some((item) => item.value === priority)) {
    return { status: 400, body: { error: '优先级只能是高 / 中 / 低' } }
  }
  const title = typeof body.title === 'string' ? text(body.title, 120) : existing ? existing.title : ''
  if (!title) return { status: 400, body: { error: '待办内容不能为空' } }
  const due = typeof body.due === 'string' ? text(body.due, 10) : existing ? existing.due || '' : ''
  if (due && !isValidDay(due)) return { status: 400, body: { error: '截止日格式应是 YYYY-MM-DD' } }
  const at = new Date().toISOString()
  const nextStatus = status || (existing ? existing.status : 'open')
  const row = {
    id: existing ? existing.id : newId(),
    title: title,
    status: nextStatus,
    priority: priority || (existing ? existing.priority : 'medium'),
    due: due,
    note: typeof body.note === 'string' ? body.note.trim().slice(0, 2000) : existing ? existing.note || '' : '',
    requestId: requestId || (existing ? existing.requestId || '' : ''),
    at: existing ? existing.at : at,
    closedAt: nextStatus === 'done' ? (existing && existing.status === 'done' ? existing.closedAt : at) : '',
    updatedAt: at,
  }
  await writeRow(row)
  return { status: existing ? 200 : 201, body: { row: row } }
}

async function remove(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  await writeRow({ id: id, deleted: true, at: new Date().toISOString() })
  return { status: 200, body: { removed: id } }
}

async function request(params) {
  const route = String((params && params.route && params.route.path) || '')
  const body = (params && params.body) || {}
  if (route === 'home') return home(params)
  if (route === 'save') return save(body)
  if (route === 'remove') return remove(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '待办清单',
  description: '把要做的事记下来，一行点完成；逾期标红，按截止日排序',
  icon: '✅',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 20 },
  actions: [
    {
      id: 'add',
      label: '新增待办',
      route: 'save',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'title', label: '要做的事', type: 'text', required: true, hint: '一句话说清，例如「回访张先生」' },
        {
          key: 'priority',
          label: '优先级',
          type: 'select',
          default: 'medium',
          options: [
            { value: 'high', label: '高' },
            { value: 'medium', label: '中' },
            { value: 'low', label: '低' },
          ],
        },
        { key: 'due', label: '截止日', type: 'date', hint: '不填就没有截止日' },
        { key: 'note', label: '备注', type: 'textarea', hint: '背景、联系人、后续动作' },
      ],
    },
    {
      id: 'done',
      label: '完成',
      route: 'save',
      method: 'POST',
      scope: 'row',
      fields: [
        { key: 'id', label: '记录', type: 'hidden' },
        { key: 'status', label: '状态', type: 'hidden', default: 'done' },
      ],
    },
    {
      id: 'reopen',
      label: '重新打开',
      route: 'save',
      method: 'POST',
      scope: 'row',
      fields: [
        { key: 'id', label: '记录', type: 'hidden' },
        { key: 'status', label: '状态', type: 'hidden', default: 'open' },
      ],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '确认删除这条待办？删除后不能恢复。',
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
  ],
}

export const checklistTemplate: PluginTemplate = {
  id: 'app-checklist',
  kind: 'app',
  name: '应用：待办清单',
  summary: '待办 / 工单：逾期标红，行内点「完成」，可重新打开。',
  about:
    '适合个人待办、售后工单、随访提醒：新增时写一件事、选优先级和截止日，' +
    '列表中未完成的排在前面、逾期的标红，点行里的「完成」即可关掉，删错了不能恢复。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '待办首页：关键词、offset、limit，未完成在前并按截止日排序',
    },
    {
      method: 'POST',
      path: 'save',
      auth: 'required',
      permission: 'app:write',
      description: '新增待办，或改标题 / 优先级 / 截止日 / 状态（未传的键保留原值）',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除一条待办（写墓碑行）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
}
