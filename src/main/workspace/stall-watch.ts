// 命令「安静地挂住」和「闷头在算」从外面看一模一样：两者都没有新输出。
//
// 出 2.2.3 开发版时吃过一次：electron-builder 去取下载项，连接建起来了却零字节，
// 它自己拖到内部 600 秒超时才报错，期间一行输出都没有，于是白等了 14 分钟。
// 打包脚本已经把这件事交给 `pilot/scripts/lib/progress-watch.mjs`，但工具层的
// `run_command` / `run_shell` 还是老样子——只有一根「跑满 timeoutMs 就砍」的秒表，
// 期间什么都不看。结果就是：真挂住的命令白等满 2 分钟；明明还在动（编译、压缩、
// 装依赖）只是不打印的命令，也会被同一根秒表砍掉，而且看不出区别。
//
// 这里补的就是那件缺失的事：**在等待期间分辨「有进展」和「没进展」**。
//
// 证据只有两种，任一在动就算在跑：
//   1. 子进程有新输出（stdout/stderr）；
//   2. 子进程树的 CPU 时间或 IO 字节在涨（tsc、7z、npm install 都靠这条）。
// 两者同时停住超过阈值才判定挂住，交给调用方去杀进程树；那时诊断里能写清
// 「X 秒没有输出，CPU/IO 也没动」，而不是只留一句「超时了」。
//
// 三条硬约束（都是刻意的保守设计）：
//   · **快命令零开销**：运行不满 `minRuntimeMs` 一律不采样，不去起 PowerShell。
//   · **拿不到证据就不中止**：采样失败（没有 PowerShell、机器太忙、权限不足）时
//     只降级为「无法判定」，绝不因此杀掉一个可能在正常工作的命令。
//   · **不阻塞事件循环**：采样走异步 `execFile`。主进程里任何同步调用都会让界面
//     卡住一下，而看门狗自己卡住比它要防的问题更糟。
import { execFile } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'

/** 一次进程树采样：CPU 累计秒数，IO 累计字节（读不到时为 null）。 */
export interface TreeActivity {
  cpuSeconds: number
  ioBytes: number | null
}

export type ActivitySample = (rootPid: number) => Promise<TreeActivity | null>

export interface StallInfo {
  /** 命令已经运行了多久。 */
  runtimeMs: number
  /** 最后一次看到进展（输出或 CPU/IO 增长）到现在。 */
  quietMs: number
  cpuSeconds: number | null
  ioBytes: number | null
}

export interface StallWatchOptions {
  /** 被观察的命令树根进程。拿不到 pid 时看门狗自动降级为「只诊断、不中止」。 */
  rootPid: number | undefined
  /** 只在文案里出现：这是哪条命令。 */
  label: string
  timeoutMs: number
  /** 判定挂住时回调一次（调用方在这里杀进程树）。 */
  onStall?: (info: StallInfo) => void
  /** 采样实现，测试可注入假数据。 */
  sample?: ActivitySample
  /** 命令跑满多久才开始采样；更短的一律当作「快命令」。 */
  minRuntimeMs?: number
  /** 两次采样之间的最小间隔，同时也是「发现挂住」的粒度。 */
  sampleMs?: number
  /** 无进展多久判定挂住。默认按 timeoutMs 推出来，见 `defaultQuietAbortMs`。 */
  quietAbortMs?: number
  now?: () => number
}

export interface StallWatch {
  /**
   * 每收到一段输出调用。只有「有效输出」（不是 spinner 的重绘）才算进展；
   * 重绘只更新诊断用的时间，不推迟判定。
   */
  noteOutput(text?: string): void
  /** 命令结束（无论成败）时调用，停掉采样定时器。 */
  stop(): void
  /** 是否已经判定挂住。 */
  stalled(): boolean
  /** 判定挂住时的现场，没判定时为 null。 */
  stallInfo(): StallInfo | null
  /**
   * 一行诊断，写进超时/失败的报错里。
   * 没有任何采样结果时返回空串（宁可不说，也不编造）。
   */
  diagnosis(): string
}

