/**
 * macOS 守护（LaunchAgent）：让被控端（Pilot / Pilot Dev）被关掉或崩溃后
 * 自动重新拉起，登录时也自动打开，不需要人工去点。
 *
 * 规则：
 * - 只有「已打包」且 macOS 才安装：开发态 electron-vite 不该拥有 LaunchAgent。
 * - Label 按构建通道区分（com.pilot.agent.guardian / com.pilot.agent.dev.guardian），
 *   产品版与开发版同机安装互不覆盖。
 * - 用户从托盘/菜单主动退出时，`before-quit` 会调 `removeMacGuardian()` 卸载
 *   LaunchAgent，避免「退不掉」；被 kill -9 / 崩溃时 before-quit 来不及跑，
 *   launchd 才会在 ThrottleInterval 之后把应用重新拉起 —— 这正是守护要的。
 * - 每次启动都重写 plist 并 bootstrap：升级换了 .app 路径（或上次卸载过）也能自动补回。
 * - 卸载（把 .app 拖进废纸篓）时应用进程已经不在，before-quit 不会跑；
 *   所以 plist 不直接调 `open`，而是先跑一个 `/bin/sh -c` 包装脚本：
 *   每次被 launchd 拉起时先看 .app 目录还在不在，不在就删掉自己的 plist 并
 *   `launchctl bootout` 这个 job，守护随应用一起消失。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEV_APP_ID, PRODUCTION_APP_ID, type BuildChannel } from '../shared/build-channel'

export const GUARDIAN_LABEL_SUFFIX = 'guardian'
export const GUARDIAN_THROTTLE_SECONDS = 10
/** 守护多久检查一次主进程事件循环心跳（秒）。 */
export const GUARDIAN_CHECK_SECONDS = 15
/** 心跳超过这么久没刷新就判定主进程卡死（秒）：是正常抖动与真实卡死的分界。 */
export const GUARDIAN_HANG_SECONDS = 90

export function guardianLabelFor(channel: BuildChannel): string {
  return channel === 'dev'
    ? `${DEV_APP_ID}.${GUARDIAN_LABEL_SUFFIX}`
    : `${PRODUCTION_APP_ID}.${GUARDIAN_LABEL_SUFFIX}`
}

export function guardianLogPaths(
  channel: BuildChannel,
  home: string = homedir(),
): { out: string; err: string } {
  const base = channel === 'dev' ? 'pilot-dev-guardian' : 'pilot-guardian'
  return {
    out: join(home, 'Library', 'Logs', `${base}.log`),
    err: join(home, 'Library', 'Logs', `${base}.err.log`),
  }
}

export function guardianPlistPath(label: string, home: string = homedir()): string {
  return join(home, 'Library', 'LaunchAgents', `${label}.plist`)
}

/** 打包后 `app.getAppPath()` 指向 `.../Pilot.app/Contents/Resources/app.asar`，取回 `.app`。 */
export function macAppBundlePath(appPath: string): string {
  const suffix = '/Contents/Resources/app.asar'
  return appPath.endsWith(suffix) ? appPath.slice(0, -suffix.length) : appPath
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export interface GuardianPlistOptions {
  label: string
  appPath: string
  logPath: string
  errPath: string
  /** plist 落盘路径；卸载自清理脚本要靠它删掉自己。不传时按 label + 当前用户家目录推导。 */
  plistPath?: string
  /** launchctl 的 gui 域 uid；不传用当前进程 uid。 */
  uid?: number
  /** 主进程事件循环心跳文件路径；守护据此判断卡死并重启。 */
  heartbeatPath: string
  /** 心跳检查间隔（秒），默认 {@link GUARDIAN_CHECK_SECONDS}。 */
  checkSeconds?: number
  /** 心跳过期多久判定卡死（秒），默认 {@link GUARDIAN_HANG_SECONDS}。 */
  hangSeconds?: number
  /** 卡死现场（sample 文本）落盘目录，默认心跳文件所在目录。 */
  dumpDir?: string
}

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 0
}

/** POSIX 单引号转义：路径里出现单引号时仍拼成合法的一段 shell 字面量。 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 守护的实际执行体：常驻循环里 `open -W -a <app>` 等应用退出，退出后再拉起；
 * 同时盯主进程的事件循环心跳——应用还活着但心跳过期（主线程被同步调用堵死、
 * 事件循环再也转不动）时，先 `sample` 抓一份现场，再 `kill -9` 让循环重新拉起。
 *
 * 为什么需要这一条：`open -W` 只在应用「退出」时返回，进程活着却卡死的场景里
 * launchd 的 KeepAlive 永远不会触发，被控端就一直连不上。
 * 心跳文件不存在时不做任何判断——旧版本不写心跳，不会因此被误杀。
 * 应用被卸载（移进废纸篓）后 .app 目录不存在，删掉 plist 并 bootout 自己。
 */
