import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：访客登记。
 *
 * 门卫、前台、园区入口每天都要做的事：谁来、找谁、几点进、几点走。它看起来像
 * 「记录本」，真正的差别在**一条记录有两个时间戳，而且中间那段是「还没结束」**：
 *
 * 1. **在场是一个状态，不是一条普通记录**：`outAt` 为空就代表这人还在楼里。
 *    首页顶部必须能一眼看出「现在几个人在里面」，所以未离场的行标红、排最前面，
 *    这也是唯一需要实时关心的数字。
 * 2. **同一个人不能同时有两条在场的记录**：忘了点「离开」又重新登记一次，是
 *    门卫最常见的误操作。按「姓名 + 电话」当天查重，命中就拦下并说明这条还没走，
 *    否则在场人数会虚高，真出事时对不上人。
 * 3. **离开时间只写一次**：重复点「登记离开」返回已有时间而不是覆盖成更晚的时间。
 *    离开时间被越改越晚，等于把一个人的停留时长悄悄改掉。
 *
 * 它和巡检打卡的分工：巡检是「地点有没有按规矩查过」，同一天同一项只记一次；
 * 这里是「人进出来过」，关心的是还没闭合的那几段。也不同于名录——名录是长期
 * 关系，访客登记是一次进出。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 访客登记。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息。宿主发 activate / request，
 * 本文件只实现这两个函数，帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一条登记的一个版本，同 id 后写覆盖先写。
 * 登记离开是写一版带 outAt 的行，不删记录——进出时间都要留痕。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 20
const MAX_LIMIT = 100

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

function clockOf(date) {
  return pad(date.getHours()) + ':' + pad(date.getMinutes())
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

/** 存的是 ISO 串，展示要的是本地「日期 时:分」：直接切 ISO 会是 UTC，差几个钟点。 */
function stamp(iso) {
  const date = new Date(String(iso || ''))
  if (Number.isNaN(date.getTime())) return '—'
  return dayOf(date) + ' ' + clockOf(date)
}

/**
 * 登记的日期一律按录入当天的本地日历存成 inDay。
 *
 * 不能拿 inAt（ISO，UTC）的前 10 位当日期：北京时间凌晨 2 点录入，UTC 还是前一天，
 * 这条会被归进「更早」，首页当场人数对不上。
 */
function dayOfRow(row) {
  const stored = String(row.inDay || '')
  if (stored) return stored
  return String(row.inAt || '').slice(0, 10)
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

function isInside(row) {
  return !row.outAt
}

/**
 * 同一个人怎么算：优先电话（一个人可能填「张工」「张建国」两种写法），
 * 没填电话时退回姓名。大小写与空格先去掉了，别让「li 四」和「Li 四」各算一条。
 */
function samePerson(a, b) {
  const phoneA = text(a.phone, 32)
  const phoneB = text(b.phone, 32)
  if (phoneA || phoneB) return Boolean(phoneA) && phoneA === phoneB
  return text(a.name, 40).toLowerCase() === text(b.name, 40).toLowerCase()
}

function minutesBetween(fromIso, toIso) {
  const from = new Date(fromIso).getTime()
  const to = new Date(toIso).getTime()
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return 0
  return Math.round((to - from) / 60000)
}

/** 停留时长按「时.小时」给整数分钟：门卫关心的是「进去多久了」，不是精确到秒。 */
function stayLabel(minutes) {
  if (minutes < 60) return minutes + ' 分钟'
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? hours + ' 小时 ' + rest + ' 分' : hours + ' 小时'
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
        [row.name, row.phone, row.company, row.host, row.purpose, row.note]
          .join(' ')
          .toLowerCase()
          .includes(keyword),
      )
    : rows
  // 在场永远排最前，其次按进入时间倒序：门口要看的是「现在谁在里面」。
  const seen = matched.slice().sort((a, b) => {
    const aIn = isInside(a) ? 0 : 1
    const bIn = isInside(b) ? 0 : 1
    if (aIn !== bIn) return aIn - bIn
    return String(b.inAt || '').localeCompare(String(a.inAt || ''))
  })
  const page = seen.slice(offset, offset + limit)
  const inside = rows.filter(isInside)
  const todayRows = rows.filter((row) => dayOfRow(row) === today)
  const now = new Date().toISOString()
  const longest = inside
    .slice()
    .sort((a, b) => String(a.inAt || '').localeCompare(String(b.inAt || '')))[0]

  return {
    status: 200,
    body: {
      summary: [
        {
          label: '在场',
          value: String(inside.length),
          tone: inside.length ? 'out' : 'in',
        },
        { label: '今日来访', value: String(todayRows.length) },
        { label: '已离开', value: String(todayRows.filter((row) => !isInside(row)).length) },
      ],
      items: page.map((row) => {
        const open = isInside(row)
        const minutes = open ? minutesBetween(row.inAt, now) : minutesBetween(row.inAt, row.outAt)
        const acts = []
        if (open) {
          acts.push({ action: 'leave', label: '登记离开', values: { id: row.id } })
        }
        acts.push({
          action: 'remove',
          label: '删除',
          confirm: '删除这条登记？进出时间会一起消失，不能恢复。',
          values: { id: row.id },
        })
        return {
          group: open ? '在场' : dayOfRow(row) === today ? '今天已离开' : '更早',
          tone: open ? 'out' : 'in',
          title: row.name + (row.company ? '（' + row.company + '）' : ''),
          sub: [
            '找 ' + (row.host || '未填'),
            row.purpose || '',
            open ? '已停留 ' + stayLabel(minutes) : '停留 ' + stayLabel(minutes),
          ]
            .filter(Boolean)
            .join(' · '),
          fields: [
            { label: '姓名', value: row.name },
            { label: '电话', value: row.phone || '—' },
            { label: '单位', value: row.company || '—' },
            { label: '被访人', value: row.host || '—' },
            { label: '事由', value: row.purpose || '—' },
            { label: '进入时间', value: stamp(row.inAt) },
            { label: '离开时间', value: open ? '未离开' : stamp(row.outAt) },
            { label: '停留时长', value: stayLabel(minutes) },
            { label: '备注', value: row.note || '—' },
          ],
          actions: acts,
        }
      }),
      options: {},
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的访客' : '还没有访客登记',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点下面的「登记来访」写下姓名和被访人；人走的时候在行里点「登记离开」。',
      },
      hint: longest
        ? '在场最久：' + longest.name + '（' + stayLabel(minutesBetween(longest.inAt, now)) + '）'
        : '',
    },
  }
}

