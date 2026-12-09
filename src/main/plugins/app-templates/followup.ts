import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：随访回访。
 *
 * 它和待办清单的区别在**对象与时间窗**：一条随访盯的是「某个人、某件事、某一天
 * 该联系他」，所以规则不是「完成/未完成」两态，而是三条：
 * 1. 逾期的排最前面并标红——漏掉一次术后回访，比多记一条记录贵得多；
 * 2. 记结果时选「需要复诊」，插件按设置里的间隔天数**自动排下一条**，
 *    不让用户自己算「三天后是哪天」；
 * 3. 同一个人同一件事同一天只能有一条，避免重复登记把名单灌乱。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 随访回访。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一条随访的一个版本，同 id 后写覆盖先写。
 * 记结果不是删记录：谁在哪天回复了什么，本身就是要留档的东西。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 20
const MAX_LIMIT = 100
const RESULTS = [
  { value: 'good', label: '已联系，情况好' },
  { value: 'revisit', label: '需要复诊' },
  { value: 'unreachable', label: '没联系上' },
]
// 复诊间隔按「这家店的习惯」定：口腔常见 3 天或 7 天，慢病可能 30 天。
const DEFAULT_NEXT_DAYS = 7
let nextDays = DEFAULT_NEXT_DAYS

let stateDir = '.'

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  await mkdir(stateDir, { recursive: true })
  // 先回默认再读设置：清空设置后下一次激活要回到 7 天。
  nextDays = DEFAULT_NEXT_DAYS
  const configured = Math.trunc(Number(params && params.config && params.config.nextDays))
  if (Number.isFinite(configured) && configured >= 1 && configured <= 120) nextDays = configured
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

/** 按本机日历加减天数：用 UTC 毫秒会跨时区把「明天」算成后天。 */
function addDays(day, days) {
  const parts = String(day).split('-')
  const base = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]))
  base.setDate(base.getDate() + days)
  return dayOf(base)
}

function resultLabel(value) {
  for (const item of RESULTS) {
    if (item.value === value) return item.label
  }
  return '—'
}

function stamp(value) {
  return String(value || '').slice(0, 16).replace('T', ' ') || '—'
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
  const pending = rows.filter((row) => row.status !== 'done')
  const overdue = pending.filter((row) => String(row.plan || '') < today)
  const dueToday = pending.filter((row) => row.plan === today)
  const done = rows.filter((row) => row.status === 'done')
  const weekAgo = addDays(today, -6)
  const seen = (
    keyword
      ? rows.filter((row) => [row.who, row.phone, row.reason, row.note].join(' ').toLowerCase().includes(keyword))
      : pending.concat(done)
  ).sort((a, b) => {
    // 未完成在前；未完成里逾期与今天自动排最前（plan 越小越靠前），
    // 已完成的按完成时间倒序——刚打完的电话应该在名单顶部能看到。
    const aDone = a.status === 'done' ? 1 : 0
    const bDone = b.status === 'done' ? 1 : 0
    if (aDone !== bDone) return aDone - bDone
    if (aDone === 1) return String(b.doneAt || '').localeCompare(String(a.doneAt || ''))
    return String(a.plan || '9999').localeCompare(String(b.plan || '9999'))
  })
  const page = seen.slice(offset, offset + limit)
  return {
    status: 200,
    body: {
      summary: [
        { label: '待回访', value: String(pending.length) },
        {
          label: '已逾期',
          value: String(overdue.length),
          tone: overdue.length ? 'out' : 'in',
        },
        { label: '近 7 天完成', value: String(done.filter((row) => String(row.doneAt || '').slice(0, 10) >= weekAgo).length) },
      ],
      items: page.map((row) => {
        const isDone = row.status === 'done'
        const isOverdue = !isDone && String(row.plan || '') < today
        const acts = []
        if (!isDone) {
          acts.push({
            action: 'done',
            label: '记结果',
            values: { id: row.id },
          })
          acts.push({ action: 'snooze', label: '推迟一天', values: { id: row.id } })
        }
        acts.push({
          action: 'remove',
          label: '删除',
          confirm: '删除后不能恢复，这条随访的回复记录也会一起隐藏。',
          values: { id: row.id },
        })
        return {
          group: isDone ? '已完成' : isOverdue ? '已逾期' : row.plan === today ? '今天' : '待回访',
          tone: isOverdue ? 'out' : isDone ? 'in' : '',
          title: row.who + ' · ' + row.reason,
          sub: [
            isDone ? '已完成' : isOverdue ? '逾期 计划 ' + row.plan : '计划 ' + row.plan,
            row.phone ? row.phone : '',
          ]
            .filter(Boolean)
            .join(' · '),
          fields: [
            { label: '计划日期', value: row.plan || '—' },
            { label: '联系方式', value: row.phone || '—' },
            { label: '回访事由', value: row.reason || '—' },
            { label: '结果', value: isDone ? resultLabel(row.result) : '未回访' },
            { label: '备注', value: row.note || '—' },
            { label: '登记时间', value: stamp(row.at) },
          ],
          actions: acts,
        }
      }),
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的随访' : '还没有随访计划',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点「新增随访」把人、事由和日期记下来；到期当天会在「今天」里。',
      },
      hint: overdue.length
        ? '有 ' + overdue.length + ' 条已逾期，先处理这些。'
        : dueToday.length
          ? '今天有 ' + dueToday.length + ' 位要回访。'
          : pending.length
            ? '今天没有到期的随访。'
            : '',
    },
  }
}

