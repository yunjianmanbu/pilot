// 经中继的远程命令终端：直连 ssh 不通时的回退通道。
// 这里覆盖纯函数（主机名解析、别名判断、TCP 探测）、三平台的终端启动命令，
// 以及回环中继服务的认证与 exec 转发。
import { createServer } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  buildRelayShellLaunch,
  looksLikeSshAlias,
  probeDirectSsh,
  RELAY_SHELL_CLIENT,
  sshHostOf,
  startRelayShellHub,
} from '../src/main/remote/relay-shell'

function nextMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    ws.once('message', (data) => resolve(JSON.parse(String(data)) as Record<string, unknown>))
  })
}

describe('sshHostOf / looksLikeSshAlias', () => {
  it('从 user@host 与方括号 IPv6 中取出主机名', () => {
    expect(sshHostOf('embeddedmeng@192.168.0.105')).toBe('192.168.0.105')
    expect(sshHostOf('devbox')).toBe('devbox')
    expect(sshHostOf('user@[::1]')).toBe('::1')
  })

  it('无点号的简写视为 ssh 配置别名，IP 与带域名的主机不是', () => {
    expect(looksLikeSshAlias('devbox')).toBe(true)
    expect(looksLikeSshAlias('user@devbox')).toBe(true)
    expect(looksLikeSshAlias('user@192.168.0.105')).toBe(false)
    expect(looksLikeSshAlias('user@mac.local')).toBe(false)
    expect(looksLikeSshAlias('localhost')).toBe(false)
    expect(looksLikeSshAlias('user@[fe80::1]')).toBe(false)
  })
})

describe('probeDirectSsh', () => {
  it('端口在监听时可达，关掉后判为不可达', async () => {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port
    expect(await probeDirectSsh('user@127.0.0.1', port, 800)).toBe(true)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    expect(await probeDirectSsh('user@127.0.0.1', port, 800)).toBe(false)
  })

  it('主机为空或端口无效时直接判不可达', async () => {
    expect(await probeDirectSsh('user@', 22, 200)).toBe(false)
    expect(await probeDirectSsh('user@127.0.0.1', 0, 200)).toBe(false)
  })
})

describe('buildRelayShellLaunch', () => {
  it('Windows 用新控制台窗口执行包装脚本', () => {
    const wrapperPath = 'C:\\Users\\x\\Temp\\pilot-relay-shell\\relay-shell-launch.cmd'
    const launch = buildRelayShellLaunch({
      platform: 'win32',
      nodeExecutable: 'C:\\Program Files\\Pilot\\Pilot.exe',
      scriptPath: 'C:\\Users\\x\\Temp\\pilot-relay-shell\\relay-shell-client.mjs',
      wrapperPath,
      url: 'ws://127.0.0.1:1234/relay-shell',
      token: 'abc123',
    })
    expect(launch).toEqual({
      command: 'cmd.exe',
      args: ['/c', 'start', '', 'cmd.exe', '/k', 'call', wrapperPath],
    })
  })

  it('macOS 用终端应用执行客户端，并带一次性令牌', () => {
    const launch = buildRelayShellLaunch({
      platform: 'darwin',
      nodeExecutable: '/Applications/Pilot Dev.app/Contents/MacOS/Pilot Dev',
      scriptPath: '/tmp/pilot-relay-shell/relay-shell-client.mjs',
      url: 'ws://127.0.0.1:1234/relay-shell',
      token: 'abc123',
    })
    expect(launch.command).toBe('osascript')
    const script = launch.args.join(' ')
    expect(script).toContain('do script')
    expect(script).toContain(
      "ELECTRON_RUN_AS_NODE=1 '/Applications/Pilot Dev.app/Contents/MacOS/Pilot Dev' '/tmp/pilot-relay-shell/relay-shell-client.mjs' 'ws://127.0.0.1:1234/relay-shell' 'abc123'",
    )
  })

  it('Linux 用 x-terminal-emulator 跑客户端', () => {
    const launch = buildRelayShellLaunch({
      platform: 'linux',
      nodeExecutable: '/usr/bin/pilot',
      scriptPath: '/tmp/pilot-relay-shell/relay-shell-client.mjs',
      url: 'ws://127.0.0.1:1234/relay-shell',
      token: 'abc123',
    })
    expect(launch).toEqual({
      command: 'x-terminal-emulator',
      args: [
        '-e',
        'env',
        'ELECTRON_RUN_AS_NODE=1',
        '/usr/bin/pilot',
        '/tmp/pilot-relay-shell/relay-shell-client.mjs',
        'ws://127.0.0.1:1234/relay-shell',
        'abc123',
      ],
    })
  })

  it('客户端脚本里的 cd 判断保持为有效正则（模板转义没被吃两层）', () => {
    expect(RELAY_SHELL_CLIENT).toContain('/^(\\/|[A-Za-z]:)/.test(target)')
    expect(RELAY_SHELL_CLIENT).toContain('split(/\\r?\\n/)[0]')
  })
})

describe('startRelayShellHub', () => {
  it('错误令牌被拒，正确令牌的 exec 转发给对端并原样回传结果', async () => {
    const exec = vi.fn(async (command: string, cwd?: string, timeoutMs?: number) => ({
      stdout: `echo:${command}@${cwd ?? ''}@${String(timeoutMs)}`,
      stderr: '',
      exitCode: 0,
      timedOut: false,
    }))
    const hub = await startRelayShellHub(exec)
    expect(hub.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/relay-shell$/)
    try {
      const bad = new WebSocket(hub.url)
      const denied = nextMessage(bad)
      bad.on('open', () => bad.send(JSON.stringify({ type: 'hello', token: 'wrong' })))
      expect(await denied).toEqual({ type: 'denied' })
      bad.close()

      const good = new WebSocket(hub.url)
      const ready = nextMessage(good)
      good.on('open', () => good.send(JSON.stringify({ type: 'hello', token: hub.token })))
      expect(await ready).toEqual({ type: 'ready' })

      const reply = nextMessage(good)
      good.send(JSON.stringify({ type: 'exec', id: 7, command: ' ls -la ', cwd: '/tmp', timeoutMs: 5_000 }))
      expect(await reply).toEqual({
        type: 'result',
        id: 7,
        ok: true,
        result: {
          stdout: 'echo:ls -la@/tmp@5000',
          stderr: '',
          exitCode: 0,
          timedOut: false,
        },
      })
      expect(exec).toHaveBeenCalledWith('ls -la', '/tmp', 5_000)

      const failure = nextMessage(good)
      exec.mockRejectedValueOnce(new Error('断线了'))
      good.send(JSON.stringify({ type: 'exec', id: 8, command: 'uptime' }))
      expect(await failure).toEqual({ type: 'result', id: 8, ok: false, error: '断线了' })
      // 没给 cwd / 超时：按默认分支传 undefined 与默认超时。
      expect(exec).toHaveBeenLastCalledWith('uptime', undefined, expect.any(Number))
      good.close()
    } finally {
      await hub.close()
    }
  })

  it('终端窗口关掉（最后一个客户端断开）后通知宿主收尾', async () => {
    const onIdle = vi.fn()
    const hub = await startRelayShellHub(async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false }), {
      onIdle,
    })
    const client = new WebSocket(hub.url)
    const ready = nextMessage(client)
    client.on('open', () => client.send(JSON.stringify({ type: 'hello', token: hub.token })))
    expect(await ready).toEqual({ type: 'ready' })
    client.close()
    await new Promise<void>((resolve) => setTimeout(resolve, 1_300))
    expect(onIdle).toHaveBeenCalledTimes(1)
    await hub.close()
  })
})
