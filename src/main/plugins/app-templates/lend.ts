import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：借还登记（借出 / 归还 / 超期）。
 *
 * 演示的是**一件事有前后两个状态，而状态来自动作而不是重新填表**：
 * 借出时登记条目与预计归还日，归还时只补「哪天还的、还回来什么状态」。
 * 用户不用再选一次自己刚才借的是什么，也不用记住 id。
 *
 * 第二件是**把「有没有超期」算给用户看**：只记日期的话，谁都能记，但没人会去
 * 比对今天有没有过预计归还日。首页直接在借件数旁提示超期件数和最早那件，
 * 红字一眼能看到。
 *
 * 归还状态用下拉（完好/损坏/丢失）而不是一个开关：「丢了」和「还回来但坏了」
 * 是两种完全不同的后续处理，用一个布尔值会把它们糊成一种。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 借还登记。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一件物品的一个版本，同 id 后写覆盖先写。
 * 归还不是新开一条，而是给同一条补上 returned / backState / backNote，
 * 这样「这件东西经历了什么」在原记录上就能读完。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 30
const MAX_LIMIT = 100
const BACK_STATES = ['good', 'broken', 'lost']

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

function timeOf(iso) {
  return String(iso || '').slice(11, 16)
}

function isValidDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parts = value.split('-').map((item) => Number(item))
  const probe = new Date(parts[0], parts[1] - 1, parts[2])
  return dayOf(probe) === value
}

function daysBetween(from, to) {
  // 按本地日历日算天数差，不用毫秒差：夏令时那天会差出一小时，除不尽就进位错一天。
  const a = new Date(from + 'T00:00:00')
  const b = new Date(to + 'T00:00:00')
  return Math.round((b.getTime() - a.getTime()) / 86400000)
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

function isOut(row, today) {
  // 只对「还没还」的判超期：已还的记录哪怕晚还了，也不再是待办。
  return !row.returned && Boolean(row.due) && row.due < today
}

function backLabel(state) {
  if (state === 'broken') return '还回来时已损坏'
  if (state === 'lost') return '丢失'
  return '完好归还'
}

async function home(params) {
  const body = (params && params.body) || {}
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const today = dayOf(new Date())
  const month = today.slice(0, 7)
  const keyword = text(body.keyword, 40).toLowerCase()
  const rows = (await readRows()).sort((a, b) => String(b.day).localeCompare(String(a.day)))
  const open = rows.filter((row) => !row.returned)
  const late = open.filter((row) => isOut(row, today)).sort((a, b) => String(a.due).localeCompare(String(b.due)))
  // 找「谁还拿着 3 号电钻」或按人搜都要能用，且必须搜全量而不是当前页。
  const seen = keyword
    ? rows.filter((row) =>
        [row.item, row.who, row.note, row.backNote, row.day, row.due].join(' ').toLowerCase().includes(keyword),
      )
    : rows
  const page = seen.slice(offset, offset + limit)
  return {
    status: 200,
    body: {
      summary: [
        { label: '在借', value: String(open.length), tone: open.length ? 'out' : 'in' },
        { label: '超期', value: String(late.length), tone: late.length ? 'out' : 'in' },
        { label: '本月借出', value: String(rows.filter((row) => String(row.day).slice(0, 7) === month).length) },
      ],
      items: page.map((row) => ({
        group: row.day,
        title: row.item,
        sub:
          (row.returned ? backLabel(row.backState) : isOut(row, today) ? '超期未还' : '在借') +
          ' · ' +
          row.who +
          (row.due && !row.returned ? ' · 约定 ' + row.due + ' 还' : ''),
        tone: row.returned ? 'in' : isOut(row, today) ? 'out' : undefined,
        fields: [
          { label: '物品', value: row.item },
          { label: '借给', value: row.who },
          { label: '借出日', value: row.day + (timeOf(row.at) ? ' ' + timeOf(row.at) : '') },
          { label: '约定归还', value: row.due || '—' },
          { label: '实际归还', value: row.returned || '—' },
          { label: '归还状态', value: row.returned ? backLabel(row.backState) : '—' },
          { label: '归还备注', value: row.backNote || '—' },
          { label: '借出备注', value: row.note || '—' },
        ],
        actions: row.returned
          ? []
          : [
              {
                action: 'give',
                label: '归还',
                values: { id: row.id },
              },
            ],
      })),
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的借出记录' : '还没有借出记录',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点「借出登记」，写上物品和借给谁；还回来时点那行上的「归还」。',
      },
      hint: late.length
        ? late[0].item + ' 已经超期 ' + daysBetween(late[0].due, today) + ' 天，先问一下 ' + late[0].who + '。'
        : open.length
          ? '在借 ' + open.length + ' 件，还没有超期的。'
          : '手上没有借出去的东西。',
    },
  }
}

