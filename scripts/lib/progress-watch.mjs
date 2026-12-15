/**
 * 长任务的进度看门狗：把「安静地等」换成「能证明它在动，否则当场中止」。
 *
 * 起因（2026-12-09 出 2.2.3 开发版）：electron-builder 去 GitHub 取下载项，连接
 * 建起来了却零字节，它会一直拖到内部 600 秒超时才报错，期间一行输出都没有。
 * 从外面看，这和「正在压缩 168MB 安装包」完全一样，于是白等 14 分钟。
 *
 * 判据只有一条：**有没有活跃证据**。证据有四种，任一成立就算在动：
 *   1. 子进程有新输出（stdout/stderr）；
 *   2. 子进程树的 IO 字节在涨（下载 / 读盘写盘）；
 *   3. 子进程树的 CPU 时间在涨（tsc / 7z 压缩这类「闷头算」的阶段）；
 *   4. 监视目录的浅层字节在变（下载写缓存、构建写产物）。
 * 四种证据一起停在原处超过 `stallAbortMs`，就判定挂住：打印现场并杀掉整棵进程树，
 * 退出码 3，而不是等到底层超时。
 *
 * 两条硬约束（都是踩过的坑）：
 *   · **绝不递归遍历大目录**。本机 tmp/ 顶层就有 2761 个条目，一个
 *     readdirSync({recursive:true}) + 逐条 stat 能慢到两分钟以上——看门狗自己先挂住，
 *     比它要防的问题更糟。所以目录证据只扫有限深度 + 条目上限 + 时间预算，超预算
 *     就放弃这条证据。
 *   · **进程证据只查一次 CIM**。PowerShell 启动 + 全进程查询本身要 1~3 秒，所以
 *     每 cpuSampleMs 才采一次，且 CPU 与 IO 在同一次查询里取回。
 *
 * 阈值默认放宽到 6 分钟：只会误杀「真的什么都不动」的进程，不要调紧到打断正常打包。
 */
import { spawn, spawnSync } from 'node:child_process'
import { openSync, closeSync, readFileSync, readdirSync, readSync, statSync, fstatSync } from 'node:fs'
import { join } from 'node:path'

export const WATCH_DEFAULTS = {
  /** 采样间隔：也决定「多久发现一次停滞」。 */
  heartbeatMs: 15_000,
  /** 无输出多久开始提示；只提示，不影响判定。 */
  silentWarnMs: 90_000,
  /** 无输出但仍有 IO/CPU 时的提示间隔。 */
  computeWarnMs: 120_000,
  /** 输出 / IO / CPU / 目录字节全部不动多久后主动中止。 */
  stallAbortMs: 360_000,
  /** CPU + IO 采样的最小间隔（PowerShell 查询代价固定）。 */
  cpuSampleMs: 30_000,
  /** 目录字节扫描预算：超时就放弃这条证据，绝不拖住判定。 */
  scanBudgetMs: 2_000,
  /** 目录字节扫描的深度与条目上限。 */
  scanMaxDepth: 2,
  scanMaxEntries: 6_000,
}

/**
 * 目录浅层总字节：深度受限、条目受限、时间受限。
 * 返回 null 表示「这条证据拿不到」（目录不存在、太大、扫描超预算），调用方要据此降级，
 * 绝不能把它当成「0 字节」。
 */
export function scanBytes(root, options = {}) {
  const {
    maxDepth = WATCH_DEFAULTS.scanMaxDepth,
    maxEntries = WATCH_DEFAULTS.scanMaxEntries,
    budgetMs = WATCH_DEFAULTS.scanBudgetMs,
  } = options
  const deadline = Date.now() + budgetMs
  let entries = 0
  let total = 0

  const walk = (dir, depth) => {
    let names
    try {
      names = readdirSync(dir, { withFileTypes: true })
    } catch {
      return true
    }
    for (const entry of names) {
      if ((entries += 1) > maxEntries || Date.now() > deadline) return false
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < maxDepth && !walk(full, depth + 1)) return false
        continue
      }
      if (!entry.isFile()) continue
      try {
        total += statSync(full).size
      } catch {
        // 正在被写入或重命名的文件读不到，跳过，不影响「总量是否在变」。
      }
    }
    return true
  }

  return walk(root, 1) ? total : null
}

