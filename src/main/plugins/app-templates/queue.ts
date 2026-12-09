import type { PluginTemplate } from '../templates'
import { PROTOCOL_HELPERS } from '../template-protocol'

/**
 * 标准模板：排队叫号。
 *
 * 门诊、理发店、政务窗口、维修店都有一件事：人到了现场，按到的先后办，谁先
 * 谁后不能靠嗓子喊。看起来像「记一条记录」，真正难的地方在**顺序是一个状态机**：
 *
 * 1. **只能叫队首**：等待队列按取号序号升序，叫号只能落在序号最小的那一个。
 *    允许跳过前面的人，「按先后」就成了一句空话，当事人当场就会发现。
 * 2. **同时只有一个号在叫**：上一个号没办结也没标过号时再叫下一个，两个人就
 *    同时被叫到——先叫谁成了随口决定的事。这里直接拦下并要求先处理。
 * 3. **过号不回到原位**：叫到了人没来，标「过号」，他要重新取号排到队尾；
 *    把过号的号插回原位，等于让后面等更久的人再等一轮。
 * 4. **号码不重用**：删掉的号也占号。把删掉的号发给下一位，会让手里拿着旧号
 *    的人被叫到别人的事。
 *
 * 它和预约的分工：预约是「提前占住某个钟点」，判据是时段重叠；排队是「现场
 * 按先后」，判据是号码顺序。也不同于报修工单——工单有单号与处理说明，这里只有
 * 「等待 → 叫号 → 办结 / 过号」三步。
 */
