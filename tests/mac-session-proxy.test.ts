import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildProxyProgram,
  captureViaSessionProxy,
  installSessionProxy,
  parseProxyCapture,
  parseProxyLine,
  proxyInstallScript,
  proxyPing,
  proxyPlistXml,
  proxyRequest,
  proxySocketPath,
  proxyUninstallScript,
  readProxyToken,
  sessionProxyStatus,
} from '../src/main/plugins/mac-session-proxy'
import { dispatchProxyRequest, lockedFromIoreg, type ProxyDeps } from '../src/main/session-proxy-mode'

const servers: Server[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-proxy-test-'))
  dirs.push(dir)
  return dir
}

describe('随 Pilot 一起的会话代理：启动命令与 LaunchAgent', () => {
  it('打包版直接启动 Pilot 自己的可执行文件，不加别的程序路径', () => {
    const program = buildProxyProgram({
      execPath: '/Applications/Pilot.app/Contents/MacOS/Pilot',
      packaged: true,
      appPath: '/Applications/Pilot.app/Contents/Resources/app.asar',
    })
    expect(program.execPath).toBe('/Applications/Pilot.app/Contents/MacOS/Pilot')
    expect(program.args[0]).toBe('/Applications/Pilot.app/Contents/MacOS/Pilot')
    expect(program.args).toContain('--session-proxy')
    expect(program.args).not.toContain('/Applications/Pilot.app/Contents/Resources/app.asar')
    expect(program.workingDir).toBe('/Applications/Pilot.app/Contents/MacOS')
  })

  it('源码模式还要带上 app 目录，否则裸 Electron 起不来', () => {
    const program = buildProxyProgram({
      execPath: '/Applications/Pilot Dev.app/Contents/MacOS/Pilot Dev',
      packaged: false,
      appPath: '/repo/pilot/pilot',
    })
    expect(program.args.slice(0, 3)).toEqual([
      '/Applications/Pilot Dev.app/Contents/MacOS/Pilot Dev',
      '/repo/pilot/pilot',
      '--session-proxy',
    ])
    expect(program.workingDir).toBe('/repo/pilot/pilot')
  })

  it('plist 同时挂 LoginWindow 与 Aqua，并把 socket 目录作为环境变量传进去', () => {
    const program = buildProxyProgram({
      execPath: '/Applications/Pilot.app/Contents/MacOS/Pilot',
      packaged: true,
      appPath: '/Applications/Pilot.app/Contents/Resources/app.asar',
    })
    const xml = proxyPlistXml(program, { socketDir: '/tmp/proxy-socks' })
    expect(xml).toContain('<string>LoginWindow</string>')
    expect(xml).toContain('<string>Aqua</string>')
    expect(xml).toContain('<string>--session-proxy</string>')
    expect(xml).toContain('<key>EnvironmentVariables</key>')
    expect(xml).toContain('<string>/tmp/proxy-socks</string>')
    expect(xml).not.toContain('PilotSessionProxy')
  })

  it('安装脚本自己生成 token 并写 plist，不编译也不装第二个程序', () => {
    const program = buildProxyProgram({
      execPath: '/Applications/Pilot.app/Contents/MacOS/Pilot',
      packaged: true,
      appPath: '/Applications/Pilot.app/Contents/Resources/app.asar',
    })
    const script = proxyInstallScript(program)
    expect(script).toContain('/Library/LaunchAgents/com.pilot.agent.sessionproxy.plist')
    expect(script).toContain('--session-proxy')
    expect(script).toContain('launchctl load -w')
    expect(script).toContain('/Library/Application Support/Pilot/session-proxy.token')
    expect(script).toContain('chmod 600')
    expect(script).not.toContain('swiftc')
    expect(script).not.toContain('PilotSessionProxy')
  })

  it('卸载脚本删 plist、token 与两个 socket', () => {
    const script = proxyUninstallScript({ socketDir: '/tmp/s' })
    expect(script).toContain('launchctl unload')
    expect(script).toContain("PLIST='/Library/LaunchAgents/com.pilot.agent.sessionproxy.plist'")
    expect(script).toContain("rm -f '/Library/Application Support/Pilot/session-proxy.token'")
    expect(script).toContain('/tmp/s/com.pilot.agent.sessionproxy.loginwindow.sock')
    expect(script).toContain('/tmp/s/com.pilot.agent.sessionproxy.aqua.sock')
  })

  it('安装走 osascript 管理员提权；取消时给出明确原因', async () => {
    const program = buildProxyProgram({
      execPath: '/Applications/Pilot.app/Contents/MacOS/Pilot',
      packaged: true,
      appPath: '/Applications/Pilot.app/Contents/Resources/app.asar',
    })
    let seenScript = ''
    const ok = await installSessionProxy(program, {
      platform: 'darwin',
      run: async (command, args) => {
        expect(command).toBe('osascript')
        expect(args[0]).toBe('-e')
        const expr = args[1] ?? ''
        expect(expr).toContain('with administrator privileges')
        const scriptPath = expr.match(/[^"\s]*pilot-session-proxy-[^"]+\.sh/)?.[0] ?? ''
        seenScript = await readFile(scriptPath, 'utf8')
        return { code: 0, stdout: 'PILOT_SESSION_PROXY_INSTALLED\n', stderr: '' }
      },
    })
    expect(ok.ok).toBe(true)
    expect(seenScript).toContain('--session-proxy')
    expect(seenScript).toContain('LimitLoadToSessionType')

    const canceled = await installSessionProxy(program, {
      platform: 'darwin',
      run: async () => ({ code: 1, stdout: '', stderr: 'execution error: User canceled. (-128)' }),
    })
    expect(canceled.ok).toBe(false)
    expect(canceled.message).toContain('已取消')
  })
})

