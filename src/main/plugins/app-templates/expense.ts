import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：收支记账。
 *
 * 它和库存台账、储值台账都不是一回事：库存管「还剩多少件」，储值管「这张卡还剩
 * 多少钱」，而这里管的是**每天进出的现金流**，用户想看的只有一句话——今天收了
 * 多少、花了多少、这个月还剩多少。
 *
 * 因此三件事写进了插件而不是留给界面：
 * 1. 金额只收正数、两位小数，方向由 kind 决定，不允许「负的支出」这种写法；
 * 2. 不能给未来日期记账（那是预排，不是流水），否则月合计永远对不上；
 * 3. 分类候选由设置给出，首页把候选返回给表单，改完立刻能选。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 收支记账。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一条流水的一个版本，同 id 后写覆盖先写。
 * 删除写墓碑行，不物理删除：月末对不上账时，删过的那一笔也要查得到。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 30
const MAX_LIMIT = 100
const KINDS = ['income', 'expense']
const DEFAULT_CATEGORIES = ['诊费', '材料', '房租', '水电', '工资', '其他']
const MAX_AMOUNT = 1000000
let CATEGORIES = DEFAULT_CATEGORIES.slice()

let stateDir = '.'

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  await mkdir(stateDir, { recursive: true })
  // 先回默认再读设置：清空设置后下一次激活要回到默认分类。
  CATEGORIES = DEFAULT_CATEGORIES.slice()
  const configured = text(params && params.config && params.config.categories, 240)
  if (configured) {
    const list = configured
      .split(/[,，、;；\n]+/)
      .map((item) => text(item, 12))
      .filter(Boolean)
    const unique = [...new Set(list)].slice(0, 12)
    if (unique.length) CATEGORIES = unique
  }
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

function addDays(day, days) {
  const parts = String(day).split('-')
  const base = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]))
  base.setDate(base.getDate() + days)
  return dayOf(base)
}

function money(value) {
  return (Math.round(Number(value || 0) * 100) / 100).toFixed(2)
}

function kindLabel(value) {
  return value === 'income' ? '收入' : '支出'
}

