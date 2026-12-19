import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { UpdateRelease } from '../../shared/types'
import { MAX_INSTALLER_BYTES, compareVersions } from './manifest'

/**
 * 开发版的更新源：本机的一个目录，不请求任何服务器。
 *
 * 为什么需要它：产品化版从 `download.medpilot.cc` 取清单和安装包，开发版则被明确
 * 排除在在线更新之外（一份 stable 包顶掉正在改的代码等于把工作删了）。但「排除在
 * 线更新」被实现成了「完全不能更新」，于是每次改完页面都要手工卸载再装一遍。
 * 这里补上缺失的那一半：开发版只看本机目录，`package-dev.mjs` 打完包就把安装包和
 * 清单投放进去，应用自己再从目录里取——全流程离线。
 *
 * 目录与开发版的 userData 同一层（`%APPDATA%\Pilot Dev\dev-updates`），所以打包脚本
 * 和运行中的应用对同一个位置有共识，不需要额外配置项。
 */
export const DEV_UPDATE_DIR_NAME = 'dev-updates'

/** 本机清单文件名。与远端 `latest.json` 同名，但字段只描述本地那个安装包。 */
export const DEV_MANIFEST_NAME = 'latest.json'

/** 只认 electron-builder 打出来的开发版产物名，别的文件不进候选。 */
const DEV_INSTALLER_PATTERN = /^Pilot-Dev-.+\.(?:exe|zip|dmg|appimage)$/i

/**
 * 这个文件是不是当前设备能装的包。
 *
 * macOS 走 bundle swap：只认 zip（dmg 需要挂载，运行中的 app 做不到），而且
 * arm64 与 x64 的包不能通用——同目录放着两个架构的 zip 时，挑错架构等于装上去
 * 打不开。清单和扫目录共用这一条判据。
 */
export function installerMatchesHost(
  name: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  if (!DEV_INSTALLER_PATTERN.test(name)) return false
  if (platform !== 'darwin') return true
  if (!/\.zip$/i.test(name)) return false
  const tagged = /-mac-(arm64|x64)\.zip$/i.exec(name)?.[1]?.toLowerCase()
  if (!tagged) return true
  return tagged === (arch === 'arm64' ? 'arm64' : 'x64')
}

/** 从文件名里取版本：`Pilot-Dev-1.5.2-dev.202611301230-x64-setup.exe` → `1.5.2-dev.202611301230`。 */
const VERSION_IN_NAME = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/

const VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.-]{1,40})?$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/

export interface DevManifest {
  version?: unknown
  file?: unknown
  size?: unknown
  sha256?: unknown
  date?: unknown
  notes?: unknown
}

export type DevSourceResult =
  | { kind: 'missing'; dir: string; reason: string }
  | { kind: 'invalid'; dir: string; reason: string }
  | {
      kind: 'release'
      dir: string
      /** 本机安装包绝对路径。 */
      installer: string
      /** 同目录下同名的 `.blockmap`，只有它存在时才有值。 */
      blockmap: string | null
      release: UpdateRelease
    }

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function describePlatform(): string {
  const name =
    process.platform === 'win32'
      ? 'Windows'
      : process.platform === 'darwin'
        ? 'macOS'
        : process.platform === 'linux'
          ? 'Linux'
          : process.platform
  return `${name} · ${process.arch}`
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex').toLowerCase()
}

async function fileSize(path: string): Promise<number | null> {
  const info = await stat(path).catch(() => null)
  if (!info?.isFile() || info.size <= 0 || info.size > MAX_INSTALLER_BYTES) return null
  return info.size
}

/** 清单里的 `file` 只能是同目录的文件名：带路径就等于允许读任意磁盘。 */
function safeFileName(raw: string): string | null {
  const name = raw.trim()
  if (!name || name.length > 200) return null
  if (name !== basename(name)) return null
  if (name === '.' || name === '..') return null
  return name
}

async function buildRelease(
  dir: string,
  version: string,
  installer: string,
  size: number,
  sha256: string,
  date: string,
  notes: string,
): Promise<DevSourceResult> {
  const blockmapPath = `${installer}.blockmap`
  const blockmap = (await fileSize(blockmapPath).catch(() => null)) !== null ? blockmapPath : null
  return {
    kind: 'release',
    dir,
    installer,
    blockmap,
    release: {
      version,
      channel: 'dev',
      platform: describePlatform(),
      date,
      size,
      sha256,
      notes,
      // file:// 而不是 https://：本机目录里的文件没有主机，也不能过 assertReleaseUrl。
      url: pathToFileURL(installer).toString(),
    } satisfies UpdateRelease,
  }
}