async function lend(body) {
  const item = text(body.item, 60)
  if (!item) return { status: 400, body: { error: '请填写借出的物品' } }
  const who = text(body.who, 40)
  if (!who) return { status: 400, body: { error: '请填写借给谁' } }
  const today = dayOf(new Date())
  const day = text(body.day, 10) || today
  if (!isValidDay(day)) return { status: 400, body: { error: '日期格式应是 YYYY-MM-DD' } }
  if (day > today) return { status: 400, body: { error: '借出日不能是未来' } }
  const due = text(body.due, 10)
  if (due) {
    if (!isValidDay(due)) return { status: 400, body: { error: '约定归还日格式应是 YYYY-MM-DD' } }
    // 约定归还日早于借出日，一定是把两个日期填反了。
    if (due < day) return { status: 400, body: { error: '约定归还日不能早于借出日' } }
  }
  const rows = await readRows()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = rows.find((row) => row.requestId === requestId)
    if (seen) return { status: 200, body: { row: seen, duplicated: true } }
  }
  // 同一件东西不会同时借给两个人：在借里已经有的物品直接拦下，
  // 否则「这件到底在谁手上」就永远说不清。
  const open = rows.find((row) => !row.returned && row.item === item)
  if (open) {
    return {
      status: 409,
      body: {
        error: '「' + item + '」还在 ' + open.who + ' 手上（' + open.day + ' 借出），先登记归还再借。',
        conflict: open,
      },
    }
  }
  const row = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    item: item,
    who: who,
    day: day,
    due: due,
    note: text(body.note, 200),
    returned: '',
    backState: '',
    backNote: '',
    requestId: requestId,
    at: new Date().toISOString(),
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
}

async function give(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  const state = text(body.state, 10) || 'good'
  if (!BACK_STATES.includes(state)) {
    return { status: 400, body: { error: '归还状态只能是 ' + BACK_STATES.join(' / ') } }
  }
  const today = dayOf(new Date())
  const day = text(body.day, 10) || today
  if (!isValidDay(day)) return { status: 400, body: { error: '日期格式应是 YYYY-MM-DD' } }
  if (day > today) return { status: 400, body: { error: '归还日不能是未来' } }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  if (!found) return { status: 404, body: { error: '这条借出记录不存在' } }
  // 重复归还不是错误，返回已有结果：用户点两次不该多出一条。
  if (found.returned) {
    return { status: 200, body: { row: found, duplicated: true, reason: '这件已经还过了' } }
  }
  if (day < found.day) return { status: 400, body: { error: '归还日不能早于借出日' } }
  const row = Object.assign({}, found, {
    returned: day,
    backState: state,
    backNote: text(body.backNote, 200),
    at: new Date().toISOString(),
  })
  await writeRow(row)
  return { status: 200, body: { row: row } }
}

async function request(params) {
  const route = String((params && params.route && params.route.path) || '')
  const body = (params && params.body) || {}
  if (route === 'home') return home(params)
  if (route === 'lend') return lend(body)
  if (route === 'give') return give(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '借还登记',
  description: '登记借出与归还，超期自动标红，同件物品不会同时借给两个人',
  icon: '🔁',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 30 },
  actions: [
    {
      id: 'lend',
      label: '借出登记',
      route: 'lend',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'item', label: '物品', type: 'text', required: true, hint: '名称要能唯一认出这件东西，例如「3 号电钻」' },
        { key: 'who', label: '借给谁', type: 'text', required: true, hint: '姓名或部门' },
        { key: 'day', label: '借出日', type: 'date', hint: '不填就是今天' },
        { key: 'due', label: '约定归还日', type: 'date', hint: '可留空；填了就按这个日期算超期' },
        { key: 'note', label: '备注', type: 'textarea', hint: '用途、押金、配件' },
      ],
    },
    {
      id: 'give',
      label: '归还',
      route: 'give',
      method: 'POST',
      scope: 'row',
      requestId: true,
      fields: [
        { key: 'id', label: '记录', type: 'hidden' },
        { key: 'day', label: '归还日', type: 'date', hint: '不填就是今天' },
        {
          key: 'state',
          label: '归还状态',
          type: 'select',
          required: true,
          default: 'good',
          options: [
            { value: 'good', label: '完好' },
            { value: 'broken', label: '损坏' },
            { value: 'lost', label: '丢失' },
          ],
        },
        { key: 'backNote', label: '归还备注', type: 'textarea', hint: '损坏描述、赔偿约定' },
      ],
    },
  ],
}

export const lendTemplate: PluginTemplate = {
  id: 'app-lend',
  kind: 'app',
  name: '应用：借还登记',
  summary: '记借出与归还，超期自动标红，同一件东西不会同时借给两个人。',
  about:
    '适合工具、设备、器材、图书这类「借出去要还回来」的东西：借出时写物品和借给谁，' +
    '可约定归还日；还回来时点行上的「归还」，标完好/损坏/丢失。首页直接显示在借与' +
    '超期件数，最早超期的那件会提示去找谁。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '借还首页：在借、超期、本月借出，按日期倒序的记录（分页）',
    },
    {
      method: 'POST',
      path: 'lend',
      auth: 'required',
      permission: 'app:write',
      description: '登记一次借出；同一物品仍在借时返回 409 并带上那条记录',
    },
    {
      method: 'POST',
      path: 'give',
      auth: 'required',
      permission: 'app:write',
      description: '登记归还（日期、完好/损坏/丢失），重复提交返回已有结果',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
}