const ENTRY =
  String.raw`#!/usr/bin/env node
/**
 * Pilot 应用入口 —— 排队叫号。
 *
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息；本文件实现 activate / request，
 * 帧处理在文件末尾的协议段里。
 *
 * 存储：<stateDir>/records.jsonl，每行一个号码的一个版本，同 id 后写覆盖先写。
 * 删除写墓碑行，墓碑里保留 day 与 seq——号码因此不会被重复发出去。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'records.jsonl'
const PAGE_SIZE = 30
const MAX_LIMIT = 100
// 业务类型每家不一样（挂号 / 缴费 / 取药，剪发 / 染发），做进设置而不是写死。
const DEFAULT_SERVICES = ['现场业务', '常规业务', '其他']
let SERVICES = DEFAULT_SERVICES.slice()

let stateDir = '.'

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  await mkdir(stateDir, { recursive: true })
  const configured = text(params && params.config && params.config.services, 300)
  // 先回默认再按配置覆盖：清空设置要回到默认，而不是沿用上一轮的清单。
  SERVICES = DEFAULT_SERVICES.slice()
  if (configured) {
    const list = configured
      .split(/[,，、;；\n]+/)
      .map((item) => text(item, 16))
      .filter(Boolean)
    if (list.length) SERVICES = [...new Set(list)].slice(0, 12)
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

function clockOf(date) {
  return pad(date.getHours()) + ':' + pad(date.getMinutes())
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

/** 存 ISO，展示本地「日期 时:分」；直接切 ISO 是 UTC，晚间取号会显示成前一天。 */
function stamp(iso) {
  const date = new Date(String(iso || ''))
  if (Number.isNaN(date.getTime())) return '—'
  return dayOf(date) + ' ' + clockOf(date)
}

function minutesBetween(fromIso, toIso) {
  const from = new Date(fromIso).getTime()
  const to = new Date(toIso).getTime()
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return 0
  return Math.round((to - from) / 60000)
}

function waitLabel(minutes) {
  const value = Math.max(0, Math.trunc(Number(minutes) || 0))
  if (value < 60) return value + ' 分钟'
  const hours = Math.floor(value / 60)
  const rest = value % 60
  return rest ? hours + ' 小时 ' + rest + ' 分' : hours + ' 小时'
}

/** 号码从 A01 起：纸上写、嘴里念都比纯数字短，也不会和「几个人」混起来。 */
function numberLabel(seq) {
  return 'A' + String(Math.trunc(Number(seq) || 0)).padStart(2, '0')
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

function foldRows(log) {
  const map = new Map()
  for (const row of log) {
    if (!row || typeof row !== 'object' || !row.id) continue
    if (row.deleted) map.delete(row.id)
    else map.set(row.id, row)
  }
  return [...map.values()]
}

async function readRows() {
  return foldRows(await readLog())
}

async function writeRow(row) {
  await appendFile(join(stateDir, FILE), JSON.stringify(row) + '\n', 'utf8')
}

/**
 * 当天已发出的最大序号。
 *
 * 从原始日志算而不是从有效记录算：删掉的号码仍然占号，否则「A03 被删掉，下一位
 * 又拿到 A03」会让手里拿着旧号的人被叫到别人的事。
 */
function nextSeq(log, day) {
  let max = 0
  for (const row of log) {
    if (String(row.day || '') !== day) continue
    const seq = Math.trunc(Number(row.seq) || 0)
    if (seq > max) max = seq
  }
  return max + 1
}

/** 同一个人：优先电话，没填电话时退回姓名；大小写与空格先抹平。 */
function samePerson(a, b) {
  const phoneA = text(a.phone, 32)
  const phoneB = text(b.phone, 32)
  if (phoneA || phoneB) return Boolean(phoneA) && phoneA === phoneB
  return text(a.name, 40).toLowerCase() === text(b.name, 40).toLowerCase()
}

function groupOf(row, today) {
  if (row.day !== today) return String(row.day || '更早')
  if (row.status === 'called') return '叫号中'
  if (row.status === 'waiting') return '等待中'
  if (row.status === 'done') return '今日已办结'
  return '今日已过号'
}

function statusText(status) {
  if (status === 'called') return '叫号中'
  if (status === 'waiting') return '等待中'
  if (status === 'done') return '已办结'
  return '已过号'
}

async function home(params) {
  const body = (params && params.body) || {}
  const keyword = text(body.keyword, 40).toLowerCase()
  const offset = Math.max(0, Math.trunc(Number(body.offset) || 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(body.limit) || PAGE_SIZE)))
  const now = new Date()
  const today = dayOf(now)
  const nowIso = now.toISOString()
  const rows = await readRows()
  const matched = keyword
    ? rows.filter((row) =>
        [row.name, row.phone, row.service, row.note, numberLabel(row.seq), statusText(row.status)]
          .join(' ')
          .toLowerCase()
          .includes(keyword),
      )
    : rows
  // 叫号中 → 等待中（序号升序）→ 今日结束的 → 更早的按日期倒序。
  // 前台永远先看「现在该叫谁」，其余顺序都排在它后面。
  const orderOf = (row) => {
    if (row.day !== today) return 3
    if (row.status === 'called') return 0
    if (row.status === 'waiting') return 1
    return 2
  }
  const seen = matched.slice().sort((a, b) => {
    const left = orderOf(a)
    const right = orderOf(b)
    if (left !== right) return left - right
    if (left === 0) return String(b.calledAt || '').localeCompare(String(a.calledAt || ''))
    if (left === 1) return (Number(a.seq) || 0) - (Number(b.seq) || 0)
    if (left === 3) {
      return (
        String(b.day || '').localeCompare(String(a.day || '')) ||
        (Number(b.seq) || 0) - (Number(a.seq) || 0)
      )
    }
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  })
  const page = seen.slice(offset, offset + limit)
  const todayRows = rows.filter((row) => row.day === today)
  const waiting = todayRows
    .filter((row) => row.status === 'waiting')
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
  const called = todayRows.filter((row) => row.status === 'called')
  const done = todayRows.filter((row) => row.status === 'done')
  const next = waiting[0] || null

  return {
    status: 200,
    body: {
      summary: [
        { label: '等待', value: String(waiting.length), tone: called.length ? 'out' : 'in' },
        { label: '今日取号', value: String(todayRows.length) },
        { label: '今日办结', value: String(done.length) },
      ],
      items: page.map((row) => {
        const acts = []
        // 只有队首给「叫号」按钮：能点的就是能做的，别让人点了才被拒。
        if (row.status === 'waiting' && next && row.id === next.id) {
          acts.push({ action: 'call', label: '叫号', values: { id: row.id } })
        }
        if (row.status === 'called') {
          acts.push({ action: 'done', label: '办结', values: { id: row.id } })
          acts.push({
            action: 'miss',
            label: '过号',
            confirm: '确认过号？过号后要重新取号，不会回到原来的位置。',
            values: { id: row.id },
          })
        }
        acts.push({
          action: 'remove',
          label: '删除',
          confirm: '删除这个号码？删掉的号不再使用，新号继续往后排。',
          values: { id: row.id },
        })
        let waited = 0
        if (row.status === 'waiting' || row.status === 'called') {
          waited = minutesBetween(row.at, nowIso)
        } else if (row.status === 'done') {
          waited = Math.trunc(Number(row.waitMinutes) || 0)
        } else {
          waited = minutesBetween(row.at, row.missedAt)
        }
        return {
          group: groupOf(row, today),
          tone: row.status === 'called' ? 'out' : 'in',
          title: numberLabel(row.seq) + ' ' + row.name,
          sub: [
            statusText(row.status),
            row.service || '',
            (row.status === 'waiting' ? '已等 ' : '等待 ') + waitLabel(waited),
          ]
            .filter(Boolean)
            .join(' · '),
          fields: [
            { label: '号码', value: numberLabel(row.seq) },
            { label: '姓名', value: row.name },
            { label: '电话', value: row.phone || '—' },
            { label: '业务', value: row.service || '—' },
            { label: '取号时间', value: stamp(row.at) },
            { label: '叫号时间', value: row.calledAt ? stamp(row.calledAt) : '—' },
            {
              label: '结束时间',
              value: row.doneAt
                ? '办结 ' + stamp(row.doneAt)
                : row.missedAt
                  ? '过号 ' + stamp(row.missedAt)
                  : '—',
            },
            { label: '等待时长', value: waitLabel(waited) },
            { label: '备注', value: row.note || '—' },
          ],
          actions: acts,
        }
      }),
      options: { service: SERVICES.map((name) => ({ value: name, label: name })) },
      more: offset + page.length < seen.length,
      total: seen.length,
      empty: {
        title: keyword ? '没有匹配的号码' : '还没有人取号',
        hint: keyword
          ? '换个关键词试试，或清空搜索。'
          : '点下面的「取号」写下姓名；队列按取号先后叫号，叫到的号排在最前面。',
      },
      hint: called.length
        ? '正在叫 ' +
          numberLabel(called[0].seq) +
          ' ' +
          called[0].name +
          '，办结或标过号后轮到下一位。'
        : next
          ? '下一位：' +
            numberLabel(next.seq) +
            ' ' +
            next.name +
            '（已等 ' +
            waitLabel(minutesBetween(next.at, nowIso)) +
            '）'
          : todayRows.length
            ? '今天的号都处理完了。'
            : '',
    },
  }
}

async function take(body) {
  const name = text(body.name, 40)
  if (!name) return { status: 400, body: { error: '请填写取号人姓名' } }
  const service = text(body.service, 16) || SERVICES[0]
  if (!SERVICES.includes(service)) {
    return { status: 400, body: { error: '业务类型只能是：' + SERVICES.join('、') } }
  }
  const phone = text(body.phone, 20)
  const today = dayOf(new Date())
  const log = await readLog()
  const rows = foldRows(log)
  const requestId = text(body.requestId, 96)
  if (requestId) {
    const twin = rows.find((row) => row.requestId === requestId)
    if (twin) return { status: 200, body: { row: twin, duplicated: true } }
  }
  // 同一个人今天还在队里（等待或叫号中）：把原来那个号还给他，不再发新号。
  // 重复取号会让等待人数虚高，而他手里会同时拿着两张号。
  const open = rows.find(
    (row) =>
      row.day === today &&
      (row.status === 'waiting' || row.status === 'called') &&
      samePerson(row, { name: name, phone: phone }),
  )
  if (open) {
    return { status: 200, body: { row: open, duplicated: true, reason: '今天已经取过号，还没办完' } }
  }
  const seq = nextSeq(log, today)
  const at = new Date().toISOString()
  const row = {
    id: newId(),
    seq: seq,
    name: name,
    phone: phone,
    service: service,
    status: 'waiting',
    day: today,
    note: text(body.note, 2000),
    requestId: requestId,
    at: at,
    updatedAt: at,
  }
  await writeRow(row)
  return { status: 201, body: { row: row } }
}

async function call(body) {
  const today = dayOf(new Date())
  const rows = await readRows()
  const id = text(body.id, 64)
  const calling = rows.find((row) => row.day === today && row.status === 'called')
  if (calling) {
    // 重复点同一个号的「叫号」不算错：把原来的叫号时间返回去。
    if (id && id === calling.id) return { status: 200, body: { row: calling, alreadyCalled: true } }
    return {
      status: 409,
      body: {
        error:
          numberLabel(calling.seq) +
          ' ' +
          calling.name +
          ' 还在叫号中，请先办结或标记过号',
      },
    }
  }
  const queue = rows
    .filter((row) => row.day === today && row.status === 'waiting')
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
  if (!queue.length) return { status: 400, body: { error: '现在没有等待中的号码' } }
  const head = queue[0]
  if (id && id !== head.id) {
    const target = queue.find((row) => row.id === id)
    if (!target) return { status: 404, body: { error: '这个号不在等待队列里，刷新后再试' } }
    // 跳过前面还在等的人，排队就失去意义：拦下并说清该叫谁。
    return {
      status: 409,
      body: {
        error:
          '请先叫 ' +
          numberLabel(head.seq) +
          ' ' +
          head.name +
          '，' +
          numberLabel(target.seq) +
          ' 前面还有人在等',
      },
    }
  }
  const at = new Date().toISOString()
  const row = Object.assign({}, head, { status: 'called', calledAt: at, updatedAt: at })
  await writeRow(row)
  return { status: 200, body: { row: row, number: numberLabel(row.seq) } }
}

async function done(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少号码标识' } }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  if (!found) return { status: 404, body: { error: '这个号不在了，刷新后再试' } }
  if (found.status === 'done') return { status: 200, body: { row: found, alreadyDone: true } }
  if (found.status === 'missed') {
    return { status: 400, body: { error: '这个号已经过号，不能直接办结，请让他重新取号' } }
  }
  // 没叫号就办结，记录里就没有叫号时间：事后无法解释他等了多久。
  if (found.status !== 'called') {
    return { status: 400, body: { error: '请先叫号再办结，否则记录里没有叫号时间' } }
  }
  const at = new Date().toISOString()
  const row = Object.assign({}, found, {
    status: 'done',
    doneAt: at,
    waitMinutes: minutesBetween(found.at, at),
    updatedAt: at,
  })
  await writeRow(row)
  return { status: 200, body: { row: row, waitMinutes: row.waitMinutes } }
}

async function miss(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少号码标识' } }
  const rows = await readRows()
  const found = rows.find((row) => row.id === id)
  if (!found) return { status: 404, body: { error: '这个号不在了，刷新后再试' } }
  if (found.status === 'missed') return { status: 200, body: { row: found, alreadyMissed: true } }
  // 只有叫过的号才能标过号：叫都没叫就说人不在，是操作失误而不是业务事实。
  if (found.status !== 'called') {
    return { status: 400, body: { error: '只有叫号中的号才能标过号' } }
  }
  const at = new Date().toISOString()
  const row = Object.assign({}, found, {
    status: 'missed',
    missedAt: at,
    waitMinutes: minutesBetween(found.at, at),
    updatedAt: at,
  })
  await writeRow(row)
  return { status: 200, body: { row: row } }
}

async function remove(body) {
  const id = text(body.id, 64)
  if (!id) return { status: 400, body: { error: '缺少号码标识' } }
  const found = (await readRows()).find((row) => row.id === id)
  await writeRow({
    id: id,
    deleted: true,
    // 墓碑带上日期与序号：删掉的号仍然占号，不会被重新发出去。
    day: found ? String(found.day || '') : '',
    seq: found ? Math.trunc(Number(found.seq) || 0) : 0,
    at: new Date().toISOString(),
  })
  return { status: 200, body: { removed: id } }
}

async function request(params) {
  const route = String((params && params.route && params.route.path) || '')
  const body = (params && params.body) || {}
  if (route === 'home') return home(params)
  if (route === 'take') return take(body)
  if (route === 'call') return call(body)
  if (route === 'done') return done(body)
  if (route === 'miss') return miss(body)
  if (route === 'remove') return remove(body)
  return { status: 404, body: { error: 'unknown route ' + route } }
}
` + PROTOCOL_HELPERS

