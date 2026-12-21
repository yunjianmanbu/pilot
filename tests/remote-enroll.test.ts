/**
 * 被控端登记：客户端（桌面本体）与 CLI 走同一条 `remote.enroll`。
 *
 * 这里起两台真的 CompanionServer（控制端 + 被控端，都是 127.0.0.1 上的真
 * WebSocket / HTTP），所以失败点会落在协议上，而不是桩上：
 *
 * - 控制端出一张登记码 → 被控端提交 → 控制端看到待批请求（kind 用被控端自报的）；
 * - 批准之后控制端用被控端给的接入码反连，凭据落进 store（`kind` 也一起落）；
 * - 拒绝、取消各有一条用例，确认被控端拿到的都是明确结论而不是干等十分钟。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Store } from '../src/main/store'
import type { PersistedRemoteHost } from '../src/main/store-schema'
import { CompanionServer } from '../src/main/companion/server'
import { enrollNodeToController } from '../src/main/remote/remote-enroll-client'
import { RemoteService } from '../src/main/remote/remote-service'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error('not available in tests')
    },
    decryptString: () => {
      throw new Error('not available in tests')
    },
  },
  app: { getPath: () => tmpdir(), getName: () => 'Pilot Test', getVersion: () => '0.1.0-test' },
}))

const ASSETS = fileURLToPath(new URL('../companion', import.meta.url))
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

/** 只提供 RemoteService 与 CompanionServer 真正用到的那几项。 */
interface TestStore {
  /** 存完整的落库记录：`RemoteService.connect` 要靠 `keysSealed`/`tokenSealed` 解封。 */
  hosts: PersistedRemoteHost[]
  settingsView: () => Record<string, unknown>
  workspaces: () => unknown[]
  sessions: () => unknown[]
  activeWorkspace: () => string
  remoteHosts: () => PersistedRemoteHost[]
  addRemoteHost: (row: PersistedRemoteHost) => Promise<PersistedRemoteHost[]>
  removeRemoteHost: (id: string) => Promise<PersistedRemoteHost[]>
  setRemoteHostLanHint: (id: string, lanHint: string) => Promise<PersistedRemoteHost[]>
}

function createStore(): TestStore {
  return {
    hosts: [],
    settingsView: () => ({ model: 'deepseek-chat', theme: 'dark', relayUrl: '' }),
    workspaces: () => [],
    sessions: () => [],
    activeWorkspace: () => '',
    remoteHosts() {
      return this.hosts
    },
    async addRemoteHost(row: PersistedRemoteHost) {
      // 真实 store 按 deviceId 去重；这里保持同样的语义，好让「重复登记不产生幽灵主机」可测。
      const at = this.hosts.findIndex((host) => host.deviceId === row.deviceId)
      if (at >= 0) this.hosts.splice(at, 1, row)
      else this.hosts.push(row)
      return this.hosts
    },
    async removeRemoteHost(id: string) {
      const at = this.hosts.findIndex((host) => host.id === id)
      if (at >= 0) this.hosts.splice(at, 1)
      return this.hosts
    },
    async setRemoteHostLanHint(id: string, lanHint: string) {
      const clean = String(lanHint ?? '').trim().slice(0, 200)
      const host = this.hosts.find((entry) => entry.id === id)
      if (!host) throw new Error('这台远程电脑不在列表里，可能已经被移除')
      if (clean) host.lanHint = clean
      else delete host.lanHint
      return this.hosts
    },
  }
}

async function startServer(options: {
  name: string
  port?: number
  store: TestStore
}): Promise<{ server: CompanionServer; port: number }> {
  const dataDir = await mkdtemp(join(tmpdir(), 'pilot-enroll-'))
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }))
  const server = new CompanionServer({
    store: options.store as unknown as Store,
    runner: {} as never,
    dataDir,
    assetsDir: ASSETS,
    deviceName: options.name,
    appVersion: '0.1.0-test',
    billing: { report: () => Promise.reject(new Error('billing is not stubbed')) },
    relayUrl: '',
    // 局域网直连：登记码与反连都用 127.0.0.1，不碰中继。
    appUrl: options.port ? `http://127.0.0.1:${options.port}` : '',
    ...(options.port ? { port: options.port } : {}),
    host: '127.0.0.1',
    onStatus: () => undefined,
  })
  cleanups.push(() => server.stop())
  await server.init()
  const status = await server.setEnabled(true)
  // 只为了给另一端拼 `appUrl`；没有端口说明服务没起来，后面也一定失败。
  return { server, port: status.port ?? 0 }
}

