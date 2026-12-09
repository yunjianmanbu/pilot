import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：抄表读数。
 *
 * 物业、房东、工厂、门店都会定期抄表（电表、水表、燃气表、加油机）。看起来只是
 * 「记一个数字」，真正难的地方在**这个数字只能往前走**：
 *
 * 1. **同一块表的新读数不能比上一次小**：打错一位（1234 写成 1324 或 214）在账上
 *     就是几十上百度的差额，宁可在录入时拦下来。判据按日期看两侧：不能低于更早
 *     记录的读数，也不能高于更晚记录的读数——补录旧日期时同样成立。
 * 2. **用量是算出来的，不是填进去的**：本次读数减上一次读数就是这段用量，让
 *     抄表人自己算，迟早会出现「用量和读数对不上」的账。
 * 3. **同一天同一块表只留一条**：抄错了当天再填一次就是修正，覆盖那一条而不是
 *     新增一条，否则这一天会出现两个用量。
 *
 * 它和巡检打卡的分工：巡检记的是「有没有做」，同一天同一项一次就够；抄表记的是
 * 「当前的数字」并且要和上一次比大小。它也不同于库存台账——库存管数量增减，
 * 这里管的是计量器具上的累加读数，只增不减。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 抄表读数。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一条抄表的一个版本，同 id 后写覆盖先写。
 * 修正当天抄错的读数就是覆盖那条 id，不新增——一天两条会让用量翻倍。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 20
const MAX_LIMIT = 100
const DEFAULT_METERS = ['电表', '水表']
const MAX_METERS = 12

let stateDir = '.'
let meters = DEFAULT_METERS.slice()

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function pad(n) {
  return String(n).padStart(2, '0')
}

function dayOf(date) {
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

function isDay(value) {
  if (!/^(\d{4})-(\d{2})-(\d{2})$/.test(value)) return false
  const parts = value.split('-').map(Number)
  const date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]))
  return (
    date.getUTCFullYear() === parts[0] &&
    date.getUTCMonth() === parts[1] - 1 &&
    date.getUTCDate() === parts[2]
  )
}

/** 表具清单按逗号 / 顿号 / 换行分开，去空去重，最多 12 项。 */
function parseMeters(value) {
  const raw = typeof value === 'string' ? value : ''
  const seen = new Set()
  const list = []
  for (const part of raw.split(/[,，、\n\r;；]+/)) {
    const name = part.trim().slice(0, 20)
    if (!name || seen.has(name)) continue
    seen.add(name)
    list.push(name)
    if (list.length >= MAX_METERS) break
  }
  return list
}

