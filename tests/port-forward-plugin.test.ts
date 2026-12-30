/**
 * 内置插件「内网穿透」的端到端验收：插件进程经 PluginHost 加载，连到
 * 真实的中继器（pilot-connector/server.mjs），按「待授权 → 控制台授权 → 公网端口
 * 转发 → 独立通道单开一条 → 撤销即停」走完整条内网穿透链路。
 *
 * 与 pilot-connector/test/tunnel.test.mjs 的区别：那边用最小线协议客户端验中继，
 * 这边验的是用户真正会装的那个插件（stdin/stdout 宿主协议 + 自己的 WebSocket），
 * 所以线协议对不上、插件没被常驻启动、端口映射解析错都会在这里红。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { rm } from 'node:fs/promises'
import { mkdtemp } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installBuiltinPlugin } from '../src/main/plugins/studio'
import { PluginHost } from '../src/main/plugins/runtime'
import { pluginHostOptions } from '../src/main/plugins/shared'
import { pilotPluginsRoot } from '../src/main/pilot-home'

const bundleRoot = join(__dirname, '..', 'builtin-plugins')
const roots = [bundleRoot]
const relayServer = join(__dirname, '..', '..', 'pilot-connector', 'server.mjs')
const ADMIN_TOKEN = 'port-forward-plugin-test-token'
const CLIENT_ID = 'port-forward-plugin-e2e'

const cleanups: Array<() => Promise<void> | void> = []
const hosts: PluginHost[] = []

afterEach(async () => {
  while (hosts.length) await hosts.pop()?.stopAll()
  while (cleanups.length) await cleanups.pop()?.()
  // 插件是全局的（`~/.pilot/plugins`）：本文件由 setup-pilot-home 指向临时目录。
  const installed = pilotPluginsRoot()
  if (installed) {
    await rm(installed, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }).catch(
      () => undefined,
    )
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-port-forward-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 }))
  return dir
}

function makeHost(root: string): PluginHost {
  const host = new PluginHost({ ...pluginHostOptions(root) })
  hosts.push(host)
  return host
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function freePort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

/** 找一段连续空闲的公网端口，作为 TUNNEL_PORT_RANGE。 */
async function freePortRange(count: number): Promise<number[]> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const base = 22_000 + Math.floor(Math.random() * 20_000)
    const ports = Array.from({ length: count }, (_, index) => base + index)
    const free = await Promise.all(ports.map((port) => portFree(port)))
    if (free.every(Boolean)) return ports
  }
  throw new Error('找不到连续空闲端口')
}

async function startRelay(env: Record<string, string>): Promise<{ port: number }> {
  const port = await freePort()
  const child = spawn(process.execPath, [relayServer], {
    env: {
      ...process.env,
      PORT: String(port),
      BIND: '127.0.0.1',
      WS_PATH: '/connector',
      RELAY_ADMIN_TOKEN: ADMIN_TOKEN,
      TUNNEL_PUBLIC_BIND: '127.0.0.1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  cleanups.push(async () => {
    if (child.exitCode !== null) return
    child.kill()
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 2_000))])
  })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    out += chunk
  })
  child.stderr.on('data', (chunk: string) => {
    out += chunk
  })
  const deadline = Date.now() + 8_000
  while (!out.includes('listening on')) {
    if (Date.now() > deadline) throw new Error(`中继没起来：${out}`)
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  return { port }
}

