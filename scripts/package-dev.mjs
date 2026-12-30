#!/usr/bin/env node
/**
 * 打「开发版」：本机自用、与产品化版共存的一份安装包。
 *
 * 为什么需要它：产品化版（Pilot）要从官网 / GitHub / Gitee 发出去，装在本机反而
 * 不合适——它会参与在线更新，一次点击就被 stable 包顶掉，正在改的代码连同自升级
 * 基线一起换成了线上那份。开发版把身份整个错开一格，于是两个版本可以在同一台机器
 * 上并存、互不覆盖：
 *
 *   项           产品化版（pnpm package:*）      开发版（本脚本）
 *   productName  Pilot                          Pilot Dev
 *   appId        com.pilot.agent                com.pilot.agent.dev
 *   version      1.5.2                          1.10.10-dev.202612031602（独立计数器）
 *   exe          Pilot.exe                      DevPilot.exe
 *   Windows 安装 %LOCALAPPDATA%\Programs\Pilot  …\Programs\DevPilot
 *   userData     Pilot                          Pilot Dev
 *   产物目录     pilot/release                  pilot/release-dev
 *   在线更新     参与                            关闭（面板显示「开发版」）
 *
 * 产物**不进**发布链路：`pilot/release-dev/` 被 gitignore，发布脚本只认
 * `pilot/release`，`upload-release-assets.mjs` 与 `write-desktop-manifest.mjs`
 * 还会显式拒绝带 `-dev` 的版本号。
 *
 * 打完包会把安装包**投放**到本机的开发版更新目录（`%APPDATA%\Pilot Dev\dev-updates`，
 * 见 `src/main/update/local-source.ts`），并写出一份 `latest.json`。开发版应用和连着它
 * 的手机都可以直接「检查更新 → 安装」，全程不请求任何服务器。因为版本号带出包时间戳
 * （`1.10.10-dev.202612031602`），同一天打两次也能分出先后。
 *
 * 版本号自己一账，与产品版解耦：计数器是 `pilot/pilot/dev-version.json` 的 `lastDev`，
 * 每次出包取它末位 +1，出包成功后才写回（打包失败不占号）。要发产品版了，直接拿
 * `lastDev` 去掉 `-dev.<时间戳>` 后缀——详见 `./promote-dev-version.mjs`。
 *
 * 用法（在 pilot/pilot 下，或从仓库根用 --cwd 无关的绝对调用）：
 *   node scripts/package-dev.mjs              当前平台，出安装包并投放
 *   node scripts/package-dev.mjs --dir        只出免安装目录（最快，够用来自测；不投放）
 *   node scripts/package-dev.mjs --keep-days=3  产物保留天数（默认 7，0 = 不清理）
 *   node scripts/package-dev.mjs --win        指定平台（mac / linux 同理）
 *   node scripts/package-dev.mjs --skip-build 复用现有 out/，只重新打包
 *   node scripts/package-dev.mjs --notes="本次改了什么"  写进 latest.json 给面板显示
 *                                              （只认等号形式，空格分隔会被判用法错误并 exit 2）
 *   PILOT_NO_MIRROR=1 node scripts/package-dev.mjs  下载项回官方 GitHub 源（镜像故障时）
 *
 * 出包结束会自动清理 `pilot/release-dev*` 里超过保留期（默认 7 天）的旧产物目录，
 * 本轮产物与正在运行的目录不动；删不动的（被进程占住）只警告不失败。
 *
 * 退出码：0 = 产物就位；1 = 构建失败；2 = 用法错误；3 = 某一步被判定为挂住并主动中止。
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEV_CHANNEL,
  channelSeparationProblems,
  staleInstallDirs,
} from './lib/build-channels.mjs'
import { WATCH_DEFAULTS, runWatched } from './lib/progress-watch.mjs'
import {
  bootstrapDevVersion,
  nextDevVersion,
  parseVersion,
  productVersionFromDev,
} from './lib/open-source-version.mjs'
import { devCounterPath, readDevCounter, writeDevCounter } from './lib/dev-version-counter.mjs'
import { DEFAULT_KEEP_DAYS, selectExpiredOutputs } from './lib/dev-output-retention.mjs'

const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(clientDir, 'package.json'), 'utf8'))

const DEV_OUTPUT = '../release-dev'
const DEV_APP_ID = DEV_CHANNEL.appId
const DEV_PRODUCT_NAME = DEV_CHANNEL.productName
/**
 * 开发版的 exe 名，同时决定 per-user 安装目录（`%LOCALAPPDATA%\Programs\<名字>`）。
 *
 * **不能以产品版的 exe 名（`Pilot`）开头**：产品版安装器用
 * `$_.Path.StartsWith('$INSTDIR', 'CurrentCultureIgnoreCase')` 判断「应用是否在跑」，
 * 而 `$INSTDIR` 是 `…\Programs\Pilot` 且没有尾部分隔符。叫 `PilotDev` 时
 * `…\Programs\PilotDev\PilotDev.exe` 会被判成产品版自己，产品版增量更新重启时
 * 这段 PowerShell 会 `Stop-Process` 把开发版连同它的子进程一并杀掉
 * （2026-11-30 实测：正在 Pilot Dev 里干活的一轮直接消失）。
 *
 * 规则、取值与判定都集中在 `scripts/lib/build-channels.mjs`，这里只取名字；
 * `channelSeparationProblems()` 在出包前把撞车拦下来，测试里也断言同一份规则。
 */