function applyConfig(config) {
  const list = parseMeters(config && config.meters)
  meters = list.length ? list : DEFAULT_METERS.slice()
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  applyConfig(params && params.config)
  await mkdir(stateDir, { recursive: true })
  return { ok: true, plugin: params && params.plugin ? params.plugin.id : null }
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

function readingOf(row) {
  const value = Number(row.reading)
  return Number.isFinite(value) ? value : 0
}

/** 同表具、日期不晚于本次的其他记录里最大的那个读数，就是本条的基线。 */
function baselineOf(rows, meter, day, selfId) {
  let best = null
  for (const row of rows) {
    if (row.meter !== meter || row.id === selfId) continue
    if (String(row.day) > day) continue
    const value = readingOf(row)
    if (best === null || value > best) best = value
  }
  return best
}

/** 日期更晚的记录里最小的读数：补录旧日期时，读数不能超过它后面那次。 */
function ceilingOf(rows, meter, day, selfId) {
  let best = null
  for (const row of rows) {
    if (row.meter !== meter || row.id === selfId) continue
    if (String(row.day) <= day) continue
    const value = readingOf(row)
    if (best === null || value < best) best = value
  }
  return best
}

function usageLabel(baseline, reading) {
  if (baseline === null || baseline === undefined) return '首次抄表'
  const used = reading - baseline
  return '用量 ' + used
}

function daysBetween(fromDay, toDay) {
  const from = Date.parse(fromDay + 'T00:00:00')
  const to = Date.parse(toDay + 'T00:00:00')
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0
  return Math.max(0, Math.round((to - from) / 86400000))
}

async function home(params) {
  const body = (params && params.body) || {}
  const keyword = text(body.keyword, 40).toLowerCase()
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const today = dayOf(new Date())
  const month = today.slice(0, 7)
  const all = await readRows()
  const rows = keyword
    ? all.filter((row) => (row.meter + ' ' + (row.note || '')).toLowerCase().includes(keyword))
    : all
  // 日期倒序；同一天再按表具名排，方便核对同一轮抄的几张表。
  const sorted = rows.slice().sort((a, b) => {
    const byDay = String(b.day || '').localeCompare(String(a.day || ''))
    if (byDay !== 0) return byDay
    return String(a.meter || '').localeCompare(String(b.meter || ''))
  })
  const page = sorted.slice(offset, offset + limit)
  const monthRows = all.filter((row) => String(row.day || '').slice(0, 7) === month)
  const doneThisMonth = new Set(monthRows.map((row) => row.meter))
  const pending = meters.filter((meter) => !doneThisMonth.has(meter))
  // 最久没抄的那块表：按最后一次抄表日期算，没抄过的排在最后。
  const lastByMeter = new Map()
  for (const row of all) {
    const day = String(row.day || '')
    if (!lastByMeter.has(row.meter) || day > lastByMeter.get(row.meter)) {
      lastByMeter.set(row.meter, day)
    }
  }
  let stale = null
  for (const meter of meters) {
    const last = lastByMeter.get(meter) || ''
    const gap = last ? daysBetween(last, today) : null
    if (stale === null) {
      stale = { meter: meter, last: last, gap: gap }
      continue
    }
    const staleGap = stale.gap === null ? Infinity : stale.gap
    const gap2 = gap === null ? Infinity : gap
    if (gap2 > staleGap) stale = { meter: meter, last: last, gap: gap }
  }

  return {
    status: 200,
    body: {
      summary: [
        {
          label: '本月未抄',
          value: String(pending.length),
          tone: pending.length ? 'out' : 'in',
        },
        { label: '本月已抄', value: String(monthRows.length) + ' 次' },
        { label: '表具', value: String(meters.length) },
      ],
      items: page.map((row) => {
        const reading = readingOf(row)
        const baseline = baselineOf(all, row.meter, String(row.day), row.id)
        return {
          group: row.meter,
          tone: 'adjust',
          title: row.meter + '：' + reading,
          sub: [String(row.day), usageLabel(baseline, reading), row.note || '']
            .filter(Boolean)
            .join(' · '),
          fields: [
            { label: '表具', value: row.meter },
            { label: '本次读数', value: String(reading) },
            { label: '上次读数', value: baseline === null ? '—' : String(baseline) },
            { label: '本次用量', value: baseline === null ? '—' : String(reading - baseline) },
            { label: '抄表日期', value: String(row.day) },
            { label: '备注', value: row.note || '—' },
          ],
          actions: [
            { action: 'edit', label: '改读数', values: { id: row.id } },
            {
              action: 'remove',
              label: '删除',
              confirm: '删除这条抄表？删掉后用量会按剩下的记录重算，不能恢复。',
              values: { id: row.id },
            },
          ],
        }
      }),
      options: { meter: meters.map((meter) => ({ value: meter, label: meter })) },
      more: offset + page.length < sorted.length,
      total: sorted.length,
      empty: {
        title: keyword ? '没有匹配的抄表记录' : '还没有抄表记录',
        hint: keyword
          ? '换个表具名或备注关键词试试。'
          : '点下面的「抄表」，选表具填读数和日期；读数不能比上次小，用量会自动算。',
      },
      hint: stale
        ? stale.last
          ? '最久没抄：' + stale.meter + '（上次 ' + stale.last + '，' + stale.gap + ' 天前）'
          : '还没抄过的表：' + stale.meter
        : '',
    },
  }
}

async function validate(body, selfId) {
  const rows = await readRows()
  const meter = text(body.meter, 20)
  if (!meter) return { error: '请选择表具' }
  if (!meters.includes(meter)) {
    return { error: '表具不在设置里：' + meter + '，可选 ' + meters.join(' / ') }
  }
  const reading = Number(body.reading)
  if (!Number.isFinite(reading) || reading < 0) return { error: '读数要填 0 或更大的整数' }
  if (!Number.isInteger(reading)) return { error: '读数只收整数，小数位不参与统计' }
  const today = dayOf(new Date())
  const day = text(body.day, 10) || today
  if (!isDay(day)) return { error: '抄表日期要写成 YYYY-MM-DD' }
  if (day > today) return { error: '不能给未来日期抄表，最多填到今天' }

  const baseline = baselineOf(rows, meter, day, selfId)
  const ceiling = ceilingOf(rows, meter, day, selfId)
  if (baseline !== null && reading < baseline) {
    return {
      error:
        meter + ' 读数不能倒退：' + day + ' 之前已经抄到 ' + baseline + '，这次填的是 ' + reading,
    }
  }
  if (ceiling !== null && reading > ceiling) {
    return {
      error:
        meter + ' 这次读数 ' + reading + ' 超过了之后那次抄表的 ' + ceiling + '，请先改后面那条',
    }
  }
  return { row: { meter: meter, reading: reading, day: day, baseline: baseline } }
}

async function record(body) {
  const rows = await readRows()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = rows.find((row) => row.requestId === requestId)
    if (seen) return { status: 200, body: { row: seen, duplicated: true } }
  }
  const checked = await validate(body, '')
  if (checked.error) return { status: 400, body: { error: checked.error } }
  const day = checked.row.day
  const meter = checked.row.meter
  // 同一天同一块表再填一次就是修正：复用那条的 id，别让它变成两条用量。
  const sameDay = rows.find((row) => row.meter === meter && String(row.day) === day)
  const at = new Date().toISOString()
  const row = {
    id: sameDay ? sameDay.id : newId(),
    meter: meter,
    reading: checked.row.reading,
    day: day,
    note: typeof body.note === 'string' ? body.note.trim().slice(0, 2000) : sameDay ? sameDay.note || '' : '',
    requestId: requestId || (sameDay ? sameDay.requestId || '' : ''),
    at: sameDay ? sameDay.at || at : at,
    updatedAt: at,
  }
  await writeRow(row)
  return {
    status: sameDay ? 200 : 201,
    // 基线一起返回：录入后能当场看到「用量 N」，不用再拉一次首页。
    body: { row: row, baseline: checked.row.baseline, corrected: Boolean(sameDay) },
  }
}