async function enter(body) {
  const rows = await readRows()
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const seen = rows.find((row) => row.requestId === requestId)
    if (seen) return { status: 200, body: { row: seen, duplicated: true } }
  }
  const name = text(body.name, 40)
  if (!name) return { status: 400, body: { error: '请填写访客姓名' } }
  const phone = text(body.phone, 20)
  const candidate = { name: name, phone: phone }
  // 忘点「离开」又重新登记：在场人数会虚高，必须先处理掉那一条。
  const stillInside = rows.find((row) => isInside(row) && samePerson(row, candidate))
  if (stillInside) {
    return {
      status: 409,
      body: {
        error:
          stillInside.name +
          ' 已于 ' +
          stamp(stillInside.inAt) +
          ' 登记来访且还没离开，请先为他登记离开或直接使用那条记录',
      },
    }
  }
  const at = new Date().toISOString()
  const row = {
    id: newId(),
    name: name,
    phone: phone,
    company: text(body.company, 60),
    host: text(body.host, 40),
    purpose: text(body.purpose, 120),
    note: typeof body.note === 'string' ? body.note.trim().slice(0, 2000) : '',
    inAt: at,
    inDay: dayOf(new Date()),
    outAt: '',
    requestId: requestId,
    at: at,
    updatedAt: at,
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
}

async function leave(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少登记标识' } }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  if (!found) return { status: 404, body: { error: '这条登记不在了，刷新后再试' } }
  // 已经离开过：返回原来的时间，不把离开时间越改越晚。
  if (!isInside(found)) return { status: 200, body: { row: found, alreadyLeft: true } }
  const at = new Date().toISOString()
  // 整行覆盖而不是只写 id + outAt：读侧按 id 后者覆盖前者，缺字段的一版会把
  // 姓名、被访人一起抹掉。
  const row = Object.assign({}, found, { outAt: at, updatedAt: at })
  await writeRow(row)
  return {
    status: 200,
    body: { row: row, stayMinutes: minutesBetween(found.inAt, at) },
  }
}

async function remove(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少登记标识' } }
  await writeRow({ id: id, deleted: true, at: new Date().toISOString() })
  return { status: 200, body: { removed: id } }
}

async function request(params) {
  const route = String((params && params.route && params.route.path) || '')
  const body = (params && params.body) || {}
  if (route === 'home') return home(params)
  if (route === 'enter') return enter(body)
  if (route === 'leave') return leave(body)
  if (route === 'remove') return remove(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '访客登记',
  description: '谁来、找谁、几点进几点走；在场的人排最前面，同一人不能重复在场',
  icon: '🚪',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 20 },
  actions: [
    {
      id: 'enter',
      label: '登记来访',
      route: 'enter',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'name', label: '访客姓名', type: 'text', required: true },
        { key: 'phone', label: '联系电话', type: 'text', input: 'tel', hint: '填了电话就按电话认人，避免重复在场' },
        { key: 'company', label: '来访单位', type: 'text' },
        { key: 'host', label: '被访人', type: 'text', hint: '大楼里要找的人或部门' },
        { key: 'purpose', label: '来访事由', type: 'text', hint: '送货、面试、维修、洽谈' },
        { key: 'note', label: '备注', type: 'textarea', hint: '车牌号、随身物品、随行人数' },
      ],
    },
    {
      id: 'leave',
      label: '登记离开',
      route: 'leave',
      method: 'POST',
      scope: 'row',
      fields: [{ key: 'id', label: '登记', type: 'hidden' }],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '确认删除这条登记？进出时间会一起消失，不能恢复。',
      fields: [{ key: 'id', label: '登记', type: 'hidden' }],
    },
  ],
}

export const visitorTemplate: PluginTemplate = {
  id: 'app-visitor',
  kind: 'app',
  name: '应用：访客登记',
  summary: '访客进出登记：在场标红排最前，同一人当天不能有两条在场记录，离开时间只写一次。',
  about:
    '适合门店、园区、写字楼前台、厂区门卫：来人时点「登记来访」填姓名、被访人和事由，' +
    '离开时在行里点「登记离开」。首页顶部是在场人数、今日来访和已离开，' +
    '还停在楼里的人排在最前面并显示已经待了多久。' +
    '同一个人（同电话或同姓名）当天还在场却重新登记会被拦下，避免在场人数虚高；' +
    '重复点「登记离开」返回第一次的时间，不会把停留时长悄悄改长。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '访客首页：关键词、offset、limit；在场在前，其余按进入时间倒序',
    },
    {
      method: 'POST',
      path: 'enter',
      auth: 'required',
      permission: 'app:write',
      description: '登记一次来访；同一人当天还有未离开的记录时返回 409',
    },
    {
      method: 'POST',
      path: 'leave',
      auth: 'required',
      permission: 'app:write',
      description: '登记离开并返回停留分钟数；已离开的记录返回原时间，不覆盖',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除一条登记（写墓碑行）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  settings: [],
}
