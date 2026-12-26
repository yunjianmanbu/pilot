// 本机（这台电脑）的权限自检与「去开启」入口。
//
// 「手机连接」弹窗里列出这台电脑上 Pilot 依赖、但需要用户在系统里亲自授权的
// 几项能力：每一项说明不开启会影响什么，并能把系统设置页直接打开到对应开关。
// 这里只负责探测状态和打开设置页，不替用户拨开关 — macOS 的远程登录、屏幕录制、
// 自动化授权和 Windows 的防火墙规则都需要本人在那台电脑前确认。
import {
  buildOpenSettingsLaunches,
  openSshSettings,
  probeLocalSshTunnel,
  runSettingsLaunch,
  type SettingsLaunch,
} from './companion/handlers/ssh'
import {
  currentProxyProgram,
  installSessionProxy,
  sessionProxyStatus,
} from './plugins/mac-session-proxy'
import type {
  LocalPermissionId,
  LocalPermissionItem,
  LocalPermissionOpenResult,
  LocalPermissionStatus,
} from '../shared/types'

/** 全部受支持的权限项；顺序即界面上的展示顺序。 */
export const LOCAL_PERMISSION_IDS: readonly LocalPermissionId[] = [
  'ssh',
  'screen-recording',
  'automation',
  'notifications',
  'local-network',
  'full-disk-access',
  'login-item',
  'session-proxy',
]

export function isLocalPermissionId(value: unknown): value is LocalPermissionId {
  return typeof value === 'string' && (LOCAL_PERMISSION_IDS as readonly string[]).includes(value)
}

/**
 * 各平台在该弹窗里列出的权限项。
 *
 * - Linux 只列 SSH：其余几项没有统一的设置页入口，也没有可靠的状态探测；
 * - macOS 列全八项（含仅在 macOS 上有的登录窗口会话代理）；
 * - Windows 列 SSH、通知、防火墙与开机启动（桌面操作走 UI Automation，不需要额外授权）。
 */
export function localPermissionIds(platform: NodeJS.Platform): LocalPermissionId[] {
  if (platform === 'darwin') return [...LOCAL_PERMISSION_IDS]
  if (platform === 'win32') return ['ssh', 'notifications', 'local-network', 'login-item']
  return ['ssh']
}

function cmdExe(): string {
  return process.env.ComSpec || 'cmd.exe'
}

/** 除 SSH 外，各项权限对应的系统设置页启动命令（按顺序尝试）。 */
export function buildLocalPermissionLaunches(
  platform: NodeJS.Platform,
  id: LocalPermissionId,
): SettingsLaunch[] {
  if (id === 'ssh') return buildOpenSettingsLaunches(platform)
  if (platform === 'darwin') {
    if (id === 'screen-recording') {
      return [
        {
          command: 'open',
          args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'],
        },
      ]
    }
    if (id === 'automation') {
      return [
        {
          command: 'open',
          args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_Automation'],
        },
      ]
    }
    if (id === 'notifications') {
      return [
        // macOS 13+：系统设置里的「通知」扩展面板；旧系统回落到旧面板 id。
        { command: 'open', args: ['x-apple.systempreferences:com.apple.Notifications-Settings.extension'] },
        { command: 'open', args: ['x-apple.systempreferences:com.apple.preference.notifications'] },
      ]
    }
    if (id === 'local-network') {
      return [
        {
          command: 'open',
          args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork'],
        },
      ]
    }
    if (id === 'full-disk-access') {
      return [
        {
          command: 'open',
          args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'],
        },
      ]
    }
    if (id === 'login-item') {
      return [
        // macOS 13+：「通用 → 登录项与扩展」；旧系统回落到「用户与群组」里的登录项。
        { command: 'open', args: ['x-apple.systempreferences:com.apple.LoginItems-Settings.extension'] },
        { command: 'open', args: ['x-apple.systempreferences:com.apple.preference.users'] },
      ]
    }
    return []
  }
  if (platform === 'win32') {
    if (id === 'notifications') {
      return [
        { command: cmdExe(), args: ['/d', '/c', 'start', '', 'ms-settings:notifications'] },
      ]
    }
    if (id === 'local-network') {
      // 「Windows Defender 防火墙」控制面板页：点「允许应用或功能通过防火墙」放行监听端口。
      return [{ command: 'control.exe', args: ['/name', 'Microsoft.WindowsFirewall'] }]
    }
    if (id === 'login-item') {
      // Windows 10/11「启动应用」页：Pilot 被手动禁用后在这里重新打开。
      return [
        { command: cmdExe(), args: ['/d', '/c', 'start', '', 'ms-settings:startupapps'] },
      ]
    }
  }
  return []
}

export interface LocalPermissionProbeOptions {
  platform?: NodeJS.Platform
  /** 测试注入：SSH 隧道探测结果。 */
  probeSsh?: () => Promise<{ available: boolean }>
  /** 测试注入：屏幕录制授权状态；返回 null 表示读不到。 */
  screenStatus?: () => Promise<LocalPermissionStatus | null>
  /** 测试注入：系统登录项（开机自启）是否启用；返回 null 表示读不到。 */
  loginItem?: () => Promise<boolean | null> | boolean | null
  /** 测试注入：登录窗口会话代理状态（默认读 LaunchAgent 与 socket）。 */
  proxyStatus?: () => Promise<{ state?: string }>
}

