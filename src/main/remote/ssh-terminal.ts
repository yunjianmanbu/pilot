// 被控端 `ssh.tunnel` 回答的归一化与校验：目标地址能不能拿来在控制端直连 ssh。
//
// 终端本身（应用内嵌终端、直连 ssh 子进程或中继逐行执行）在
// `embedded-terminal.ts`；这里只留在两边都会用到的纯判断与文案。
//
// 目标地址来自被控端对 `ssh.tunnel` 的回答：
// - `PILOT_SSH_TUNNEL_TARGET`（`user@host` 或 ssh 配置里的 Host 名）可以直接用；
// - 只探测到本机 22 端口时，被控端回的是 127.0.0.1——那是它自己的回环地址，
//   拿到控制端来执行只会连到控制端自己，必须拒绝，并说明怎么提供可用目标。
import type { RemoteSshFix } from '../../shared/types'

/** 被控端 `ssh.tunnel` 回答的形状（归一化后）。 */
export interface SshTunnelProbe {
  available: boolean
  target?: string
  port?: number
  reason?: string
  /** 被控端的操作系统（`darwin` / `win32` / `linux`），据它给出对应的开启 SSH 步骤。 */
  platform?: string
  /** 被控端支持 `ssh.openSettings`：可以让它自己打开系统设置页。 */
  canOpenSettings?: boolean
}

/**
 * SSH 目标允许的字符集：`user@host`、`host`、IPv6 方括号写法和 ssh 配置里的 Host 名。
 * 不允许空格与 shell 元字符——这些目标最终会进终端命令行，必须挡在拼接之前。
 */
const SAFE_SSH_TARGET = /^[A-Za-z0-9._@:\-[\]]+$/

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0'])

/** 认得的被控端平台；其它值（未知系统、旧对端没带）一律当未知处理，不原样转发。 */
const KNOWN_PLATFORMS = new Set(['darwin', 'win32', 'linux'])

/** 把平台名收窄成认识的那三个，认不出返回 undefined。 */
export function normalizePlatform(value: unknown): string | undefined {
  return typeof value === 'string' && KNOWN_PLATFORMS.has(value) ? value : undefined
}

/** 把 `ssh.tunnel` 的 unknown 响应归一化成固定形状。 */
export function normalizeTunnelProbe(value: unknown): SshTunnelProbe {
  if (!value || typeof value !== 'object') {
    return { available: false, reason: '对方返回的 SSH 目标为空' }
  }
  const record = value as Record<string, unknown>
  const available = record['available'] === true
  const target = typeof record['target'] === 'string' ? record['target'].trim() : ''
  const rawPort = Number(record['port'])
  const port = Number.isFinite(rawPort) && rawPort > 0 ? Math.floor(rawPort) : undefined
  const reason = typeof record['reason'] === 'string' ? record['reason'].trim() : ''
  const platform = normalizePlatform(record['platform'])
  const canOpenSettings = record['canOpenSettings'] === true
  return {
    available,
    ...(target ? { target } : {}),
    ...(port ? { port } : {}),
    ...(platform ? { platform } : {}),
    ...(canOpenSettings ? { canOpenSettings: true } : {}),
    ...(reason ? { reason } : {}),
  }
}

/**
 * 对方开不了 SSH 时，界面上那个「打开设置页」按钮对应的修复动作。
 *
 * 只有「不可用 + 对端明确支持 ssh.openSettings + 平台是 macOS/Windows」才给：
 * 旧版对端不认识新方法、Linux 没有统一设置页入口，都退回文字指引。
 */
export function buildSshFix(probe: SshTunnelProbe): RemoteSshFix | null {
  if (probe.available || probe.canOpenSettings !== true) return null
  if (probe.platform === 'darwin') {
    return {
      kind: 'open-ssh-settings',
      label: '在对方 Mac 上打开「共享」设置页',
      platform: 'darwin',
    }
  }
  if (probe.platform === 'win32') {
    return {
      kind: 'open-ssh-settings',
      label: '在对方电脑上打开「可选功能」设置页',
      platform: 'win32',
    }
  }
  return null
}

/** 对方没开 SSH 时，按它的系统给出打开 SSH 服务的入口。 */
function sshServiceStep(platform?: string): string {
  if (platform === 'darwin') return '在对方 Mac 上打开「系统设置 → 通用 → 共享 → 远程登录」'
  if (platform === 'win32') {
    return '在对方电脑上打开「设置 → 系统 → 可选功能」添加「OpenSSH 服务器」，再以管理员身份运行 Start-Service sshd'
  }
  if (platform === 'linux') return '在对方电脑上执行 sudo systemctl enable --now ssh'
  return '在对方电脑上开启 SSH 服务（macOS：系统设置 → 通用 → 共享 → 远程登录；Windows：添加 OpenSSH 服务器；Linux：启动 sshd）'
}

/**
 * 对方没有 SSH 服务时给用户看的文案：先说清「为什么打不开」，再给出下一步。
 *
 * 不再把探测原因（「127.0.0.1:22 没有 sshd 在监听」）直接当主提示——
 * 对用户来说 127.0.0.1 是控制端自己的回环地址，看不出它指的是对方。
 */
export function buildSshTunnelUnavailableMessage(probe: SshTunnelProbe): string {
  const reason = (probe.reason ?? '').trim()
  const detail = reason ? `（对方返回：${reason}）` : ''
  return `对方电脑没有开启 SSH 服务，所以没法直接 ssh 过去：${sshServiceStep(probe.platform)}，然后再点「打开 SSH 终端」；也可以在对方电脑设置环境变量 PILOT_SSH_TUNNEL_TARGET=用户名@可达地址 后重启那边的 Pilot。${detail}`
}

/** 把目标里的主机名拆出来：`user@[::1]` → `::1`。 */
function hostPartOf(target: string): string {
  const at = target.lastIndexOf('@')
  const host = at >= 0 ? target.slice(at + 1) : target
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/**
 * 校验被控端给出的 SSH 目标能不能拿来在本机开终端，返回去空格后的目标。
 *
 * 失败时抛出的是给用户看的中文原因，调用方直接把它显示出来即可。
 */
export function resolveSshTerminalTarget(probe: SshTunnelProbe): string {
  if (!probe.available) {
    throw new Error(buildSshTunnelUnavailableMessage(probe))
  }
  const target = (probe.target ?? '').trim()
  if (!target) throw new Error('对方没有给出 SSH 目标地址')
  if (!SAFE_SSH_TARGET.test(target)) {
    throw new Error(`对方的 SSH 目标包含不支持的字符：${target}`)
  }
  if (LOOPBACK_HOSTS.has(hostPartOf(target).toLowerCase())) {
    throw new Error(
      '对方只探测到本机回环地址（127.0.0.1），那是它自己；请在对方电脑设置环境变量 PILOT_SSH_TUNNEL_TARGET（例如 user@192.168.0.112）后重试',
    )
  }
  return target
}