async function add(body) {
  const rows = await readRows()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = rows.find((row) => row.requestId === requestId)
    if (seen) return { status: 200, body: { row: seen, duplicated: true } }
  }
  const who = text(body.who, 40)
  if (!who) return { status: 400, body: { error: '请填写随访对象' } }
  const reason = text(body.reason, 60)
  if (!reason) return { status: 400, body: { error: '请填写回访事由，例如「拔牙后 3 天」' } }
  const plan = text(body.plan, 10) || dayOf(new Date())
  if (!isValidDay(plan)) return { status: 400, body: { error: '计划日期格式应是 YYYY-MM-DD' } }
  // 同一个人、同一件事、同一天只能有一条：重复登记会让名单看起来比实际多。
  const duplicate = rows.find(
    (row) => row.status !== 'done' && row.who === who && row.reason === reason && row.plan === plan,
  )
  if (duplicate) {
    return { status: 400, body: { error: '已经有一条相同的随访：' + who + ' · ' + reason + ' · ' + plan } }
  }
  const at = new Date().toISOString()
  const row = {
    id: newId(),
    who: who,
    phone: text(body.phone, 20),
    reason: reason,
    plan: plan,
    status: 'pending',
    result: '',
    note: text(body.note, 2000),
    requestId: requestId,
    at: at,
    doneAt: '',
    updatedAt: at,
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
}

async function done(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  const rows = await readRows()
  const existing = rows.find((row) => row.id === id)
  if (!existing) return { status: 404, body: { error: '这条随访不在了，刷新后再试' } }
  if (existing.status === 'done') {
    // 重复点「记结果」：返回已有结果，不覆盖第一次的回复内容。
    return { status: 200, body: { row: existing, duplicated: true } }
  }
  const result = text(body.result, 20) || 'good'
  if (!RESULTS.some((item) => item.value === result)) {
    return { status: 400, body: { error: '结果只能是 good / revisit / unreachable' } }
  }
  const at = new Date().toISOString()
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 2000) : existing.note || ''
  const row = Object.assign({}, existing, {
    status: 'done',
    result: result,
    note: note,
    doneAt: at,
    updatedAt: at,
  })
  await writeRow(row)
  // 需要复诊就顺手排下一条：日期由插件按设置的间隔算，用户不用自己数日子。
  let next = null
  if (result === 'revisit') {
    next = {
      id: newId(),
      who: row.who,
      phone: row.phone,
      reason: row.reason,
      plan: addDays(dayOf(new Date()), nextDays),
      status: 'pending',
      result: '',
      note: '复诊提醒（上次 ' + row.plan + ' 回访后安排）',
      requestId: '',
      at: at,
      doneAt: '',
      updatedAt: at,
    }
    await writeRow(next)
  }
  return { status: 200, body: { row: row, next: next, nextDays: nextDays } }
}

