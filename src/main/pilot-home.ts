/**
 * 用户主目录 `~/.pilot`：跟着「人」走、不跟工作区走的那一层。
 *
 * 为什么需要它：官方技能库、全局记忆、全局指令、用户画像原先都藏在 Electron
 * 的 userData 里（`%APPDATA%\Pilot`、`~/Library/Application Support/Pilot`、
 * `~/.config/Pilot`），用户既不知道它在哪，也没法直接备份或换机带走。
 * 更要紧的是**技能**：内置技能曾经复制进每个工作区的 `.pilot/skills`，
 * 打开第二个项目就多一份，改一份不影响另一份。
 *
 * 现在的落点：
 *
 * ```
 * ~/.pilot/                 # 每个 OS 用户一份，多用户天然隔离
 *   skills/                 # 官方技能 + 用户自己的全局技能，全工作区共用一份
 *   memory.json             # 全局记忆
 *   user-profile.json       # 用户画像
 *   PILOT.md                # 全局指令
 * ```
 *
 * 工作区的 `.pilot/skills` 仍然有效，但只放「这个项目自己的技能」。
 *
 * 多用户：路径来自操作系统给当前用户的 home（Windows `%USERPROFILE%`、
 * macOS/Linux `$HOME`），所以同一台机器上的另一个账户看到的是他自己的
 * `~/.pilot`。不要把它放到 `%ProgramData%`、`/usr/share` 或安装目录——
 * 那些位置是所有用户共享的，一个人的技能与记忆会漏给另一个人。
 *
 * `PILOT_HOME` 环境变量可以整体覆盖（测试与多实例隔离用）。
 */
import { constants } from 'node:fs'
import { copyFile, cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export const PILOT_HOME_ENV = 'PILOT_HOME'
export const PILOT_HOME_DIR_NAME = '.pilot'

export interface PilotHomeInput {
  /** 当前操作系统用户的主目录；Electron 里是 `app.getPath('home')`。 */
  home?: string
  env?: NodeJS.ProcessEnv
}

/**
 * 解析用户主目录。拿不到 home 时返回空串，调用方据此退回旧的 userData
 * 行为——宁可路径难看，也不能因为一个空路径把数据写到盘符根目录。
 */
export function pilotHomeDir(input: PilotHomeInput = {}): string {
  const env = input.env ?? process.env
  const explicit = String(env[PILOT_HOME_ENV] ?? '').trim()
  if (explicit) return explicit
  const base =
    String(input.home ?? '').trim() ||
    String(env['USERPROFILE'] ?? '').trim() ||
    String(env['HOME'] ?? '').trim()
  return base ? join(base, PILOT_HOME_DIR_NAME) : ''
}

/** 全局技能目录：所有工作区共用这一份。 */
export function userSkillsRoot(homeDir: string): string {
  return homeDir ? join(homeDir, 'skills') : ''
}

/**
 * 应用目录：`~/.pilot/apps`，每个应用一个独立文件夹，全工作区共用这一份。
 *
 * 应用此前装在 `<工作区>/.pilot/apps` 里，于是同一个应用在开着两个项目时
 * 会有两份副本，改一份不影响另一份，换个工作区就「应用全不见了」。现在
 * 应用跟人走：装一次，所有工作区都看到同一份。
 */
export function pilotAppsRoot(homeDir: string = pilotHomeDir()): string {
  return homeDir ? join(homeDir, 'apps') : ''
}

/**
 * 全局作用域根：`~/.pilot` 的父目录（用户主目录）。
 *
 * 插件与应用都跟人走：调用方把它当 root 传给 `PluginHost`，宿主拼出
 * `<root>/.pilot/plugins/grants.json`、`<root>/.pilot/plugins/.state`，也就是
 * `~/.pilot/plugins/...`——与工作区里同一套布局，只有根不在工作区里。
 */
export function pilotGlobalRoot(homeDir: string = pilotHomeDir()): string {
  return homeDir ? dirname(homeDir) : ''
}

/**
 * 全局插件目录：`~/.pilot/plugins`，所有工作区共用这一份。
 *
 * 插件此前装在各工作区的 `<工作区>/.pilot/plugins`：同一个插件在开两个项目时
 * 有两份副本，改一份不影响另一份，换个工作区就「插件全不见了」。技能仍然
 * 是两层（全局 + 项目专属），插件只有全局这一层。
 */
export function pilotPluginsRoot(homeDir: string = pilotHomeDir()): string {
  return homeDir ? join(homeDir, 'plugins') : ''
}

/**
 * 应用级授权、信任库与运行数据的根（`~/.pilot` 的父目录）。
 *
 * 与应用目录分开命名是因为它同时是插件作用域根；保留旧名字调用方不用改。
 */
export function pilotAppsStateRoot(homeDir: string = pilotHomeDir()): string {
  return pilotGlobalRoot(homeDir)
}

/**
 * 从旧位置搬进用户主目录的文件与目录。
 *
 * 只搬「跟着人走」的那几样：技能、全局记忆、画像、全局指令。会话、缓存、
 * 浏览器 profile、回退点仍然留在 userData —— 它们跟的是这台机器与这个安装，
 * 而且体积大、能重建。
 */
const ADOPT_FILES = ['memory.json', 'user-profile.json', 'PILOT.md'] as const
const ADOPT_DIRS = ['skills'] as const

async function isFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile()
  } catch {
    return false
  }
}