export function buildGuardianScript(options: {
  label: string
  appPath: string
  plistPath: string
  uid: number
  heartbeatPath: string
  checkSeconds?: number
  hangSeconds?: number
  dumpDir?: string
}): string {
  const app = shellQuote(options.appPath)
  const plist = shellQuote(options.plistPath)
  const target = shellQuote(`gui/${options.uid}/${options.label}`)
  const heartbeat = shellQuote(options.heartbeatPath)
  const dump = shellQuote(options.dumpDir ?? dirname(options.heartbeatPath))
  const check = Math.max(1, Math.round(options.checkSeconds ?? GUARDIAN_CHECK_SECONDS))
  const hang = Math.max(check, Math.round(options.hangSeconds ?? GUARDIAN_HANG_SECONDS))
  return [
    `APP=${app}`,
    `PLIST=${plist}`,
    `TARGET=${target}`,
    `HEARTBEAT=${heartbeat}`,
    `DUMP=${dump}`,
    `CHECK=${check}`,
    `HANG=${hang}`,
    `while :; do`,
    `  if [ ! -d "$APP" ]; then`,
    `    /bin/rm -f "$PLIST"`,
    `    /bin/launchctl bootout "$TARGET" >/dev/null 2>&1`,
    `    /bin/sleep 2`,
    `    exit 0`,
    `  fi`,
    `  /usr/bin/open -W -a "$APP" &`,
    `  WAITER=$!`,
    `  while /bin/kill -0 "$WAITER" 2>/dev/null; do`,
    `    /bin/sleep "$CHECK"`,
    `    /bin/kill -0 "$WAITER" 2>/dev/null || break`,
    `    [ -f "$HEARTBEAT" ] || continue`,
    `    STALE=$(( $(/bin/date +%s) - $(/usr/bin/stat -f %m "$HEARTBEAT" 2>/dev/null || /bin/date +%s) ))`,
    `    [ "$STALE" -ge "$HANG" ] || continue`,
    `    PID=''`,
    `    for CANDIDATE in $(/usr/bin/pgrep -f "$APP/Contents/MacOS/" 2>/dev/null); do`,
    `      case "$(/bin/ps -ww -o command= -p "$CANDIDATE" 2>/dev/null)" in`,
    `        "$APP/Contents/MacOS/"*) PID="$CANDIDATE"; break ;;`,
    `      esac`,
    `    done`,
    `    [ -n "$PID" ] || break`,
    `    echo "guardian: 主进程事件循环 $STALE 秒无心跳（pid $PID），采样后重启"`,
    `    /bin/mkdir -p "$DUMP" 2>/dev/null`,
    `    /usr/bin/sample "$PID" 1 -file "$DUMP/hang-$(/bin/date +%Y%m%d-%H%M%S).txt" >/dev/null 2>&1`,
    `    /bin/kill -9 "$PID" 2>/dev/null`,
    `    break`,
    `  done`,
    `  wait "$WAITER" 2>/dev/null`,
    `  /bin/sleep 2`,
    `done`,
  ].join('\n')
}

/**
 * `open -W -a <app>`：应用未运行就打开它；已经在跑只是带到前台；
 * launchd 靠 `-W` 等应用退出，KeepAlive 才会在它退出后重新拉起。
 * 应用被卸载后由包装脚本删除 plist 并 bootout，卸载随应用一起生效。
 */
export function buildGuardianPlist(options: GuardianPlistOptions): string {
  const e = escapeXmlText
  const plistPath = options.plistPath ?? guardianPlistPath(options.label)
  const uid = options.uid ?? currentUid()
  const script = buildGuardianScript({
    label: options.label,
    appPath: options.appPath,
    plistPath,
    uid,
    heartbeatPath: options.heartbeatPath,
    checkSeconds: options.checkSeconds,
    hangSeconds: options.hangSeconds,
    dumpDir: options.dumpDir,
  })
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${e(options.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${e(script)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>${GUARDIAN_THROTTLE_SECONDS}</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${e(options.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${e(options.errPath)}</string>
</dict>
</plist>
`
}

function launchctl(args: string[], ignoreError: boolean): void {
  try {
    execFileSync('launchctl', args, { stdio: ignoreError ? 'ignore' : 'pipe' })
  } catch (error) {
    if (!ignoreError) throw error
  }
}

function guiDomain(): string {
  return `gui/${currentUid()}`
}

export interface EnsureMacGuardianOptions {
  channel: BuildChannel
  /** 应用启动时 `app.getAppPath()` 的值（打包后以 app.asar 结尾）。 */
  appPath: string
  /** 主进程事件循环心跳文件（调用方用 `app.getPath('userData')/logs` 拼出来）。 */
  heartbeatPath: string
  platform?: NodeJS.Platform
  isPackaged?: boolean
  home?: string
  /** 测试注入用；默认取当前进程 uid。 */
  uid?: number
}

/**
 * 幂等安装/刷新 LaunchAgent。返回是否做了安装（非 macOS / 未打包 / 出错都是 false）。
 * 任何失败都不应阻断应用启动，调用方只记日志。
 */
export function ensureMacGuardian(options: EnsureMacGuardianOptions): boolean {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') return false
  if (options.isPackaged === false) return false
  const home = options.home ?? homedir()
  const label = guardianLabelFor(options.channel)
  const plistPath = guardianPlistPath(label, home)
  const logs = guardianLogPaths(options.channel, home)
  const appPath = macAppBundlePath(options.appPath)
  try {
    mkdirSync(dirname(plistPath), { recursive: true })
    writeFileSync(
      plistPath,
      buildGuardianPlist({
        label,
        appPath,
        logPath: logs.out,
        errPath: logs.err,
        plistPath,
        uid: options.uid ?? currentUid(),
        heartbeatPath: options.heartbeatPath,
      }),
      'utf8',
    )
    // 先卸掉旧定义（未加载时会报错，忽略），再以当前 plist 重新注册。
    launchctl(['bootout', `${guiDomain()}/${label}`], true)
    launchctl(['bootstrap', guiDomain(), plistPath], false)
    return true
  } catch {
    return false
  }
}

/** 用户主动退出时卸载守护；同时删除 plist，避免下次登录被 RunAtLoad 拉起。 */
export function removeMacGuardian(
  channel: BuildChannel,
  options: { platform?: NodeJS.Platform; home?: string } = {},
): void {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') return
  const home = options.home ?? homedir()
  const label = guardianLabelFor(channel)
  launchctl(['bootout', `${guiDomain()}/${label}`], true)
  try {
    rmSync(guardianPlistPath(label, home), { force: true })
  } catch {
    // 删不掉也不影响退出本身
  }
}