async function startEcho(): Promise<number> {
  const socketsInUse = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    socketsInUse.add(socket)
    socket.on('close', () => socketsInUse.delete(socket))
    socket.on('data', (chunk) => socket.write(chunk))
    socket.on('error', () => undefined)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => {
    // server.close() 要等所有连接断开；插件被杀后套接字可能还挂着，手动砸掉。
    for (const socket of socketsInUse) socket.destroy()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const address = server.address()
  return typeof address === 'object' && address ? address.port : 0
}

/**
 * 模拟窄带上行：插件 → 中继器方向按 bytesPerSecond 限速转发，反向不限。
 * 家用宽带下行大上行小，上行堵住时插件的 ws 发送缓冲会涨起来。
 */
async function startThrottleProxy(targetPort: number, bytesPerSecond: number): Promise<number> {
  const tickMs = 100
  const budgetPerTick = Math.max(1024, Math.round((bytesPerSecond * tickMs) / 1000))
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1')
    client.on('error', () => undefined)
    upstream.on('error', () => undefined)
    client.on('close', () => upstream.destroy())
    upstream.on('close', () => client.destroy())
    const queue: Buffer[] = []
    client.on('data', (chunk: Buffer) => {
      queue.push(chunk)
      if (queue.length > 300) client.pause()
    })
    const timer = setInterval(() => {
      let budget = budgetPerTick
      while (budget > 0 && queue.length > 0) {
        const head = queue[0] as Buffer
        if (head.length <= budget) {
          queue.shift()
          upstream.write(head)
          budget -= head.length
        } else {
          queue[0] = head.subarray(budget)
          upstream.write(head.subarray(0, budget))
          budget = 0
        }
      }
      if (queue.length < 100) client.resume()
    }, tickMs)
    timer.unref?.()
    upstream.on('data', (chunk) => client.write(chunk))
    client.on('close', () => clearInterval(timer))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const address = server.address()
  return typeof address === 'object' && address ? address.port : 0
}

/** 对公网端口做一次真实 TCP 往返；连不上返回 null。 */
function probeTcp(port: number, payload = 'ping-through-tunnel'): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    let replied = ''
    const finish = (value: string | null): void => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(2_500, () => finish(null))
    socket.on('error', () => finish(null))
    socket.on('connect', () => socket.write(payload))
    socket.on('data', (chunk) => {
      replied += chunk.toString('utf8')
      if (replied.length >= payload.length) finish(replied)
    })
  })
}

