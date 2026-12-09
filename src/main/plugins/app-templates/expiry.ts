import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：到期提醒台账。
 *
 * 电话、微信备忘录都能记「合同 12 月 31 日到期」，但没人会在到期前两周翻记录。
 * 这套模板把三件最容易漏的事写进插件：
 *
 * 1. **剩余天数由插件算**：首页把「已过期 / 即将到期 / 有效」排好序，过期标红，
 *    用户不用自己减日期。
 * 2. **续期不是改日期，而是留痕**：每条记录保留 `renewals` 历史（原到期日、
 *    新到期日、时间、说明），明年再问「上一次续到什么时候」翻得到。
 * 3. **续期只能往后延**：新到期日必须晚于原到期日，填错了会被拒绝——
 *    把日期改早一次，所有提醒就都失效了，而界面看起来一切正常。
 *
 * 它和待办模板的分工：待办是「做完就结束」的事；到期台账是「会有下一次」的事，
 * 所以有续期、有提前提醒天数、有归档（不再提醒但记录留着）。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 到期提醒台账。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一条记录的一个版本，同 id 后写覆盖先写。
 * 续期与归档都写成新版本，日志里因此保留了完整历史；删除写墓碑行。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 20
const MAX_LIMIT = 100
const MAX_CATEGORIES = 12
const MAX_LEAD = 365
const DEFAULT_CATEGORIES = ['合同', '证照', '年检', '保险', '租赁']
const DEFAULT_LEAD = 30
let CATEGORIES = DEFAULT_CATEGORIES.slice()
let LEAD = DEFAULT_LEAD

let stateDir = '.'

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  await mkdir(stateDir, { recursive: true })
  // 先回默认再按配置覆盖：清空设置后下一次激活要回到默认类别与提醒天数。
  CATEGORIES = DEFAULT_CATEGORIES.slice()
  LEAD = DEFAULT_LEAD
  const config = (params && params.config) || {}
  const rawCategories = text(config.categories, 400)
  if (rawCategories) {
    const list = []
    for (const part of rawCategories.split(/[,，、;；\n]+/)) {
      const item = text(part, 12)
      if (!item || list.includes(item)) continue
      list.push(item)
      if (list.length >= MAX_CATEGORIES) break
    }
    if (list.length) CATEGORIES = list
  }
  // 留空必须回到默认 30 天：Number('') 是 0，直接转会把「没填」当成「当天才提醒」。
  const rawLead = text(
    config.leadDays === undefined || config.leadDays === null ? '' : String(config.leadDays),
    8,
  )
  if (rawLead) {
    const value = Math.trunc(Number(rawLead))
    if (Number.isFinite(value) && value >= 0 && value <= MAX_LEAD) LEAD = value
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

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

/** 日期是真实存在的一天：不靠 new Date 的静默进位，否则 2 月 30 日会变成 3 月 2 日。 */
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

/** 按本机日历算天差：两端都用本地 0 点，round 掉夏令时那 1 小时误差。 */
function dayAt(day) {
  const parts = String(day).split('-')
  return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])).getTime()
}

function daysBetween(from, to) {
  return Math.round((dayAt(to) - dayAt(from)) / 86400000)
}

