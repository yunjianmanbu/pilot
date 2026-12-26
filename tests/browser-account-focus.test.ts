// 复用账号窗口时要「真的让用户看见」：切到前台、最小化的还原，显式传的 url 要导航。
//
// 这条用例锁住的是现场问题：工具回了「已复用窗口，登录/入口页：…」，但那个窗口
// 最小化或被压在别的窗口后面，用户看不到也就无从登录。这里起一个假的 CDP 端点
// （http + ws），断言复用分支确实调了 setWindowBounds(normal)、activate 和 Page.navigate。
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { launchAccount, pickPageTarget, writeAccountMarker } from '../src/main/browser/launcher'
import type { BrowserAccount } from '../src/shared/browser-accounts'

const roots: string[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface FakeCdp {
  port: number
  calls: Array<{ method: string; params: Record<string, unknown> }>
  activated: string[]
}

/** 假 CDP：/json/version 指向一条 browser ws，/json/list 给一个 page target。 */
async function fakeCdp(windowState: string): Promise<FakeCdp> {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const activated: string[] = []
  let port = 0
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url === '/json/version') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ Browser: 'Edg/1', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake` }))
      return
    }
    if (url === '/json/list') {
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify([
          { id: 'sw', type: 'service_worker', url: 'https://x/sw.js' },
          {
            id: 'page-1',
            type: 'page',
            url: 'https://dash.cloudflare.com/home',
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/page-1`,
          },
        ]),
      )
      return
    }
    if (url.startsWith('/json/activate/')) {
      activated.push(decodeURIComponent(url.slice('/json/activate/'.length)))
      res.end('Target activated')
      return
    }
    res.statusCode = 404
    res.end('')
  })
  const browser = new WebSocketServer({ noServer: true })
  const page = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const target = req.url === '/devtools/page/page-1' ? page : browser
    target.handleUpgrade(req, socket, head, (ws) => target.emit('connection', ws, req))
  })
  browser.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const message = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, unknown> }
      calls.push({ method: message.method, params: message.params })
      if (message.method === 'Browser.getWindowForTarget') {
        ws.send(JSON.stringify({ id: message.id, result: { windowId: 7, bounds: { windowState } } }))
        return
      }
      ws.send(JSON.stringify({ id: message.id, result: {} }))
    })
  })
  page.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const message = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, unknown> }
      calls.push({ method: message.method, params: message.params })
      ws.send(JSON.stringify({ id: message.id, result: { frameId: 'f1' } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push(server)
  const address = server.address()
  port = typeof address === 'object' && address ? address.port : 0
  return { port, calls, activated }
}

async function account(over: Partial<BrowserAccount> = {}): Promise<BrowserAccount> {
  const profileDir = await mkdtemp(join(tmpdir(), 'pilot-browser-focus-'))
  roots.push(profileDir)
  return {
    id: 'cloudflare-a',
    platform: 'cloudflare',
    platformLabel: 'Cloudflare',
    label: '号A',
    browser: 'edge',
    profileDir,
    port: 9,
    loginUrl: 'https://dash.cloudflare.com/sign-up',
    notes: '',
    sessions: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt: '',
    authState: 'unknown',
    authCheckedAt: '',
    authAccountName: '',
    lease: null,
    ...over,
  }
}

describe('复用的账号窗口要切到前台', () => {
  it('最小化的窗口 → 先还原成普通窗口再 activate', async () => {
    const cdp = await fakeCdp('minimized')
    const item = await account({ port: cdp.port })
    await writeAccountMarker(item)

    const outcome = await launchAccount(item, {})

    expect(outcome.state).toBe('running')
    expect(outcome.focused).toBe(true)
    expect(cdp.calls.find((call) => call.method === 'Browser.setWindowBounds')?.params).toEqual({
      windowId: 7,
      bounds: { windowState: 'normal' },
    })
    expect(cdp.activated).toEqual(['page-1'])
  })

  it('已经是普通窗口 → 不调 setWindowBounds，只 activate', async () => {
    const cdp = await fakeCdp('normal')
    const item = await account({ port: cdp.port })
    await writeAccountMarker(item)

    const outcome = await launchAccount(item, {})

    expect(outcome.focused).toBe(true)
    expect(cdp.calls.some((call) => call.method === 'Browser.setWindowBounds')).toBe(false)
    expect(cdp.activated).toEqual(['page-1'])
  })

  it('复用时显式传的 url 会被导航（以前会被静默忽略）', async () => {
    const cdp = await fakeCdp('normal')
    const item = await account({ port: cdp.port })
    await writeAccountMarker(item)

    const outcome = await launchAccount(item, { url: 'https://dash.cloudflare.com/abc/home' })

    expect(outcome.navigatedUrl).toBe('https://dash.cloudflare.com/abc/home')
    const navigate = cdp.calls.find((call) => call.method === 'Page.navigate')
    expect(navigate?.params).toEqual({ url: 'https://dash.cloudflare.com/abc/home' })
  })

  it('没传 url 的复用不导航，也不改掉用户正在看的页面', async () => {
    const cdp = await fakeCdp('normal')
    const item = await account({ port: cdp.port })
    await writeAccountMarker(item)

    const outcome = await launchAccount(item, {})

    expect(outcome.navigatedUrl).toBeUndefined()
    expect(cdp.calls.some((call) => call.method === 'Page.navigate')).toBe(false)
  })

  it('端口上没浏览器时挑页面 target 返回 null，不抛错', () => {
    expect(pickPageTarget([])).toBeNull()
    expect(pickPageTarget([{ id: 'sw', type: 'service_worker' }])).toBeNull()
    expect(pickPageTarget([{ id: 'sw', type: 'service_worker' }, { id: 'p1', type: 'page' }])).toBe('p1')
  })
})
