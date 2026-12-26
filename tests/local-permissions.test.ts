import { describe, expect, it, vi } from 'vitest'
import {
  buildLocalPermissionLaunches,
  isLocalPermissionId,
  listLocalPermissions,
  localPermissionIds,
  openLocalPermission,
} from '../src/main/local-permissions'

describe('localPermissionIds：各平台列出的权限项', () => {
  it('macOS 列全八项（多一个登录窗口会话代理），Windows 列 SSH/通知/防火墙/开机启动，Linux 只列 SSH', () => {
    expect(localPermissionIds('darwin')).toEqual([
      'ssh',
      'screen-recording',
      'automation',
      'notifications',
      'local-network',
      'full-disk-access',
      'login-item',
      'session-proxy',
    ])
    expect(localPermissionIds('win32')).toEqual(['ssh', 'notifications', 'local-network', 'login-item'])
    expect(localPermissionIds('linux')).toEqual(['ssh'])
  })

  it('只认受支持的权限 id', () => {
    expect(isLocalPermissionId('ssh')).toBe(true)
    expect(isLocalPermissionId('screen-recording')).toBe(true)
    expect(isLocalPermissionId('session-proxy')).toBe(true)
    expect(isLocalPermissionId('camera')).toBe(false)
    expect(isLocalPermissionId(null)).toBe(false)
  })
})

