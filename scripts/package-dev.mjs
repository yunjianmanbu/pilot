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
 *   version      1.5.2                          1.5.2-dev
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
 * （`1.5.2-dev.202611301230`），同一天打两次也能分出先后。
 *
 * 用法（在 pilot/pilot 下，或从仓库根用 --cwd 无关的绝对调用）：
 *   node scripts/package-dev.mjs              当前平台，出安装包并投放
 *   node scripts/package-dev.mjs --dir        只出免安装目录（最快，够用来自测；不投放）
 *   node scripts/package-dev.mjs --win        指定平台（mac / linux 同理）
 *   node scripts/package-dev.mjs --skip-build 复用现有 out/，只重新打包
 *   node scripts/package-dev.mjs --no-publish 出包但不投放（不想影响已装的开发版）
 *   node scripts/package-dev.mjs --notes "本次改了什么"  写进 latest.json 给面板显示
 *
 * 退出码：0 = 产物就位；1 = 构建失败；2 = 用法错误。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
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
import { deriveDevVersion, parseVersion } from './lib/open-source-version.mjs'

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
 * 开发版的主干版本：产品版 minor + 2（README 里的三条版本线，常量在
 * scripts/lib/open-source-version.mjs）。产品 1.5.4 → 开发版 1.7.4-dev。
 *
 * 为什么领先而不是同号：同号时开发版与产品版在同一台机器上只差一个 `-dev`
 * 后缀，升级比较、用户报障时说的版本号、日志里的版本都得逐字核对后缀才能分清
 * 是哪条线；拉开两个 minor 后看中间那位就知道层级。
 */
function devBaseVersion(version) {
  const core = devVersionOf(version).replace(/-dev(\.[0-9]+)?$/i, '')
  return deriveDevVersion(core)
}

/**
 * 出包时用的版本号：`<主干>-dev.<YYYYMMDDHHmm>`。
 *
 * 为什么必须带时间戳：开发版原来固定是同一个号，同号的包装上去之后
 * `isNewerVersion('x', 'x')` 恒为 false，本地增量更新会永远停在「已是最新」——
 * 等于这条通道还是不能用。带上出包分钟就自然单调递增（semver 预发布段长且
 * 数字更大即更新），不需要手工改 package.json。
 */