export const STALL_DEFAULTS = {
  /** 跑不满这么久就不采样：绝大多数命令几秒就结束，不该为它们起一个 PowerShell。 */
  minRuntimeMs: 30_000,
  /** 采样间隔：也是「多久发现一次停滞」的粒度。 */
  sampleMs: 20_000,
  /** 判定阈值的下限与上限。 */
  minQuietAbortMs: 45_000,
  maxQuietAbortMs: 120_000,
  /** 默认阈值占 timeoutMs 的比例。 */
  quietAbortRatio: 0.6,
}

/**
 * 允许用环境变量压小三个时间参数。
 *
 * 存在的理由只有两个：自动化测试要能在几秒内复现「挂住被中止」，以及现场排障时
 * 想临时看一次判定。默认值不变，普通运行完全不受影响；调大也只是更晚才中止，
 * 不会把正常命令杀掉。
 */
function overrides(): { minRuntimeMs: number; sampleMs: number; quietAbortMs: number | null } {
  const read = (name: string): number | null => {
    const raw = Number(process.env[name])
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null
  }
  return {
    minRuntimeMs: read('PILOT_STALL_MIN_RUNTIME_MS') ?? STALL_DEFAULTS.minRuntimeMs,
    sampleMs: read('PILOT_STALL_SAMPLE_MS') ?? STALL_DEFAULTS.sampleMs,
    quietAbortMs: read('PILOT_STALL_QUIET_MS'),
  }
}

/**
 * 默认的「无进展多久算挂住」：短命令按比例的 60% 给（120 秒超时 → 72 秒判定，
 * 还能省下近 50 秒），长命令封顶 2 分钟（600 秒超时 → 2 分钟就给结论，省 8 分钟）。
 */
export function defaultQuietAbortMs(timeoutMs: number): number {
  const scaled = Math.round(timeoutMs * STALL_DEFAULTS.quietAbortRatio)
  return Math.min(
    STALL_DEFAULTS.maxQuietAbortMs,
    Math.max(STALL_DEFAULTS.minQuietAbortMs, scaled),
  )
}

/**
 * CPU 要涨过「采样间隔的多少比例」才算「在算」。
 *
 * 0.05 秒这种绝对阈值是没用的：一个卡在等网络的进程只要有个 20 秒轮询定时器，
 * 就能在 20 秒窗口里涨 0.1 秒 CPU，于是被当成「在跑」一直等到超时。真正在算的
 * 东西（tsc 满核、7z 压缩）在一个采样窗口里会涨掉接近整个窗口的 CPU。取 10%
 * 这条线，既容得下单核 20% 占用的慢计算，又挡得住「活着但什么都没干」。
 */
const CPU_PROGRESS_RATIO = 0.1
/** 再小的涨幅一律当计时抖动，不论窗口多长。 */
const CPU_PROGRESS_FLOOR_SECONDS = 0.01
/** IO 涨过这么多才算「在动」：几 KB 的噪声不算。 */
const IO_PROGRESS_BYTES = 4_096
/**
 * 有效输出至少要有这么多可见字符。
 *
 * spinner 的行内重绘（`\r|`、`\r/`、`\r...`）每几十毫秒就来一次，如果把它当成
 * 进展，一个卡在下载上的命令能靠转圈把自己永远保住。日志行哪怕很短也算数，所以
 * 门槛只要「去空白与控制字符后还有内容」。
 */
const OUTPUT_PROGRESS_CHARS = 4

/** 去掉控制字符与空白后还剩多少可见字符——用来把 spinner 重绘与真正的日志行分开。 */
export function visibleChars(text: string): number {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\s]/g, '').length
}

/**
 * 进程树（含孙进程）的 CPU 与 IO 累计值。
 *
 * pnpm→node→tsc、electron-builder→app-builder→7z 都是多层，只看根进程会漏掉
 * 真正在干活的那一层。拿不到时返回 null，调用方据此降级。
 */