async function admin(
  base: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${base}/admin/api/tunnels/decide`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }
  return { status: response.status, body: parsed }
}

interface PortView {
  publicPort: number
  localPort: number
  mode: string
  /** `http` | `https`：https 由中继器在公网端口上终结 TLS（自签名证书） */
  tls: string
  state: string
  note: string
  channel: string | null
}

interface ChannelView {
  key: string
  scope: string
  state: string
  ports: number[]
}

interface StatusBody {
  configured: boolean
  running: boolean
  clientId: string
  errors: string[]
  ports: PortView[]
  channels: ChannelView[]
}

async function readStatus(host: PluginHost): Promise<StatusBody> {
  const result = await host.request('port-forward', {
    route: { method: 'GET', path: 'status' },
    session: null,
    body: null,
    query: {},
  })
  expect(result.status).toBe(200)
  return result.body as StatusBody
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false>,
  what: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    last = await probe()
    if (last) return last as T
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`等不到：${what}（最后一次 ${JSON.stringify(last)}）`)
}

describe('内网穿透 插件', () => {
  it('启用即常驻启动，未授权不放行，控制台授权后转发，撤销即停', async () => {
    const workspace = await tempDir()
    const stateFile = join(workspace, 'tunnel-state.json')
    const range = await freePortRange(4)
    const { port: relayPort } = await startRelay({
      TUNNEL_PORT_RANGE: `${range[0]}-${range[range.length - 1]}`,
      TUNNEL_STATE_FILE: stateFile,
    })
    const relayOrigin = `http://127.0.0.1:${relayPort}`
    const echoPort = await startEcho()
    const publicPort = range[0] as number

    await installBuiltinPlugin(workspace, 'port-forward', { roots })
    const host = makeHost(workspace)
    // 不调 host.activate：resident 插件在启用那一刻就该连出去。
    await host.setGrant('port-forward', {
      enabled: true,
      permissions: [],
      config: {
        relayUrl: `ws://127.0.0.1:${relayPort}/connector`,
        deviceName: '端到端测试机',
        clientId: CLIENT_ID,
        ports: `${publicPort}=${echoPort}`,
      },
    })

    const connected = await waitFor(async () => {
      const status = await readStatus(host)
      const port = status.ports[0]
      if (!port || status.channels[0]?.state !== 'ready') return null
      return { status, port }
    }, '默认通道握手完成')
    expect(connected.status.errors).toEqual([])
    expect(connected.status.channels).toHaveLength(1)
    expect(connected.status.channels[0]?.scope).toBe('default')
    expect(connected.port.state).toBe('pending')
    expect(connected.port.localPort).toBe(echoPort)

    // 待授权：中继器还没监听这个公网端口。
    expect(await probeTcp(publicPort)).toBeNull()

    const approved = await admin(relayOrigin, {
      action: 'approve',
      clientId: CLIENT_ID,
      publicPort,
    })
    expect(approved.status).toBe(200)

    const live = await waitFor(async () => {
      const status = await readStatus(host)
      const port = status.ports[0]
      return port?.state === 'approved' ? port : null
    }, '插件收到授权通知')
    expect(live.publicPort).toBe(publicPort)
    expect(await probeTcp(publicPort)).toBe('ping-through-tunnel')

    const revoked = await admin(relayOrigin, {
      action: 'revoke',
      clientId: CLIENT_ID,
      publicPort,
    })
    expect(revoked.status).toBe(200)
    expect(await probeTcp(publicPort)).toBeNull()
    await waitFor(async () => {
      const status = await readStatus(host)
      return status.ports[0]?.state !== 'approved' ? true : null
    }, '插件收到撤销通知')
  }, 40_000)

  it('本机端口没有服务时，状态标出 upstream-down，公网访问得到 502 和原因', async () => {
    const workspace = await tempDir()
    const stateFile = join(workspace, 'tunnel-state.json')
    const range = await freePortRange(4)
    const { port: relayPort } = await startRelay({
      TUNNEL_PORT_RANGE: `${range[0]}-${range[range.length - 1]}`,
      TUNNEL_STATE_FILE: stateFile,
    })
    const relayOrigin = `http://127.0.0.1:${relayPort}`
    // 拿一个没人在听的端口：开一下再关掉它。
    const deadPort = await freePort()
    const publicPort = range[0] as number

    await installBuiltinPlugin(workspace, 'port-forward', { roots })
    const host = makeHost(workspace)
    await host.setGrant('port-forward', {
      enabled: true,
      permissions: [],
      config: {
        relayUrl: `ws://127.0.0.1:${relayPort}/connector`,
        deviceName: '端到端测试机',
        clientId: CLIENT_ID,
        ports: `${publicPort}=${deadPort}`,
      },
    })

    await waitFor(async () => {
      const status = await readStatus(host)
      return status.channels[0]?.state === 'ready' ? status : null
    }, '默认通道握手完成')

    const approved = await admin(relayOrigin, {
      action: 'approve',
      clientId: CLIENT_ID,
      publicPort,
    })
    expect(approved.status).toBe(200)

    // 通道已连上、端口已授权，但本机那一端没有服务：面板要能直接看出来。
    const down = await waitFor(async () => {
      const status = await readStatus(host)
      const port = status.ports[0]
      return port?.state === 'upstream-down' ? port : null
    }, '本机端口探活发现没有服务')
    expect(down.note).toContain('没有服务在监听')
    expect(down.note).toContain(String(deadPort))

    // 公网访问端拿到可读的 502，而不是空响应。
    const response = await fetch(`http://127.0.0.1:${publicPort}/`)
    expect(response.status).toBe(502)
    expect(await response.text()).toContain('ECONNREFUSED')
  }, 40_000)

  it('勾选开启 https 后，公网端口由中继器终结 TLS，默认用自动生成的自签名证书', async () => {
    const workspace = await tempDir()
    const range = await freePortRange(4)
    const { port: relayPort } = await startRelay({
      TUNNEL_PORT_RANGE: `${range[0]}-${range[range.length - 1]}`,
      TUNNEL_STATE_FILE: join(workspace, 'tunnel-state.json'),
    })
    const relayOrigin = `http://127.0.0.1:${relayPort}`
    const echoPort = await startEcho()
    const publicPort = range[0] as number

    await installBuiltinPlugin(workspace, 'port-forward', { roots })
    const host = makeHost(workspace)
    await host.setGrant('port-forward', {
      enabled: true,
      permissions: [],
      config: {
        relayUrl: `ws://127.0.0.1:${relayPort}/connector`,
        deviceName: 'HTTPS 测试机',
        clientId: CLIENT_ID,
        ports: `${publicPort}=${echoPort}`,
        https: true,
      },
    })

    const connected = await waitFor(async () => {
      const status = await readStatus(host)
      const port = status.ports[0]
      if (!port || status.channels[0]?.state !== 'ready') return null
      return { status, port }
    }, '默认通道握手完成')
    expect(connected.status.errors).toEqual([])
    expect(connected.port.tls).toBe('https')

    expect(
      await admin(relayOrigin, { action: 'approve', clientId: CLIENT_ID, publicPort }),
    ).toMatchObject({ status: 200 })
    await waitFor(async () => {
      const status = await readStatus(host)
      return status.ports[0]?.state === 'approved' ? true : null
    }, '插件收到授权通知')

    // 公网端口说 TLS：握手（自签证书不校验）后字节经解密原样往返。
    const replied = await new Promise<string | null>((resolve) => {
      const socket = tls.connect({ host: '127.0.0.1', port: publicPort, rejectUnauthorized: false })
      let text = ''
      const finish = (value: string | null): void => {
        socket.destroy()
        resolve(value)
      }
      socket.setTimeout(3_000, () => finish(null))
      socket.on('secureConnect', () => socket.write('ping-https'))
      socket.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8')
        if (text.length >= 'ping-https'.length) finish(text)
      })
      socket.on('error', () => finish(null))
    })
    expect(replied).toBe('ping-https')
  }, 40_000)

  it('标了 @独立 的端口单开一条独立通道，两条通道各自授权', async () => {
    const workspace = await tempDir()
    const range = await freePortRange(4)
    const { port: relayPort } = await startRelay({
      TUNNEL_PORT_RANGE: `${range[0]}-${range[range.length - 1]}`,
      TUNNEL_STATE_FILE: join(workspace, 'tunnel-state.json'),
    })
    const relayOrigin = `http://127.0.0.1:${relayPort}`
    const echoDefault = await startEcho()
    const echoDedicated = await startEcho()
    const defaultPort = range[0] as number
    const dedicatedPort = range[1] as number

    await installBuiltinPlugin(workspace, 'port-forward', { roots })
    const host = makeHost(workspace)
    await host.setGrant('port-forward', {
      enabled: true,
      permissions: [],
      config: {
        relayUrl: `ws://127.0.0.1:${relayPort}/connector`,
        deviceName: '独立通道测试机',
        clientId: CLIENT_ID,
        ports: `${defaultPort}=${echoDefault}, ${dedicatedPort}=${echoDedicated}@独立`,
      },
    })
    await host.activate('port-forward')

    const ready = await waitFor(async () => {
      const status = await readStatus(host)
      if (status.channels.length !== 2) return null
      if (!status.channels.every((channel) => channel.state === 'ready')) return null
      return status
    }, '两条通道都握手完成')
    const scopes = ready.channels.map((channel) => channel.scope).sort()
    expect(scopes).toEqual(['dedicated', 'default'])
    // 独立通道只注册它自己那个端口。
    const dedicated = ready.channels.find((channel) => channel.scope === 'dedicated')
    expect(dedicated?.ports).toEqual([dedicatedPort])
    const shared = ready.channels.find((channel) => channel.scope === 'default')
    expect(shared?.ports).toEqual([defaultPort])
    expect(ready.ports.find((port) => port.publicPort === dedicatedPort)?.mode).toBe('dedicated')

    expect(await admin(relayOrigin, { action: 'approve', clientId: CLIENT_ID, publicPort: dedicatedPort })).toMatchObject({ status: 200 })
    expect(await admin(relayOrigin, { action: 'approve', clientId: CLIENT_ID, publicPort: defaultPort })).toMatchObject({ status: 200 })

    await waitFor(async () => {
      const status = await readStatus(host)
      return status.ports.every((port) => port.state === 'approved') ? true : null
    }, '两个端口都收到授权')

    expect(await probeTcp(defaultPort, 'default-channel')).toBe('default-channel')
    expect(await probeTcp(dedicatedPort, 'dedicated-channel')).toBe('dedicated-channel')

    // 撤销独立端口不影响默认通道上那个端口。
    expect(await admin(relayOrigin, { action: 'revoke', clientId: CLIENT_ID, publicPort: dedicatedPort })).toMatchObject({ status: 200 })
    expect(await probeTcp(dedicatedPort)).toBeNull()
    expect(await probeTcp(defaultPort, 'still-open')).toBe('still-open')
  }, 40_000)

  it('大响应走二进制数据帧（bin1）逐字节到达，慢浏览器不堵住同通道的其他请求', async () => {
    const workspace = await tempDir()
    const range = await freePortRange(4)
    const { port: relayPort } = await startRelay({
      TUNNEL_PORT_RANGE: `${range[0]}-${range[range.length - 1]}`,
      TUNNEL_STATE_FILE: join(workspace, 'tunnel-state.json'),
    })
    const relayOrigin = `http://127.0.0.1:${relayPort}`
    const publicPort = range[0] as number
    const BIG = 8 * 1024 * 1024
    const big = Buffer.alloc(BIG)
    for (let i = 0; i < BIG; i += 1) big[i] = (i * 31 + 7) & 0xff
    const digest = createHash('sha256').update(big).digest('hex')
    const httpServer = http.createServer((req, res) => {
      if (req.url === '/big') {
        res.writeHead(200, { 'Content-Length': String(BIG) })
        res.end(big)
        return
      }
      res.writeHead(200, { 'Content-Length': '4' })
      res.end('pong')
    })
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve) => httpServer.close(() => resolve())))
    const address = httpServer.address()
    const localPort = typeof address === 'object' && address ? address.port : 0

    await installBuiltinPlugin(workspace, 'port-forward', { roots })
    const host = makeHost(workspace)
    await host.setGrant('port-forward', {
      enabled: true,
      permissions: [],
      config: {
        relayUrl: `ws://127.0.0.1:${relayPort}/connector`,
        deviceName: '二进制数据帧测试机',
        clientId: CLIENT_ID,
        ports: `${publicPort}=${localPort}`,
      },
    })
    await host.activate('port-forward')
    await waitFor(async () => {
      const status = await readStatus(host)
      return status.channels[0]?.state === 'ready' ? status : null
    }, '通道握手完成')
    expect(
      await admin(relayOrigin, { action: 'approve', clientId: CLIENT_ID, publicPort }),
    ).toMatchObject({ status: 200 })
    await waitFor(async () => {
      const status = await readStatus(host)
      return status.ports[0]?.state === 'approved' ? true : null
    }, '端口收到授权')
    // 中继器侧看得到这条通道协商到了二进制数据帧 + 逐流反压。
    const overview = (await (
      await fetch(`${relayOrigin}/admin/api/overview`, {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      })
    ).json()) as { tunnels?: { channels?: Array<{ caps?: string[] }> } }
    const caps = (overview.tunnels?.channels ?? [])[0]?.caps ?? []
    expect(caps).toEqual(expect.arrayContaining(['bin1', 'flow1']))

    // ① 慢浏览器：发出请求后先不读，把中继写公网连接的缓冲顶起来。
    const slow = net.connect({ host: '127.0.0.1', port: publicPort })
    const chunks: Buffer[] = []
    slow.on('error', () => undefined)
    await once(slow, 'connect')
    slow.write('GET /big HTTP/1.1\r\nHost: tunnel\r\nConnection: close\r\n\r\n')
    slow.pause()
    const ended = new Promise<Buffer>((resolve, reject) => {
      slow.on('data', (chunk: Buffer) => chunks.push(chunk))
      slow.on('end', () => resolve(Buffer.concat(chunks)))
      slow.on('close', () => resolve(Buffer.concat(chunks)))
      setTimeout(() => reject(new Error('大响应 20s 内没有传完')), 20_000).unref?.()
    })
    await new Promise((resolve) => setTimeout(resolve, 800))
    // ② 大响应还堵着时，同通道的其他请求必须很快回来（整条通道被暂停的话这里会超时）。
    const pings = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const started = Date.now()
        const response = await fetch(`http://127.0.0.1:${publicPort}/ping`)
        const text = await response.text()
        return { status: response.status, text, ms: Date.now() - started }
      }),
    )
    for (const ping of pings) {
      expect(ping).toMatchObject({ status: 200, text: 'pong' })
      expect(ping.ms).toBeLessThan(2_000)
    }
    // ③ 放慢读的浏览器继续读：整个 8 MiB 响应体逐字节一致（不缺尾巴、不重排）。
    slow.resume()
    const raw = await ended
    const split = raw.indexOf('\r\n\r\n')
    expect(split).toBeGreaterThan(0)
    expect(raw.subarray(0, split).toString('utf8')).toMatch(/^HTTP\/1\.1 200/)
    const body = raw.subarray(split + 4)
    expect(body.length).toBe(BIG)
    expect(createHash('sha256').update(body).digest('hex')).toBe(digest)
  }, 60_000)

  it('上行窄带时本机回完响应就断连接，响应体仍然逐字节到达', async () => {
    const workspace = await tempDir()
    const range = await freePortRange(4)
    const { port: relayPort } = await startRelay({
      TUNNEL_PORT_RANGE: `${range[0]}-${range[range.length - 1]}`,
      TUNNEL_STATE_FILE: join(workspace, 'tunnel-state.json'),
    })
    const relayOrigin = `http://127.0.0.1:${relayPort}`
    // 上行 1 MiB/s：64 × 64 KiB 的响应堆起来会超过插件的 1 MiB 发送水位。
    const proxyPort = await startThrottleProxy(relayPort, 1024 * 1024)
    const publicPort = range[0] as number
    const SIZE = 64 * 1024
    const COUNT = 64
    const body = Buffer.alloc(SIZE)
    for (let i = 0; i < SIZE; i += 1) body[i] = (i * 17 + 3) & 0xff
    const digest = createHash('sha256').update(body).digest('hex')
    // 真实服务（nginx / Express 的 Connection: close）回完响应就把本机连接断掉，
    // 这时插件里还攒着没发完的字节，不能被当成「流结束」直接丢掉。
    const httpServer = http.createServer((req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(SIZE),
        Connection: 'close',
      })
      res.end(body)
    })
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve) => httpServer.close(() => resolve())))
    const address = httpServer.address()
    const localPort = typeof address === 'object' && address ? address.port : 0

    await installBuiltinPlugin(workspace, 'port-forward', { roots })
    const host = makeHost(workspace)
    await host.setGrant('port-forward', {
      enabled: true,
      permissions: [],
      config: {
        relayUrl: `ws://127.0.0.1:${proxyPort}/connector`,
        deviceName: '窄带上行测试机',
        clientId: CLIENT_ID,
        ports: `${publicPort}=${localPort}`,
      },
    })
    await host.activate('port-forward')
    await waitFor(async () => {
      const status = await readStatus(host)
      return status.channels[0]?.state === 'ready' ? status : null
    }, '通道握手完成')
    expect(
      await admin(relayOrigin, { action: 'approve', clientId: CLIENT_ID, publicPort }),
    ).toMatchObject({ status: 200 })
    await waitFor(async () => {
      const status = await readStatus(host)
      return status.ports[0]?.state === 'approved' ? true : null
    }, '端口收到授权')

    const replies = await Promise.all(
      Array.from({ length: COUNT }, async (_, index) => {
        const response = await fetch(`http://127.0.0.1:${publicPort}/x?${index}`)
        const received = Buffer.from(await response.arrayBuffer())
        return {
          status: response.status,
          len: received.length,
          digest: createHash('sha256').update(received).digest('hex'),
        }
      }),
    )
    for (const reply of replies) {
      expect(reply).toEqual({ status: 200, len: SIZE, digest })
    }
  }, 60_000)

  it('配置不完整时 status 报出明确错误，不建立任何通道', async () => {
    const workspace = await tempDir()
    await installBuiltinPlugin(workspace, 'port-forward', { roots })
    const host = makeHost(workspace)
    await host.setGrant('port-forward', {
      enabled: true,
      permissions: [],
      config: { relayUrl: '', ports: '21081=3000' },
    })
    await host.activate('port-forward')
    const status = await readStatus(host)
    expect(status.running).toBe(false)
    expect(status.channels).toEqual([])
    expect(status.errors).toContain('还没有填写中继器地址')

    await host.setConfig('port-forward', { relayUrl: 'ws://127.0.0.1:1/connector' })
    const empty = await readStatus(host)
    expect(empty.errors).toContain('还没有填写端口映射')
  }, 30_000)
})