function stampDevVersion(version) {
  const core = devBaseVersion(version)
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
 */
function usableOutputDir() {
  const base = resolve(clientDir, DEV_OUTPUT)
  for (let index = 1; index <= 20; index += 1) {
    const dir = index === 1 ? base : `${base}-${index}`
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
  console.error(`\n✗ ${DEV_OUTPUT} 及其后 20 个序号目录都无法写入；请先退出正在运行的 Pilot Dev。`)
  process.exit(1)
}

const flags = new Set(process.argv.slice(2))
const known = new Set([
  '--dir',
  '--win',
  '--mac',
  '--linux',
  '--skip-build',
  '--no-publish',
  '--help',
  '-h',
])
let notesArg = ''
let versionFlag = ''
for (const arg of process.argv.slice(2)) {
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
  console.log(`用法: node scripts/package-dev.mjs [--dir] [--win|--mac|--linux] [--skip-build] [--no-publish] [--notes=文本] [--version=1.2.3-dev.1]

  --dir         只出未打包的目录（pilot/release-dev/win-unpacked 等），自测最快；不会投放本机更新
  --win/mac/linux  指定平台；都不给时按当前平台
  --skip-build  跳过 typecheck 与 electron-vite 构建，直接复用 out/
  --no-publish  出包但不投放本机更新目录（不想让已装的开发版立刻看到新构建时用）
  --notes=…     写进 latest.json 的更新说明，开发版面板与手机端都会显示
  --version=…   覆盖版本号（默认自动加 -dev.年月日时分）`)
}

function run(label, command, args) {
  console.log(`\n▶ ${label}`)
  const result = spawnSync(command, args, {
    cwd: clientDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  report(label, result)
}

/**
 * 直接跑 electron-builder 的 CLI，不经 shell。
 *
 * 必经之处：`-c.productName=Pilot Dev` / `-c.nsis.shortcutName=Pilot Dev`
 * 的值里有空格，一旦过 shell（cmd/powershell）就会被拆成两个参数，yargs 报
 * 「无法识别这些选项：Dev」。所以走 argv 数组，一个参数就是一个数组元素。
 */
function runElectronBuilder(args) {
  const cli = join(clientDir, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js')
  console.log(`\n▶ electron-builder（${args.filter((a) => !a.startsWith('-c.')).join(' ')}）`)
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: clientDir, stdio: 'inherit' })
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
  const patterns =
    process.platform === 'win32'
      ? [/\.exe$/i]
      : process.platform === 'darwin'
        ? [/-mac-(?:arm64|x64)\.zip$/i]
        : [/\.AppImage$/i]
  for (const pattern of patterns) {
    const hit = names.find((name) => pattern.test(name) && !/\.blockmap$/i.test(name))
    if (hit) return join(dir, hit)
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

const version = versionFlag ? devVersionOf(versionFlag) : stampDevVersion(pkg.version)
// `--version=` 给的是已经算好的主干，不再加 lead；但若它低于「产品 minor + 2」，
// 说明发出去的开发版号会落到产品线上，版本号就再也不能一眼读出层级了。不阻断
// （有人就是要把开发版钉在某个具体号上复现问题），但必须看到提醒。
const devBaseline = devBaseVersion(pkg.version)
const givenParts = versionFlag ? parseVersion(versionFlag) : null
const baselineParts = parseVersion(devBaseline)
if (
  givenParts &&
  baselineParts &&
  (givenParts.major < baselineParts.major ||
    (givenParts.major === baselineParts.major && givenParts.minor < baselineParts.minor))
) {
  console.warn(
    `⚠ --version=${versionFlag} 低于规则要求的主干 ${devBaseline}（产品 ${pkg.version} + 2 个 minor）；` +
      ` 想要默认值就不要传 --version。`,
  )
}
const outputDir = usableOutputDir()
const outputLabel = relative(clientDir, outputDir).replace(/\\/g, '/')
const outputDisplay = outputLabel.replace(/^\.\.\//, '')
const target = platform ?? (process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux')

console.log(`开发版：${DEV_PRODUCT_NAME} ${version}（产品化版 ${pkg.version} 不受影响）`)
console.log(`产物目录：pilot/${outputDisplay}   平台：${target}${flags.has('--dir') ? '   形态：目录' : ''}`)

if (!flags.has('--skip-build')) {
  run('准备自升级源码副本', 'node', ['scripts/prepare-self-source.mjs'])
  run(
    '构建（typecheck + electron-vite + server + web）',
    process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    ['build:all'],
  )
} else {
  console.log('\n⏭ 跳过构建，复用现有 out/')
}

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

runElectronBuilder(builderArgs)

reportStaleDevDirs()

if (flags.has('--dir')) {
  console.log('\n⏭ --dir 只产目录形态，没有安装器可应用，跳过本机投放。')
} else if (flags.has('--no-publish')) {
  console.log('\n⏭ --no-publish：安装包已就位，但未投放本机更新目录。')
} else {
  publishLocalRelease(outputDir)
}

console.log(`\n✓ 开发版 ${version} 已产出到 pilot/${outputDisplay}/`)
console.log(`  安装包名与产品化版不同（带 Pilot-Dev 前缀），不会混进 pilot/release。`)
console.log(`  版本号带出包时间戳，所以同一天连打两次也能被判定为更新。`)
console.log(`  out/ 现在是 dev 通道的产物：下一次打产品包请照常跑 pnpm package:win / package:mac / package:linux，`)
console.log(`  它们会自己重新构建，不需要手工清理。`)