const APP_SPEC: Record<string, unknown> = {
  title: '排队叫号',
  description: '现场按取号先后叫号：只能叫队首，过号要重新取号，号码不重用',
  icon: '🎫',
  version: 1,
  home: { route: 'home', method: 'POST', body: {}, search: true, pageSize: 30 },
  actions: [
    {
      id: 'take',
      label: '取号',
      route: 'take',
      method: 'POST',
      requestId: true,
      fields: [
        { key: 'name', label: '姓名', type: 'text', required: true },
        { key: 'phone', label: '电话', type: 'text', input: 'tel', hint: '填了电话就按电话认人，重复取号会被认出来' },
        { key: 'service', label: '业务', type: 'select', hint: '候选来自设置里的业务类型' },
        { key: 'note', label: '备注', type: 'textarea', hint: '随行人数、车牌、要办的具体事项' },
      ],
    },
    {
      id: 'call',
      label: '叫号',
      route: 'call',
      method: 'POST',
      scope: 'row',
      fields: [{ key: 'id', label: '号码', type: 'hidden' }],
    },
    {
      id: 'done',
      label: '办结',
      route: 'done',
      method: 'POST',
      scope: 'row',
      fields: [{ key: 'id', label: '号码', type: 'hidden' }],
    },
    {
      id: 'miss',
      label: '过号',
      route: 'miss',
      method: 'POST',
      scope: 'row',
      confirm: '确认过号？过号后要重新取号，不会回到原来的位置。',
      fields: [{ key: 'id', label: '号码', type: 'hidden' }],
    },
    {
      id: 'remove',
      label: '删除',
      route: 'remove',
      method: 'POST',
      scope: 'row',
      confirm: '删除这个号码？删掉的号不再使用，新号继续往后排。',
      fields: [{ key: 'id', label: '号码', type: 'hidden' }],
    },
  ],
}