async function edit(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少抄表记录标识' } }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  if (!found) return { status: 404, body: { error: '这条抄表记录不在了，刷新后再试' } }
  // 表具与日期一并允许改，所以校验要排除自己那条（否则会和自己比）。
  const checked = await validate(
    {
      meter: text(body.meter, 20) || found.meter,
      reading: body.reading === undefined || body.reading === '' ? found.reading : body.reading,
      day: text(body.day, 10) || found.day,
    },
    id,
  )
  if (checked.error) return { status: 400, body: { error: checked.error } }
  const at = new Date().toISOString()
  const row = Object.assign({}, found, {
    meter: checked.row.meter,
    reading: checked.row.reading,
    day: checked.row.day,
    note: body.note === undefined ? found.note || '' : String(body.note).trim().slice(0, 2000),
    updatedAt: at,
  })
  await writeRow(row)
  return { status: 200, body: { row: row } }
}

async function remove(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少抄表记录标识' } }
  await writeRow({ id: id, deleted: true, at: new Date().toISOString() })
  return { status: 200, body: { removed: id } }
}

async function request(params) {
  const route = String((params && params.route && params.route.path) || '')
  const body = (params && params.body) || {}
  if (route === 'home') return home(params)
  if (route === 'record') return record(body)
  if (route === 'edit') return edit(body)
  if (route === 'remove') return remove(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '抄表读数',
  description: '电表水表燃气表定期抄数；读数只增不减，用量自动按上次算',
  icon: '📟',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 20 },
  actions: [
    {
      id: 'record',
      label: '抄表',
      route: 'record',
      method: 'POST',
      requestId: true,
      fields: [
        {
          key: 'meter',
          label: '表具',
          type: 'select',
          required: true,
          hint: '候选项来自设置里的表具清单',
        },
        {
          key: 'reading',
          label: '本次读数',
          type: 'number',
          required: true,
          min: 0,
          hint: '表上显示的整数，不能比上次小',
        },
        { key: 'day', label: '抄表日期', type: 'date', default: 'today', hint: '不填就是今天，不能选未来' },
        { key: 'note', label: '备注', type: 'textarea', hint: '换表、表坏、估抄等说明' },
      ],
    },
    {
      id: 'edit',
      label: '改读数',
      route: 'edit',
      method: 'POST',
      scope: 'row',
      fields: [
        { key: 'id', label: '记录', type: 'hidden' },
        { key: 'reading', label: '读数', type: 'number', min: 0 },
        { key: 'day', label: '抄表日期', type: 'date' },
        { key: 'note', label: '备注', type: 'textarea' },
      ],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '确认删除这条抄表？删除后用量会按剩下的记录重算，不能恢复。',
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
  ],
}

export const meterTemplate: PluginTemplate = {
  id: 'app-meter',
  kind: 'app',
  name: '应用：抄表读数',
  summary: '电表水表燃气表抄数：读数只增不减、超范围拦下，用量按上一次自动算。',
  about:
    '物业、房东、工厂、门店定期抄表用：选表具、填表上读数、选日期，用量自动等于本次读数减上次读数。' +
    '同一块表的新读数不能比之前小，补录旧日期时也不能超过后面那次的读数，打错一位会被当场拦下；' +
    '同一天同一块表再填一次算修正，覆盖那条而不是新增一条，避免一天出现两个用量。' +
    '首页显示本月未抄表具数、本月抄表次数，并提示最久没抄的是哪一块。' +
    '表具清单在插件设置里改（默认电表、水表），改成你这里的真实表名即可。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '抄表首页：关键词、offset、limit；按日期倒序，附基线读数与用量',
    },
    {
      method: 'POST',
      path: 'record',
      auth: 'required',
      permission: 'app:write',
      description: '记一次抄表；读数倒退或超过后一次抄表时返回 400，同日同表为修正',
    },
    {
      method: 'POST',
      path: 'edit',
      auth: 'required',
      permission: 'app:write',
      description: '修正一条抄表的读数 / 日期 / 备注，校验时排除自己',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除一条抄表（写墓碑行）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  // 每家表名都不一样（1 号楼总表、A 区水表、加油机 2 号），写死就等于每次都要改代码。
  settings: [
    {
      key: 'meters',
      label: '表具清单',
      type: 'text',
      placeholder: '电表,水表',
      description:
        '逗号 / 顿号 / 换行分隔，最多 12 项，每项不超过 20 字；留空用默认的电表、水表。保存后首页候选与录入校验同时生效。',
    },
  ],
}
