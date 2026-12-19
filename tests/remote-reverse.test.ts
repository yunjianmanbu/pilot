import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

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
}))

import type { Store } from '../src/main/store'
import { CompanionServer } from '../src/main/companion/server'
import { reversePeerViews } from '../src/main/companion/reverse-peers'
import { runShellCommand } from '../src/main/companion/handlers/ssh'
import { pairRemoteDesktop, RemotePilotLink } from '../src/main/remote/remote-client'
import { parseRemotePairingText } from '../src/main/remote/remote-pairing'
import { runRemoteSshAuto } from '../src/main/remote/remote-ssh'

/**
 * 反控端到端：真实中继 + 真实 CompanionServer（被控端 A）+ 真实 RemotePilotLink（控制端 B）。
 *
 * 验证的是「B 打开反控之后，A 能通过同一条配对连接反向发请求」：
 * - 没开反控时 A 的 `requestPhone` 被拒；
 * - 开了反控后 A 能反向执行 `ssh.exec`，也能用 `runRemoteSshAuto` 走完隧道探测 + 回落中继；
 * - 关掉反控后 A 再次被拒。
 */
const CONNECTOR = [
  new URL('../../pilot-connector/server.mjs', import.meta.url),
  new URL('../pilot-connector/server.mjs', import.meta.url),
]
  .map((url) => fileURLToPath(url))
  .find((file) => existsSync(file))

const WORKSPACE = {
  path: 'C:\\work\\demo',
  name: 'demo',
  addedAt: '2026-01-01T00:00:00.000Z',
  lastOpenedAt: '2026-01-01T00:00:00.000Z',
  sessionCount: 1,
  hasMemory: false,
}

const SESSION = {
  id: 'sessremote01',
  title: '远程会话',
  workspacePath: WORKSPACE.path,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  running: false,
  paused: false,
  canContinue: false,
  messageCount: 0,
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

async function removeDataDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      return
    } catch (error) {
      if (attempt === 4) throw error
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
    }
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function waitForHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // 还没开始监听
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('connector did not become healthy')
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve()
    }, 3_000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function startConnector(): Promise<string> {
  const port = await freePort()
  const child: ChildProcess = spawn(process.execPath, [CONNECTOR as string], {
    env: {
      ...process.env,
      PORT: String(port),
      BIND: '127.0.0.1',
      WS_PATH: '/connector',
    },
    stdio: 'ignore',
  })
  cleanups.push(() => stopChild(child))
  await waitForHealth(`http://127.0.0.1:${port}/healthz`)
  return `ws://127.0.0.1:${port}/connector`
}

async function createHostServer(relayUrl: string): Promise<CompanionServer> {
  const dataDir = await mkdtemp(join(tmpdir(), 'pilot-remote-reverse-'))
  const store = {
    settingsView: () => ({ model: 'deepseek-chat', theme: 'dark', relayUrl: '' }),
    workspaces: () => [WORKSPACE],
    phoneRoots: () => [WORKSPACE.path],
    sessions: () => [SESSION],
    activeWorkspace: () => WORKSPACE.path,
  } as unknown as Store
  const server = new CompanionServer({
    store,
    runner: {} as never,
    dataDir,
    assetsDir: fileURLToPath(new URL('../companion', import.meta.url)),
    deviceName: 'Host Desktop',
    appVersion: '0.1.0-test',
    billing: { report: () => Promise.reject(new Error('billing is not stubbed in this test')) },
    relayUrl,
    appUrl: '',
    onStatus: () => undefined,
    onEvent: (event) => {
      if (event.type !== 'companion.pair_request') return
      server.resolvePairing(event.request.requestId, true)
    },
  })
  await server.init()
  cleanups.push(async () => {
    await server.stop()
    await removeDataDir(dataDir)
  })
  await server.setEnabled(true)
  return server
}