async function isDir(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/**
 * 一次性迁移：目标不存在、旧位置存在时**复制**（不移动，旧文件留着兜底）。
 *
 * 复制而不是移动的理由：这一步在升级后第一次启动时跑，任何一步失败都要能
 * 回退到旧位置继续工作；等用户在新位置确认过数据还在，旧文件自然闲着。
 * 返回真正复制过去的名字，供启动日志记账。
 */
export async function adoptLegacyUserData(
  legacyDir: string,
  homeDir: string,
): Promise<string[]> {
  if (!legacyDir || !homeDir) return []
  if (resolve(legacyDir) === resolve(homeDir)) return []

  const adopted: string[] = []
  await mkdir(homeDir, { recursive: true }).catch(() => undefined)

  for (const name of ADOPT_FILES) {
    const from = join(legacyDir, name)
    const to = join(homeDir, name)
    if (!(await isFile(from)) || (await exists(to))) continue
    try {
      await copyFile(from, to, constants.COPYFILE_EXCL)
      adopted.push(name)
    } catch {
      // 并发启动两个实例时 COPYFILE_EXCL 会抛 EEXIST，视作「别人已经搬过」。
    }
  }

  for (const name of ADOPT_DIRS) {
    const from = join(legacyDir, name)
    const to = join(homeDir, name)
    if (!(await isDir(from)) || (await exists(to))) continue
    try {
      await cp(from, to, { recursive: true, force: false, errorOnExist: true })
      adopted.push(name)
    } catch {
      // 同上：目标已存在就跳过，绝不用旧目录覆盖新目录。
    }
  }

  return adopted
}

/** 建好用户主目录，并把旧位置里属于「人」的数据复制过来。 */
export async function ensurePilotHome(input: {
  userDataDir: string
  homeDir: string
}): Promise<string[]> {
  if (!input.homeDir) return []
  await mkdir(input.homeDir, { recursive: true })
  return adoptLegacyUserData(input.userDataDir, input.homeDir)
}

export interface WorkspaceAppsAdoption {
  /** 从工作区搬到 `~/.pilot/apps` 的应用 id。 */
  apps: string[]
  /** 随之搬到 `~/.pilot/plugins/grants.json` 的授权 id。 */
  grants: string[]
}

export interface WorkspacePluginsAdoption {
  /** 从工作区搬到 `~/.pilot/plugins` 的插件 id。 */
  plugins: string[]
  /** 随之搬到 `~/.pilot/plugins/grants.json` 的授权 id。 */
  grants: string[]
  /** 业务数据（`plugins/.state/<id>`）随之搬过去的插件 id。 */
  states?: string[]
  /** 旧工作区信任库里补进 `~/.pilot/plugins/trusted-keys.json` 的公钥 keyId。 */
  keys?: string[]
}

async function dirNames(target: string): Promise<string[]> {
  try {
    const entries = await readdir(target, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name)
  } catch {
    return []
  }
}

async function readJsonObject(target: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(target, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** 信任库文件名，与 `plugins/integrity.ts` 的 `TRUST_STORE_FILE` 是同一个。 */
const TRUST_STORE_FILE = 'trusted-keys.json'

function trustKeyIds(store: Record<string, unknown>): string[] {
  const list = Array.isArray(store['keys']) ? (store['keys'] as unknown[]) : []
  const ids: string[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const keyId = (item as Record<string, unknown>)['keyId']
    if (typeof keyId === 'string' && keyId) ids.push(keyId)
  }
  return ids
}

/**
 * 把旧工作区信任库里的公钥合并进全局信任库。
 *
 * 插件代码搬进 `~/.pilot/plugins` 时，`plugin.sig` 里记的仍是当初在工作区签名
 * 用的 keyId。只搬代码不搬信任库，用户看到的是「插件还在，但签名未信任」——
 * 策略为 `required` 时它干脆不启动。所以这里按 keyId 补齐，全局已有的公钥
 * 一律保留原样（用户在新位置自己加的那把优先）。
 *
 * 返回真正补进全局的 keyId。
 */
async function mergeTrustStore(legacyFiles: readonly string[], targetFile: string): Promise<string[]> {
  const target = await readJsonObject(targetFile)
  const keys = Array.isArray(target['keys']) ? [...(target['keys'] as unknown[])] : []
  const seen = new Set(trustKeyIds(target))
  const added: string[] = []
  for (const file of legacyFiles) {
    const legacy = await readJsonObject(file)
    const list = Array.isArray(legacy['keys']) ? (legacy['keys'] as unknown[]) : []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const keyId = typeof record['keyId'] === 'string' ? record['keyId'] : ''
      const publicKey = typeof record['publicKey'] === 'string' ? record['publicKey'] : ''
      // 没有公钥的记录进了全局也无法校验签名，丢掉比留个空壳更好。
      if (!keyId || !publicKey || seen.has(keyId)) continue
      keys.push({
        keyId,
        publicKey,
        label: typeof record['label'] === 'string' ? record['label'] : keyId,
        addedAt: typeof record['addedAt'] === 'string' ? record['addedAt'] : '',
      })
      seen.add(keyId)
      added.push(keyId)
    }
  }
  if (added.length > 0) {
    await mkdir(dirname(targetFile), { recursive: true }).catch(() => undefined)
    await writeFile(targetFile, `${JSON.stringify({ keys }, null, 2)}\n`, 'utf8').catch(() => undefined)
  }
  return added
}

/**
 * 把 `from` 里目标缺失的文件逐个补进 `to`，已存在的文件一律不覆盖。
 *
 * `.state` 是插件自己写的业务数据（台账、流水、sqlite 库），不能像插件代码
 * 目录那样「目标存在就整目录跳过」：老版本已经在 `~/.pilot/plugins/.state`
 * 建过同名空目录时，整目录跳过会让用户的数据永远留在工作区里，表现就是
 * 「升级后记账数据不见了」。所以这里按文件粒度合并，只补缺、不改已写的。
 *
 * 返回真正复制过去的文件数。
 */
async function mergeMissingFiles(from: string, to: string): Promise<number> {
  let copied = 0
  const walk = async (source: string, target: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(source, { withFileTypes: true })
    } catch {
      return
    }
    await mkdir(target, { recursive: true }).catch(() => undefined)
    for (const entry of entries) {
      const sourcePath = join(source, entry.name)
      const targetPath = join(target, entry.name)
      if (entry.isDirectory()) {
        await walk(sourcePath, targetPath)
        continue
      }
      if (!entry.isFile()) continue
      try {
        await copyFile(sourcePath, targetPath, constants.COPYFILE_EXCL)
        copied += 1
      } catch {
        // 目标已有这个文件（EEXIST）：用户在新位置写过，绝不用旧副本盖掉。
      }
    }
  }
  await walk(from, to)
  return copied
}

/**
 * 把工作区里某一类目录（应用 / 插件）及其授权复制进 `~/.pilot`。
 *
 * 只复制不移动（旧的那份留着兜底），目标已存在时跳过——绝不用旧副本盖掉
 * 用户在新位置改过的版本；授权也只补齐全局还没有的 id。
 */
async function adoptWorkspaceScope(input: {
  workspaceRoots: readonly string[]
  homeDir: string
  /** 旧位置在工作区里的相对路径：`.pilot/apps` 或 `.pilot/plugins`。 */
  legacySub: string
  /** 新位置：`~/.pilot/apps` 或 `~/.pilot/plugins`。 */
  targetDir: string
  /**
   * 旧位置里插件/应用的运行数据：应用与插件都落在 `<工作区>/.pilot/plugins/.state`
   * （宿主 root 是工作区时 stateRoot 的默认值），所以它不能跟着 legacySub 走。
   */
  legacyStateSub: string
  /** 新位置：`~/.pilot/plugins/.state`。 */
  stateDir: string
}): Promise<{ ids: string[]; grants: string[]; states: string[]; keys: string[] }> {
  const result = { ids: [] as string[], grants: [] as string[], states: [] as string[], keys: [] as string[] }
  if (!input.homeDir) return result
  const grantsPath = join(input.homeDir, 'plugins', 'grants.json')
  const legacyTrustFiles: string[] = []
  await mkdir(input.targetDir, { recursive: true }).catch(() => undefined)

  const existing = new Set(await dirNames(input.targetDir))
  const grants = await readJsonObject(grantsPath)
  let grantsChanged = false

  for (const root of input.workspaceRoots) {
    if (!root) continue
    const legacyDir = join(resolve(root), ...input.legacySub.split('/'))
    const legacyStateRoot = join(resolve(root), ...input.legacyStateSub.split('/'))
    // 签名信任库也要跟着走：`plugin.sig` 里的 keyId 是工作区那把密钥签的。
    legacyTrustFiles.push(join(resolve(root), '.pilot', 'plugins', TRUST_STORE_FILE))
    // 业务数据不一定有对应的插件目录（插件删过、代码装在别处、或者只留了数据），
    // 所以 `.state` 单独扫一遍，不跟着有代码的 id 走。
    for (const id of await dirNames(legacyStateRoot)) {
      const legacyState = join(legacyStateRoot, id)
      const targetState = join(input.stateDir, id)
      if (!(await isDir(legacyState))) continue
      const copied = await mergeMissingFiles(legacyState, targetState)
      if (copied > 0) result.states.push(id)
    }
    const ids = await dirNames(legacyDir)
    if (ids.length === 0) continue
    const legacyGrants = await readJsonObject(join(resolve(root), '.pilot', 'plugins', 'grants.json'))
    for (const id of ids) {
      if (!existing.has(id)) {
        try {
          await cp(join(legacyDir, id), join(input.targetDir, id), {
            recursive: true,
            force: false,
            errorOnExist: true,
          })
          result.ids.push(id)
        } catch {
          // 并发启动时另一个实例先搬过去了，视作「已经在全局」。
        }
        existing.add(id)
      }
      // 授权跟着条目走：全局还没有这个 id 才补，已有就尊重用户在新位置改过的权限。
      if (!(id in grants) && legacyGrants[id] && typeof legacyGrants[id] === 'object') {
        grants[id] = legacyGrants[id]
        result.grants.push(id)
        grantsChanged = true
      }
    }
  }

  if (grantsChanged) {
    await mkdir(dirname(grantsPath), { recursive: true }).catch(() => undefined)
    await writeFile(grantsPath, `${JSON.stringify(grants, null, 2)}\n`, 'utf8').catch(() => undefined)
  }
  result.keys = await mergeTrustStore(legacyTrustFiles, join(input.homeDir, 'plugins', TRUST_STORE_FILE))
  return result
}

/**
 * 一次性迁移：工作区里的应用与它的授权搬到用户主目录。
 *
 * 应用以前装在 `<工作区>/.pilot/apps`，授权写在同一工作区的
 * `.pilot/plugins/grants.json`。现在应用跟人走：代码进 `~/.pilot/apps`，
 * 授权进 `~/.pilot/plugins/grants.json`。
 */
export async function adoptWorkspaceApps(input: {
  workspaceRoots: readonly string[]
  homeDir: string
}): Promise<WorkspaceAppsAdoption> {
  if (!input.homeDir) return { apps: [], grants: [] }
  const adopted = await adoptWorkspaceScope({
    workspaceRoots: input.workspaceRoots,
    homeDir: input.homeDir,
    legacySub: '.pilot/apps',
    targetDir: join(input.homeDir, 'apps'),
    legacyStateSub: '.pilot/plugins/.state',
    stateDir: join(input.homeDir, 'plugins', '.state'),
  })
  return { apps: adopted.ids, grants: adopted.grants }
}

/**
 * 一次性迁移：工作区里的插件搬到 `~/.pilot/plugins`。
 *
 * 插件以前跟着工作区走（`<工作区>/.pilot/plugins/<id>`），于是同一个插件在
 * 两个项目里是两份副本。现在只有全局一份；旧位置只复制、不删除，用户确认
 * 新版可用后可以自行清理工作区里的 `.pilot/plugins`。
 */
export async function adoptWorkspacePlugins(input: {
  workspaceRoots: readonly string[]
  homeDir: string
}): Promise<WorkspacePluginsAdoption> {
  if (!input.homeDir) return { plugins: [], grants: [], states: [], keys: [] }
  const adopted = await adoptWorkspaceScope({
    workspaceRoots: input.workspaceRoots,
    homeDir: input.homeDir,
    legacySub: '.pilot/plugins',
    targetDir: join(input.homeDir, 'plugins'),
    legacyStateSub: '.pilot/plugins/.state',
    stateDir: join(input.homeDir, 'plugins', '.state'),
  })
  return { plugins: adopted.ids, grants: adopted.grants, states: adopted.states, keys: adopted.keys }
}