function dateOf(mtimeMs: number): string {
  const date = new Date(mtimeMs)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10)
}

/**
 * 目录里没有清单时的兜底：直接挑版本最高的一个开发版安装包。
 *
 * 真实使用中「把 exe 拖进目录」比「手写一份 latest.json」自然得多，所以扫目录是
 * 主路径而不是例外；清单只在需要写更新说明时才有额外价值。
 */
async function scanInstaller(dir: string): Promise<{ path: string; version: string; size: number; mtimeMs: number } | null> {
  const names = await readdir(dir).catch(() => [] as string[])
  const candidates: { path: string; version: string; size: number; mtimeMs: number }[] = []
  for (const name of names) {
    if (!installerMatchesHost(name)) continue
    const version = VERSION_IN_NAME.exec(name)?.[1]
    if (!version || !VERSION_PATTERN.test(version)) continue
    const path = join(dir, name)
    const size = await fileSize(path)
    if (size === null) continue
    const info = await stat(path).catch(() => null)
    candidates.push({ path, version, size, mtimeMs: info?.mtimeMs ?? 0 })
  }
  if (candidates.length === 0) return null
  candidates.sort((left, right) => {
    const compared = compareVersions(left.version, right.version)
    if (compared !== 0) return -compared
    return right.mtimeMs - left.mtimeMs
  })
  return candidates[0] ?? null
}

/**
 * 读本机更新目录：先看清单，清单不在或没通过校验就退回扫目录。
 *
 * 三种结果分开返回，是为了让界面能说清「目录还没有」「清单写错了」和「有新构建」
 * 的区别——原来这条通道不能更新时，面板只有一句「开发版不参与在线更新」。
 */
export async function readDevRelease(
  dir: string,
  sha256: (path: string) => Promise<string> = sha256File,
): Promise<DevSourceResult> {
  const info = await stat(dir).catch(() => null)
  if (!info?.isDirectory()) {
    return { kind: 'missing', dir, reason: `本机更新目录还不存在（${dir}）` }
  }

  const manifestPath = join(dir, DEV_MANIFEST_NAME)
  const raw = await readFile(manifestPath, 'utf8').catch(() => null)
  if (raw !== null) {
    let parsed: DevManifest
    try {
      parsed = JSON.parse(raw) as DevManifest
    } catch {
      return { kind: 'invalid', dir, reason: 'latest.json 不是有效的 JSON' }
    }
    if (!parsed || typeof parsed !== 'object') {
      return { kind: 'invalid', dir, reason: 'latest.json 内容不是一个对象' }
    }
    const version = text(parsed.version)
    if (!VERSION_PATTERN.test(version)) {
      return { kind: 'invalid', dir, reason: 'latest.json 的 version 不是合法版本号' }
    }
    const file = safeFileName(text(parsed.file))
    if (!file) {
      return {
        kind: 'invalid',
        dir,
        reason: 'latest.json 的 file 必须是本机更新目录里的文件名',
      }
    }
    if (!installerMatchesHost(file)) {
      return {
        kind: 'invalid',
        dir,
        reason: `latest.json 指向的 ${file} 不能用于当前设备（${describePlatform()}）：macOS 只能安装与本机架构一致的 zip`,
      }
    }
    const installer = join(dir, file)
    const size = await fileSize(installer)
    if (size === null) {
      return { kind: 'invalid', dir, reason: `latest.json 指向的安装包不存在：${file}` }
    }
    const declaredSize = Number(parsed.size)
    if (Number.isFinite(declaredSize) && declaredSize > 0 && declaredSize !== size) {
      return {
        kind: 'invalid',
        dir,
        reason: `${file} 的实际大小 ${size} 与清单声明的 ${declaredSize} 不一致`,
      }
    }
    const declaredSha = text(parsed.sha256).toLowerCase()
    const digest = SHA256_PATTERN.test(declaredSha) ? declaredSha : await sha256(installer)
    const info2 = await stat(installer).catch(() => null)
    return buildRelease(
      dir,
      version,
      installer,
      size,
      digest,
      text(parsed.date) || dateOf(info2?.mtimeMs ?? 0),
      text(parsed.notes),
    )
  }

  const scanned = await scanInstaller(dir)
  if (!scanned) {
    return { kind: 'missing', dir, reason: `本机更新目录里还没有开发版安装包（${dir}）` }
  }
  return buildRelease(
    dir,
    scanned.version,
    scanned.path,
    scanned.size,
    await sha256(scanned.path),
    dateOf(scanned.mtimeMs),
    '',
  )
}
