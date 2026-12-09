import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：欠款对账。
 *
 * 收支记账记的是「今天收了多少」，管不了「张三还欠我 3000，已经还了 1200」。
 * 这套模板管的是**一笔欠款从发生到结清**：
 *
 * 1. **金额按分算**：`0.1 + 0.2` 这种浮点误差在「还了三次，余额对不对」上是
 *    会被用户当场发现的，所以内部一律用整数分，只在展示时转元。
 * 2. **不许超付**：登记收款超过未结余额会被拒绝并返回余额——多出来的钱要么是
 *    记错单，要么是预收，两者都不该悄悄吞掉。
 * 3. **结清由余额决定，不由人点**：还满自动结清并记下时间；结清后再登记收款
 *    也会被拒绝，避免「这笔到底还欠不欠」两处说法不一致。
 *
 * 它和收支记账的分工：流水是「已经发生的钱」，这里是「还欠着的钱」，所以有
 * 未结合计、逾期天数、多次还款；结清那天才该在流水里记一笔，两边不重复记账。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 欠款对账。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一条记录的一个版本，同 id 后写覆盖先写。
 * 金额内部全用整数分（totalCents / paidCents），日志里也是分，避免浮点累加误差。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 20
const MAX_LIMIT = 100
/** 单笔上限 1000 万元：超过这个数多半是把分当元填了。 */
const MAX_CENTS = 1000000000
const DIRECTIONS = ['receivable', 'payable']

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

function pad(n) {
  return String(n).padStart(2, '0')
}

function dayOf(date) {
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

function monthOf(date) {
  return dayOf(date).slice(0, 7)
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

function isValidDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1900 || year > 2999) return false
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

function dayAt(day) {
  const parts = String(day).split('-')
  return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])).getTime()
}

function daysBetween(from, to) {
  return Math.round((dayAt(to) - dayAt(from)) / 86400000)
}

/** 分 → 元，固定两位小数：界面上「3000」和「3000.00」是两种读法，统一后者。 */
function money(cents) {
  const value = Math.round(Number(cents) || 0)
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  return sign + Math.floor(abs / 100) + '.' + pad(abs % 100)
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

function totalOf(row) {
  return Math.max(0, Math.round(Number(row.totalCents) || 0))
}

function paidOf(row) {
  return Math.max(0, Math.round(Number(row.paidCents) || 0))
}

function restOf(row) {
  return Math.max(0, totalOf(row) - paidOf(row))
}

function isClosed(row) {
  if (row.closed) return true
  const total = totalOf(row)
  return total > 0 && paidOf(row) >= total
}

function directionLabel(value) {
  return value === 'payable' ? '应付' : '应收'
}

function overdueDays(row, today) {
  if (isClosed(row) || !row.due) return 0
  const days = daysBetween(String(row.due), today)
  return days > 0 ? days : 0
}

function sortRows(rows, today) {
  const rank = (row) => (overdueDays(row, today) > 0 ? 0 : isClosed(row) ? 2 : 1)
  return rows.slice().sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== rb) return ra - rb
    if (ra === 2) return String(b.closedAt || '').localeCompare(String(a.closedAt || ''))
    // 未结清：有约定日的按日期升序，没写约定日的沉到最后。
    const da = String(a.due || '9999-12-31')
    const db = String(b.due || '9999-12-31')
    if (da !== db) return da.localeCompare(db)
    return String(a.at || '').localeCompare(String(b.at || ''))
  })
}

