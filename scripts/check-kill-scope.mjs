/**
 * 预演一次 Windows 更新安装器会停掉哪些进程。
 *
 * 背景：产品版与开发版共用 electron-builder 的 NSIS 模板，安装器按
 * `$_.Path.StartsWith('$INSTDIR')` 这个**纯字符串前缀**清理「应用是否在跑」，
 * 而 `$INSTDIR` 是 `%LOCALAPPDATA%\Programs\<exe 名>`、不带尾部分隔符。开发版
 * 曾叫 `PilotDev`，就装在 `…\Programs\PilotDev`，于是产品版增量更新把正在跑的
 * Pilot Dev 连同它那一轮一起 Stop-Process（详见 scripts/lib/build-channels.mjs
 * 头注释与 src/main/update/kill-scope.ts）。
 *
 * 用法（仓库里 pilot/pilot 目录下）：
 *   node scripts/check-kill-scope.mjs                 # 静态+实机：两个通道各会杀谁
 *   node scripts/check-kill-scope.mjs --channel product
 *   node scripts/check-kill-scope.mjs --pid 12345     # 「这一跑会不会杀掉我」
 *   node scripts/check-kill-scope.mjs --expect-clean  # 有跨通道命中就 exit 2
 *
 * 退出码：0 = 干净；2 = 会伤到别的安装目录（或 --pid 指的那个进程）；1 = 用法或
 * 环境问题（非 Windows、枚举失败）。只读：不结束任何进程、不改任何文件。
 */
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEV_CHANNEL,
  PRODUCT_CHANNEL,
  defaultInstallDir,
  staleInstallDirs,
  startsWithIgnoringCase,
  withinInstallDir,
} from './lib/build-channels.mjs'

const CHANNELS = { product: PRODUCT_CHANNEL, dev: DEV_CHANNEL }

function parseArgs(argv) {
  const options = { channel: 'all', pid: undefined, expectClean: false, live: true }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--channel') {
      options.channel = argv[++i] ?? ''
    } else if (arg === '--pid') {
      options.pid = Number(argv[++i])
    } else if (arg === '--expect-clean') {
      options.expectClean = true
    } else if (arg === '--no-live') {
      options.live = false
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return options
}

/** 枚举当前进程表。只读，PowerShell 不可用时返回 null 让调用方降级。 */
function listProcesses() {
  if (process.platform !== 'win32') return null
  try {
    const output = execFileSync(
      join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress',
      ],
      { encoding: 'utf8', timeout: 20000, windowsHide: true },
    ).trim()
    if (!output) return []
    const parsed = JSON.parse(output)
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    return rows
      .map((row) => ({ pid: Number(row.ProcessId), path: row.ExecutablePath ?? undefined }))
      .filter((row) => Number.isFinite(row.pid))
  } catch {
    return null
  }
}

/** `%LOCALAPPDATA%\Programs` 下真实存在的目录名，用来发现「字符串前缀命中」的老残留。 */
function installedProgramDirs(localAppData) {
  try {
    return readdirSync(join(localAppData, 'Programs'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

/** 一份安装器按 NSIS 判据会停掉哪些进程，并按「自己的目录 / 别的安装」分栏。 */
function plan(installDir, processes, selfPid) {
  const hits = []
  const foreign = []
  for (const entry of processes) {
    if (!entry.path) continue
    if (!startsWithIgnoringCase(installDir, entry.path)) continue
    hits.push(entry)
    if (!withinInstallDir(installDir, entry.path)) foreign.push(entry)
  }
  return {
    installDir,
    hits,
    foreign,
    includesSelf: selfPid !== undefined && hits.some((entry) => entry.pid === selfPid),
  }
}

function report(channel, planResult, selfPid) {
  const label = channel === 'product' ? '产品版' : '开发版'
  console.log(`\n【${label}】安装器清理范围 ${planResult.installDir}`)
  if (!planResult.hits.length) {
    console.log('  不会停掉任何进程。')
    return
  }
  for (const entry of planResult.hits) {
    const side = withinInstallDir(planResult.installDir, entry.path ?? '') ? '自己' : '别的安装'
    const self = entry.pid === selfPid ? ' ← --pid 指定的进程' : ''
    console.log(`  pid ${entry.pid}  [${side}]  ${entry.path}${self}`)
  }
  if (planResult.foreign.length) {
    console.log(`  ⚠ ${planResult.foreign.length} 个进程属于别的安装目录，更新时会被一并 Stop-Process。`)
  }
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`参数错误：${error.message}`)
    return 1
  }
  if (options.help) {
    console.log(
      [
        'node scripts/check-kill-scope.mjs [--channel product|dev] [--pid N] [--expect-clean] [--no-live]',
        '',
        '预演一次更新安装器会停掉哪些进程（只读）。退出码 0 干净 / 2 会伤到别的安装 / 1 环境或用法错误。',
      ].join('\n'),
    )
    return 0
  }

  const channels = options.channel === 'all' ? ['product', 'dev'] : [options.channel]
  for (const key of channels) {
    if (!CHANNELS[key]) {
      console.error(`未知通道：${key}（可选 product / dev / all）`)
      return 1
    }
  }

  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) {
    console.error('读不到 LOCALAPPDATA，这个检查只用于 Windows 上的 per-user 安装。')
    return 1
  }

  const installDirs = Object.fromEntries(
    channels.map((key) => [key, defaultInstallDir(CHANNELS[key].executableName, localAppData)]),
  )
  const programs = installedProgramDirs(localAppData)
  // 复用出包脚本用的同一个判定，别在第三个地方再写一遍前缀比较。
  const stale = staleInstallDirs(programs)

  console.log(`LOCALAPPDATA\\Programs 下已安装：${programs.join('、') || '（空）'}`)
  if (stale.length) {
    console.log(
      `⚠ 这些目录名以产品版安装目录为字符串前缀，产品版更新仍会停掉其中的进程：${stale.join('、')}\n` +
        '   处理：先卸载那里的旧开发版，再装名字为 DevPilot 的新包。',
    )
  }

  if (!options.live) {
    for (const key of channels) {
      const other = Object.entries(installDirs).find(([name]) => name !== key)?.[1]
      const conflict = other ? startsWithIgnoringCase(installDirs[key], other) || startsWithIgnoringCase(other, installDirs[key]) : false
      console.log(`\n【${key}】${installDirs[key]}  与另一通道${conflict ? '冲突（字符串前缀命中）' : '互不为前缀'}`)
    }
    return 0
  }

  const processes = listProcesses()
  if (!processes) {
    console.error('枚举进程失败（PowerShell 不可用或被策略拦住），改跑 --no-live 只看静态结论。')
    return 1
  }
  console.log(`当前进程表：${processes.length} 条（可读到路径的 ${processes.filter((p) => p.path).length} 条）`)

  let risky = false
  for (const key of channels) {
    const result = plan(installDirs[key], processes, options.pid)
    report(key, result, options.pid)
    if (result.foreign.length) risky = true
    if (result.includesSelf) risky = true
  }

  if (options.expectClean && risky) {
    console.error('\n[FAIL] --expect-clean：存在跨安装目录命中或命中了指定进程，先别装这次更新。')
    return 2
  }
  console.log(risky ? '\n[WARN] 存在跨安装目录命中（exit 2 只在 --expect-clean 时给出）。' : '\n[OK] 两个通道互不牵连。')
  return 0
}

process.exitCode = main()