const DEV_EXECUTABLE = DEV_CHANNEL.executableName

/** `1.7.4` → `1.7.4-dev`；已带后缀不叠加，`1.7.4-beta.3` → `1.7.4-dev`。 */
function devVersionOf(version) {
  const base = String(version).trim()
  if (/(^|[-.])dev(\.[0-9]+)?$/i.test(base)) return base
  return `${base.split('-')[0]}-dev`
}

/**
 * 开发版自己的版本计数器（`dev-version.json`，与 package.json 同级）。
 *
 * 旧号是「产品版 minor + 2」派生出来的，产品版一涨 minor，开发版就跳一大格
 * （产品 1.6.9 → 开发 1.8.9 → 产品 1.8.9 → 开发 1.10.9），看上去像越级。
 * 现在改成**独立自增**：每次出包取 `lastDev` 末位 +1，出包成功后才写回；
 * 要发产品版时直接取这个号去掉 `-dev.<时间戳>`（`promote-dev-version.mjs`）。
 */
const DEV_COUNTER_PATH = devCounterPath(clientDir)

/**
 * 读/写都走 `scripts/lib/dev-version-counter.mjs`：校验脚本与测试判的是同一件事，
 * 三处各写一份解析逻辑迟早漂成「出包写 lastDev、校验读 version」。
 */
const readCounter = () => readDevCounter(DEV_COUNTER_PATH)

/** 出包成功后才写回：打包失败不该占掉一个号，否则版本号会凭空前进一格。 */
function commitDevCounter(core) {
  writeDevCounter(DEV_COUNTER_PATH, core)
  console.log(`\n✓ 开发版计数器已推进到 ${core}（下一次出包 ${nextDevVersion(core)}）`)
}

/**
 * 出包时用的版本号：`<主干>-dev.<YYYYMMDDHHmm>`。
 *
 * 为什么必须带时间戳：开发版原来固定是同一个号，同号的包装上去之后
 * `isNewerVersion('x', 'x')` 恒为 false，本地增量更新会永远停在「已是最新」——
 * 等于这条通道还是不能用。带上出包分钟就自然单调递增（semver 预发布段长且
 * 数字更大即更新），主干本身由 `dev-version.json` 的计数器推进，不用手改 package.json。
 */
function stampDevVersion(core) {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `${pad(now.getHours())}${pad(now.getMinutes())}`
  return `${core}-dev.${stamp}`
}

/**
 * 选一个能真正写入的输出目录。
 *
 * electron-builder 打包前会清空 `win-unpacked/`，而只要本机还开着上一次打出的
 * 开发版（或它留下的子进程），`resources/app.asar` 就被 Windows 按住，删除抛
 * EBUSY，整次打包失败。遇到锁不要求用户先去任务管理器里找进程，改用一个空目录
 * 继续：产物是同一份，只是目录名带序号，打包结束会打印实际目录。
 *
 * 已经存在但删不掉的目录直接跳过：`rmSync` 对它们每次都要重试一轮再抛错，而序号
 * 会随出包次数一直涨（本机曾累积到 release-dev-20，20 个上限正好用尽，脚本报
 * 「都无法写入」而其实只是没往下试）。上限放宽到 500：产物目录是 `.gitignore` 的
 * 构建产物、每个约 258 MB，一直没人清理就会占住整段序号名（2026-12-12 实测本机
 * 已积累 release-dev 到 release-dev-100 共 101 个，100 个上限正好用尽，出包直接 exit 1）。
 * 放宽上限只是让打包能继续，释放磁盘要另外清掉过期目录。
 */