describe('socket 协议解析', () => {
  it('一行 JSON 才算回复，没收到换行或不是对象时继续等', () => {
    expect(parseProxyLine('{"ok":true}\n')).toEqual({ ok: true })
    expect(parseProxyLine('{"ok":true}')).toBeNull()
    expect(parseProxyLine('[1,2]\n')).toBeNull()
    expect(parseProxyLine('not json\n')).toBeNull()
  })

  it('capture 回复解出 jpeg 与几何信息，ok=false 时抛错', () => {
    const jpeg = Buffer.from('fake-jpeg-bytes').toString('base64')
    const frame = parseProxyCapture({
      ok: true,
      jpeg,
      width: '800',
      height: 600,
      screenWidth: 1440,
      screenHeight: 900,
      scaleFactor: 2,
      session: 'loginwindow',
    })
    expect(frame.jpeg.toString()).toBe('fake-jpeg-bytes')
    expect(frame).toMatchObject({ width: 800, height: 600, screenWidth: 1440, screenHeight: 900, scaleFactor: 2 })
    expect(() => parseProxyCapture({ ok: false, error: '屏幕录不了' })).toThrow('屏幕录不了')
    expect(() => parseProxyCapture({ ok: true, jpeg: '' })).toThrow('画面')
  })
})

describe('代理服务端分发', () => {
  const baseDeps = (overrides: Partial<ProxyDeps> = {}): ProxyDeps => ({
    session: () => 'loginwindow',
    capture: async () => ({ jpeg: 'ZmFrZQ==', width: 2, height: 2, screenWidth: 2, screenHeight: 2, scaleFactor: 1 }),
    input: async () => undefined,
    token: async () => 'secret-token',
    locked: async () => true,
    ...overrides,
  })

  it('token 不对或拿不到 token 文件都拒绝', async () => {
    const denied = await dispatchProxyRequest({ cmd: 'ping', token: 'nope' }, baseDeps())
    expect(denied.ok).toBe(false)
    expect(String(denied.error)).toContain('token')
    const noTokenFile = await dispatchProxyRequest({ cmd: 'ping', token: 'x' }, baseDeps({ token: async () => null }))
    expect(noTokenFile.ok).toBe(false)
    expect(String(noTokenFile.error)).toContain('重新安装')
  })

  it('ping / status / capture 正常回复并标注会话', async () => {
    expect(await dispatchProxyRequest({ cmd: 'ping', token: 'secret-token' }, baseDeps())).toMatchObject({
      ok: true,
      session: 'loginwindow',
    })
    expect(await dispatchProxyRequest({ cmd: 'status', token: 'secret-token' }, baseDeps())).toMatchObject({
      ok: true,
      locked: true,
    })
    const captured = await dispatchProxyRequest(
      { cmd: 'capture', token: 'secret-token', maxWidth: 99999, quality: 500 },
      baseDeps(),
    )
    expect(captured).toMatchObject({ ok: true, session: 'loginwindow' })
  })

  it('锁屏里不接剪贴板粘贴；普通输入正常下发', async () => {
    const pasted = await dispatchProxyRequest(
      { cmd: 'input', token: 'secret-token', plan: { kind: 'paste', text: '中文' } },
      baseDeps(),
    )
    expect(pasted.ok).toBe(false)
    expect(String(pasted.error)).toContain('剪贴板')
    const seen: unknown[] = []
    const keys = await dispatchProxyRequest(
      { cmd: 'input', token: 'secret-token', plan: { kind: 'keys', steps: [{ code: 36, flags: 0 }] } },
      baseDeps({ input: async (plan) => void seen.push(plan) }),
    )
    expect(keys.ok).toBe(true)
    expect(seen).toHaveLength(1)
  })

  it('ioreg 文本里 CGSSessionScreenIsLocked 两种写法都认', () => {
    expect(lockedFromIoreg('"CGSSessionScreenIsLocked" = Yes')).toBe(true)
    expect(lockedFromIoreg('"CGSSessionScreenIsLocked"=true')).toBe(true)
    expect(lockedFromIoreg('"CGSSessionScreenIsLocked" = No')).toBe(false)
  })
})