function remainText(days) {
  if (days < 0) return '已过期 ' + -days + ' 天'
  if (days === 0) return '今天到期'
  return '还有 ' + days + ' 天'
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

/** 每条记录都可以有自己的提醒天数；没填过就用设置里的默认值。 */
function leadOf(row) {
  const own = Math.trunc(Number(row.lead))
  if (Number.isFinite(own) && own >= 0 && own <= MAX_LEAD && row.lead !== undefined && row.lead !== null) {
    return own
  }
  return LEAD
}

function statusOf(row, today) {
    if (row.archived) return 'archived'
    // 日志被手写坏时不要算出 NaN 天：当成「有效」，到期日一栏显示原值。
    const due = isValidDay(String(row.due || '')) ? String(row.due) : today
    const days = daysBetween(today, due)
  if (days < 0) return 'expired'
  if (days <= leadOf(row)) return 'soon'
  return 'valid'
}

function groupLabel(status) {
  if (status === 'expired') return '已过期'
  if (status === 'soon') return '即将到期'
  if (status === 'archived') return '已归档'
  return '有效'
}

async function home(params) {
  const body = (params && params.body) || {}
  const keyword = text(body.keyword, 40).toLowerCase()
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const today = dayOf(new Date())
  const rows = await readRows()
  const matched = keyword
    ? rows.filter((row) =>
        [row.name, row.category, row.owner, row.note].join(' ').toLowerCase().includes(keyword),
      )
    : rows
  // 过期的最久在前（欠得最久的最危险），然后按到期日升序；
  // 归档的沉到最后，按最近一次变动倒序。
  const order = { expired: 0, soon: 1, valid: 2, archived: 3 }
  const seen = matched.slice().sort((a, b) => {
    const sa = statusOf(a, today)
    const sb = statusOf(b, today)
    if (order[sa] !== order[sb]) return order[sa] - order[sb]
    if (sa === 'archived') {
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    }
    return String(a.due || '').localeCompare(String(b.due || ''))
  })
  const page = seen.slice(offset, offset + limit)
  const active = rows.filter((row) => !row.archived)
  const expired = active.filter((row) => statusOf(row, today) === 'expired')
  const soon = active.filter((row) => statusOf(row, today) === 'soon')
  // 过期与「进入提醒期」各取到期日最早的一项：提示里只说这一项，不给一串日期。
  const expiredFirst = expired
    .slice()
    .sort((a, b) => String(a.due).localeCompare(String(b.due)))[0]
  const soonFirst = soon.slice().sort((a, b) => String(a.due).localeCompare(String(b.due)))[0]
  const hintText = expiredFirst
    ? '有 ' +
      expired.length +
      ' 项已过期，最久的「' +
      expiredFirst.name +
      '」' +
      remainText(daysBetween(today, String(expiredFirst.due))) +
      '。'
    : soonFirst
      ? soon.length +
        ' 项已进入提醒期，最近「' +
        soonFirst.name +
        '」' +
        remainText(daysBetween(today, String(soonFirst.due))) +
        '。'
      : ''
  return {
    status: 200,
    body: {
      summary: [
        {
          label: '已过期',
          value: String(expired.length),
          tone: expired.length ? 'out' : 'in',
        },
        {
          label: '即将到期',
          value: String(soon.length),
          tone: soon.length ? 'out' : 'in',
        },
        { label: '有效记录', value: String(active.filter((row) => statusOf(row, today) === 'valid').length) },
      ],
      items: page.map((row) => {
        const status = statusOf(row, today)
        const days = daysBetween(today, String(row.due || today))
        const history = Array.isArray(row.renewals) ? row.renewals : []
        const acts = []
        if (!row.archived) {
          acts.push({ action: 'renew', label: '续期', values: { id: row.id } })
          acts.push({
            action: 'archive',
            label: '不再提醒',
            confirm: '归档后不再出现在到期提醒里，记录仍保留。',
            values: { id: row.id },
          })
        }
        acts.push({
          action: 'remove',
          label: '删除',
          confirm: '删除后不能恢复，续期历史一起消失。',
          values: { id: row.id },
        })
        const last = history.length ? history[history.length - 1] : null
        return {
          group: groupLabel(status),
          tone: status === 'expired' ? 'out' : status === 'soon' ? 'adjust' : status === 'valid' ? 'in' : '',
          title: row.name,
          sub: [row.category, status === 'archived' ? '已归档' : remainText(days), row.owner ? '负责 ' + row.owner : '']
            .filter(Boolean)
            .join(' · '),
          fields: [
            { label: '类别', value: row.category || '—' },
            { label: '到期日', value: row.due || '—' },
            { label: '剩余', value: status === 'archived' ? '已归档' : remainText(days) },
            { label: '提醒提前', value: leadOf(row) + ' 天' },
            { label: '负责人', value: row.owner || '—' },
            { label: '续期次数', value: String(history.length) },
            {
              label: '上次续期',
              value: last ? String(last.from) + ' → ' + String(last.to) + (last.note ? '（' + last.note + '）' : '') : '—',
            },
            { label: '备注', value: row.note || '—' },
          ],
          actions: acts,
        }
      }),
      options: { category: CATEGORIES.map((item) => ({ value: item, label: item })) },
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的记录' : '还没有到期记录',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点「登记一项」填名称、类别和到期日；到期前 ' + LEAD + ' 天会自动提醒。',
      },
      hint: hintText,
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
  const name = text(body.name, 40)
  if (!name) return { status: 400, body: { error: '请填写名称' } }
  const category = text(body.category, 12)
  if (!category) return { status: 400, body: { error: '请选择类别' } }
  if (!CATEGORIES.includes(category)) {
    return { status: 400, body: { error: '类别只能是：' + CATEGORIES.join('、') } }
  }
  const due = text(body.due, 10)
  if (!isValidDay(due)) return { status: 400, body: { error: '到期日格式应是 YYYY-MM-DD' } }
  // 逐条的提前天数：不填就跟着设置走；填了就按条覆盖（有的证照要提前 90 天）。
  let lead = null
  if (body.lead !== undefined && body.lead !== null && String(body.lead).trim() !== '') {
    const value = Math.trunc(Number(body.lead))
    if (!Number.isFinite(value) || value < 0 || value > MAX_LEAD) {
      return { status: 400, body: { error: '提前天数应是 0 到 ' + MAX_LEAD + ' 之间的整数' } }
    }
    lead = value
  }
  const at = new Date().toISOString()
  const row = {
    id: newId(),
    name: name,
    category: category,
    due: due,
    lead: lead,
    owner: text(body.owner, 20),
    note: text(body.note, 200),
    renewals: [],
    requestId: requestId,
    at: at,
    updatedAt: at,
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
}

async function renew(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  if (!found) return { status: 404, body: { error: '记录不存在' } }
  if (found.archived) return { status: 400, body: { error: '这条已归档，先重新登记' } }
  const due = text(body.due, 10)
  if (!isValidDay(due)) return { status: 400, body: { error: '新到期日格式应是 YYYY-MM-DD' } }
  // 只能往后延：改早一次，之前的提醒全作废，而界面上看不出区别。
  if (due <= String(found.due || '')) {
    return { status: 400, body: { error: '新到期日必须晚于原到期日 ' + found.due } }
  }
  const at = new Date().toISOString()
  const history = Array.isArray(found.renewals) ? found.renewals.slice() : []
  history.push({ from: found.due, to: due, at: at, note: text(body.note, 100) })
  const row = { ...found, due: due, renewals: history, updatedAt: at }
  await writeRow(row)
  return { status: 200, body: { row: row } }
}

async function archive(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少记录标识' } }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  if (!found) return { status: 404, body: { error: '记录不存在' } }
  const at = new Date().toISOString()
  const row = { ...found, archived: true, archivedAt: at, updatedAt: at }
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
  if (route === 'create') return create(body)
  if (route === 'renew') return renew(body)
  if (route === 'archive') return archive(body)
  if (route === 'remove') return remove(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '到期提醒',
  description: '合同、证照、年检、保险到期倒计时；续期留痕，提前提醒天数可配',
  icon: '📅',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 20 },
  actions: [
    {
      id: 'create',
      label: '登记一项',
      route: 'create',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'name', label: '名称', type: 'text', required: true, hint: '例如「店铺租赁合同」「食品经营许可证」' },
        {
          key: 'category',
          label: '类别',
          type: 'select',
          required: true,
          hint: '候选项来自设置里的「类别」',
        },
        { key: 'due', label: '到期日', type: 'date', required: true, hint: '证照按证件上的有效期填' },
        {
          key: 'lead',
          label: '提前提醒天数',
          type: 'number',
          min: 0,
          max: 365,
          hint: '留空用设置里的默认值；有的证照要提前 90 天办',
        },
        { key: 'owner', label: '负责人', type: 'text', hint: '到期前该找谁办' },
        { key: 'note', label: '备注', type: 'textarea', hint: '编号、经办窗口、所需材料' },
      ],
    },
    {
      id: 'renew',
      label: '续期',
      route: 'renew',
      method: 'POST',
      scope: 'row',
      fields: [
        { key: 'id', label: '记录', type: 'hidden' },
        { key: 'due', label: '新到期日', type: 'date', required: true, hint: '必须晚于原到期日' },
        { key: 'note', label: '续期说明', type: 'text', hint: '例如「已续一年，费用 3800 元」' },
      ],
    },
    {
      id: 'archive',
      label: '不再提醒',
      route: 'archive',
      method: 'POST',
      scope: 'row',
      confirm: '归档后不再出现在到期提醒里，记录仍保留。',
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '确认删除？续期历史一起消失，不能恢复。',
      fields: [{ key: 'id', label: '记录', type: 'hidden' }],
    },
  ],
}

export const expiryTemplate: PluginTemplate = {
  id: 'app-expiry',
  kind: 'app',
  name: '应用：到期提醒',
  summary: '合同证照到期提醒：剩余天数自动算，过期标红，续期留痕，提前天数可按条覆盖。',
  about:
    '适合门店、诊所、工作室管合同、证照、年检、保险的到期：登记名称、类别和到期日，' +
    '首页按「已过期 → 即将到期 → 有效」排序并算出还有几天；续期时填新到期日，' +
    '插件记下原到期日、新日期和说明，明年还能查到上次续到什么时候。' +
    '不再需要的记录点「不再提醒」归档，历史留着。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '到期首页：关键词、offset、limit；已过期在前，然后即将到期、有效、已归档',
    },
    {
      method: 'POST',
      path: 'create',
      auth: 'required',
      permission: 'app:write',
      description: '登记一项到期记录，可单独指定提前提醒天数',
    },
    {
      method: 'POST',
      path: 'renew',
      auth: 'required',
      permission: 'app:write',
      description: '续期：新到期日必须晚于原到期日，保留续期历史',
    },
    {
      method: 'POST',
      path: 'archive',
      auth: 'required',
      permission: 'app:write',
      description: '归档：不再参与到期提醒，记录与续期历史保留',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除一项（写墓碑行）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  settings: [
    {
      key: 'categories',
      label: '类别',
      type: 'text',
      placeholder: '合同,证照,年检,保险,租赁',
      description: '用逗号分隔，最多 12 项；留空用默认五类。保存后立即生效。',
    },
    {
      key: 'leadDays',
      label: '默认提前提醒天数',
      type: 'text',
      placeholder: '30',
      description: '0 到 365 之间的整数，留空用 30 天；单条记录可以自己覆盖。',
    },
  ],
}