const OUTPUT_DIR_LIMIT = 500

function usableOutputDir() {
  const base = resolve(clientDir, DEV_OUTPUT)
  for (let index = 1; index <= OUTPUT_DIR_LIMIT; index += 1) {
    const dir = index === 1 ? base : `${base}-${index}`
    if (!existsSync(dir)) return dir
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
      if (index > 1) {
        console.warn(`\n⚠ ${DEV_OUTPUT} 被占用（上一次的开发版可能还在运行），本轮改用 ${basename(dir)}/`)
      }
      return dir
    } catch {
      // 被正在运行的进程按住：换下一个目录名。
    }
  }
  console.error(
    `\n✗ ${DEV_OUTPUT} 及其后 ${OUTPUT_DIR_LIMIT - 1} 个序号目录都已存在且无法写入；` +
      '请先退出正在运行的 Pilot Dev，并清理过期的 release-dev-* 目录。',
  )
  process.exit(1)
}

const flags = new Set(process.argv.slice(2))
const known = new Set([
  '--dir',
  '--win',
  '--mac',
  '--linux',
  '--skip-build',
  '--help',
  '-h',
])
let notesArg = ''
let versionFlag = ''
let keepDays = DEFAULT_KEEP_DAYS
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--keep-days=')) {
    const raw = arg.slice('--keep-days='.length).trim()
    const parsed = Number(raw)
    if (!raw || !Number.isInteger(parsed) || parsed < 0) {
      console.error('--keep-days 需要非负整数，例如 --keep-days=7（0 表示不清理）\n')
      process.exit(2)
    }
    keepDays = parsed
    continue
  }
  if (arg.startsWith('--notes=')) {
    notesArg = arg.slice('--notes='.length)
    continue
  }
  if (arg === '--notes') {
    console.error('--notes 需要值，写成 --notes="本次改了什么"\n')
    process.exit(2)
  }
  if (arg.startsWith('--version=')) {
    versionFlag = arg.slice('--version='.length).trim()
    if (!versionFlag) {
      console.error('--version= 不能为空\n')
      process.exit(2)
    }
    continue
  }
  if (!known.has(arg)) {
    console.error(`未知参数 ${arg}\n`)
    printUsage()
    process.exit(2)
  }
}
if (flags.has('--help') || flags.has('-h')) {
  printUsage()
  process.exit(0)
}

function printUsage() {
  console.log(`用法: node scripts/package-dev.mjs [--dir] [--win|--mac|--linux] [--skip-build] [--notes=文本] [--version=1.2.3-dev.1]

  --dir         只出未打包的目录（pilot/release-dev/win-unpacked 等），自测最快；不会投放本机更新
  --win/mac/linux  指定平台；都不给时按当前平台
  --skip-build  跳过 typecheck 与 electron-vite 构建，直接复用 out/
  --notes=…     写进 latest.json 的更新说明，开发版面板与手机端都会显示
  --keep-days=N 产物目录（pilot/release-dev*）保留天数，默认 7；0 表示不清理
  --version=…   覆盖版本号（默认取 dev-version.json 的 lastDev 末位 +1，再缀 -dev.年月日时分）`)
}

/**
 * 跑构建类命令（prepare-self-source / pnpm build:all）。
 *
 * 不再用 spawnSync：它会阻塞事件循环，命令静默时连「还在动」都打不出来。交给
 * runWatched 之后，静默但仍在写 out/ 或仍在吃 CPU 的构建会照常等，真停滞才中止。
 */
async function run(label, command, args, options = {}) {
  console.log(`\n▶ ${label}`)
  const result = await runWatched({ label, command, args, cwd: clientDir, ...options })
  report(label, result)
}