describe('本机 socket 一问一答', () => {
  it('服务端起在临时路径上，客户端带 token 拿回帧；没 token 拿不到', async () => {
    const dir = await tempDir()
    const tokenPath = join(dir, 'token')
    await writeFile(tokenPath, 'tok-123\n', 'utf8')
    expect(await readProxyToken(tokenPath)).toBe('tok-123')
    expect(await readProxyToken(join(dir, 'missing'))).toBeNull()

    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\pilot-proxy-test-${process.pid}-${Date.now()}`
        : proxySocketPath('aqua', dir)
    const deps: ProxyDeps = {
      session: () => 'aqua',
      capture: async () => ({ jpeg: Buffer.from('frame').toString('base64'), width: 4, height: 3, screenWidth: 4, screenHeight: 3, scaleFactor: 1 }),
      input: async () => undefined,
      token: () => readProxyToken(tokenPath),
    }
    const { startSessionProxyServer } = await import('../src/main/session-proxy-mode')
    const server = await startSessionProxyServer(deps, socketPath)
    servers.push(server)

    const reply = await proxyRequest(socketPath, { cmd: 'ping' }, { tokenPath, timeoutMs: 2_000 })
    expect(reply).toMatchObject({ ok: true, session: 'aqua' })
    expect(await proxyPing(socketPath, { tokenPath })).not.toBeNull()

    // captureViaSessionProxy 按「后缀 + 目录」拼路径，这里把目录换成放 socket 的真路径再验一帧。
    if (process.platform !== 'win32') {
      const viaDir = await captureViaSessionProxy(16, 50, { socketDir: dir, sessions: ['aqua'], tokenPath })
      expect(viaDir?.jpeg.toString()).toBe('frame')
    }

    const wrongToken = await proxyRequest(
      socketPath,
      { cmd: 'ping', token: 'wrong' },
      { tokenPath: join(dir, 'missing'), timeoutMs: 2_000 },
    )
    expect(wrongToken.ok).toBe(false)
  })
})

describe('状态探测', () => {
  it('没 plist 是 missing，有 plist 但 socket 不应答是 stopped，应答是 ready；非 macOS 不支持', async () => {
    const dir = await tempDir()
    const plistPath = join(dir, 'com.pilot.agent.sessionproxy.plist')
    const unsupported = await sessionProxyStatus({ platform: 'win32' })
    expect(unsupported).toMatchObject({ supported: false, state: 'unsupported' })

    const missing = await sessionProxyStatus({ platform: 'darwin', plistPath, socketDir: dir, probe: async () => false })
    expect(missing).toMatchObject({ installed: false, state: 'missing' })

    await writeFile(plistPath, '<plist/>', 'utf8')
    const stopped = await sessionProxyStatus({ platform: 'darwin', plistPath, socketDir: dir, probe: async () => false })
    expect(stopped).toMatchObject({ installed: true, state: 'stopped', sockets: { loginwindow: false, aqua: false } })

    const ready = await sessionProxyStatus({
      platform: 'darwin',
      plistPath,
      socketDir: dir,
      probe: async (path) => path === proxySocketPath('loginwindow', dir),
    })
    expect(ready).toMatchObject({ installed: true, state: 'ready', sockets: { loginwindow: true, aqua: false } })
  })
})