export const queueTemplate: PluginTemplate = {
  id: 'app-queue',
  kind: 'app',
  name: '应用：排队叫号',
  summary: '现场取号按先后叫号：只能叫队首、同时只有一个号在叫、过号重新取号、号码不重用。',
  about:
    '适合门诊、理发店、政务窗口、维修店这类「人到了现场按先后办」的场景：' +
    '来人点「取号」拿一个 A01 起的号码，前台只对队首点「叫号」，' +
    '办完点「办结」，人没来点「过号」。首页顶部是等待人数、今日取号和今日办结，' +
    '正在叫的号标红排最前并写明已经等了多久。' +
    '跳过前面还在等的人会被拦下并说明该叫谁；上一个号没处理完就叫下一个同样会被拦下；' +
    '过号的号不会自己回到原位，必须重新取号排到队尾；删掉的号也占号，不会重发。',
  provides: null,
  permissions: ['app:read', 'app:write'],
  routes: [
    {
      method: 'POST',
      path: 'home',
      auth: 'required',
      permission: 'app:read',
      description: '队列首页：关键词、offset、limit；叫号中 → 等待中（号码升序）→ 今日结束',
    },
    {
      method: 'POST',
      path: 'take',
      auth: 'required',
      permission: 'app:write',
      description: '取号并按当天顺序分配号码；同一人还有未办完的号时返回原来那个号',
    },
    {
      method: 'POST',
      path: 'call',
      auth: 'required',
      permission: 'app:write',
      description: '叫号；只能叫队首，已有号在叫时返回 409',
    },
    {
      method: 'POST',
      path: 'done',
      auth: 'required',
      permission: 'app:write',
      description: '办结并返回等待分钟数；必须先叫号，已办结的返回原记录',
    },
    {
      method: 'POST',
      path: 'miss',
      auth: 'required',
      permission: 'app:write',
      description: '标记过号；只有叫号中的号能标，过号后要重新取号',
    },
    {
      method: 'POST',
      path: 'remove',
      auth: 'required',
      permission: 'app:write',
      description: '删除一个号码（写墓碑行，号码仍占位）',
    },
  ],
  entry: ENTRY,
  appSpec: APP_SPEC,
  // 业务类型每家不一样，做进设置就不用改代码。
  settings: [
    {
      key: 'services',
      label: '业务类型',
      type: 'text',
      placeholder: '挂号,缴费,取药',
      description:
        '逗号 / 顿号 / 换行分隔，最多 12 项，每项不超过 16 字；留空用现场业务、常规业务、其他。保存后取号下拉与校验同时生效。',
    },
  ],
}

