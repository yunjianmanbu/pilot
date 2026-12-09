#!/usr/bin/env node
/**
 * Pilot 网关额度插件 —— 「访问网关服务的小程序」的唯一实现。
 *
 * 为什么这件事放在插件里而不是页面里：
 * - 设备令牌是凭据。页面跑在 WebView 里，任何一段注入脚本都能把它读走；
 *   插件跑在独立子进程，令牌只经过 stdin/stdout 的一次 activate，页面拿不到。
 * - 余额不能在客户端算。网关是唯一真相来源（`/v1/usage` 的余额就是流水之和），
 *   所以这里每次都现场问网关，只在连不上时退回「上一次成功拿到的快照」，
 *   并在 hint 里写明那是旧数据 —— 否则用户会拿一个过期余额去判断能不能开工。
 *
 * 协议：stdin/stdout 每行一个 JSON。宿主发 `plugin.activate`、`plugin.request`、
 * `plugin.event`，插件回 `{ id, result }` 或 `{ id, error }`。
 *
 * 落盘：`<stateDir>/account.json`（网关地址 + 设备令牌）与 `<stateDir>/snapshot.json`
 * （上次成功的首页数据，不含令牌）。两者都是先写 `.tmp` 再 rename，断电不会留下
 * 半个 JSON；`account.json` 权限 0600，避免同机其他用户直接读走令牌。
 *
 * 安全边界：本插件不发任何请求到网关以外的地址；令牌不进日志、不进返回体，
 * 页面上只出现尾号。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const DEFAULT_BASE_URL = 'https://gateway.medpilot.cc'
const ACCOUNT_FILE = 'account.json'
const SNAPSHOT_FILE = 'snapshot.json'
const REQUEST_TIMEOUT_MS = 12_000
const HEALTH_TIMEOUT_MS = 4_000
const ANSWER_MAX_CHARS = 400
const TOKEN_MIN_CHARS = 16
const MAX_DEVICE_ROWS = 20

let stateDir = '.'
let config = {}
let readyAt = null
/** 上一次成功拿到的首页数据；网关连不上时用它兜底，并标明时间。 */
let snapshot = null

class GatewayError extends Error {
  constructor(status, message, code) {
    super(message)
    this.name = 'GatewayError'
    this.status = status
    this.code = code || 'gateway_error'
  }
}

function bad(status, error, extra) {
  return { status, body: { error, ...(extra || {}) } }
}

function str(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function num(value) {
  const parsed = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  return Number.isFinite(parsed) ? parsed : null
}

/** 网关的积分是浮点数；展示最多 4 位小数，去掉无意义的尾零。 */
function credits(value) {
  const parsed = num(value)
  if (parsed === null) return '--'
  return parsed.toFixed(4).replace(/\.?0+$/, '')
}

function monthKey(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  return `${date.getFullYear()}-${month}`
}

function clockText(date = new Date()) {
  const hour = String(date.getHours()).padStart(2, '0')
  const minute = String(date.getMinutes()).padStart(2, '0')
  return `${hour}:${minute}`
}

/**
 * 只认 http/https 的绝对地址；顺手去掉尾部的 `/` 与误贴的 `/v1`。
 *
 * 空串与非法地址都返回 `''`（= 没指定），**不要**在这里退默认值：
 * 调用方要能区分「用户填了 A」和「用户没填」。以前这个函数对空值直接返回
 * 官方网关，于是 `credential()` 里 `normalizeBaseUrl(stored.baseUrl) ||
 * normalizeBaseUrl(config.baseUrl)` 的第一项永远是官方网关——用户第一次连接
 * 自建网关时令牌会被发去官方网关验证，地址却被悄悄忽略。
 */
function parseBaseUrl(value) {
  const raw = str(value, 300)
  if (!raw) return ''
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
  const path = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')
  return `${parsed.protocol}//${parsed.host}${path}`
}

/** 带默认值的那份：用户没填就用官方网关。 */
function normalizeBaseUrl(value) {
  return parseBaseUrl(value) || DEFAULT_BASE_URL
}

function normalizeMonth(value) {
  const raw = str(value, 7)
  if (!raw) return monthKey()
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) return ''
  return raw
}

function tokenTail(token) {
  const clean = str(token, 300)
  if (clean.length <= 6) return '••••'
  return `••••${clean.slice(-4)}`
}

async function readJsonFile(name) {
  try {
    return JSON.parse(await readFile(join(stateDir, name), 'utf8'))
  } catch {
    // 文件不存在、半截写入或被手工改坏，都按「没有」处理：应用能重新填一次，
    // 但绝不能让一个坏 JSON 把整个应用卡死。
    return null
  }
}

