/**
 * 主机环境的实际探测：平台、架构与 PATH 上能直接叫到的工具。
 *
 * 不用 spawn：逐个 PATH 目录做一次 `accessSync` 比拉起子进程便宜得多，也不会在
 * 每分钟一次的资源上报里拖慢事件循环。结果缓存 60 秒——PATH 里装了什么不会
 * 在一分钟之内连续变化，而 `system.load` 恰好也是每分钟问一次。
 */
import { accessSync, constants } from 'node:fs'
import { arch, platform } from 'node:os'
import { join } from 'node:path'
import { HOST_TOOLCHAIN, type HostProfileFields } from '../shared/host-profile'

export const HOST_PROFILE_TTL_MS = 60_000

interface CacheEntry {
  at: number
  profile: HostProfileFields
}

let cache: CacheEntry | null = null

function envValue(env: NodeJS.ProcessEnv, ...names: string[]): string {
  for (const name of names) {
    const value = env[name]
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

/** Windows 上可执行文件带扩展名，`node` 对应 `node.exe` / `node.cmd` 等。 */
function candidateNames(name: string, platformId: string, env: NodeJS.ProcessEnv): string[] {
  if (platformId !== 'win32') return [name]
  const pathext = envValue(env, 'PATHEXT') || '.EXE;.CMD;.BAT;.COM'
  const exts = pathext
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean)
  const lower = name.toLowerCase()
  if (exts.some((ext) => lower.endsWith(ext.toLowerCase()))) return [name]
  return exts.map((ext) => `${name}${ext}`)
}

/**
 * 在 PATH 里找一个可执行文件，返回第一个命中的绝对路径；找不到返回 null。
 *
 * 读写都只碰文件系统：不存在的目录直接落到 catch 继续下一个，不抛错。
 * `env` 与 `platformId` 可注入，单测不用改真实 PATH。
 */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platformId: string = process.platform,
): string | null {
  const pathValue = envValue(env, 'PATH', 'Path')
  if (!pathValue) return null
  const separator = platformId === 'win32' ? ';' : ':'
  const directories = pathValue
    .split(separator)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
  const candidates = candidateNames(name, platformId, env)
  for (const dir of directories) {
    for (const candidate of candidates) {
      const full = join(dir, candidate)
      try {
        accessSync(full, constants.X_OK)
        return full
      } catch {
        // 不在这个目录：继续下一个。
      }
    }
  }
  return null
}

/** 这台主机当前的环境画像，60 秒缓存。`now` 只为测试注入。 */
export function hostProfile(now: number = Date.now()): HostProfileFields {
  if (cache && now >= cache.at && now - cache.at < HOST_PROFILE_TTL_MS) return cache.profile
  const toolchain = HOST_TOOLCHAIN.filter((name) => findOnPath(name) !== null)
  const profile: HostProfileFields = { platform: platform(), arch: arch(), toolchain }
  cache = { at: now, profile }
  return profile
}

/** 单测用：清掉缓存，让下一次 hostProfile() 重新探测。 */
export function resetHostProfileCache(): void {
  cache = null
}