describe('buildLocalPermissionLaunches：各项打开设置页的命令', () => {
  it('macOS 的屏幕录制、自动化与本地网络各自跳到对应隐私面板', () => {
    expect(buildLocalPermissionLaunches('darwin', 'screen-recording').map((l) => l.args[0])).toEqual([
      'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    ])
    expect(buildLocalPermissionLaunches('darwin', 'automation').map((l) => l.args[0])).toEqual([
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
    ])
    expect(buildLocalPermissionLaunches('darwin', 'local-network').map((l) => l.args[0])).toEqual([
      'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork',
    ])
  })

  it('macOS 通知先试新扩展面板，再退旧面板 id', () => {
    expect(buildLocalPermissionLaunches('darwin', 'notifications').map((l) => l.args[0])).toEqual([
      'x-apple.systempreferences:com.apple.Notifications-Settings.extension',
      'x-apple.systempreferences:com.apple.preference.notifications',
    ])
  })

  it('Windows 通知打开 ms-settings 通知页，防火墙打开控制面板防火墙页', () => {
    const notify = buildLocalPermissionLaunches('win32', 'notifications')
    expect(notify).toHaveLength(1)
    expect(notify[0]?.args).toEqual(['/d', '/c', 'start', '', 'ms-settings:notifications'])

    const firewall = buildLocalPermissionLaunches('win32', 'local-network')
    expect(firewall).toHaveLength(1)
    expect(firewall[0]).toEqual({
      command: 'control.exe',
      args: ['/name', 'Microsoft.WindowsFirewall'],
    })
  })

  it('SSH 复用已有的共享/可选功能设置页命令，不支持的平台没有入口', () => {
    expect(buildLocalPermissionLaunches('darwin', 'ssh').map((l) => l.args[0])).toContain(
      'x-apple.systempreferences:com.apple.Sharing-Settings.extension',
    )
    expect(buildLocalPermissionLaunches('win32', 'ssh')[0]?.args).toEqual([
      '/d',
      '/c',
      'start',
      '',
      'ms-settings:optionalfeatures',
    ])
    expect(buildLocalPermissionLaunches('linux', 'ssh')).toEqual([])
    expect(buildLocalPermissionLaunches('linux', 'notifications')).toEqual([])
    expect(buildLocalPermissionLaunches('win32', 'screen-recording')).toEqual([])
  })

  it('macOS 完全磁盘访问指向「完全磁盘访问」隐私面板；开机自启先试登录项扩展，再退用户与群组', () => {
    expect(buildLocalPermissionLaunches('darwin', 'full-disk-access').map((l) => l.args[0])).toEqual([
      'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
    ])
    expect(buildLocalPermissionLaunches('darwin', 'login-item').map((l) => l.args[0])).toEqual([
      'x-apple.systempreferences:com.apple.LoginItems-Settings.extension',
      'x-apple.systempreferences:com.apple.preference.users',
    ])
  })

  it('Windows 开机自启指向「启动应用」页；完全磁盘访问是 macOS 独有的，Windows 没有入口', () => {
    const login = buildLocalPermissionLaunches('win32', 'login-item')
    expect(login).toHaveLength(1)
    expect(login[0]?.args).toEqual(['/d', '/c', 'start', '', 'ms-settings:startupapps'])
    expect(buildLocalPermissionLaunches('win32', 'full-disk-access')).toEqual([])
    expect(buildLocalPermissionLaunches('linux', 'login-item')).toEqual([])
    expect(buildLocalPermissionLaunches('darwin', 'login-item').length).toBeGreaterThan(0)
  })
})

describe('listLocalPermissions：状态探测', () => {
  it('macOS：SSH 按隧道探测、屏幕录制按系统授权状态，其余为需确认', async () => {
    const items = await listLocalPermissions({
      platform: 'darwin',
      probeSsh: async () => ({ available: false }),
      screenStatus: async () => 'missing',
      proxyStatus: async () => ({ state: 'missing' }),
    })
    expect(items).toEqual([
      { id: 'ssh', status: 'missing', canOpen: true },
      { id: 'screen-recording', status: 'missing', canOpen: true },
      { id: 'automation', status: 'unknown', canOpen: true },
      { id: 'notifications', status: 'unknown', canOpen: true },
      { id: 'local-network', status: 'unknown', canOpen: true },
      { id: 'full-disk-access', status: 'unknown', canOpen: true },
      { id: 'login-item', status: 'unknown', canOpen: true },
      { id: 'session-proxy', status: 'missing', canOpen: true },
    ])

    const ready = await listLocalPermissions({
      platform: 'darwin',
      probeSsh: async () => ({ available: true }),
      screenStatus: async () => 'ready',
      loginItem: () => true,
    })
    expect(ready[0]?.status).toBe('ready')
    expect(ready[1]?.status).toBe('ready')
    expect(ready[6]?.status).toBe('ready')
  })

  it('登录窗口会话代理：已就绪 / 未安装 / 读不到分别记成三档', async () => {
    const run = async (state: string): Promise<string | undefined> => {
      const items = await listLocalPermissions({
        platform: 'darwin',
        probeSsh: async () => ({ available: false }),
        screenStatus: async () => 'ready',
        loginItem: () => true,
        proxyStatus: async () => ({ state }),
      })
      return items.find((item) => item.id === 'session-proxy')?.status
    }
    expect(await run('ready')).toBe('ready')
    expect(await run('missing')).toBe('missing')
    expect(await run('stopped')).toBe('missing')
    expect(await run('unsupported')).toBe('unknown')
  })

  it('开机自启：系统里被禁用时记为未开启，读不到时记为需确认', async () => {
    const disabled = await listLocalPermissions({
      platform: 'win32',
      probeSsh: async () => ({ available: false }),
      loginItem: () => false,
    })
    expect(disabled.find((item) => item.id === 'login-item')).toEqual({
      id: 'login-item',
      status: 'missing',
      canOpen: true,
    })

    const unknown = await listLocalPermissions({
      platform: 'win32',
      probeSsh: async () => ({ available: false }),
      loginItem: () => null,
    })
    expect(unknown.find((item) => item.id === 'login-item')?.status).toBe('unknown')
  })

  it('探测抛错时不把整张列表弄挂：SSH 记为未开启，屏幕录制记为需确认', async () => {
    const items = await listLocalPermissions({
      platform: 'darwin',
      probeSsh: async () => {
        throw new Error('boom')
      },
      screenStatus: async () => {
        throw new Error('boom')
      },
    })
    expect(items[0]?.status).toBe('missing')
    expect(items[1]?.status).toBe('unknown')
  })

  it('Windows 列表不含屏幕录制与自动化；Linux 的 SSH 给替代命令', async () => {
    const win = await listLocalPermissions({
      platform: 'win32',
      probeSsh: async () => ({ available: false }),
      loginItem: () => true,
    })
    expect(win.map((item) => item.id)).toEqual(['ssh', 'notifications', 'local-network', 'login-item'])
    expect(win[0]).toEqual({ id: 'ssh', status: 'missing', canOpen: true })

    const linux = await listLocalPermissions({
      platform: 'linux',
      probeSsh: async () => ({ available: false }),
    })
    expect(linux).toEqual([
      { id: 'ssh', status: 'missing', canOpen: false, hint: 'sudo systemctl enable --now ssh' },
    ])
  })
})

describe('openLocalPermission：去开启', () => {
  it('macOS 通知：新面板打不开时退到旧面板，两条都失败才报错', async () => {
    const calls: string[] = []
    const first = await openLocalPermission('notifications', {
      platform: 'darwin',
      run: async (_command, args) => {
        calls.push(args[0] ?? '')
        return calls.length === 1 ? 1 : 0
      },
    })
    expect(first).toEqual({ opened: true })
    expect(calls).toEqual([
      'x-apple.systempreferences:com.apple.Notifications-Settings.extension',
      'x-apple.systempreferences:com.apple.preference.notifications',
    ])

    const failed = await openLocalPermission('notifications', {
      platform: 'darwin',
      run: async () => null,
    })
    expect(failed).toEqual({ opened: false, reason: '系统没有响应打开设置页的请求' })
  })

  it('SSH 委托已有的 openssh 设置页逻辑（Windows 可选功能页）', async () => {
    const calls: string[][] = []
    const out = await openLocalPermission('ssh', {
      platform: 'win32',
      run: async (_command, args) => {
        calls.push(args)
        return 0
      },
    })
    expect(out).toEqual({ opened: true })
    expect(calls).toEqual([['/d', '/c', 'start', '', 'ms-settings:optionalfeatures']])
  })

  it('登录窗口会话代理：拿不到可执行文件位置时回报原因，非 macOS 直接拒绝', async () => {
    const program = { execPath: '/Applications/Pilot.app/Contents/MacOS/Pilot', args: [], workingDir: '/' }
    const calls: string[][] = []
    const out = await openLocalPermission('session-proxy', {
      platform: 'darwin',
      proxyRun: async (command, args) => {
        calls.push([command, ...args])
        return { code: 0, stdout: 'PILOT_SESSION_PROXY_INSTALLED\n', stderr: '' }
      },
    })
    // 单测环境里 currentProxyProgram 拿不到 Electron app：应给出原因而不是假装成功。
    expect(out.opened).toBe(false)
    expect(out.reason).toContain('Pilot 可执行文件')
    expect(calls).toEqual([])

    const wrongPlatform = await openLocalPermission('session-proxy', { platform: 'win32' })
    expect(wrongPlatform).toEqual({ opened: false, reason: '只有 macOS 需要登录窗口会话代理' })
    void program
  })

  it('这个平台没有对应设置页时不开命令，直接返回原因', async () => {
    const run = vi.fn(async () => 0)
    const out = await openLocalPermission('screen-recording', { platform: 'win32', run })
    expect(run).not.toHaveBeenCalled()
    expect(out).toEqual({ opened: false, reason: '这个系统没有可直接打开的设置页' })
  })

  it('完全磁盘访问与开机自启都能直接打开对应设置页', async () => {
    const opened: string[][] = []
    const run = async (_command: string, args: string[]): Promise<number> => {
      opened.push(args)
      return 0
    }
    expect(await openLocalPermission('full-disk-access', { platform: 'darwin', run })).toEqual({
      opened: true,
    })
    expect(await openLocalPermission('login-item', { platform: 'win32', run })).toEqual({
      opened: true,
    })
    expect(opened).toEqual([
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'],
      ['/d', '/c', 'start', '', 'ms-settings:startupapps'],
    ])
  })

  it('macOS 开机自启：登录项扩展面板打不开时退到旧面板', async () => {
    const calls: string[] = []
    const first = await openLocalPermission('login-item', {
      platform: 'darwin',
      run: async (_command, args) => {
        calls.push(args[0] ?? '')
        return calls.length === 1 ? 1 : 0
      },
    })
    expect(first).toEqual({ opened: true })
    expect(calls).toEqual([
      'x-apple.systempreferences:com.apple.LoginItems-Settings.extension',
      'x-apple.systempreferences:com.apple.preference.users',
    ])
  })
})
