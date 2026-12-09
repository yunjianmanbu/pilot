import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：库存台账（入库 / 出库）。
 *
 * 它演示的是**候选项由插件在运行时给出**：物料是会变的，写死在 app.json 的
 * `options` 里就得每次加物料都改协议文件。这里 `home` 返回
 * `options.item = [{ value: 物料 id, label: 名称 }]`，出入库表单的下拉直接从
 * 首页数据来，加完物料立刻就能选。
 *
 * 第二件事是**拒绝不合理操作**：出库数量超过现有库存时返回错误并带上当前数量，
 * 而不是把库存记成负数——负数库存查起来比报错贵得多。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 库存台账。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一条物料的一个版本，同 id 后写覆盖先写。
 * 出入库记在 moves.jsonl 里，同样是只追加的日志：库存算错了还能回去看是哪一笔。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const MOVES = 'moves.jsonl'
const PAGE_SIZE = 20
const MAX_LIMIT = 100
const DIRECTIONS = [
  { value: 'in', label: '入库' },
  { value: 'out', label: '出库' },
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

function amount(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.min(1000000, Math.round(n * 100) / 100)
}

async function readLog(file) {
  let raw = ''
  try {
    raw = await readFile(join(stateDir, file), 'utf8')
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
  for (const row of await readLog(FILE)) {
    if (!row || typeof row !== 'object' || !row.id) continue
    if (row.deleted) map.delete(row.id)
    else map.set(row.id, row)
  }
  return [...map.values()]
}

async function writeRow(row) {
  await appendFile(join(stateDir, FILE), JSON.stringify(row) + '\n', 'utf8')
}

function fmt(value) {
  return String(Math.round(Number(value || 0) * 100) / 100)
}

async function home(params) {
  const body = (params && params.body) || {}
  const keyword = text(body.keyword, 40).toLowerCase()
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const rows = (await readRows()).sort((a, b) => String(a.name).localeCompare(String(b.name)))
  const seen = keyword
    ? rows.filter((row) => [row.name, row.category, row.unit].join(' ').toLowerCase().includes(keyword))
    : rows
  const page = seen.slice(offset, offset + limit)
  const low = rows.filter((row) => Number(row.qty) <= Number(row.lowAt || 0))
  return {
    status: 200,
    body: {
      summary: [
        { label: '物料', value: String(rows.length) },
        { label: '低于库存线', value: String(low.length), tone: low.length ? 'out' : 'in' },
      ],
      items: page.map((row) => {
        const empty = Number(row.qty) <= 0
        return {
          group: row.category || '未分类',
          // 有库存是常态，用 in 标绿会让整页变绿；只有告急和清零才上色。
          tone: empty ? 'out' : Number(row.qty) <= Number(row.lowAt || 0) ? 'out' : '',
          title: row.name,
          sub: (row.category || '未分类') + ' · 库存线 ' + fmt(row.lowAt),
          amount: fmt(row.qty) + (row.unit ? ' ' + row.unit : ''),
          fields: [
            { label: '当前库存', value: fmt(row.qty) + (row.unit ? ' ' + row.unit : '') },
            { label: '低库存线', value: fmt(row.lowAt) },
            { label: '最近变动', value: String(row.lastMoveAt || '').slice(0, 16).replace('T', ' ') || '—' },
            { label: '建档时间', value: String(row.at).slice(0, 16).replace('T', ' ') },
          ],
          actions: [
            {
              action: 'remove',
              label: '删除',
              confirm: '删除后不能恢复，历史出入库记录也会一起隐藏。',
              values: { id: row.id },
            },
          ],
        }
      }),
      // 出入库表单的物料下拉：物料是运行时数据，不能写死在 app.json 里。
      options: { item: rows.map((row) => ({ value: row.id, label: row.name })) },
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的物料' : '还没有物料',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点下面的「新增物料」建档，之后用「出入库」改数量。',
      },
      hint: low.length ? '有 ' + low.length + ' 种物料低于库存线，该补货了。' : '',
    },
  }
}

async function addItem(body) {
  const name = text(body.name, 60)
  if (!name) return { status: 400, body: { error: '物料名称不能为空' } }
  const rows = await readRows()
  if (rows.some((row) => row.name === name)) {
    return { status: 400, body: { error: '已经有同名物料：' + name } }
  }
  const at = new Date().toISOString()
  const row = {
    id: newId(),
    name: name,
    category: text(body.category, 20) || '未分类',
    unit: text(body.unit, 8),
    qty: amount(body.qty, 0),
    lowAt: amount(body.lowAt, 0),
    at: at,
    lastMoveAt: '',
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
}

async function move(body) {
  const id = text(body.item, 64)
  if (!id) return { status: 400, body: { error: '请选择物料' } }
  const direction = text(body.direction, 8)
  if (!DIRECTIONS.some((item) => item.value === direction)) {
    return { status: 400, body: { error: 'direction 只能是 in / out' } }
  }
  const qty = amount(body.qty, 0)
  if (!(qty > 0)) return { status: 400, body: { error: '数量要大于 0' } }
  const rows = await readRows()
  const existing = rows.find((row) => row.id === id)
  if (!existing) return { status: 404, body: { error: '这个物料不在了，刷新后再试' } }
  const requestId = text(body.requestId, 96)
  if (requestId) {
    // 重试不重复加减：手机断网后用户会再点一次，账不能算两笔。
    const seen = (await readLog(MOVES)).filter((row) => row && row.requestId === requestId)
    if (seen.length) return { status: 200, body: { row: existing, duplicated: true } }
  }
  const next = direction === 'out' ? Number(existing.qty) - qty : Number(existing.qty) + qty
  if (next < 0) {
    // 不让库存变负数：报错并带当前数量，用户自己决定改成多少。
    return {
      status: 409,
      body: { error: '库存只有 ' + fmt(existing.qty) + '，不能出库 ' + fmt(qty), qty: existing.qty },
    }
  }
  const at = new Date().toISOString()
  const row = Object.assign({}, existing, { qty: Math.round(next * 100) / 100, lastMoveAt: at })
  await writeRow(row)
  await appendFile(
    join(stateDir, MOVES),
    JSON.stringify({
      id: existing.id,
      name: existing.name,
      direction: direction,
      qty: qty,
      note: text(body.note, 200),
      at: at,
      requestId: requestId,
    }) + '\n',
    'utf8',
  )
  return { status: 200, body: { row: row } }
}

async function remove(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  await writeRow({ id: id, deleted: true, at: new Date().toISOString() })
  return { status: 200, body: { removed: id } }
}

async function movements(params) {
  const id = text((params && params.body && params.body.id) || '', 64)
  const all = (await readLog(MOVES)).filter((row) => row && (!id || row.id === id))
  return {
    status: 200,
    body: {
      items: all.slice(-50).reverse().map((row) => ({
        title: row.name + ' ' + (row.direction === 'out' ? '出库' : '入库') + ' ' + fmt(row.qty),
        sub: String(row.at).slice(0, 16).replace('T', ' ') + (row.note ? ' · ' + row.note : ''),
      })),
      total: all.length,
    },
  }
}

async function request(params) {
  const route = String((params && params.route && params.route.path) || '')
  const body = (params && params.body) || {}
  if (route === 'home') return home(params)
  if (route === 'add') return addItem(body)
  if (route === 'move') return move(body)
  if (route === 'remove') return remove(body)
  if (route === 'moves') return movements(params)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '库存台账',
  description: '物料建档 + 出入库流水，低于库存线的自动标红',
  icon: '📦',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 20 },
  refreshSeconds: 30,
  actions: [
    {
      id: 'add',
      label: '新增物料',
      route: 'add',
      method: 'POST',
      fields: [
        { key: 'name', label: '物料名称', type: 'text', required: true, hint: '同名物料只能建一个' },
        { key: 'category', label: '分类', type: 'text', hint: '例如 耗材 / 药品 / 备件' },
        { key: 'unit', label: '单位', type: 'text', hint: '件、箱、瓶，可以不填' },
        { key: 'qty', label: '当前库存', type: 'number', min: 0, default: 0 },
        { key: 'lowAt', label: '低库存线', type: 'number', min: 0, default: 0, hint: '低于这个数就在列表里标红' },
      ],
    },
    {
      id: 'move',
      label: '出入库',
      route: 'move',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'item', label: '物料', type: 'select', required: true, hint: '列表里的物料会出现在这里' },
        {
          key: 'direction',
          label: '方向',
          type: 'select',
          default: 'in',
          options: [
            { value: 'in', label: '入库' },
            { value: 'out', label: '出库' },
          ],
        },
        { key: 'qty', label: '数量', type: 'number', required: true, min: 0, hint: '出库超过现有库存会被拒绝' },
        { key: 'note', label: '备注', type: 'text', hint: '单号、经手人' },
      ],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '确认删除这个物料？删除后不能恢复。',
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
  ],
}

export const stockTemplate: PluginTemplate = {
  id: 'app-stock',
  kind: 'app',
  name: '应用：库存台账',
  summary: '物料建档 + 出入库，物料下拉来自实时数据，低于库存线标红。',
  about:
    '适合耗材、药品、备件的小库房：先建物料（名称、单位、当前库存、低库存线），' +
    '之后每次收货或领用记一笔出入库；数量不足会当场拒绝，不会出现负库存。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '库存首页：关键词、offset、limit，并返回出入库表单用的物料候选',
    },
    {
      method: 'POST',
      path: 'add',
      auth: 'required',
      permission: 'app:write',
      description: '新增物料（同名拒绝）',
    },
    {
      method: 'POST',
      path: 'move',
      auth: 'required',
      permission: 'app:write',
      description: '入库或出库一笔，出库超过库存返回 409',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除物料（写墓碑行）',
    },
    {
      method: 'POST',
      path: 'moves',
      auth: 'required',
      permission: 'app:read',
      description: '最近 50 条出入库流水，可按物料 id 过滤',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
}