function stamp(value) {
  return String(value || '').slice(11, 16) || ''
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
  const yesterday = addDays(today, -1)
  const month = today.slice(0, 7)
  const rows = await readRows()
  const seen = (
    keyword
      ? rows.filter((row) => [row.category, row.note].join(' ').toLowerCase().includes(keyword))
      : rows
  ).sort((a, b) => {
    // 新的在上：记账的人先看「刚才那笔记对没有」，而不是从这个月第一天翻起。
    const byDay = String(b.day || '').localeCompare(String(a.day || ''))
    return byDay || String(b.at || '').localeCompare(String(a.at || ''))
  })
  const page = seen.slice(offset, offset + limit)
  const todayRows = rows.filter((row) => row.day === today)
  const monthRows = rows.filter((row) => String(row.day || '').slice(0, 7) === month)
  const sum = (list, kind) =>
    list.filter((row) => row.kind === kind).reduce((total, row) => total + Number(row.amount || 0), 0)
  const income = sum(todayRows, 'income')
  const expense = sum(todayRows, 'expense')
  const balance = sum(monthRows, 'income') - sum(monthRows, 'expense')
  return {
    status: 200,
    body: {
      summary: [
        { label: '今日收入', value: money(income), tone: income > 0 ? 'in' : '' },
        { label: '今日支出', value: money(expense) },
        {
          label: '本月结余',
          value: money(balance),
          tone: balance > 0 ? 'in' : balance < 0 ? 'out' : '',
        },
      ],
      items: page.map((row) => {
        const isIncome = row.kind === 'income'
        return {
          group: row.day === today ? '今天' : row.day === yesterday ? '昨天' : String(row.day || ''),
          // 收入标绿；支出保持常态——每笔支出都标红，整页红等于没有重点。
          tone: isIncome ? 'in' : '',
          title: row.category || '未分类',
          sub: [kindLabel(row.kind), stamp(row.at), row.note ? row.note : ''].filter(Boolean).join(' · '),
          amount: (isIncome ? '+' : '-') + money(row.amount) + ' 元',
          fields: [
            { label: '金额', value: money(row.amount) + ' 元' },
            { label: '方向', value: kindLabel(row.kind) },
            { label: '分类', value: row.category || '—' },
            { label: '日期', value: row.day || '—' },
            { label: '备注', value: row.note || '—' },
          ],
          actions: [
            {
              action: 'remove',
              label: '删除',
              confirm: '删除后不能恢复，本月合计会跟着变。',
              values: { id: row.id },
            },
          ],
        }
      }),
      // 分类候选来自设置，表单下拉直接用首页返回的这一份。
      options: { category: CATEGORIES.map((name) => ({ value: name, label: name })) },
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的流水' : '还没有流水',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点「记一笔」选收入或支出、填金额和分类；今天的收支会上到顶部。',
      },
      hint: rows.length ? '本月结余 ' + money(balance) + ' 元。' : '',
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
  const kind = text(body.kind, 12) || 'expense'
  if (!KINDS.includes(kind)) {
    return { status: 400, body: { error: 'kind 只能是 income / expense' } }
  }
  // 金额只收正数：方向由 kind 表达，「负的支出」这种写法会让合计两处都算错。
  const amount = Math.round(Number(body.amount) * 100) / 100
  if (!Number.isFinite(amount) || !(amount > 0)) {
    return { status: 400, body: { error: '金额要大于 0' } }
  }
  if (amount > MAX_AMOUNT) {
    return { status: 400, body: { error: '单笔金额不能超过 ' + MAX_AMOUNT + ' 元' } }
  }
  const category = text(body.category, 12)
  if (!category) return { status: 400, body: { error: '请选择分类' } }
  if (!CATEGORIES.includes(category)) {
    return { status: 400, body: { error: '分类只能是：' + CATEGORIES.join('、') } }
  }
  const today = dayOf(new Date())
  const day = text(body.day, 10) || today
  if (!isValidDay(day)) return { status: 400, body: { error: '日期格式应是 YYYY-MM-DD' } }
  if (day > today) return { status: 400, body: { error: '不能给未来的日期记账' } }
  const at = new Date().toISOString()
  const row = {
    id: newId(),
    kind: kind,
    amount: amount,
    category: category,
    day: day,
    note: text(body.note, 200),
    requestId: requestId,
    at: at,
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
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
  if (route === 'remove') return remove(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '收支记账',
  description: '每天记收入与支出，首页看今日收支和本月结余',
  icon: '💰',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 30 },
  refreshSeconds: 60,
  actions: [
    {
      id: 'add',
      label: '记一笔',
      route: 'add',
      method: 'POST',
      requestId: true,
      fields: [
        {
          key: 'kind',
          label: '方向',
          type: 'select',
          default: 'expense',
          options: [
            { value: 'income', label: '收入' },
            { value: 'expense', label: '支出' },
          ],
        },
        { key: 'amount', label: '金额（元）', type: 'money', required: true, min: 0.01, max: 1000000 },
        {
          key: 'category',
          label: '分类',
          type: 'select',
          required: true,
          hint: '候选项来自插件设置里的「分类」，默认六个',
        },
        { key: 'day', label: '日期', type: 'date', hint: '不填就是今天；不能选未来' },
        { key: 'note', label: '备注', type: 'text', hint: '付款人、单号、用途' },
      ],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '确认删除这笔流水？删除后本月合计会跟着变。',
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
  ],
}

export const expenseTemplate: PluginTemplate = {
  id: 'app-expense',
  kind: 'app',
  name: '应用：收支记账',
  summary: '记收入与支出，首页看今日收支与本月结余，分类可配。',
  about:
    '适合门店、工作室的日常现金流水：每笔记方向、金额、分类和日期，' +
    '首页顶部直接给出今日收入、今日支出和本月结余；分类在插件设置里按自己的业务改。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '记账首页：今日收支/本月结余、按日期分组的流水（分页），并返回分类候选',
    },
    {
      method: 'POST',
      path: 'add',
      auth: 'required',
      permission: 'app:write',
      description: '记一笔收入或支出（金额大于 0、不能记未来日期）',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除一笔流水（写墓碑行）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  // 分类跟着业务走：诊所是「诊费/材料」，餐馆是「食材/房租」。
  settings: [
    {
      key: 'categories',
      label: '收支分类',
      type: 'text',
      placeholder: '诊费,材料,房租,水电,工资,其他',
      description: '用逗号分隔，最多 12 项；留空用默认六项。保存后立即生效。',
    },
  ],
}
