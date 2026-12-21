#!/usr/bin/env node
/**
 * Pilot 远程桌面插件（被控端）。
 *
 * 它自己不碰屏幕和输入：抓屏要用 Electron 主进程的 desktopCapturer，输入注入要
 * 用主进程维护的常驻进程，所以两条路由都只是把请求转成 `host.call`：
 * - `screen` → `host.screen.capture`（需要 host:screen）；
 * - `input`  → `host.input`（需要 host:input）。
 *
 * 协议与 worklog 一致：stdin/stdout 每行一个 JSON，宿主发 `plugin.activate` /
 * `plugin.request`，这里回 `{ id, result }` 或 `{ id, error }`；插件要宿主做事时
 * 发 `{ id, method: 'host.call', params: { capability, payload } }`，宿主用同一个
 * id 把结果写回 stdin。
 */
let config = {}
let readyAt = null

const pendingCalls = new Map()
let hostCallSeq = 0

function hostCall(capability, payload) {
  const id = `plugin-host-${++hostCallSeq}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(id)
      reject(new Error(`host.call ${capability} timed out`))
    }, 12000)
    timer.unref?.()
    pendingCalls.set(id, {
      resolve: (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    })
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: id, method: 'host.call', params: { capability: capability, payload: payload } }) + '\n',
    )
  })
}

function configNumber(key, fallback, min, max) {
  const raw = config[key]
  const value = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim())
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

async function activate(params) {
  config = params && params.config && typeof params.config === 'object' ? params.config : {}
  readyAt = new Date().toISOString()
  return { ok: true, plugin: params && params.plugin ? params.plugin.id : null, readyAt: readyAt }
}

async function screen(body) {
  const rawWidth = typeof body.maxWidth === 'number' ? body.maxWidth : configNumber('maxWidth', 1280, 320, 2560)
  const rawQuality = typeof body.quality === 'number' ? body.quality : configNumber('quality', 55, 20, 90)
  const maxWidth = Math.min(2560, Math.max(320, Math.round(Number(rawWidth) || 1280)))
  const quality = Math.min(90, Math.max(20, Math.round(Number(rawQuality) || 55)))
  const payload = { maxWidth: maxWidth, quality: quality }
  if (typeof body.sinceId === 'string' && body.sinceId) payload.sinceId = body.sinceId.slice(0, 64)
  try {
    const result = await hostCall('host.screen.capture', payload)
    return { status: 200, body: result }
  } catch (error) {
    return {
      status: 502,
      body: { error: error instanceof Error ? error.message : String(error) },
    }
  }
}

async function input(body) {
  const action = typeof body.action === 'string' ? body.action : ''
  if (action !== 'move' && action !== 'click' && action !== 'key' && action !== 'type' && action !== 'wheel') {
    return { status: 400, body: { error: 'action 必须是 move / click / key / type / wheel' } }
  }
  const event = { action: action }
  if (typeof body.x === 'number' && Number.isFinite(body.x)) event.x = body.x
  if (typeof body.y === 'number' && Number.isFinite(body.y)) event.y = body.y
  if (body.button === 'right') event.button = 'right'
  if (typeof body.key === 'string' && body.key) event.key = body.key.slice(0, 64)
  if (typeof body.text === 'string' && body.text) event.text = body.text.slice(0, 500)
  if (action === 'wheel') {
    const clampScroll = (value) => Math.max(-1200, Math.min(1200, Math.round(value)))
    if (typeof body.deltaX === 'number' && Number.isFinite(body.deltaX)) event.deltaX = clampScroll(body.deltaX)
    if (typeof body.deltaY === 'number' && Number.isFinite(body.deltaY)) event.deltaY = clampScroll(body.deltaY)
  }
  try {
    const result = await hostCall('host.input', event)
    return { status: 200, body: result }
  } catch (error) {
    return {
      status: 502,
      body: { error: error instanceof Error ? error.message : String(error) },
    }
  }
}

async function request(params) {
  const route = params && params.route && typeof params.route === 'object' ? params.route : {}
  const body = params && params.body && typeof params.body === 'object' ? params.body : {}
  if (route.path === 'screen' && route.method === 'POST') return screen(body)
  if (route.path === 'input' && route.method === 'POST') return input(body)
  if (route.path === 'health' && route.method === 'GET') {
    return { status: 200, body: { ok: true, readyAt: readyAt } }
  }
  return {
    status: 404,
    body: { error: 'unknown route ' + String(route.method) + ' ' + String(route.path) },
  }
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: id, result: result }) + '\n')
}

function replyError(id, code, message) {
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id: id, error: { code: code, message: message } }) + '\n',
  )
}

async function handleMessage(message) {
  const id = message.id
  // 没有 method 的入站消息是宿主对 host.call 的回复。
  if (message.method === undefined && pendingCalls.has(id)) {
    const pending = pendingCalls.get(id)
    pendingCalls.delete(id)
    if (message.error) pending.reject(new Error(message.error.message ?? 'host.call failed'))
    else pending.resolve(message.result)
    return
  }
  const params = message.params && typeof message.params === 'object' ? message.params : {}
  try {
    if (message.method === 'plugin.activate') return reply(id, await activate(params))
    if (message.method === 'plugin.request') return reply(id, await request(params))
    if (message.method === 'plugin.event') return reply(id, { ok: true, ignored: true })
    if (message.method === 'plugin.deactivate') return reply(id, { ok: true })
    return replyError(id, 400, 'unknown method ' + String(message.method))
  } catch (error) {
    return replyError(id, 500, error instanceof Error ? error.message : String(error))
  }
}

let buffer = ''
// 请求按到达顺序串行处理；例外是宿主对 host.call 的回复（没有 method），
// 它必须插队立刻处理，否则正在等它的请求会占住队列、双方互等到超时。
let queue = Promise.resolve()
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) {
      let parsed = null
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        parsed = null
      }
      if (parsed && typeof parsed === 'object') {
        if (parsed.method === undefined) void handleMessage(parsed)
        else queue = queue.then(() => handleMessage(parsed))
      }
    }
    index = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => {
  // stdout 是管道，直接 process.exit() 会丢掉还没刷出去的回复。
  queue.then(() => {
    process.exitCode = 0
  })
})