/**
 * macOS 的屏幕录制授权状态。`getMediaAccessStatus` 只在 darwin 上可用；
 * 拿不到 Electron 的 `systemPreferences`（单测环境）时返回 null，界面显示「需确认」。
 */
async function readScreenStatus(): Promise<LocalPermissionStatus | null> {
  try {
    const electron = (await import('electron')) as unknown as {
      systemPreferences?: { getMediaAccessStatus?: (type: string) => string }
    }
    const status = electron.systemPreferences?.getMediaAccessStatus?.('screen')
    if (status === 'granted') return 'ready'
    if (status === 'denied' || status === 'restricted') return 'missing'
    return 'unknown'
  } catch {
    return null
  }
}

/**
 * 系统登录项里 Pilot 是否还在（用户可能在任务管理器/系统设置里手动禁用）。
 * 只有安装版才有意义：开发模式注册的登录项指向 electron.exe，不列入判定。
 */
async function readLoginItemEnabled(): Promise<boolean | null> {
  try {
    const electron = (await import('electron')) as unknown as {
      app?: {
        isPackaged?: boolean
        getLoginItemSettings?: () => { openAtLogin?: boolean }
      }
    }
    if (electron.app?.isPackaged === false) return null
    const value = electron.app?.getLoginItemSettings?.().openAtLogin
    return typeof value === 'boolean' ? value : null
  } catch {
    return null
  }
}

export async function listLocalPermissions(
  options: LocalPermissionProbeOptions = {},
): Promise<LocalPermissionItem[]> {
  const platform = options.platform ?? process.platform
  const items: LocalPermissionItem[] = []
  for (const id of localPermissionIds(platform)) {
    // 会话代理不是「打开设置页」而是就地安装，所以按钮由平台决定而不是由设置页命令决定。
    const canOpen =
      id === 'session-proxy'
        ? platform === 'darwin'
        : buildLocalPermissionLaunches(platform, id).length > 0
    let status: LocalPermissionStatus = 'unknown'
    let hint: string | undefined
    if (id === 'ssh') {
      try {
        const probe = options.probeSsh ?? (() => probeLocalSshTunnel())
        status = (await probe()).available ? 'ready' : 'missing'
      } catch {
        status = 'missing'
      }
      if (!canOpen) hint = 'sudo systemctl enable --now ssh'
    } else if (id === 'screen-recording') {
      try {
        const read = options.screenStatus ?? readScreenStatus
        status = (await read()) ?? 'unknown'
      } catch {
        status = 'unknown'
      }
    } else if (id === 'login-item') {
      try {
        const read = options.loginItem ?? readLoginItemEnabled
        const enabled = await read()
        status = enabled === null ? 'unknown' : enabled ? 'ready' : 'missing'
      } catch {
        status = 'unknown'
      }
    } else if (id === 'session-proxy') {
      try {
        const read = options.proxyStatus ?? (() => sessionProxyStatus({ platform }))
        const state = (await read()).state
        status = state === 'ready' ? 'ready' : state === 'unknown' || state === 'unsupported' ? 'unknown' : 'missing'
      } catch {
        status = 'unknown'
      }
    }
    items.push({ id, status, canOpen, ...(hint ? { hint } : {}) })
  }
  return items
}

export interface LocalPermissionOpenOptions {
  platform?: NodeJS.Platform
  /** 测试注入：执行一次启动命令并返回退出码（起不来时返回 null）。 */
  run?: (command: string, args: string[]) => Promise<number | null>
  /** 测试注入：会话代理安装时跑 osascript 的执行器。 */
  proxyRun?: (command: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>
}

export async function openLocalPermission(
  id: LocalPermissionId,
  options: LocalPermissionOpenOptions = {},
): Promise<LocalPermissionOpenResult> {
  const platform = options.platform ?? process.platform
  if (id === 'ssh') {
    const result = await openSshSettings({
      platform,
      ...(options.run ? { run: options.run } : {}),
    })
    return {
      opened: result.opened,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.hint ? { hint: result.hint } : {}),
    }
  }
  if (id === 'session-proxy') {
    if (platform !== 'darwin') return { opened: false, reason: '只有 macOS 需要登录窗口会话代理' }
    const program = await currentProxyProgram()
    if (!program) return { opened: false, reason: '当前进程拿不到 Pilot 可执行文件的位置（源码模式下需要先进打包版）' }
    const result = await installSessionProxy(program, options.proxyRun ? { run: options.proxyRun } : {})
    if (result.ok) {
      return { opened: true, message: '登录窗口会话代理已安装（随 Pilot 自己运行）：锁屏或登录窗口时也能抓屏并输入密码解锁。' }
    }
    return { opened: false, reason: result.message }
  }
  const launches = buildLocalPermissionLaunches(platform, id)
  if (launches.length === 0) {
    return { opened: false, reason: '这个系统没有可直接打开的设置页' }
  }
  const run = options.run ?? runSettingsLaunch
  for (const launch of launches) {
    const code = await run(launch.command, launch.args)
    if (code === 0) return { opened: true }
  }
  return { opened: false, reason: '系统没有响应打开设置页的请求' }
}