/** 最近 `withinMs` 内被写过的文件（同样深度受限）；中止时用它回答「最后动的是哪个文件」。 */
export function recentFiles(paths, withinMs = 300_000, limit = 6, options = {}) {
  const now = Date.now()
  const found = []
  for (const root of paths) {
    let names
    try {
      names = readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of names) {
      if (!entry.isFile()) continue
      const full = join(root, entry.name)
      try {
        const info = statSync(full)
        if (now - info.mtimeMs <= withinMs) found.push({ path: full, size: info.size, at: info.mtimeMs })
      } catch {
        // 同上。
      }
    }
    const budget = options.budgetMs ?? WATCH_DEFAULTS.scanBudgetMs
    if (Date.now() - now > budget) break
  }
  return found.sort((left, right) => right.at - left.at).slice(0, limit)
}

/**
 * 子进程树的活跃度：`{ cpuSeconds, ioBytes }`，含孙进程（pnpm→node→tsc、
 * electron-builder→app-builder→7z 都是多层）。拿不到返回 null，判定自动降级。
 */
export function treeActivity(rootPid) {
  if (!rootPid) return null
  try {
    if (process.platform === 'win32') return windowsTreeActivity(rootPid)
    if (process.platform === 'linux') return linuxTreeActivity(rootPid)
  } catch {
    return null
  }
  return null
}

function windowsTreeActivity(rootPid) {
  const script =
    `$root=${Number(rootPid)};` +
    '$all=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,UserModeTime,KernelModeTime,ReadTransferCount,WriteTransferCount;' +
    '$byId=@{};foreach($p in $all){$byId[[int]$p.ProcessId]=$p};' +
    '$ids=New-Object System.Collections.Generic.List[int];$ids.Add($root);' +
    '$i=0;while($i -lt $ids.Count){$parent=$ids[$i];$i++;' +
    'foreach($p in $all){if([int]$p.ParentProcessId -eq $parent -and -not $ids.Contains([int]$p.ProcessId)){$ids.Add([int]$p.ProcessId)}}};' +
    '$cpu=0.0;$io=0.0;' +
    'foreach($procId in $ids){$p=$byId[$procId];if($p){' +
    '$cpu+=([double]$p.UserModeTime+[double]$p.KernelModeTime)/10000000.0;' +
    '$io+=[double]$p.ReadTransferCount+[double]$p.WriteTransferCount}};' +
    '"{0:0.000}|{1}" -f $cpu,$io'
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  })
  const raw = String(result.stdout ?? '').trim()
  const [cpuText, ioText] = raw.split('|')
  const cpuSeconds = Number.parseFloat(cpuText)
  const ioBytes = Number.parseFloat(ioText)
  if (!Number.isFinite(cpuSeconds)) return null
  return { cpuSeconds, ioBytes: Number.isFinite(ioBytes) ? ioBytes : null }
}