export async function sampleTreeActivity(rootPid: number): Promise<TreeActivity | null> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null
  if (process.platform === 'win32') return sampleWindowsTree(rootPid)
  if (process.platform === 'linux') return sampleLinuxTree(rootPid)
  // macOS 等平台没有零成本的进程树读法，宁可降级成「无法判定」也不去猜。
  return null
}

/**
 * Windows：一次 CIM 查询取回整张进程表，再按父子关系从根进程往下收集。
 * 本机实测一次要 1~2 秒，所以只在「已经安静下来」时按 sampleMs 限频调用。
 * 单次查询失败由调用方重试一次（见 `sampleWindowsTree`）。
 */
function sampleWindowsTree(rootPid: number): Promise<TreeActivity | null> {
  return sampleWindowsTreeOnce(rootPid).then((first) => {
    if (first) return first
    // 机器忙的时候（全量测试 430 个 worker、用户同时在跑重活）PowerShell 启动
    // 常常顶到 15 秒超时，单次失败就降级成「无法判定」，看门狗在这段时间里
    // 形同虚设。重试一次：最坏 30 秒，仍短于最短的中止窗口。根进程真退出了的
    // 话第二次同样拿不到证据，结论不变。
    return sampleWindowsTreeOnce(rootPid)
  })
}

function sampleWindowsTreeOnce(rootPid: number): Promise<TreeActivity | null> {
  const script =
    `$root=${rootPid};` +
    '$all=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,UserModeTime,KernelModeTime,ReadTransferCount,WriteTransferCount;' +
    '$byId=@{};foreach($p in $all){$byId[[int]$p.ProcessId]=$p};' +
    // 根进程已经退出时不返回 0：那是一份看起来「完全静止」的假证据，会让看门狗
    // 把一个已经结束的命令当成挂住。空输出 = 「拿不到证据」，调用方据此降级。
    'if(-not $byId.ContainsKey([int]$root)){Write-Output "";exit};' +
    '$ids=New-Object System.Collections.Generic.List[int];$ids.Add($root);' +
    '$i=0;while($i -lt $ids.Count){$parent=$ids[$i];$i++;' +
    'foreach($p in $all){if([int]$p.ParentProcessId -eq $parent -and -not $ids.Contains([int]$p.ProcessId)){$ids.Add([int]$p.ProcessId)}}};' +
    '$cpu=0.0;$io=0.0;' +
    'foreach($procId in $ids){$p=$byId[$procId];if($p){' +
    '$cpu+=([double]$p.UserModeTime+[double]$p.KernelModeTime)/10000000.0;' +
    '$io+=[double]$p.ReadTransferCount+[double]$p.WriteTransferCount}};' +
    '"{0:0.000}|{1}" -f $cpu,$io'
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: TreeActivity | null): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => {
          if (error) {
            finish(null)
            return
          }
          finish(parseActivity(String(stdout ?? '')))
        },
      )
    } catch {
      finish(null)
    }
  })
}

/** 解析 `cpu|io` 两列；解析不出来时返回 null（当作「这条证据拿不到」）。 */
export function parseActivity(stdout: string): TreeActivity | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  const [cpuText, ioText] = trimmed.split('|')
  const cpuSeconds = Number.parseFloat(cpuText ?? '')
  if (!Number.isFinite(cpuSeconds)) return null
  const ioBytes = Number.parseFloat(ioText ?? '')
  return { cpuSeconds, ioBytes: Number.isFinite(ioBytes) ? ioBytes : null }
}