/**
 * 直接跑 electron-builder 的 CLI，不经 shell。
 *
 * 必经之处：`-c.productName=Pilot Dev` / `-c.nsis.shortcutName=Pilot Dev`
 * 的值里有空格，一旦过 shell（cmd/powershell）就会被拆成两个参数，yargs 报
 * 「无法识别这些选项：Dev」。所以走 argv 数组，一个参数就是一个数组元素。
 */
/**
 * electron-builder 取下载项（electron / winCodeSign / nsis）默认直连 GitHub Releases。
 * 本机到 github.com 常见的是「连上后零字节」：它会一直拖到内部的 600 秒请求超时
 * 才报错，期间一行输出都没有，看着像在打包（2026-12-09 出 2.2.3 就这样空等 14 分钟）。
 * 所以默认改走 npmmirror 镜像；墙外或镜像故障时用 PILOT_NO_MIRROR=1 回官方源。
 */
const DOWNLOAD_MIRRORS = {
  ELECTRON_MIRROR: 'https://npmmirror.com/mirrors/electron/',
  ELECTRON_BUILDER_BINARIES_MIRROR: 'https://npmmirror.com/mirrors/electron-builder-binaries/',
}
const MIRROR_PROBE_URL = 'https://npmmirror.com/mirrors/electron/'
const MIRROR_PROBE_TIMEOUT_MS = 4000

/** 构建类步骤的停滞阀值：类型检查既没输出也不写文件，判定全靠进程 IO/CPU。 */
const BUILD_STALL_ABORT_MS = WATCH_DEFAULTS.stallAbortMs

async function resolveDownloadEnv() {
  if (process.env.PILOT_NO_MIRROR === '1') {
    return { env: process.env, note: '下载源：官方 GitHub（PILOT_NO_MIRROR=1）' }
  }
  const mirrorOk = await probe(MIRROR_PROBE_URL)
  return mirrorOk
    ? {
        env: { ...process.env, ...DOWNLOAD_MIRRORS },
        note: '下载源：npmmirror 镜像（GitHub 直连在本机常挂死；PILOT_NO_MIRROR=1 可回官方源）',
      }
    : {
        env: process.env,
        note: `${MIRROR_PROBE_TIMEOUT_MS / 1000} 秒内连不上 npmmirror，回官方源——若开始「安静地挂住」，多半就是在等下载`,
      }
}

async function probe(url) {
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(MIRROR_PROBE_TIMEOUT_MS),
    })
    return response.ok || response.status === 403
  } catch {
    return false
  }
}

/**
 * 跑 electron-builder 的 CLI。
 *
 * 必经之处：`-c.productName=Pilot Dev` / `-c.nsis.shortcutName=Pilot Dev`
 * 的值里有空格，一旦过 shell（cmd/powershell）就会被拆成两个参数，yargs 报
 * 「无法识别这些选项：Dev」。所以走 argv 数组，一个参数就是一个数组元素。
 *
 * 下载与打包都由 runWatched 托管：输出、进程 CPU/IO、缓存与产物目录字节任一在动
 * 就继续等，全部停住才中止，这样「卡住」和「正在压缩」当场能分辨。
 */
/**
 * electron-builder 的两处下载缓存：它自己的下载项（winCodeSign / nsis / 7z）和
 * Electron 二进制。两者的字节数就是「下载有没有在动」最直接的证据。
 */
function downloadCacheDirs() {
  const home = homedir()
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    return [
      process.env.ELECTRON_BUILDER_CACHE || join(local, 'electron-builder', 'Cache'),
      join(local, 'electron', 'Cache'),
    ]
  }
  if (process.platform === 'darwin') {
    return [
      process.env.ELECTRON_BUILDER_CACHE || join(home, 'Library', 'Caches', 'electron-builder'),
      join(home, 'Library', 'Caches', 'electron'),
    ]
  }
  const cache = process.env.XDG_CACHE_HOME || join(home, '.cache')
  return [process.env.ELECTRON_BUILDER_CACHE || join(cache, 'electron-builder'), join(cache, 'electron')]
}