async function snooze(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  const rows = await readRows()
  const existing = rows.find((row) => row.id === id)
  if (!existing) return { status: 404, body: { error: '这条随访不在了，刷新后再试' } }
  if (existing.status === 'done') {
    return { status: 400, body: { error: '这条已经回访过了，不能再推迟' } }
  }
  const today = dayOf(new Date())
  // 已经逾期就推到明天，原本在未来的就再往后一天：点两次就是推两天。
  const from = String(existing.plan || '') < today ? today : String(existing.plan || today)
  const row = Object.assign({}, existing, {
    plan: addDays(from, 1),
    updatedAt: new Date().toISOString(),
  })
  await writeRow(row)
  return { status: 200, body: { row: row } }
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
  if (route === 'add') return add(body)
  if (route === 'done') return done(body)
  if (route === 'snooze') return snooze(body)
  if (route === 'remove') return remove(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '随访回访',
  description: '按日期排随访，逾期标红；记结果时选「需要复诊」自动排下一次',
  icon: '📞',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 20 },
  refreshSeconds: 60,
  actions: [
    {
      id: 'add',
      label: '新增随访',
      route: 'add',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'who', label: '随访对象', type: 'text', required: true, hint: '姓名或称呼' },
        { key: 'phone', label: '电话', type: 'text', input: 'tel', hint: '点一下能直接拨号（手机端）' },
        {
          key: 'reason',
          label: '回访事由',
          type: 'text',
          required: true,
          hint: '例如「拔牙后 3 天」「术后复查」',
        },
        { key: 'plan', label: '计划日期', type: 'date', hint: '不填就是今天' },
        { key: 'note', label: '备注', type: 'textarea', hint: '术式、用药、注意事项' },
      ],
    },
    {
      id: 'done',
      label: '记结果',
      route: 'done',
      method: 'POST',
      scope: 'row',
      fields: [
        { key: 'id', label: '记录', type: 'hidden' },
        {
          key: 'result',
          label: '回访结果',
          type: 'select',
          default: 'good',
          options: [
            { value: 'good', label: '已联系，情况好' },
            { value: 'revisit', label: '需要复诊' },
            { value: 'unreachable', label: '没联系上' },
          ],
          hint: '选「需要复诊」会按设置的天数自动排下一次',
        },
        { key: 'note', label: '回复内容', type: 'textarea' },
      ],
    },
    {
      id: 'snooze',
      label: '推迟一天',
      route: 'snooze',
      method: 'POST',
      scope: 'row',
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '确认删除这条随访？删除后不能恢复。',
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
  ],
}

export const followupTemplate: PluginTemplate = {
  id: 'app-followup',
  kind: 'app',
  name: '应用：随访回访',
  summary: '按日期排随访，逾期标红；「需要复诊」自动排下一次。',
  about:
    '适合术后回访、慢病随访、客户关怀：新增时写清对象、事由和计划日期，' +
    '到期当天排在「今天」，逾期标红；记结果时选「需要复诊」，插件按设置的间隔天数自动排下一条。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '随访首页：待回访 / 已逾期 / 今天 / 已完成分组，支持关键词与分页',
    },
    {
      method: 'POST',
      path: 'add',
      auth: 'required',
      permission: 'app:write',
      description: '新增随访（同一人同一事由同一天拒绝重复）',
    },
    {
      method: 'POST',
      path: 'done',
      auth: 'required',
      permission: 'app:write',
      description: '记录回访结果；需要复诊时按间隔天数生成下一条',
    },
    {
      method: 'POST',
      path: 'snooze',
      auth: 'required',
      permission: 'app:write',
      description: '把计划日期往后推一天（已逾期的从今天起算）',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除一条随访（写墓碑行）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  // 复诊间隔每家不一样：口腔常见 3 天，慢病可能 30 天。
  settings: [
    {
      key: 'nextDays',
      label: '复诊间隔（天）',
      type: 'number',
      placeholder: '7',
      description: '选「需要复诊」时按这个天数排下一次，1 到 120；留空用 7 天。保存后立即生效。',
    },
  ],
}