/** Linux：直接读 /proc，零外部进程，代价可以忽略。 */
function sampleLinuxTree(rootPid: number): Promise<TreeActivity | null> {
  try {
    const parents = new Map<number, number>()
    const ticks = new Map<number, number>()
    const io = new Map<number, number>()
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue
      const pid = Number(name)
      let raw: string
      try {
        raw = readFileSync(`/proc/${name}/stat`, 'utf8')
      } catch {
        continue
      }
      const tail = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
      parents.set(pid, Number(tail[1]))
      ticks.set(pid, Number(tail[11]) + Number(tail[12]))
      try {
        const text = readFileSync(`/proc/${name}/io`, 'utf8')
        const read = /rchar:\s*(\d+)/.exec(text)
        const write = /wchar:\s*(\d+)/.exec(text)
        if (read || write) io.set(pid, Number(read?.[1] ?? 0) + Number(write?.[1] ?? 0))
      } catch {
        // 无权限读 io：只留 CPU 证据。
      }
    }
    const ids = new Set<number>([rootPid])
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
      const known = io.get(pid)
      if (known !== undefined) {
        ioBytes += known
        ioKnown = true
      }
    }
    return Promise.resolve({ cpuSeconds: cpuTicks / 100, ioBytes: ioKnown ? ioBytes : null })
  } catch {
    return Promise.resolve(null)
  }
}