/** /proc/<pid>/stat 的 utime+stime（tick，100/s）与 /proc/<pid>/io 的 rchar+wchar。 */
function linuxTreeActivity(rootPid) {
  const parents = new Map()
  const ticks = new Map()
  const io = new Map()
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    let raw
    try {
      raw = readFileSync(`/proc/${name}/stat`, 'utf8')
      const tail = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
      parents.set(pid, Number(tail[1]))
      ticks.set(pid, Number(tail[11]) + Number(tail[12]))
    } catch {
      continue
    }
    try {
      const text = readFileSync(`/proc/${name}/io`, 'utf8')
      const read = /rchar:\s*(\d+)/.exec(text)
      const write = /wchar:\s*(\d+)/.exec(text)
      if (read || write) io.set(pid, Number(read?.[1] ?? 0) + Number(write?.[1] ?? 0))
    } catch {
      // 无权限读 io，只留 CPU 证据。
    }
  }
  const ids = new Set([Number(rootPid)])
  let changed = true
  while (changed) {
    changed = false
    for (const [pid, parent] of parents) {
      if (!ids.has(pid) && ids.has(parent)) {
        ids.add(pid)
        changed = true
      }
    }
  }
  let cpuTicks = 0
  let ioBytes = 0
  let ioKnown = false
  for (const pid of ids) {
    cpuTicks += ticks.get(pid) ?? 0
    if (io.has(pid)) {
      ioBytes += io.get(pid) ?? 0
      ioKnown = true
    }
  }
  return { cpuSeconds: cpuTicks / 100, ioBytes: ioKnown ? ioBytes : null }
}

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return '不可读'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`
}

/** 杀整棵进程树：shell:true 时杀掉 cmd.exe 不会带走 pnpm / electron-builder。 */
function killTree(child) {
  if (!child.pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // 已经退出。
    }
  }
}

/**
 * 跑一个可能很慢的外部命令，并在它「安静地挂住」时主动收场。
 * @returns {Promise<{status: number, aborted: boolean, durationMs: number, stallReason?: string}>}
 */
export async function runWatched(options) {
  const {
    label,
    command,
    args = [],
    cwd,
    env = process.env,
    shell = process.platform === 'win32',
    watchPaths = [],
    heartbeatMs = WATCH_DEFAULTS.heartbeatMs,
    silentWarnMs = WATCH_DEFAULTS.silentWarnMs,
    computeWarnMs = WATCH_DEFAULTS.computeWarnMs,
    stallAbortMs = WATCH_DEFAULTS.stallAbortMs,
    cpuSampleMs = WATCH_DEFAULTS.cpuSampleMs,
    hints = [],
    log = console.log,
  } = options

  const startedAt = Date.now()
  const child = spawn(command, args, {
    cwd,
    env,
    shell,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const paths = watchPaths.filter(Boolean)
  let lastOutputAt = Date.now()
  let lastBytes = paths.length > 0 ? paths.reduce((sum, path) => sum + (scanBytes(path) ?? 0), 0) : null
  let lastActivity = null
  let lastActivityAt = 0
  let lastSilentWarnAt = 0
  let lastComputeWarnAt = 0
  let activeAt = Date.now()
  let closed = false
  let aborted = false
  let stallReason = ''

  const relay = (chunk) => {
    lastOutputAt = Date.now()
    activeAt = lastOutputAt
    process.stdout.write(chunk)
  }
  child.stdout?.on('data', relay)
  child.stderr?.on('data', relay)

  const describe = (bytesBefore, bytesNow) => {
    const parts = []
    if (bytesNow !== null) {
      const delta = bytesBefore === null ? 0 : bytesNow - bytesBefore
      parts.push(`目录 ${formatBytes(bytesNow)}${delta > 0 ? `（+${formatBytes(delta)}）` : ''}`)
    }
    if (lastActivity) {
      parts.push(`CPU ${lastActivity.cpuSeconds.toFixed(1)}s`)
      if (lastActivity.ioBytes !== null) parts.push(`IO ${formatBytes(lastActivity.ioBytes)}`)
    }
    return parts.length > 0 ? parts.join('，') : '暂无可观测的进度指标'
  }

  const tick = () => {
    if (closed || aborted || child.exitCode !== null) return
    const now = Date.now()

    // 证据 A：监视目录浅层字节（受预算约束，拿不到就 null）。
    const bytesBefore = lastBytes
    let bytesNow = null
    if (paths.length > 0) {
      let sum = null
      for (const path of paths) {
        const value = scanBytes(path)
        if (value === null) continue
        sum = (sum ?? 0) + value
      }
      bytesNow = sum
      if (bytesNow !== null) {
        if (bytesBefore !== null && bytesNow !== bytesBefore) activeAt = now
        lastBytes = bytesNow
      }
    }

    // 证据 B：子进程树 CPU 与 IO。代价固定，所以按 cpuSampleMs 限频，
    // 且只在「已经安静下来」时才采，正常吐输出的任务根本不需要它。
    const quiet = now - lastOutputAt >= heartbeatMs
    if (quiet && now - lastActivityAt >= cpuSampleMs) {
      const previous = lastActivity
      const activity = treeActivity(child.pid)
      lastActivityAt = now
      if (activity) {
        // 进程树刚退出时查询会返回 0，不要用 0 覆盖真实读数。
        if (!previous || activity.cpuSeconds >= previous.cpuSeconds) {
          if (previous) {
            const cpuGrew = activity.cpuSeconds > previous.cpuSeconds + 0.05
            const ioGrew =
              activity.ioBytes !== null && previous.ioBytes !== null && activity.ioBytes > previous.ioBytes + 4096
            if (cpuGrew || ioGrew) activeAt = now
          }
          lastActivity = activity
        }
      }
    }

    const silentMs = now - lastOutputAt
    const stalledMs = now - activeAt
    const firstWarn = lastSilentWarnAt === 0

    if (silentMs >= silentWarnMs && now - lastSilentWarnAt >= silentWarnMs) {
      lastSilentWarnAt = now
      log(`  …${label} 已 ${formatDuration(silentMs)} 没有输出；${describe(bytesBefore, bytesNow)}`)
      if (firstWarn) {
        log(
          `    判定：输出 / 进程 IO / 进程 CPU / 目录字节任一在动就继续等，全停 ${formatDuration(stallAbortMs)} 才中止。`,
        )
      }
    } else if (lastActivity && now - lastComputeWarnAt >= computeWarnMs && stalledMs < silentWarnMs) {
      lastComputeWarnAt = now
      log(`  …${label} 无输出但仍在动（${describe(bytesBefore, bytesNow)}），继续等。`)
    }

    if (stalledMs >= stallAbortMs) {
      aborted = true
      stallReason = `连续 ${formatDuration(stalledMs)} 没有新输出、进程 CPU/IO 零增长、目录字节零增长`
      log(`\n✗ 判定「${label}」已挂住：${stallReason}。`)
      for (const path of paths) log(`    ${path} → ${formatBytes(scanBytes(path))}`)
      const recent = recentFiles(paths)
      if (paths.length > 0) {
        if (recent.length > 0) {
          log('    最近 5 分钟内仍有写入的文件：')
          for (const item of recent) {
            const at = new Date(item.at).toLocaleTimeString('zh-CN', { hour12: false })
            log(`      ${item.path}  ${formatBytes(item.size)}  ${at}`)
          }
        } else {
          log('    最近 5 分钟内没有任何文件被写入。')
        }
      }
      if (lastActivity) {
        log(
          `    子进程树停在 CPU ${lastActivity.cpuSeconds.toFixed(1)}s` +
            (lastActivity.ioBytes !== null ? `、IO ${formatBytes(lastActivity.ioBytes)}。` : '。'),
        )
      }
      for (const hint of hints) log(`  · ${hint}`)
      log('  已终止该进程树；修掉上面这条线索后重跑，不要原样再等一遍。\n')
      killTree(child)
    }
  }

  // 采样间隔不能大于停滞阈值，否则「4 秒没动」要等到下一拍才被发现。
  const tickMs = Math.min(heartbeatMs, Math.max(250, Math.floor(stallAbortMs / 4)))
  const sampler = setInterval(tick, tickMs)
  const onInterrupt = () => {
    killTree(child)
    process.exit(130)
  }
  process.once('SIGINT', onInterrupt)

  const cleanup = () => {
    closed = true
    clearInterval(sampler)
    process.removeListener('SIGINT', onInterrupt)
  }

  const status = await new Promise((resolveStatus, rejectStatus) => {
    child.on('error', rejectStatus)
    child.on('close', (code) => resolveStatus(code ?? 1))
  }).finally(cleanup)

  const durationMs = Date.now() - startedAt
  if (aborted) {
    log(`  本次从启动到中止：${formatDuration(durationMs)}。`)
    return { status: 3, aborted: true, durationMs, stallReason }
  }
  return { status, aborted: false, durationMs }
}

export default { runWatched, scanBytes, recentFiles, treeActivity, formatBytes, WATCH_DEFAULTS }