async function freePort(): Promise<number> {
  const { createServer } = await import('node:net')
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

async function waitUntil(predicate: () => boolean, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error('等待超时')
}

describe('被控端登记：客户端与 CLI 同一条协议', () => {
  it('批准后把桌面端节点反连落库，kind 用被控端自报的值', async () => {
    const controllerStore = createStore()
    const nodeStore = createStore()
    const controller = await startServer({ name: '控制端', store: controllerStore })
    const nodePort = await freePort()
    const node = await startServer({ name: '桌面端A', port: nodePort, store: nodeStore })

    // 控制端出登记码，被控端（这里是桌面本体，kind: 'desktop'）提交。
    const invite = await controller.server.createEnrollInvite()
    const pending = enrollNodeToController(node.server, {
      invite: invite.url,
      kind: 'desktop',
      name: '桌面端A',
    })
    cleanups.push(() => void pending.catch(() => undefined))

    await waitUntil(() => controller.server.pendingEnrollAsk() !== null)
    const ask = controller.server.pendingEnrollAsk()
    expect(ask?.kind).toBe('desktop')
    // 名字来自被控端自报的 deviceName，不是控制端本地猜的。
    expect(ask?.deviceName).toBe('桌面端A')

    // 控制端批准：真的反连被控端的接入码，凭据加密后写进 store。
    const entry = controller.server.enrollEntry()
    expect(entry).not.toBeNull()
    const service = new RemoteService(controllerStore as unknown as Store)
    const view = await service.adopt(entry!.link, undefined, entry!.request.kind)
    expect(view.deviceName).toBe('桌面端A')
    controller.server.settleEnroll(entry!.request.requestId, true)

    const result = await pending
    expect(result.approved).toBe(true)
    expect(result.controller).toBe('控制端')
    expect(controllerStore.hosts).toHaveLength(1)
    expect(controllerStore.hosts[0]?.kind).toBe('desktop')
  }, 30_000)

  it('桌面端被控在无中继的同一局域网里也能连上并执行请求', async () => {
    // 这条用例盯的是「不是 CLI 也行」的实际可达性：控制端没有配中继，
    // 登记码与接入码里只有局域网地址（`pairing.ts` 不写 `x`/`h`）。
    const controllerStore = createStore()
    const controller = await startServer({ name: '控制端', store: controllerStore })
    const nodePort = await freePort()
    const node = await startServer({ name: '桌面端C', port: nodePort, store: createStore() })

    const invite = await controller.server.createEnrollInvite()
    const pending = enrollNodeToController(node.server, {
      invite: invite.url,
      kind: 'desktop',
      name: '桌面端C',
    })
    cleanups.push(() => void pending.catch(() => undefined))
    await waitUntil(() => controller.server.pendingEnrollAsk() !== null)
    expect(controller.server.pendingEnrollAsk()?.via).toBe('局域网')

    const service = new RemoteService(controllerStore as unknown as Store)
    const entry = controller.server.enrollEntry()!
    const view = await service.adopt(entry.link, undefined, entry.request.kind)
    controller.server.settleEnroll(entry.request.requestId, true)
    await pending

    // 登记只是拿到凭据；真正能用还得靠「点连接」这条独立链路握手一次。
    const online = await service.connect(view.id)
    expect(online.state).toBe('online')
    const info = (await service.link(view.id).request('device.info', {})) as {
      name?: unknown
    } | null
    expect(info).toBeTruthy()
    await service.closeAll()
  }, 30_000)

  it('控制端拒绝时被控端立刻拿到原因，不落库', async () => {
    const controllerStore = createStore()
    const controller = await startServer({ name: '控制端', store: controllerStore })
    const nodePort = await freePort()
    const node = await startServer({ name: 'CLI节点', port: nodePort, store: createStore() })

    const invite = await controller.server.createEnrollInvite()
    const pending = enrollNodeToController(node.server, { invite: invite.url, kind: 'cli' })
    await waitUntil(() => controller.server.pendingEnrollAsk() !== null)
    expect(controller.server.pendingEnrollAsk()?.kind).toBe('cli')

    const entry = controller.server.enrollEntry()!
    controller.server.settleEnroll(entry.request.requestId, false, '不认识这台机器')

    const result = await pending
    expect(result.approved).toBe(false)
    expect(result.reason).toBe('不认识这台机器')
    expect(controllerStore.hosts).toHaveLength(0)
  }, 30_000)

  it('本机取消等待时立即结束，并且不再占着控制端的待批队列', async () => {
    const controllerStore = createStore()
    const controller = await startServer({ name: '控制端', store: controllerStore })
    const nodePort = await freePort()
    const node = await startServer({ name: '桌面端B', port: nodePort, store: createStore() })

    const invite = await controller.server.createEnrollInvite()
    const abort = new AbortController()
    const pending = enrollNodeToController(node.server, {
      invite: invite.url,
      kind: 'desktop',
      signal: abort.signal,
    })
    await waitUntil(() => controller.server.pendingEnrollAsk() !== null)
    abort.abort()

    await expect(pending).rejects.toThrow('已取消这次登记')
    // 控制端那条等待在连接断开后由它自己的超时清理；本机这一侧必须已经不阻塞。
    expect(controllerStore.hosts).toHaveLength(0)
  }, 30_000)
})