/** 控制端 B 收到 A 反向请求时的本地处理（等价于 RemoteService 里的实现）。 */
const reverseHandler = async (
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> => {
  if (method === 'ssh.tunnel') return { available: false, reason: '测试里不提供隧道目标' }
  if (method === 'ssh.exec') {
    const command = typeof params['command'] === 'string' ? params['command'] : ''
    return runShellCommand(command, { timeoutMs: 20_000 })
  }
  throw new Error(`不支持的方法：${method}`)
}

async function connectBoth(): Promise<{
  host: CompanionServer
  link: RemotePilotLink
  phoneId: string
}> {
  const relayUrl = await startConnector()
  const host = await createHostServer(relayUrl)
  const credentials = await pairRemoteDesktop(parseRemotePairingText((await host.createPairing()).url))
  const link = new RemotePilotLink(credentials, {
    heartbeatMs: 5_000,
    heartbeatMissLimit: 3,
    onRequest: reverseHandler,
  })
  cleanups.push(() => link.close())
  await link.connect()
  const phoneId = Object.keys(host.state.phones)[0] ?? ''
  expect(phoneId).toBeTruthy()
  return { host, link, phoneId }
}

describe('反控（A → B 反向请求）端到端', () => {
  it('默认关闭：A 不能向未开启反控的 B 发反向请求', async () => {
    const { host, phoneId } = await connectBoth()
    expect(host.state.phones[phoneId]?.reverse).toBeUndefined()
    await expect(
      host.requestPhone(phoneId, 'ssh.exec', { command: 'echo NEVER' }, 5_000),
    ).rejects.toThrow(/没有开启反控/)
  }, 40_000)

  it('B 打开反控后，A 能反向执行 ssh.exec 并拿到输出', async () => {
    const { host, link, phoneId } = await connectBoth()

    const enabled = await link.request('reverse.set', { enabled: true })
    expect(enabled).toEqual({ enabled: true })
    expect(host.state.phones[phoneId]?.reverse).toBe(true)
    expect(await link.request('reverse.status', {})).toEqual({ enabled: true })
    // 被控端 A 的管理面板据此列出「当前 pilot」（控制端 B）。
    const peers = reversePeerViews(host.state.phones, (id) => host.byPhone.has(id))
    expect(peers).toHaveLength(1)
    expect(peers[0]).toMatchObject({ phoneId, online: true })

    const result = (await host.requestPhone(
      phoneId,
      'ssh.exec',
      { command: 'echo REVERSE-OK' },
      20_000,
    )) as { stdout: string; exitCode: number | null }
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('REVERSE-OK')
  }, 40_000)

  it('A 通过反向通道走完 remote_ssh 的隧道探测 → 回落中继', async () => {
    const { host, link, phoneId } = await connectBoth()
    await link.request('reverse.set', { enabled: true })

    const outcome = await runRemoteSshAuto({
      link: {
        request: (method, params, options) =>
          host.requestPhone(phoneId, method, params ?? {}, options?.timeoutMs ?? 20_000),
      },
      command: 'echo REVERSE-AUTO-OK',
      timeoutMs: 20_000,
    })
    expect(outcome.transport).toBe('relay')
    expect(outcome.result.exitCode).toBe(0)
    expect(outcome.result.stdout).toContain('REVERSE-AUTO-OK')
  }, 40_000)

  it('B 关掉反控后，A 再次被拒', async () => {
    const { host, link, phoneId } = await connectBoth()
    await link.request('reverse.set', { enabled: true })
    expect(host.state.phones[phoneId]?.reverse).toBe(true)

    await link.request('reverse.set', { enabled: false })
    expect(host.state.phones[phoneId]?.reverse).toBeUndefined()
    expect(reversePeerViews(host.state.phones, (id) => host.byPhone.has(id))).toEqual([])
    await expect(
      host.requestPhone(phoneId, 'ssh.exec', { command: 'echo NEVER' }, 5_000),
    ).rejects.toThrow(/没有开启反控/)
  }, 40_000)

  it('B 端 handler 抛错时，A 收到明确错误而不是超时', async () => {
    const { host, link, phoneId } = await connectBoth()
    await link.request('reverse.set', { enabled: true })
    await expect(
      host.requestPhone(phoneId, 'reverse.unknown', {}, 10_000),
    ).rejects.toThrow(/不支持的方法/)
  }, 40_000)
})