async function home(params) {
  const body = (params && params.body) || {}
  const keyword = text(body.keyword, 40).toLowerCase()
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const today = dayOf(new Date())
  const month = monthOf(new Date())
  const rows = await readRows()
  const matched = keyword
    ? rows.filter((row) =>
        [row.who, row.item, row.note].join(' ').toLowerCase().includes(keyword),
      )
    : rows
  const page = sortRows(matched, today).slice(offset, offset + limit)

  let receivable = 0
  let payable = 0
  let receivedThisMonth = 0
  let overdue = 0
  for (const row of rows) {
    if (isClosed(row)) continue
    if (row.direction === 'payable') payable += restOf(row)
    else receivable += restOf(row)
    if (overdueDays(row, today) > 0) overdue += 1
  }
  // 本月已收只算「应收」方向：应付那边的还款是支出，放进这里会和流水对不上。
  for (const row of rows) {
    if (row.direction === 'payable') continue
    const payments = Array.isArray(row.payments) ? row.payments : []
    for (const payment of payments) {
      if (!payment || !payment.at) continue
      if (String(payment.at).slice(0, 7) !== month) continue
      receivedThisMonth += Math.max(0, Math.round(Number(payment.cents) || 0))
    }
  }

  const worst = sortRows(
    rows.filter((row) => overdueDays(row, today) > 0),
    today,
  )[0]
  return {
    status: 200,
    body: {
      summary: [
        { label: '应收未结', value: money(receivable) },
        { label: '应付未结', value: money(payable) },
        { label: '逾期未结', value: String(overdue), tone: overdue ? 'out' : 'in' },
      ],
      items: page.map((row) => {
        const total = totalOf(row)
        const paid = paidOf(row)
        const rest = restOf(row)
        const late = overdueDays(row, today)
        const closed = isClosed(row)
        const payments = Array.isArray(row.payments) ? row.payments : []
        const last = payments.length ? payments[payments.length - 1] : null
        const acts = []
        if (!closed) {
          acts.push({ action: 'pay', label: '登记收款', values: { id: row.id } })
        }
        acts.push({
          action: 'remove',
          label: '删除',
          confirm: '删除后不能恢复，收款记录一起消失。',
          values: { id: row.id },
        })
        return {
          group: closed ? '已结清' : late > 0 ? '已逾期' : '未结清',
          tone: closed ? 'in' : late > 0 ? 'out' : '',
          title: row.who,
          sub: [
            directionLabel(row.direction) + ' ' + money(total) + ' 元',
            closed ? '已结清' : '未结 ' + money(rest) + ' 元',
            late > 0 ? '逾期 ' + late + ' 天' : '',
          ]
            .filter(Boolean)
            .join(' · '),
          fields: [
            { label: '事由', value: row.item || '—' },
            { label: '方向', value: directionLabel(row.direction) },
            { label: '总额', value: money(total) + ' 元' },
            { label: '已收付', value: money(paid) + ' 元' },
            { label: '未结', value: money(rest) + ' 元' },
            { label: '约定结清日', value: row.due || '—' },
            { label: '逾期', value: late > 0 ? late + ' 天' : '—' },
            { label: '还款笔数', value: String(payments.length) },
            {
              label: '最近一笔',
              value: last ? money(last.cents) + ' 元' + (last.note ? '（' + last.note + '）' : '') : '—',
            },
            { label: '结清时间', value: row.closedAt ? String(row.closedAt).slice(0, 10) : '—' },
            { label: '备注', value: row.note || '—' },
          ],
          actions: acts,
        }
      }),
      options: {},
      more: offset + page.length < matched.length,
      total: matched.length,
      empty: {
        title: keyword ? '没有匹配的欠款' : '还没有欠款记录',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点「记一笔」填对方、事由和金额；收到钱后在行里点「登记收款」。',
      },
      hint: worst
        ? '有 ' +
          overdue +
          ' 笔已逾期，最久一笔「' +
          worst.who +
          '」逾期 ' +
          overdueDays(worst, today) +
          ' 天，未结 ' +
          money(restOf(worst)) +
          ' 元。'
        : '本月已收 ' + money(receivedThisMonth) + ' 元。',
    },
  }
}

async function create(body) {
  const rows = await readRows()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = rows.find((row) => row.requestId === requestId)
    if (seen) return { status: 200, body: { row: seen, duplicated: true } }
  }
  const who = text(body.who, 40)
  if (!who) return { status: 400, body: { error: '请填写对方名称' } }
  const direction = text(body.direction, 12) || 'receivable'
  if (!DIRECTIONS.includes(direction)) {
    return { status: 400, body: { error: 'direction 只能是 receivable / payable' } }
  }
  const item = text(body.item, 100)
  if (!item) return { status: 400, body: { error: '请填写事由' } }
  // 金额只收正数：方向已经表达了「我欠」还是「欠我」，负数会让两个合计都算错。
  const cents = Math.round(Number(body.total) * 100)
  if (!Number.isFinite(cents) || !(cents > 0)) {
    return { status: 400, body: { error: '金额要大于 0' } }
  }
  if (cents > MAX_CENTS) {
    return { status: 400, body: { error: '单笔金额不能超过 ' + money(MAX_CENTS) + ' 元' } }
  }
  const due = text(body.due, 10)
  if (due && !isValidDay(due)) return { status: 400, body: { error: '约定结清日格式应是 YYYY-MM-DD' } }
  const at = new Date().toISOString()
  const row = {
    id: newId(),
    who: who,
    direction: direction,
    item: item,
    totalCents: cents,
    paidCents: 0,
    due: due,
    note: text(body.note, 200),
    payments: [],
    closed: false,
    requestId: requestId,
    at: at,
    updatedAt: at,
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
}

