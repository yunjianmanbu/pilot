// 直连探测：判断被控端给的 SSH 目标能不能在控制端直接连上。
// 经中继的逐行终端本身搬到 `embedded-terminal.ts`，这里只剩纯函数（主机名解析、
// 别名判断、TCP 探测）。
import { createServer } from 'node:net'
import { describe, expect, it } from 'vitest'
import { looksLikeSshAlias, probeDirectSsh, sshHostOf } from '../src/main/remote/relay-shell'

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