async function writeJsonFile(name, value) {
  await mkdir(stateDir, { recursive: true })
  const target = join(stateDir, name)
  const temp = `${target}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(temp, target)
}

/** 令牌与地址：应用里填过的优先，插件设置兜底，最后才是官方网关。 */
async function credential() {
  const stored = (await readJsonFile(ACCOUNT_FILE)) || {}
  const baseUrl = parseBaseUrl(stored.baseUrl) || parseBaseUrl(config.baseUrl) || DEFAULT_BASE_URL
  const token = str(stored.token, 300) || str(config.token, 300)
  const device = str(stored.device, 60) || str(config.device, 60)
  return { baseUrl, token, device }
}

/**
 * 设备名能不能放进 HTTP 头。
 *
 * 头的值只能是字节串，中文一进去 fetch 就直接抛
 * `Cannot convert argument to a ByteString`——整个账户连接都会失败。
 * 网关那边 `x-pilot-device` 只是个标签（不传就退回令牌自带的设备名），
 * 所以拿不准时宁可不发，也不能让一个中文设备名把连接搞挂。
 */
function headerSafe(value) {
  return /^[\x20-\x7e]{1,60}$/.test(value)
}

/**
 * 调网关。鉴权只有一种：`Authorization: Bearer pk_...`；设备名走
 * `X-Pilot-Device`，与客户端同一个头，账单才能按设备对上。
 */
async function callGateway(path, options = {}) {
  const { baseUrl, token, device } = await credential()
  if (!token) throw new GatewayError(0, '还没填设备令牌', 'missing_token')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || REQUEST_TIMEOUT_MS)
  timer.unref?.()
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: options.method || 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        ...(device && headerSafe(device) ? { 'x-pilot-device': device } : {}),
        ...(options.body ? { 'content-type': 'application/json' } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    })
    const text = await response.text()
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      payload = null
    }
    if (!response.ok) {
      const message =
        str(payload?.error?.message, 200) ||
        (response.status === 401
          ? '令牌无效或已被停用'
          : response.status === 402
            ? '积分不足，先在网页里充值'
            : `网关返回 ${response.status}`)
      throw new GatewayError(response.status, message, str(payload?.error?.code, 40) || 'http_error')
    }
    return payload
  } catch (error) {
    if (error instanceof GatewayError) throw error
    if (error && error.name === 'AbortError') {
      throw new GatewayError(0, '网关 12 秒没有响应，检查地址与网络', 'timeout')
    }
    throw new GatewayError(0, `连不上网关：${str(String(error?.message || error), 120)}`, 'network')
  } finally {
    clearTimeout(timer)
  }
}

/** /healthz 不吃令牌，单独发一次：令牌错的时候也要能说清「是网关挂了还是令牌错了」。 */
async function probeHealth(baseUrl) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS)
  timer.unref?.()
  try {
    const response = await fetch(`${baseUrl}/healthz`, { signal: controller.signal })
    const payload = await response.json().catch(() => null)
    return { ok: response.ok && payload?.ok !== false, status: response.status }
  } catch {
    return { ok: false, status: 0 }
  } finally {
    clearTimeout(timer)
  }
}

function connectPrompt(baseUrl) {
  return {
    status: 200,
    body: {
      summary: [
        { label: '网关', value: baseUrl.replace(/^https?:\/\//, '') },
        { label: '状态', value: '未连接' },
      ],
      items: [],
      empty: {
        title: '还没有设备令牌',
        hint: '点「连接网关」填一个 pk_ 开头的令牌。它只存在这台机器上，页面和手机都看不到它。',
      },
      hint: '令牌在网关账号页按设备生成，一个设备一个，账单才能分得清。',
    },
  }
}

/** 首页：余额、本月消耗、各设备用量、可用档位。 */
async function home() {
  const cred = await credential()
  if (!cred.token) return connectPrompt(cred.baseUrl)
  const month = monthKey(new Date())
  try {
    const [usage, health] = await Promise.all([
      callGateway(`/v1/usage?month=${month}`),
      probeHealth(cred.baseUrl),
    ])
    const models = await callGateway('/v1/models')
      .then((payload) => (Array.isArray(payload?.data) ? payload.data : []))
      .catch(() => [])
    const body = buildUsageView({
      usage,
      month,
      baseUrl: cred.baseUrl,
      health,
      models,
      token: cred.token,
      live: true,
    })
    snapshot = { at: new Date().toISOString(), month, data: body }
    await writeJsonFile(SNAPSHOT_FILE, snapshot).catch(() => {})
    return { status: 200, body }
  } catch (error) {
    const stale = snapshot
    if (stale && stale.data) {
      const ago = Math.max(0, Math.round((Date.now() - Date.parse(stale.at)) / 60000))
      return {
        status: 200,
        body: {
          ...stale.data,
          hint: `网关没连上（${str(error.message, 80)}）。以下是 ${ago} 分钟前拿到的数据，不是实时余额。`,
        },
      }
    }
    const gatewayOnline = (await probeHealth(cred.baseUrl)).ok
    return {
      status: 200,
      body: {
        summary: [
          { label: '网关', value: gatewayOnline ? '在线' : '连不上' },
          { label: '令牌', value: tokenTail(cred.token) },
        ],
        items: [],
        empty: {
          title: gatewayOnline ? '这次查询失败了' : '连不上网关',
          hint: str(error.message, 200),
        },
        hint: gatewayOnline
          ? '网关本身是通的，所以更可能是令牌或这个月的账出了问题。'
          : '检查网关地址，或确认这台机器能访问外网。',
      },
    }
  }
}

function buildUsageView({ usage, month, baseUrl, health, models, token, live }) {
  const devices = Array.isArray(usage?.byDevice) ? usage.byDevice : []
  const spent = devices.reduce((sum, item) => sum + (num(item?.credits) || 0), 0)
  const requests = devices.reduce((sum, item) => sum + (num(item?.requests) || 0), 0)
  const account = str(usage?.account, 60)
  const items = devices.slice(0, MAX_DEVICE_ROWS).map((item) => ({
    title: str(item?.device, 40) || '未标注设备',
    sub: `${num(item?.requests) || 0} 次请求`,
    amount: `-${credits(item?.credits)}`,
    tone: 'out',
    group: `${month} 按设备`,
    fields: [
      ...(account ? [{ label: '账户', value: account }] : []),
      { label: '令牌', value: tokenTail(token) },
      { label: '积分', value: credits(item?.credits) },
    ],
  }))
  for (const model of models) {
    const id = str(model?.id, 40)
    if (!id) continue
    items.push({
      title: id,
      sub: '可用档位',
      group: '可用档位',
      fields: [{ label: '调用方式', value: `model: ${id}` }],
    })
  }
  const summary = [
    { label: '剩余积分', value: credits(usage?.balanceCredits) },
    { label: '本月消耗', value: credits(spent) },
    { label: '本月请求', value: `${requests} 次` },
    { label: '网关', value: health?.ok ? '在线' : '异常' },
  ]
  return {
    summary,
    items,
    empty: {
      title: '这个月还没有请求',
      hint: '在客户端里发一条消息，或用下面「试一句」确认线路。',
    },
    hint: `${live ? '实时' : '缓存'} · ${baseUrl.replace(/^https?:\/\//, '')} · ${clockText()}`,
  }
}

/** 按月查：月份写错时明确报错，不静默成「这个月没花钱」。 */
async function usage(body) {
  const month = normalizeMonth(body?.month)
  if (!month) return bad(400, '月份要写成 YYYY-MM，例如 2026-12')
  const cred = await credential()
  if (!cred.token) return connectPrompt(cred.baseUrl)
  try {
    const payload = await callGateway(`/v1/usage?month=${month}`)
    const view = buildUsageView({
      usage: payload,
      month,
      baseUrl: cred.baseUrl,
      health: { ok: true },
      models: [],
      token: cred.token,
      live: true,
    })
    return { status: 200, body: { ...view, hint: `${month} 的账 · ${clockText()} 拉取` } }
  } catch (error) {
    return bad(error.status === 401 ? 401 : 502, str(error.message, 200))
  }
}

/** 连接：先真问一次网关，验不过就不存 —— 存下一个错令牌只会让用户更晚发现。 */
async function connect(body) {
  // 留空 = 用官方网关；填了不合法就必须报错，不能默默改成官方网关（用户会以为
  // 连的是自己的网关，令牌却去了别处）。
  const typed = str(body?.baseUrl, 300)
  const parsedUrl = parseBaseUrl(typed)
  if (typed && !parsedUrl) return bad(400, '网关地址要以 http:// 或 https:// 开头')
  const baseUrl = parsedUrl || DEFAULT_BASE_URL
  const token = str(body?.token, 300)
  if (token.length < TOKEN_MIN_CHARS || !token.startsWith('pk_')) {
    return bad(400, '设备令牌看起来不对：它以 pk_ 开头，并且比这更长')
  }
  const device = str(body?.device, 60)
  const previous = config
  config = { ...config, baseUrl, token, device }
  try {
    const payload = await callGateway(`/v1/usage?month=${monthKey()}`, { timeoutMs: REQUEST_TIMEOUT_MS })
    await writeJsonFile(ACCOUNT_FILE, { version: 1, baseUrl, token, device, savedAt: new Date().toISOString() })
    snapshot = null
    const health = await probeHealth(baseUrl)
    const view = buildUsageView({
      usage: payload,
      month: monthKey(),
      baseUrl,
      health,
      models: [],
      token,
      live: true,
    })
    return {
      status: 200,
      body: { ...view, hint: `已连接 ${baseUrl.replace(/^https?:\/\//, '')} · ${clockText()}` },
    }
  } catch (error) {
    // 没验过就不落盘，并保留上一次可用的配置。
    config = previous
    return bad(error.status === 401 ? 401 : 502, str(error.message, 200))
  }
}

/** 试一句：真发一次最小请求，等于用真账验证令牌、线路与档位都通。 */
async function ask(body) {
  const text = str(body?.text, 2000)
  if (!text) return bad(400, '先写一句要问的话')
  const started = Date.now()
  try {
    const payload = await callGateway('/v1/chat/completions', {
      method: 'POST',
      body: {
        model: 'pilot-fast',
        messages: [{ role: 'user', content: text }],
        max_tokens: 128,
        stream: false,
      },
    })
    const answer = str(payload?.choices?.[0]?.message?.content, ANSWER_MAX_CHARS * 4)
    const elapsed = ((Date.now() - started) / 1000).toFixed(1)
    const total = num(payload?.usage?.total_tokens)
    return {
      status: 200,
      body: {
        summary: [
          { label: '档位', value: 'pilot-fast' },
          { label: '耗时', value: `${elapsed}s` },
          { label: 'tokens', value: total === null ? '--' : String(total) },
        ],
        items: answer
          ? [{ title: '回答', sub: answer.slice(0, ANSWER_MAX_CHARS), group: '试问结果' }]
          : [],
        empty: { title: '网关回了空内容', hint: '令牌与线路是通的，换一个问题再试。' },
        hint: '这次请求已计入本月用量。',
      },
    }
  } catch (error) {
    return bad(error.status === 402 ? 402 : 502, str(error.message, 200))
  }
}

async function request(params) {
  const route = params && typeof params.route === 'object' && params.route ? params.route : {}
  const body = params && typeof params.body === 'object' && params.body ? params.body : {}
  const method = String(route.method || '').toUpperCase()
  const path = String(route.path || '')
  if (method !== 'POST') return bad(405, `不支持 ${method}：这个插件的路由都是 POST`)
  switch (path) {
    case 'home':
      return home()
    case 'usage':
      return usage(body)
    case 'connect':
      return connect(body)
    case 'ask':
      return ask(body)
    default:
      return bad(404, `未知路由 ${method} ${path}`)
  }
}

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  config = params && params.config && typeof params.config === 'object' ? params.config : {}
  await mkdir(stateDir, { recursive: true })
  snapshot = await readJsonFile(SNAPSHOT_FILE)
  readyAt = new Date().toISOString()
  const cred = await credential()
  return {
    ok: true,
    plugin: 'pilot-gateway',
    readyAt,
    configured: Boolean(cred.token),
    baseUrl: cred.baseUrl,
  }
}

async function event(params) {
  const name = params && typeof params.event === 'string' ? params.event : ''
  return { ok: true, ignored: name }
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}

function replyError(id, error) {
  process.stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: str(String(error?.message || error), 300) },
    })}\n`,
  )
}

async function handleMessage(message) {
  const id = message && message.id !== undefined ? message.id : null
  try {
    if (message.method === 'plugin.activate') return reply(id, await activate(message.params || {}))
    if (message.method === 'plugin.request') return reply(id, await request(message.params || {}))
    if (message.method === 'plugin.event') return reply(id, await event(message.params || {}))
    return reply(id, { ok: false, error: `未知方法 ${String(message.method)}` })
  } catch (error) {
    return replyError(id, error)
  }
}

let buffer = ''
let queue = Promise.resolve()
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) {
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        parsed = null
      }
      // 宿主对 host.call 的回复必须插队：排在队列后面会让双方互等超时。
      if (parsed) {
        if (parsed.method === undefined) void handleMessage(parsed)
        else queue = queue.then(() => handleMessage(parsed))
      }
    }
    index = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => {
  queue.then(() => {
    process.exitCode = 0
  })
})
