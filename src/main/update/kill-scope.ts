/**
 * 更新安装器会停掉哪些进程：按 electron-builder 的 NSIS 模板同一条判据预演。
 *
 * 判据来自 `app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh`
 * 的 `FIND_PROCESS` / `KILL_PROCESS`（26.18.0 实测 66 行与 94 行）：
 *
 *   Get-CimInstance Win32_Process
 *     | ? { $_.Path -and $_.Path.StartsWith('$INSTDIR', 'CurrentCultureIgnoreCase') }
 *     | % { Stop-Process -Id $_.ProcessId /F }
 *
 * 三点必须记住：
 * 1. 这是**字符串前缀**比较，不是路径前缀。`…\Programs\Pilot` 命中 `…\Programs\PilotDev`。
 * 2. `$INSTDIR` 不带尾部分隔符（per-user 安装是 `%LOCALAPPDATA%\Programs\<exe 名>`）。
 * 3. 命中即 `Stop-Process -Force`，没有确认、没有只杀主进程的区别对待。
 *
 * 2026-11-30 的事故就是这条规则：产品版增量更新把 `…\Programs\PilotDev` 里的
 * Pilot Dev 连同正在跑的那一轮一起清掉。判定逻辑抽在这里，是为了让「更新前先
 * 算一遍会杀掉谁」和「回归测试」用同一份实现，而不是各自现写一遍前缀判断。
 *
 * 本模块是纯函数、不碰文件系统与child_process，进程表由调用方传入。
 */

/** 进程表里本模块用得到的两列。`path` 读不到（受保护进程）时为 undefined。 */
export interface ProcessEntry {
  pid: number
  path?: string
}

export interface KillScope {
  /** 安装器的 `$INSTDIR`。 */
  installDir: string
  /** 命中的进程：安装器会对它们 Stop-Process。 */
  hits: ProcessEntry[]
  /**
   * 命中却不属于本安装目录（含子目录）的进程：另一份安装（开发版/产品版）会被
   * 捎带杀掉。正常机器上它应当为空，不空就是本文件头注释里那次事故的重演条件。
   */
  foreign: ProcessEntry[]
  /** 命中集合里是否包含指定的 `selfPid`：也就是「这一跑会不会杀掉自己」。 */
  includesSelf: boolean
}

/**
 * 取路径的目录部分，保留原分隔符风格。
 *
 * 不用 `node:path.dirname`：它按**当前平台**的分隔符切分，在 Linux 的 CI 上
 * 处理 Windows 路径（`C:\…\Programs\Pilot\Pilot.exe`）会整串返回，判定就静默错了。
 */
export function dirOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  return cut <= 0 ? trimmed : trimmed.slice(0, cut)
}

/**
 * 复刻 NSIS 的 `StartsWith(..., 'CurrentCultureIgnoreCase')`：纯字符串、不认路径边界。
 * 单独抽出来是因为「看起来是路径前缀」和「字符串前缀」在 Windows 上不是一回事。
 */
export function startsWithIgnoringCase(prefix: string, candidate: string): boolean {
  return candidate.toLowerCase().startsWith(prefix.toLowerCase())
}

/** 安装器的 `$INSTDIR`：可执行文件所在目录，无尾部分隔符。 */
export function installDirOf(executablePath: string): string {
  return dirOf(executablePath)
}

/**
 * 路径是否真的落在安装目录里（含子目录）：这里才是「路径边界」，NSIS 那条只做
 * 字符串前缀。两者之差就是「自己的子进程」和「隔壁同名前缀的另一份安装」。
 */
function withinDir(installDir: string, processPath: string): boolean {
  const dir = installDir.replace(/[\\/]+$/, '').toLowerCase()
  const candidate = processPath.toLowerCase()
  return candidate === dir || candidate.startsWith(`${dir}\\`) || candidate.startsWith(`${dir}/`)
}

/**
 * 预演一次安装：`installDir` 处的安装器会停掉哪些进程。
 *
 * `selfPid` 传当前进程 pid 时能直接回答「我会不会被自己这次更新杀掉」——
 * agent 在装更新前应当先问这个问题，而不是更新完发现自己被清掉了。
 */
export function planKillScope({
  installDir,
  processes,
  selfPid,
}: {
  installDir: string
  processes: readonly ProcessEntry[]
  selfPid?: number
}): KillScope {
  const scope = installDir.replace(/[\\/]+$/, '')
  const hits: ProcessEntry[] = []
  const foreign: ProcessEntry[] = []
  for (const entry of processes) {
    if (!entry.path) continue
    if (!startsWithIgnoringCase(scope, entry.path)) continue
    hits.push(entry)
    if (!withinDir(scope, entry.path)) foreign.push(entry)
  }
  return {
    installDir: scope,
    hits,
    foreign,
    includesSelf: selfPid !== undefined && hits.some((entry) => entry.pid === selfPid),
  }
}

/**
 * 一行摘要，给人看与写日志用。`foreign` 非空时点名被捎带的安装目录，
 * 因为那正是「另一个版本被我这次更新杀掉了」的证据。
 */
export function describeKillScope(scope: KillScope): string {
  const count = `${scope.hits.length} 个进程`
  if (!scope.hits.length) return `更新 ${scope.installDir} 不会停掉任何进程`
  if (!scope.foreign.length) return `更新 ${scope.installDir} 只停掉它自己目录里的 ${count}`
  const dirs = [...new Set(scope.foreign.map((entry) => dirOf(entry.path ?? '')))].join('、')
  return `更新 ${scope.installDir} 还会停掉别的安装目录里的 ${scope.foreign.length} 个进程：${dirs}`
}

/**
 * 解析 `Get-CimInstance Win32_Process | Select ProcessId,ExecutablePath | ConvertTo-Json`
 * 的输出。只有一条进程时 PowerShell 输出对象而不是数组，这里一并兼容。
 * 解析失败抛错，由调用方决定是否静默。
 */
export function parseProcessTable(json: string): ProcessEntry[] {
  const text = json.trim()
  if (!text) return []
  const parsed: unknown = JSON.parse(text)
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  const entries: ProcessEntry[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const record = row as { ProcessId?: unknown; ExecutablePath?: unknown }
    const pid = Number(record.ProcessId)
    if (!Number.isFinite(pid)) continue
    const path = typeof record.ExecutablePath === 'string' ? record.ExecutablePath : undefined
    entries.push({ pid, path })
  }
  return entries
}