function formatSeconds(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return '不可读'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/**
 * 建一个看门狗。调用方要做的只有三件事：每段输出调 `noteOutput()`、
 * 结束时调 `stop()`、并把 `diagnosis()` 里的那行写进失败消息。
 */
export function createStallWatch(options: StallWatchOptions): StallWatch {
  const now = options.now ?? Date.now
  const sample = options.sample ?? sampleTreeActivity
  const env = overrides()
  const startedAt = now()
  const minRuntimeMs = options.minRuntimeMs ?? env.minRuntimeMs
  const sampleMs = Math.max(1, options.sampleMs ?? env.sampleMs)
  const quietAbortMs = Math.max(
    sampleMs,
    options.quietAbortMs ?? env.quietAbortMs ?? defaultQuietAbortMs(options.timeoutMs),
  )
  const rootPid = options.rootPid

  let lastProgressAt = startedAt
  let lastSampleAt = 0
  let lastActivity: TreeActivity | null = null
  /** 最近一次「只有 spinner 重绘、没有实质内容」的输出时间，只用于诊断。 */
  let lastRedrawAt = 0
  /** 至少成功拿到过一次进程证据，才有资格判定「没进展」。 */
  let evidenceSeen = false
  let stalled = false
  let stopped = false
  let sampling = false
  let current: StallInfo | null = null

  const info = (): StallInfo => ({
    runtimeMs: now() - startedAt,
    quietMs: now() - lastProgressAt,
    cpuSeconds: lastActivity?.cpuSeconds ?? null,
    ioBytes: lastActivity?.ioBytes ?? null,
  })

  const tick = async (): Promise<void> => {
    if (stopped || stalled || sampling) return
    const at = now()
    // 快命令零开销：跑不满 minRuntimeMs 一律不采样。
    if (at - startedAt < minRuntimeMs) return
    // 有输出就是最直接的进展，不需要再花 1~2 秒去查进程表。
    if (at - lastProgressAt < sampleMs) return
    if (at - lastSampleAt < sampleMs) return
    if (rootPid === undefined) return
    // 两次采样的实际间隔：CPU 是否「在算」要拿它当分母，不能用固定阈值。
    const windowMs = lastSampleAt ? at - lastSampleAt : sampleMs
    lastSampleAt = at
    sampling = true
    let activity: TreeActivity | null = null
    try {
      activity = await sample(rootPid)
    } catch {
      activity = null
    } finally {
      sampling = false
    }
    if (stopped || stalled) return
    const previous = lastActivity
    if (activity) {
      evidenceSeen = true
      // 累计读数回退 = 进程树某层退出了（npm 的 prepare 脚本跑完、7z 收尾、
      // 中间那层重启）。原先的写法是「回退就整块跳过，保留旧读数」，后果很重：
      // 旧的高位会一直被拿来做减法，之后每次都是负增长，于是一条仍在推进的命令
      // 被当成挂住杀掉。回退本身也说明树在动，所以按“有进展”算并重置基线。
      const wentBackwards =
        previous !== null &&
        (activity.cpuSeconds < previous.cpuSeconds ||
          (activity.ioBytes !== null &&
            previous.ioBytes !== null &&
            activity.ioBytes < previous.ioBytes))
      const cpuNeeded = Math.max(
        CPU_PROGRESS_FLOOR_SECONDS,
        (windowMs / 1000) * CPU_PROGRESS_RATIO,
      )
      const cpuGrew =
        previous !== null &&
        !wentBackwards &&
        activity.cpuSeconds - previous.cpuSeconds >= cpuNeeded
      const ioGrew =
        previous !== null &&
        !wentBackwards &&
        activity.ioBytes !== null &&
        previous.ioBytes !== null &&
        activity.ioBytes > previous.ioBytes + IO_PROGRESS_BYTES
      // 回退时也要重置基线，否则会一直拿旧高位做减法；同时算一次进展。
      if (wentBackwards || cpuGrew || ioGrew) lastProgressAt = now()
      lastActivity = activity
    }
    // 拿不到证据（没有 PowerShell、机器太忙、权限不足）就不中止：只降级为「无法判定」。
    if (!evidenceSeen || !activity) return
    if (now() - lastProgressAt < quietAbortMs) return
    stalled = true
    current = info()
    options.onStall?.(current)
  }

  const intervalMs = Math.max(20, Math.min(sampleMs, Math.round(quietAbortMs / 4)))
  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  // 看门狗不该成为「进程为什么不退出」的原因。
  timer.unref?.()

  return {
    noteOutput(text?: string): void {
      const at = now()
      // 不给文本时无法判断真假，宁可按「有进展」算：绝不因为信息不足就提前杀命令。
      if (text === undefined) {
        lastProgressAt = at
        return
      }
      if (visibleChars(text) >= OUTPUT_PROGRESS_CHARS) lastProgressAt = at
      else lastRedrawAt = at
    },
    stop(): void {
      stopped = true
      clearInterval(timer)
    },
    stalled: () => stalled,
    stallInfo: () => current,
    diagnosis(): string {
      if (!evidenceSeen && !stalled) return ''
      const snapshot = current ?? info()
      const parts: string[] = []
      if (lastRedrawAt > lastProgressAt) {
        parts.push(`最后 ${formatSeconds(snapshot.quietMs)} 只有进度条重绘、没有实质输出`)
      } else {
        parts.push(`最后 ${formatSeconds(snapshot.quietMs)} 没有输出`)
      }
      if (snapshot.cpuSeconds !== null) {
        parts.push(`命令树 CPU 累计 ${snapshot.cpuSeconds.toFixed(1)}s`)
        if (snapshot.ioBytes !== null) parts.push(`IO 累计 ${formatBytes(snapshot.ioBytes)}`)
      }
      if (stalled) {
        parts.push('CPU 与 IO 也零增长，判定已挂住而不是在执行')
      } else if (snapshot.cpuSeconds !== null) {
        parts.push('CPU/IO 仍在增长，说明命令在跑、只是不打印进度')
      }
      return parts.join('；')
    },
  }
}

/** 判定挂住时给模型看的失败原因：说清判据，并给一条可照做的下一步。 */
export function stallFailureMessage(info: StallInfo, timeoutMs: number): string {
  return (
    `Command stalled: no usable output and no CPU/IO growth in its process tree for ${formatSeconds(info.quietMs)}` +
    ` (ran ${formatSeconds(info.runtimeMs)} of the ${timeoutMs}ms limit), so it was stopped early instead of waiting for the timeout.` +
    // 这一句专门提醒读的人：「CPU 在涨」指的是这条命令自己的进程树，与机器上
    // 其他任务无关，所以「我有别的任务在跑」不会把挂住的命令保活。
    ' The measurement covers only this command and its child processes, so other work running on the same machine does not affect it.' +
    ' This usually means it is waiting on a network read, a prompt for input, or a lock it will never get.' +
    ' Re-run with a long-lived process tool if it is a server, or add an explicit deadline/--max-time so it fails by itself.'
  )
}