async function runElectronBuilder(args, outputDir) {
  const cli = join(clientDir, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js')
  const { env, note } = await resolveDownloadEnv()
  console.log(`\n▶ electron-builder（${args.filter((a) => !a.startsWith('-c.')).join(' ')}）`)
  console.log(`  ${note}`)

  const cacheDirs = downloadCacheDirs()
  const result = await runWatched({
    label: 'electron-builder',
    command: process.execPath,
    args: [cli, ...args],
    cwd: clientDir,
    env,
    shell: false,
    // 下载项读写 Cache、打包写产物目录，两边都在动就是活着。
    watchPaths: [...cacheDirs, outputDir],
    hints: [
      `先看 ${cacheDirs[0]} 是否在增长：下载项卡住时它一动不动，而打包阶段它也不增长（那时增长的是 ${outputDir}）。`,
      '下载项卡住多是 github.com「连上后零字节」：先确认镜像可用，或设 PILOT_NO_MIRROR=1 换回官方源重试一次。',
      '重跑命令：node scripts/package-dev.mjs --skip-build（out/ 已构建好时不必重新 typecheck）。',
    ],
  })
  if (result.aborted) {
    console.error(`  已等待 ${Math.round(result.durationMs / 1000)} 秒后中止，没有产出安装包。`)
  }
  report('electron-builder', result)
}

function report(label, result) {
  if (result.error) {
    console.error(`\n✗ ${label} 无法执行：${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`\n✗ ${label} 失败（退出码 ${result.status ?? 'unknown'}）`)
    process.exit(result.status ?? 1)
  }
}

const platform =
  flags.has('--win') ? 'win' : flags.has('--mac') ? 'mac' : flags.has('--linux') ? 'linux' : null
if ((flags.has('--win') ? 1 : 0) + (flags.has('--mac') ? 1 : 0) + (flags.has('--linux') ? 1 : 0) > 1) {
  console.error('--win / --mac / --linux 只能选一个：一个产物目录里混多平台只会更难找。\n')
  process.exit(2)
}
// electron-builder 只能在对应宿主上出包；提前说清楚，别等到它报一句
// "Build for macOS is supported only on macOS"。
if (platform === 'mac' && process.platform !== 'darwin') {
  console.error('macOS 开发版只能在 macOS 上构建（electron-builder 限制）。')
  process.exit(2)
}
if (platform === 'linux' && process.platform === 'darwin') {
  console.error('macOS 上打 Linux 包需要 Docker，脚本不代劳；请在 Linux 上跑。')
  process.exit(2)
}

/**
 * 换了 exe 名之后，本机可能还留着旧开发版目录（旧安装，或注册表 InstallLocation
 * 指过去的 `…\Programs\PilotDev`）。产品版安装器照样会把那里的进程清掉，所以出包
 * 结束后把它们列出来，让用户先卸载旧的开发版再装新的。
 */
function reportStaleDevDirs() {
  const localAppData = process.env.LOCALAPPDATA
  if (process.platform !== 'win32' || !localAppData) return
  const root = join(localAppData, 'Programs')
  let names
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return
  }
  const stale = staleInstallDirs(names)
  if (stale.length === 0) return
  console.warn('\n⚠ 本机仍有会被产品版更新误杀的旧开发版目录：')
  for (const name of stale) console.warn(`  ${join(root, name)}`)
  console.warn('  先用其中的「Uninstall …」卸掉旧开发版，再安装本次产物；')
  console.warn('  否则产品版一更新，安装器就会把它当自己人停掉。')
}

/**
 * 开发版的本机更新目录，必须与 `src/main/update/local-source.ts` 的默认值一致：
 * Electron 的 `userData` 是 `appData/<productName>`，开发版 productName 是「Pilot Dev」。
 */
function devUpdateDir() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    return join(appData, DEV_PRODUCT_NAME, 'dev-updates')
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', DEV_PRODUCT_NAME, 'dev-updates')
  }
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(configHome, DEV_PRODUCT_NAME, 'dev-updates')
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * 在产物目录里找出应用内更新真正要装的那个文件。
 *
 * Windows 是 NSIS 安装包，macOS 必须是 zip（运行中的 app 无法挂载 dmg 并替换自己），
 * 与 `updater.ts` 的 `usesBundleSwap()` 同一个判据。
 */
function pickInstaller(dir, version) {
  const names = readdirSync(dir).filter((name) => name.startsWith(`Pilot-Dev-${version}`))
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const patterns =
    process.platform === 'win32'
      ? [/\.exe$/i]
      : process.platform === 'darwin'
        ? // 优先本机架构：同目录若同时有 arm64 与 x64 的 zip，投错架构等于装上去打不开。
          [new RegExp(`-mac-${arch}\\.zip$`, 'i'), /-mac-(?:arm64|x64)\.zip$/i]
        : [/\.AppImage$/i]
  for (let index = 0; index < patterns.length; index += 1) {
    const hit = names.find((name) => patterns[index].test(name) && !/\.blockmap$/i.test(name))
    if (!hit) continue
    if (process.platform === 'darwin' && index > 0) {
      console.warn(`\n⚠ 没找到本机架构（${arch}）的 zip，改投放 ${hit}；它与本机架构不同，装上可能打不开。`)
    }
    return join(dir, hit)
  }
  return null
}

/**
 * 把安装包投放到本机更新目录并写一份 `latest.json`。
 *
 * 这一步就是“开发版能不靠服务器更新”的全部依赖：应用只读这个目录，所以出包脚本
 * 不投放等于没发包。旧包按时间保留最近 3 个，既当差量基线，也不让目录无限长。
 */
function publishLocalRelease(outputDir) {
  const installer = pickInstaller(outputDir, version)
  if (!installer) {
    console.warn(`\n⚠ 在 ${relative(clientDir, outputDir)} 里没找到 ${version} 的安装包，跳过本机投放。`)
    return
  }
  const dir = devUpdateDir()
  mkdirSync(dir, { recursive: true })
  const name = basename(installer)
  const target = join(dir, name)
  copyFileSync(installer, target)
  // blockmap 是下次差量下载的基线；没有它也不影响整包更新。
  const blockmap = `${installer}.blockmap`
  if (existsSync(blockmap)) copyFileSync(blockmap, `${target}.blockmap`)

  const info = statSync(target)
  const manifest = {
    version,
    file: name,
    size: info.size,
    sha256: sha256File(target),
    date: new Date().toISOString().slice(0, 10),
    notes: notesArg,
    channel: 'dev',
    platform: `${process.platform} · ${process.arch}`,
  }
  writeFileSync(join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  // 只留最近 3 个安装包（含各自的 blockmap），更早的删掉。
  const packages = readdirSync(dir)
    .filter((item) => /^Pilot-Dev-.+\.(?:exe|zip|AppImage)$/i.test(item))
    .map((item) => ({ item, mtime: statSync(join(dir, item)).mtimeMs }))
    .sort((left, right) => right.mtime - left.mtime)
  for (const stale of packages.slice(3)) {
    rmSync(join(dir, stale.item), { force: true })
    rmSync(join(dir, `${stale.item}.blockmap`), { force: true })
  }

  console.log(`\n✓ 已投放本机更新：${target}`)
  console.log(`  开发版面板与已连接的手机现在可以直接检查更新（不联网）。`)
  console.log(`  清单：${join(dir, 'latest.json')}`)
}

// 出包前的闸门：身份或安装目录一旦和产品版撞车，产品版更新重启就会把开发版
// （连同正在里面干活的 Agent 进程）一起杀掉，而这种事在现场几乎没法复现。
const separationProblems = channelSeparationProblems()
if (separationProblems.length > 0) {
  console.error('\n✗ 开发版与产品版的身份冲突，拒绝出包：')
  for (const problem of separationProblems) console.error(`  - ${problem}`)
  console.error('  改 scripts/lib/build-channels.mjs 的 DEV_CHANNEL：exe 名不能以产品版 exe 名为前缀。\n')
  process.exit(2)
}

/** 比较两个主干号的大小；任一个不是 x.y.z 时返回 0（当作相等，不报警）。 */
function compareCores(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return 0
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch
}

const lastDev = readCounter()
// 第一次跑（计数器还没生成）时从旧公式算出一个不低的起点，之后一律独立自增。
const bootstrap = lastDev || bootstrapDevVersion(pkg.version)
const version = versionFlag ? devVersionOf(versionFlag) : stampDevVersion(nextDevVersion(bootstrap))
// `--version=` 给的是已经算好的主干，不再自增，此时只提醒一件事：低于上一版时
// 本机已装的开发版更新，客户端会判定为「已是最新」而拒不安装。不阻断（有人就是要
// 钉在某个号上复现问题），但必须看到提醒。
const givenCore = versionFlag ? productVersionFromDev(versionFlag) : ''
if (givenCore && lastDev && compareCores(givenCore, lastDev) < 0) {
  console.warn(
    `⚠ --version=${versionFlag} 低于上一版开发版 ${lastDev}，装上去会被判定为更旧而不再提示更新；` +
      ` 想要默认值（${nextDevVersion(bootstrap)}）就不要传 --version。`,
  )
}
const outputDir = usableOutputDir()
const outputLabel = relative(clientDir, outputDir).replace(/\\/g, '/')
const outputDisplay = outputLabel.replace(/^\.\.\//, '')
const target = platform ?? (process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux')

console.log(`开发版：${DEV_PRODUCT_NAME} ${version}（产品化版 ${pkg.version} 不受影响）`)
console.log(`产物目录：pilot/${outputDisplay}   平台：${target}${flags.has('--dir') ? '   形态：目录' : ''}`)

if (!flags.has('--skip-build')) {
  await run('准备自升级源码副本', 'node', ['scripts/prepare-self-source.mjs'], {
    watchPaths: [join(clientDir, 'build')],
  })
  await run(
    '构建（typecheck + electron-vite + server + web）',
    process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    ['build:all'],
    {
      // out/ 是构建产物目录：typecheck 阶段它不增长，靠 CPU 判定；到了 electron-vite
      // 阶段字节开始涨，两种证据都算「在动」。
      watchPaths: [join(clientDir, 'out')],
      stallAbortMs: BUILD_STALL_ABORT_MS,
      hints: [
        '构建卡住时先单跑 pnpm typecheck 定位是哪一步；它没有任何输出，只能靠 CPU 判定。',
        '重跑命令：node scripts/package-dev.mjs（不带 --skip-build）。',
      ],
    },
  )
} else {
  console.log('\n⏭ 跳过构建，复用现有 out/')
}

// 内置插件副本每次都重写（开发版全量，含内网穿透与远程桌面）：上一轮若打的是产品包，
// build/builtin-plugins 里会是剔除过 dev-only 的那份，不能直接拿来装进开发包。
await run('准备内置插件副本', 'node', ['scripts/prepare-builtin-plugins.mjs'], {
  watchPaths: [join(clientDir, 'build')],
})

// 身份全用 -c 覆盖，不改 electron-builder.yml：同一份配置既能出产品包也能出 dev 包，
// 也就不存在「改完忘改回来，产品包带上 dev 身份」的路径。
const config = [
  `appId=${DEV_APP_ID}`,
  `productName=${DEV_PRODUCT_NAME}`,
  `directories.output=${outputLabel}`,
  `extraMetadata.version=${version}`,
  // 文件名也带 Dev：即使有人误把 release-dev 里的东西拖进上传脚本，名字本身就是证据。
  `win.executableName=${DEV_EXECUTABLE}`,
  // 图标：字形与产品版一致，右下角状态点换成白色。exe、快捷方式、任务栏固定项
  // 和安装器都用这一份，才能在两个版本并存时一眼分开。
  'win.icon=build/icon-dev.ico',
  'nsis.installerIcon=build/icon-dev.ico',
  'nsis.uninstallerIcon=build/icon-dev.ico',
  'mac.icon=build/icon-dev.png',
  'linux.icon=build/icon-dev.png',
  `win.artifactName=Pilot-Dev-\${version}-\${arch}-setup.\${ext}`,
  `nsis.shortcutName=${DEV_PRODUCT_NAME}`,
  `mac.artifactName=Pilot-Dev-\${version}-mac-\${arch}.\${ext}`,
  `linux.executableName=${DEV_EXECUTABLE.toLowerCase()}`,
  `linux.artifactName=Pilot-Dev-\${version}-linux-\${arch}.\${ext}`,
]

const builderArgs = []
const platformFlag = `--${target}`
builderArgs.push(flags.has('--dir') ? '--dir' : platformFlag)
if (target === 'mac') {
  // 与 `package:mac` 相同：Electron 44 在 macOS 12 上 dyld 崩，dev 版也照这个版本走，
  // 否则同一个 App 在两台机器上表现不一致，自测结论会被误当成产品缺陷。
  builderArgs.push('-c.electronVersion=43.8.7')
}
for (const entry of config) builderArgs.push('-c.' + entry)

await runElectronBuilder(builderArgs, outputDir)

reportStaleDevDirs()

if (flags.has('--dir')) {
  console.log('\n⏭ --dir 只产目录形态，没有安装器可应用，跳过本机投放。')
} else {
  // 出包即投放：本地开发版默认落到本机更新目录，已安装的 Pilot Dev 检查更新就能拿到。
  publishLocalRelease(outputDir)
}

/**
 * 清理超过保留期的开发版产物目录（`pilot/release-dev*`）。
 *
 * 目录名里的序号只会涨（被占用时换下一个），所以不清就一直堆（2026-12-23 实测
 * 161 个目录，约 40 GB）。规则在 `./lib/dev-output-retention.mjs`：按目录修改时间
 * 保留最近 keepDays 天，本轮产物与正在运行的目录不动；删不掉的（Windows 下被进程
 * 占住会 EBUSY）只警告，不让已经成功的出包变失败。
 */
function pruneExpiredOutputs(currentDir) {
  if (keepDays === 0) {
    console.log('\n🧹 产物保留天数设为 0，跳过清理。')
    return
  }
  const root = resolve(clientDir, '..')
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ name: entry.name, mtimeMs: statSync(join(root, entry.name)).mtimeMs }))
  } catch (error) {
    console.warn(`\n⚠ 列不出产物目录 ${root}，跳过清理：${error.message}`)
    return
  }
  const expired = selectExpiredOutputs(entries, { keepDays, keep: [basename(currentDir)] })
  if (expired.length === 0) {
    console.log(`\n🧹 产物目录都在 ${keepDays} 天内，不用清理。`)
    return
  }
  console.log(`\n🧹 清理 ${keepDays} 天前的开发版产物（${expired.length} 个目录）…`)
  let removed = 0
  let freedBytes = 0
  const skipped = []
  /**
   * 逐文件删。旧产物里通常只剩一两个被正在运行的 Pilot 扫着、按住了句柄的
   * `app.asar`（Windows 报 EBUSY），整个目录 rmSync 会失败，但其余文件能删。
   * 先把能删的删掉回收空间，空壳留给下次出包再收。
   */
  const purge = (dir) => {
    let items
    try {
      items = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      const target = join(dir, item.name)
      if (item.isDirectory()) {
        purge(target)
        continue
      }
      try {
        const size = statSync(target).size
        unlinkSync(target)
        freedBytes += size
      } catch {
        /* 被占住，留着下次再删 */
      }
    }
  }
  for (const name of expired) {
    const dir = join(root, name)
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
      removed += 1
      continue
    } catch {
      purge(dir)
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
      removed += 1
    } catch {
      skipped.push(name)
    }
  }
  const freedText = freedBytes > 0 ? `，回收 ${(freedBytes / 1024 ** 3).toFixed(2)} GB` : ''
  console.log(`  已删除 ${removed} 个旧产物目录${freedText}，保留最近 ${keepDays} 天与本次产物。`)
  if (skipped.length > 0) {
    console.warn(`  ⚠ ${skipped.length} 个目录还有文件被占住，已删掉能删的部分、留空壳下次再收：${skipped.join(', ')}`)
  }
}

console.log(`\n✓ 开发版 ${version} 已产出到 pilot/${outputDisplay}/`)
// 号只在真正有安装包可装时推进：--dir 只产目录、不投放，不占号。
if (!flags.has('--dir')) commitDevCounter(productVersionFromDev(version) || version)
console.log(`  安装包名与产品化版不同（带 Pilot-Dev 前缀），不会混进 pilot/release。`)
console.log(`  版本号带出包时间戳，所以同一天连打两次也能被判定为更新。`)
console.log(`  out/ 现在是 dev 通道的产物：下一次打产品包请照常跑 pnpm package:win / package:mac / package:linux，`)
console.log(`  它们会自己重新构建，不需要手工清理。`)

pruneExpiredOutputs(outputDir)
