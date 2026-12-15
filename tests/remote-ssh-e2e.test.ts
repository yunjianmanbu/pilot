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
import { pairRemoteDesktop, RemotePilotLink } from '../src/main/remote/remote-client'
import { parseRemotePairingText } from '../src/main/remote/remote-pairing'
import { runRemoteSshAuto } from '../src/main/remote/remote-ssh'

/**
 * 端到端：真实的中继进程 + 真实的 CompanionServer + 真实的系统 `ssh` 客户端。
 *
 * 单元测试（remote-ssh.test.ts）里的隧道和中继都是假对象；这里验证的是同一条
 * `remote_ssh` 数据通路在真链路上能跑：隧道连接层打不通（exit 255）时自动回落
 * 到 companion 中继，由被控端真实起子进程执行命令，并把 `transport` 如实报回。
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
  const dataDir = await mkdtemp(join(tmpdir(), 'pilot-remote-e2e-'))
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

describe('remote_ssh 端到端（真实中继 + 真实 CompanionServer + 系统 ssh）', () => {
  it('被控端没有可用隧道目标时，探测后直接走中继执行真实命令', async () => {
    const relayUrl = await startConnector()
    const host = await createHostServer(relayUrl)
    const credentials = await pairRemoteDesktop(parseRemotePairingText((await host.createPairing()).url))
    const link = new RemotePilotLink(credentials, { heartbeatMs: 5_000, heartbeatMissLimit: 3 })
    cleanups.push(() => link.close())
    await link.connect()

    const outcome = await runRemoteSshAuto({
      link,
      command: 'echo RELAY-E2E-OK',
      timeoutMs: 20_000,
    })
    expect(outcome.transport).toBe('relay')
    expect(outcome.result.exitCode).toBe(0)
    expect(outcome.result.stdout).toContain('RELAY-E2E-OK')
    expect(outcome.tunnelError).toBeUndefined()
  }, 40_000)

  const realTarget = (process.env.PILOT_E2E_SSH_TARGET ?? '').trim()
  it.skipIf(!realTarget)('隧道目标可达时直接走 SSH 隧道，不再发中继执行请求', async () => {
    const relayUrl = await startConnector()
    const host = await createHostServer(relayUrl)
    const credentials = await pairRemoteDesktop(parseRemotePairingText((await host.createPairing()).url))
    const link = new RemotePilotLink(credentials, { heartbeatMs: 5_000, heartbeatMissLimit: 3 })
    cleanups.push(() => link.close())
    await link.connect()

    // 真实目标（例如本机 ~/.ssh/config 里可免密登录的 Host 名）只验证隧道成功这一条：
    // 中继请求被包一层计数，成功走隧道时中继侧不应收到 ssh.exec。
    let relayExecCalls = 0
    const counted = {
      request: (method: string, params?: Record<string, unknown>, options?: { timeoutMs?: number }) => {
        if (method === 'ssh.exec') relayExecCalls += 1
        return link.request(method, params, options)
      },
    }
    const outcome = await runRemoteSshAuto({
      link: counted,
      command: 'echo TUNNEL-E2E-OK',
      timeoutMs: 20_000,
      tunnelTarget: realTarget,
    })
    expect(outcome.transport).toBe('tunnel')
    expect(outcome.result.exitCode).toBe(0)
    expect(outcome.result.stdout).toContain('TUNNEL-E2E-OK')
    expect(relayExecCalls).toBe(0)
  }, 40_000)

  it('隧道目标连接层失败（exit 255）时自动回落中继并保留原因', async () => {
    const relayUrl = await startConnector()
    const host = await createHostServer(relayUrl)
    const credentials = await pairRemoteDesktop(parseRemotePairingText((await host.createPairing()).url))
    const link = new RemotePilotLink(credentials, { heartbeatMs: 5_000, heartbeatMissLimit: 3 })
    cleanups.push(() => link.close())
    await link.connect()

    const outcome = await runRemoteSshAuto({
      link,
      command: 'echo FALLBACK-E2E-OK',
      timeoutMs: 20_000,
      tunnelTarget: 'pilot-e2e-nobody@127.0.0.1',
    })
    expect(outcome.transport).toBe('relay')
    expect(outcome.result.exitCode).toBe(0)
    expect(outcome.result.stdout).toContain('FALLBACK-E2E-OK')
    expect(outcome.tunnelError).toBeTruthy()
  }, 40_000)
})
