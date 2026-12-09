import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：名录（客户 / 供应商 / 会员）。
 *
 * 为什么是这套字段：名录的全部需求就是「记住谁是谁 + 怎么联系 + 属于哪一类」，
 * 再多就是 CRM 了，该让用户在自己的插件里长，而不是塞进脚手架。
 *
 * 这套模板演示的三件事：
 * - 服务端搜索（`home.search`）：关键词发给插件，超过一页也能搜到老记录；
 * - 行内「修改」只预填四个短字段，备注不在里面——插件收到没传的键时保留原值，
 *   否则用户只改一个电话就会把 2000 字的备注清空；
 * - 删除写墓碑行，不重写整份文件。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 名录（客户 / 供应商 / 会员）。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行是某条记录的一个版本，同一个 id 后写的
 * 覆盖先写的，{ id, deleted: true } 表示删除。只追加、不重写整份文件，所以
 * 进程被强杀最多丢最后一行，两台手机同时写也不会互相覆盖。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 20
const MAX_LIMIT = 100
const CATEGORIES = [
  { value: 'customer', label: '客户' },
  { value: 'supplier', label: '供应商' },
  { value: 'other', label: '其他' },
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

function categoryLabel(value) {
  for (const item of CATEGORIES) {
    if (item.value === value) return item.label
  }
  return '其他'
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
      // 半行（上次写到一半被杀）跳过即可，不让一条坏行毁掉整份名录。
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

function stamp() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) +
    ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes())
}

async function home(params) {
  const body = (params && params.body) || {}
  const keyword = text(body.keyword, 40).toLowerCase()
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const rows = (await readRows()).sort((a, b) => String(b.at).localeCompare(String(a.at)))
  // 搜索在插件里做，不只在当前页里过滤：否则超出首页的老名录永远搜不到。
  const seen = keyword
    ? rows.filter((row) =>
        [row.name, row.phone, row.note, categoryLabel(row.category)]
          .join(' ')
          .toLowerCase()
          .includes(keyword),
      )
    : rows
  const page = seen.slice(offset, offset + limit)
  const month = new Date().toISOString().slice(0, 7)
  return {
    status: 200,
    body: {
      summary: [
        { label: '名录总数', value: String(rows.length) },
        {
          label: '本月新增',
          value: String(rows.filter((row) => String(row.at).slice(0, 7) === month).length),
        },
      ],
      items: page.map((row) => ({
        group: categoryLabel(row.category),
        title: row.name,
        sub: row.phone || categoryLabel(row.category),
        fields: [
          { label: '联系方式', value: row.phone || '—' },
          { label: '备注', value: row.note || '—' },
          { label: '建档时间', value: String(row.at).slice(0, 16).replace('T', ' ') },
        ],
        actions: [
          {
            action: 'edit',
            label: '修改',
            // 只带短字段：备注留在插件里，改电话不会把它冲掉。
            values: { id: row.id, name: row.name, category: row.category, phone: row.phone },
          },
          {
            action: 'remove',
            label: '删除',
            confirm: '删除后不能恢复。',
            values: { id: row.id },
          },
        ],
      })),
      // 这一页后面还有没有：客户端据此决定画不画「加载更多」。
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的名录' : '还没有名录',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点下面的「新增名录」建第一条；数据只存在这台电脑上。',
      },
      hint: '',
    },
  }
}

async function save(body) {
  const name = text(body.name, 60)
  if (!name) return { status: 400, body: { error: '名称不能为空' } }
  const rows = await readRows()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = rows.find((row) => row.requestId === requestId)
    // 手机网络超时后用户会再点一次：重发返回上次那条，不再记第二份。
    if (seen) return { status: 200, body: { row: seen, duplicated: true } }
  }
  const id = text(body.id, 64)
  const existing = id ? rows.find((row) => row.id === id) : null
  if (id && !existing) return { status: 404, body: { error: '这条名录不在了，刷新后再改' } }
  const category = text(body.category, 20)
  if (category && !CATEGORIES.some((item) => item.value === category)) {
    return { status: 400, body: { error: '分类只能是客户 / 供应商 / 其他' } }
  }
  const at = new Date().toISOString()
  const row = {
    id: existing ? existing.id : newId(),
    name: name,
    category: category || 'other',
    phone: typeof body.phone === 'string' ? text(body.phone, 40) : existing ? existing.phone : '',
    // 没传 note 就保留原值（行内「修改」故意不带它），传了空串才清空。
    note:
      typeof body.note === 'string'
        ? body.note.trim().slice(0, 2000)
        : existing
          ? existing.note || ''
          : '',
    requestId: requestId || (existing ? existing.requestId || '' : ''),
    at: existing ? existing.at : at,
    updatedAt: at,
  }
  await writeRow(row)
  return { status: existing ? 200 : 201, body: { row: row } }
}

async function remove(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  const rows = await readRows()
  if (!rows.some((row) => row.id === id)) {
    // 已经删过（或另一台手机先删了）：当作成功，别让用户对着报错反复点。
    return { status: 200, body: { removed: id, already: true } }
  }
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
  title: '名录',
  description: '客户、供应商、会员的名录：建档、按名字或电话搜索、改、删',
  icon: '📇',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 20 },
  actions: [
    {
      id: 'add',
      label: '新增名录',
      route: 'save',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'name', label: '名称', type: 'text', required: true, hint: '客户、供应商或会员的名字' },
        {
          key: 'category',
          label: '分类',
          type: 'select',
          default: 'customer',
          options: [
            { value: 'customer', label: '客户' },
            { value: 'supplier', label: '供应商' },
            { value: 'other', label: '其他' },
          ],
        },
        { key: 'phone', label: '联系方式', type: 'text', hint: '手机号或邮箱，可以不填' },
        { key: 'note', label: '备注', type: 'textarea', hint: '合作情况、跟进记录，最多 2000 字' },
      ],
    },
    {
      id: 'edit',
      label: '修改',
      route: 'save',
      method: 'POST',
      scope: 'row',
      fields: [
        { key: 'id', label: '记录', type: 'hidden' },
        { key: 'name', label: '名称', type: 'text', required: true },
        {
          key: 'category',
          label: '分类',
          type: 'select',
          options: [
            { value: 'customer', label: '客户' },
            { value: 'supplier', label: '供应商' },
            { value: 'other', label: '其他' },
          ],
        },
        { key: 'phone', label: '联系方式', type: 'text', input: 'tel' },
      ],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '确认删除这条名录？删除后不能恢复。',
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
  ],
}

export const directoryTemplate: PluginTemplate = {
  id: 'app-directory',
  kind: 'app',
  name: '应用：名录',
  summary: '客户 / 供应商 / 会员名录，带搜索、行内修改与删除。',
  about:
    '适合把人脉和往来单位记在一处：新建时填名称、分类、联系方式与备注，' +
    '之后按名字或电话搜回来，点一行就能改或删。数据只写在这台电脑的工作区里。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '名录首页：关键词、offset、limit，返回分页与总数',
    },
    {
      method: 'POST',
      path: 'save',
      auth: 'required',
      permission: 'app:write',
      description: '新增或修改一条名录（带 id 为修改，未传的键保留原值）',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除一条名录（写墓碑行）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
}
