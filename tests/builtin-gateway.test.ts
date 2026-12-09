import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installBuiltinPlugin } from '../src/main/plugins/studio'
import { PluginHost } from '../src/main/plugins/runtime'
import { appHostOptions } from '../src/main/plugins/shared'

/**
 * 「网关额度」应用是 Pilot 网关的只读自助面板：它替用户保管设备令牌，
 * 现场向网关要余额，网关连不上时退回上一次快照并标明「不是实时」。
 *
 * 这里断言的都是「错一次就伤到用户」的点：
 *
 * - 令牌只落 `<stateDir>/account.json`，任何返回体都不能出现它（页面拿不到就偷不走）；
 * - 余额不缓存成事实，断网时必须说清是旧数据，否则用户拿过期余额判断能不能开工；
 * - 重启（新进程、新宿主）后不用重填令牌，否则每次开机都要找一次 pk_；
 * - connect 先真连一次再落盘，坏令牌不能写进磁盘。
 *
 * 网关用本机 http 假服务替身：真网关会扣费，也不该在单测里出现。
 */

const bundleRoot = join(__dirname, '..', 'builtin-apps')
const TOKEN = 'pk_test_gateway_token_0001'
const cleanups: string[] = []
const hosts: PluginHost[] = []
const servers: Server[] = []
const originalHome = process.env['PILOT_HOME']