/**
 * 心跳看门狗：真实中继器每 25 秒发一次 tunnel.ping，失联判定定在 70 秒，
 * 端到端跑一轮太慢。这里用一个假 WebSocket 把时间轴压缩到百毫秒级，
 * 只验「连着却长时间一个帧都收不到就主动重连」这一件事。
 */
describe('穿透通道心跳看门狗', () => {
  class SilentSocket {
    static created: SilentSocket[] = []
    readyState = 0
    binaryType = 'arraybuffer'
    closeCalls = 0
    private listeners = new Map<string, Array<(event: unknown) => void>>()
    constructor(public url: string) {
      SilentSocket.created.push(this)
      setTimeout(() => {
        this.readyState = 1
        this.emit('open', {})
      }, 0)
    }
    addEventListener(type: string, fn: (event: unknown) => void): void {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    send(data: unknown): void {
      // 假中继：收到 hello 就回 tunnel.ready（端口已授权），之后一个帧也不发，
      // 等价于真实环境里那条已经半开的连接（休眠唤醒 / 换网 / NAT 表项超时）。
      if (typeof data === 'string' && data.includes('tunnel.hello')) {
        setTimeout(() =>
          this.emit('message', {
            data: JSON.stringify({
              type: 'tunnel.ready',
              channelId: 'fake',
              scope: 'default',
              caps: ['bin1', 'flow1'],
              ports: [{ publicPort: 21099, state: 'approved' }],
            }),
          }),
        0)
      }
    }
    close(): void {
      this.closeCalls += 1
      if (this.readyState === 3) return
      this.readyState = 3
      setTimeout(() => this.emit('close', { code: 1000, reason: '' }), 0)
    }
    private emit(type: string, event: unknown): void {
      for (const fn of this.listeners.get(type) ?? []) fn(event)
    }
  }

  it('连着却一直收不到心跳帧时主动断开重连，而不是装作还连着', async () => {
    const original = globalThis.WebSocket
    SilentSocket.created = []
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = SilentSocket
    try {
      // @ts-ignore 插件是纯 JS 入口，类型由运行时结构决定
      const mod = await import('../builtin-plugins/port-forward/index.mjs')
      // lastError 会在重连握手成功后被清掉，所以用一个 onChange 记录器把「心跳超时」
      // 发过就算数，而不是赌断言那一刻重连还没完成（全文件跑时曾因此偶尔红）。
      const seenErrors: string[] = []
      const seenStates: string[] = []
      interface ChannelLike {
        state: string
        lastError: string | null
        start: () => void
        stop: () => void
      }
      // onChange 在构造时就已传入，只能通过这个盒子引用到还没赋值的 channel。
      const holder: { channel: ChannelLike | null } = { channel: null }
      const channel: ChannelLike = new mod.TunnelChannel({
        key: 'default',
        scope: 'default',
        url: 'ws://fake/tunnel',
        clientId: 'port-forward-watchdog',
        deviceName: '看门狗',
        ports: [{ publicPort: 21099, localHost: '127.0.0.1', localPort: 9, mode: 'default' }],
        livenessTimeoutMs: 150,
        livenessCheckMs: 25,
        onChange: () => {
          if (holder.channel?.lastError) seenErrors.push(String(holder.channel.lastError))
          if (holder.channel?.state) seenStates.push(String(holder.channel.state))
        },
      })
      holder.channel = channel
      channel.start()
      await waitFor(async () => channel.state === 'ready', '假中继握手完成', 3_000)
      expect(channel.state).toBe('ready')
      // 握手完成后再也不回帧：看门狗到点应该把这条死连接关掉并重新拨号。
      await waitFor(async () => SilentSocket.created.length >= 2, '失联后重新拨号', 5_000)
      expect(seenErrors.some((message) => message.includes('心跳超时'))).toBe(true)
      expect(SilentSocket.created[0]?.closeCalls ?? 0).toBeGreaterThan(0)
      // 断言那一刻可能已经重连回 ready，所以看过程里出现过的状态，不赌终点。
      const afterError = seenStates.slice(seenStates.indexOf('ready') + 1)
      expect(afterError.some((state) => state === 'connecting' || state === 'reconnecting')).toBe(
        true,
      )
      channel.stop()
    } finally {
      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = original
    }
  })
})