async function pay(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  if (!found) return { status: 404, body: { error: '记录不存在' } }
  // 幂等要先于「已结清」判定：网络重试的第二次请求必须在返回里看到 duplicated，
  // 而不是一句「已结清」——那会让手机端以为这笔钱没收进去。
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = (Array.isArray(found.payments) ? found.payments : []).find(
      (payment) => payment && payment.requestId === requestId,
    )
    if (seen) {
      return {
        status: 200,
        body: {
          row: found,
          rest: money(restOf(found)),
          closed: isClosed(found),
          duplicated: true,
        },
      }
    }
  }
  if (isClosed(found)) {
    return { status: 400, body: { error: '这笔已结清，不能再登记收款' } }
  }
  const cents = Math.round(Number(body.amount) * 100)
  if (!Number.isFinite(cents) || !(cents > 0)) {
    return { status: 400, body: { error: '收款金额要大于 0' } }
  }
  const rest = restOf(found)
  if (cents > rest) {
    return {
      status: 400,
      body: { error: '收款金额超过未结余额 ' + money(rest) + ' 元，请核对后再填' },
    }
  }
  const at = new Date().toISOString()
  const payments = Array.isArray(found.payments) ? found.payments.slice() : []
  payments.push({ cents: cents, at: at, note: text(body.note, 100), requestId: requestId })
  const paidCents = paidOf(found) + cents
  const closed = paidCents >= totalOf(found)
  const row = {
    ...found,
    paidCents: paidCents,
    payments: payments,
    closed: closed,
    closedAt: closed ? at : found.closedAt,
    updatedAt: at,
  }
  await writeRow(row)
  return { status: 200, body: { row: row, rest: money(restOf(row)), closed: closed } }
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
  if (route === 'create') return create(body)
  if (route === 'pay') return pay(body)
  if (route === 'remove') return remove(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '欠款对账',
  description: '谁还欠我多少、我欠谁多少；支持多次还款、自动结清、逾期天数',
  icon: '🧾',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 20 },
  actions: [
    {
      id: 'create',
      label: '记一笔',
      route: 'create',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'who', label: '对方', type: 'text', required: true, hint: '客户、供应商或同事的名字' },
        {
          key: 'direction',
          label: '方向',
          type: 'select',
          default: 'receivable',
          options: [
            { value: 'receivable', label: '应收（对方欠我）' },
            { value: 'payable', label: '应付（我欠对方）' },
          ],
        },
        { key: 'item', label: '事由', type: 'text', required: true, hint: '哪批货、哪次服务、哪张单' },
        { key: 'total', label: '金额（元）', type: 'money', required: true, min: 0.01, max: 10000000 },
        { key: 'due', label: '约定结清日', type: 'date', hint: '用来算逾期天数，可以不填' },
        { key: 'note', label: '备注', type: 'textarea', hint: '单号、约定方式、联系人' },
      ],
    },
    {
      id: 'pay',
      label: '登记收款',
      route: 'pay',
      method: 'POST',
      scope: 'row',
      requestId: true,
      fields: [
        { key: 'id', label: '记录', type: 'hidden' },
        {
          key: 'amount',
          label: '本次金额（元）',
          type: 'money',
          required: true,
          min: 0.01,
          max: 10000000,
          hint: '不能超过未结余额；还满自动结清',
        },
        { key: 'note', label: '说明', type: 'text', hint: '微信、现金、转账尾号' },
      ],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '确认删除？收款记录一起消失，不能恢复。',
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
  ],
}

export const debtTemplate: PluginTemplate = {
  id: 'app-debt',
  kind: 'app',
  name: '应用：欠款对账',
  summary: '应收应付台账：多次还款累加，超付拒绝，还满自动结清，首页给未结合计与逾期笔数。',
  about:
    '适合赊账、月结客户、供应商货款这类「先干活后收钱」的场景：登记对方、事由、' +
    '总额和约定结清日；每次收到钱点「登记收款」，插件累加已收、算未结，' +
    '还满自动结清并记时间。首页顶部是应收未结、应付未结和本月已收，' +
    '逾期的排在前面并标出逾期天数。金额内部按分计算，三笔 0.1 元也是准确的。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '欠款首页：关键词、offset、limit；逾期在前，未结清按约定日，已结清按结清时间倒序',
    },
    {
      method: 'POST',
      path: 'create',
      auth: 'required',
      permission: 'app:write',
      description: '登记一笔应收或应付',
    },
    {
      method: 'POST',
      path: 'pay',
      auth: 'required',
      permission: 'app:write',
      description: '登记一笔收款：不能超过未结余额，还满自动结清',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除一笔（写墓碑行，历史流水留在日志里）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  settings: [],
}