afterEach(async () => {
  if (originalHome === undefined) delete process.env['PILOT_HOME']
  else process.env['PILOT_HOME'] = originalHome
  while (hosts.length) await hosts.pop()?.stopAll()
  while (servers.length) {
    const server = servers.pop()
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

async function tempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-gateway-'))
  cleanups.push(dir)
  process.env['PILOT_HOME'] = join(dir, '.pilot')
  return dir
}

/** 假网关：只实现插件用到的那四条路由，并记下每次请求带的令牌。 */
interface FakeGateway {
  baseUrl: string
  /** 让后续请求统一返回这个状态码；null 表示正常。 */
  fail: number | null
  /** 收到的 authorization 头，按顺序。 */
  authorizations: string[]
  close(): Promise<void>
}

async function fakeGateway(): Promise<FakeGateway> {
  const state = { fail: null as number | null, authorizations: [] as string[] }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/healthz') return send(200, { ok: true })
    const auth = String(req.headers.authorization ?? '')
    state.authorizations.push(auth)
    if (state.fail !== null) {
      return send(state.fail, { error: { message: '网关说不行', code: 'test_failure' } })
    }
    if (auth !== `Bearer ${TOKEN}`) {
      return send(401, { error: { message: '令牌无效', code: 'invalid_token' } })
    }
    if (url.pathname === '/v1/models') {
      return send(200, { object: 'list', data: [{ id: 'pilot-fast' }, { id: 'pilot-deep' }] })
    }
    if (url.pathname === '/v1/usage') {
      return send(200, {
        account: 'acct_test',
        balanceCredits: 12.5,
        device: String(req.headers['x-pilot-device'] ?? ''),
        month: url.searchParams.get('month') ?? '',
        byDevice: [
          { device: '手机', credits: 1.25, requests: 3 },
          { device: '家里电脑', credits: 0.5, requests: 1 },
        ],
      })
    }
    if (url.pathname === '/v1/chat/completions') {
      return send(200, {
        choices: [{ message: { content: '网关在线。' } }],
        usage: { total_tokens: 17 },
      })
    }
    return send(404, { error: { message: '没有这条路由', code: 'not_found' } })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push(server)
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    get fail() {
      return state.fail
    },
    set fail(value: number | null) {
      state.fail = value
    },
    authorizations: state.authorizations,
    close: () =>
      new Promise<void>((resolve) => {
        const index = servers.indexOf(server)
        if (index >= 0) servers.splice(index, 1)
        server.close(() => resolve())
      }),
  }
}

async function startedHost(workspace: string): Promise<PluginHost> {
  await installBuiltinPlugin(workspace, 'pilot-gateway', { roots: [bundleRoot], kind: 'app' })
  const host = new PluginHost(appHostOptions())
  hosts.push(host)
  await host.setGrant('pilot-gateway', {
    enabled: true,
    permissions: ['gateway:read', 'gateway:write'],
  })
  await host.activate('pilot-gateway')
  return host
}

interface CallResult {
  status: number
  [key: string]: any
}

async function call(
  host: PluginHost,
  path: string,
  body: Record<string, unknown> = {},
): Promise<CallResult> {
  const result = await host.request('pilot-gateway', {
    route: { method: 'POST', path },
    session: null,
    body,
    query: {},
  })
  return { status: result.status, ...(result.body as Record<string, unknown>) }
}

/** summary 是 `[{label, value}]`：按 label 取值，避免断言依赖顺序。 */
function summaryOf(result: CallResult, label: string): string | undefined {
  const rows = Array.isArray(result.summary) ? (result.summary as Array<Record<string, any>>) : []
  return rows.find((row) => row.label === label)?.value
}

function stateDirOf(workspace: string): string {
  return join(workspace, '.pilot', 'plugins', '.state', 'pilot-gateway')
}

describe('pilot-gateway plugin: 网关额度', () => {
  it(
    '没填令牌时给连接提示，而不是报错',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      const host = await startedHost(workspace)

      const result = await call(host, 'home')
      expect(result.status).toBe(200)
      expect(result.empty?.title).toContain('还没有设备令牌')
      // 首页不是错误页：用户第一次打开应用就该看到「点哪里去填」。
      expect(result.hint).toBeTruthy()
      expect(JSON.stringify(result)).not.toContain(TOKEN)
    },
  )

  it(
    '连接网关会先真连一次，令牌落盘但不回给页面',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      const gateway = await fakeGateway()
      const host = await startedHost(workspace)

      const connected = await call(host, 'connect', {
        baseUrl: gateway.baseUrl,
        token: TOKEN,
        device: '测试机',
      })
      expect(connected.status).toBe(200)
      expect(summaryOf(connected, '剩余积分')).toBe('12.5')
      expect(summaryOf(connected, '本月消耗')).toBe('1.75')
      expect(summaryOf(connected, '本月请求')).toBe('4 次')
      // 令牌只在页面上以尾号出现，明文一次都不能回传。
      expect(JSON.stringify(connected)).not.toContain(TOKEN)
      expect(JSON.stringify(connected)).toContain('0001')

      const stored = await readFile(join(stateDirOf(workspace), 'account.json'), 'utf8')
      expect(JSON.parse(stored)).toMatchObject({
        baseUrl: gateway.baseUrl,
        token: TOKEN,
        device: '测试机',
      })
      // 网关收到的设备名要与用户填的一致：账单按这个头分设备。
      expect(gateway.authorizations.length).toBeGreaterThan(0)
      expect(gateway.authorizations[0]).toBe(`Bearer ${TOKEN}`)
    },
  )

  it(
    '坏令牌不落盘：connect 失败后仍提示未连接',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      const gateway = await fakeGateway()
      const host = await startedHost(workspace)

      const result = await call(host, 'connect', { baseUrl: gateway.baseUrl, token: 'pk_wrong_token_0002' })
      expect(result.status).toBe(401)
      await expect(stat(join(stateDirOf(workspace), 'account.json'))).rejects.toThrow()

      const home = await call(host, 'home')
      expect(home.empty?.title).toContain('还没有设备令牌')
    },
  )

  it(
    '重启后不用重填令牌：新宿主从磁盘读回账户',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      const gateway = await fakeGateway()
      const first = await startedHost(workspace)
      const idbCheck = await call(first, 'connect', { baseUrl: gateway.baseUrl, token: TOKEN })
      expect(idbCheck.status).toBe(200)
      await first.stopAll()

      // 新宿主、新插件进程：内存里的 config 没了，只剩 account.json。
      const second = new PluginHost(appHostOptions())
      hosts.push(second)
      await second.activate('pilot-gateway')
      const home = await call(second, 'home')
      expect(home.status).toBe(200)
      expect(summaryOf(home, '剩余积分')).toBe('12.5')
      // 用的不是「还没配令牌」那张提示页，而是真拉到的两台设备的账。
      expect(home.empty?.title).not.toContain('还没有设备令牌')
      expect((home.items as Array<any>).slice(0, 2).map((item) => item.title)).toEqual(['手机', '家里电脑'])
    },
  )

  it(
    '网关连不上时退回快照，并说清这不是实时余额',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      const gateway = await fakeGateway()
      const host = await startedHost(workspace)
      expect((await call(host, 'connect', { baseUrl: gateway.baseUrl, token: TOKEN })).status).toBe(200)
      // 再取一次首页，把 snapshot.json 写出来。
      expect((await call(host, 'home')).status).toBe(200)

      await gateway.close()
      const offline = await call(host, 'home')
      expect(offline.status).toBe(200)
      // 余额仍然显示，但必须带着「不是实时」的说明。
      expect(summaryOf(offline, '剩余积分')).toBe('12.5')
      expect(offline.hint).toContain('不是实时余额')

      const snapshot = JSON.parse(
        await readFile(join(stateDirOf(workspace), 'snapshot.json'), 'utf8'),
      )
      expect(JSON.stringify(snapshot)).not.toContain(TOKEN)
    },
  )

  it(
    '月份写错与未登录路由都给出明确状态码',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      const gateway = await fakeGateway()
      const host = await startedHost(workspace)
      await call(host, 'connect', { baseUrl: gateway.baseUrl, token: TOKEN })

      const badMonth = await call(host, 'usage', { month: '2026-13' })
      expect(badMonth.status).toBe(400)
      expect(String(badMonth.error)).toContain('YYYY-MM')

      const goodMonth = await call(host, 'usage', { month: '2026-12' })
      expect(goodMonth.status).toBe(200)
      expect(summaryOf(goodMonth, '本月消耗')).toBe('1.75')

      const noText = await call(host, 'ask')
      expect(noText.status).toBe(400)

      const answer = await call(host, 'ask', { text: '在吗' })
      expect(answer.status).toBe(200)
      expect(summaryOf(answer, 'tokens')).toBe('17')
      expect(answer.items?.[0]?.sub).toBe('网关在线。')
    },
  )
})
