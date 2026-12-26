/**
 * 主机环境画像：这台电脑是什么平台、PATH 上直接叫得到哪些工具。
 *
 * 按「谁能做什么」挑远程主机时用：例如 iOS 打包要找 darwin 且有 xcodebuild
 * 的那台，而不是哪台空闲派哪台。这个文件只放**纯函数**与类型，真正的 PATH
 * 探测在 `main/host-profile.ts`；放 shared 是为了主进程排序、远程回包归一化与
 * 提示词共用同一份措辞与权重。
 */
import type { RemoteHostLoad } from './types'

/** 对端自报的运行环境（旧版对端没有这几个字段，全部可选）。 */
export interface HostProfileFields {
  /** Node 的平台名：darwin / win32 / linux。 */
  platform?: string
  /** CPU 架构：arm64 / x64 等。 */
  arch?: string
  /** PATH 上能直接叫到的工具名（见 HOST_TOOLCHAIN）。 */
  toolchain?: string[]
}

/** 探测期间看的工具：够区分「能做哪类构建」，不追求把整台机器的 PATH 列完。 */
export const HOST_TOOLCHAIN: readonly string[] = [
  'xcodebuild',
  'xcrun',
  'pod',
  'swift',
  'node',
  'pnpm',
  'docker',
  'git',
  'python',
  'java',
]

/** 一件事对主机提出的硬要求。空数组表示这一项不限。 */
export interface HostDemand {
  platforms: string[]
  tools: string[]
}

/**
 * 从任务文本里读出「这件事对主机有什么硬要求」。
 *
 * 只认少数确定性高的信号：iOS 系列只有 macOS 能做；docker / node / python / java
 * 按工具名匹配。认不出来就返回空需求，排序退回原来的「空闲优先」。
 */
export function taskHostDemand(text: string): HostDemand {
  const lower = (text ?? '').toLowerCase()
  if (!lower.trim()) return { platforms: [], tools: [] }
  const hits = (pattern: RegExp): boolean => pattern.test(lower)
  const platforms: string[] = []
  const tools: string[] = []

  if (
    hits(
      /\b(ios|iphone|ipad|macos|mac mini|macmini|mac app|xcode|xcodebuild|xcrun|testflight|ipa)\b/,
    )
  ) {
    platforms.push('darwin')
    tools.push('xcodebuild')
  }
  if (hits(/\bdocker\b/)) tools.push('docker')
  if (hits(/\bpnpm\b|\bnpm\b|\bnode\b|\bvitest\b|\btsc\b|\bvite\b/)) tools.push('node')
  if (hits(/\bpython3?\b|\bpip3?\b/)) tools.push('python')
  if (hits(/\bjava\b|\bgradle\b|\bandroid\b|\bapk\b/)) tools.push('java')
  return { platforms: [...new Set(platforms)], tools: [...new Set(tools)] }
}

/** 从任意对象（如 `RemoteHostLoad`）里安全读出环境画像；读不到就是空画像。 */
export function hostProfileOf(value: unknown): HostProfileFields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const record = value as Record<string, unknown>
  const platform = typeof record['platform'] === 'string' ? record['platform'].trim() : ''
  const arch = typeof record['arch'] === 'string' ? record['arch'].trim() : ''
  const rawTools = record['toolchain']
  const toolchain = Array.isArray(rawTools)
    ? rawTools
        .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        .map((item) => item.trim().toLowerCase())
    : undefined
  return {
    ...(platform ? { platform } : {}),
    ...(arch ? { arch } : {}),
    ...(toolchain ? { toolchain } : {}),
  }
}

export interface HostFit {
  score: number
  notes: string[]
}

/**
 * 「这台主机像不像能接这件事」的加减分与一句说明。
 *
 * - 平台：已知且匹配 +12、已知但不匹配 −12、未知说明一句但不扣分（旧对端）。
 * - 工具：每个要求的工具，有 +4、没有 −4；对端根本没上报工具链时不扣分。
 *
 * 只影响排序，不让任何机器出局：它仍然是 online 的，用户可以点名派给它。
 */
export function hostFit(profile: HostProfileFields | null | undefined, demand: HostDemand): HostFit {
  const notes: string[] = []
  let score = 0
  if (demand.platforms.length === 0 && demand.tools.length === 0) return { score, notes }
  const platform = (profile?.platform ?? '').toLowerCase()
  const rawTools = profile?.toolchain
  const toolchain = new Set((rawTools ?? []).map((tool) => tool.toLowerCase()))

  for (const wanted of demand.platforms) {
    if (!platform) {
      notes.push(`环境未知（这件事要 ${wanted}）`)
      continue
    }
    if (platform === wanted) {
      score += 12
      notes.push(`平台匹配 ${platform}`)
    } else {
      score -= 12
      notes.push(`平台不符（要 ${wanted}，它是 ${platform}）`)
    }
  }
  for (const tool of demand.tools) {
    if (rawTools === undefined) continue
    if (toolchain.has(tool)) {
      score += 4
      notes.push(`有 ${tool}`)
    } else {
      score -= 4
      notes.push(`没有 ${tool}`)
    }
  }
  return { score, notes }
}

/** 「darwin/arm64；xcodebuild、node」这样的一行环境描述；没有画像时返回空串。 */
export function describeHostProfile(profile: HostProfileFields | null | undefined): string {
  if (!profile) return ''
  const platform = (profile.platform ?? '').trim()
  const parts: string[] = []
  if (platform) {
    const arch = (profile.arch ?? '').trim()
    parts.push(arch ? `${platform}/${arch}` : platform)
  }
  const tools = (profile.toolchain ?? []).filter(Boolean)
  if (tools.length > 0) parts.push(tools.join('、'))
  return parts.join('；')
}

/** 把一句环境描述接到 `RemoteHostLoad` 的展示上（读侧，没上报就是空串）。 */
export function describeLoadProfile(load: RemoteHostLoad | undefined): string {
  return describeHostProfile(hostProfileOf(load))
}
