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
 *   exe          Pilot.exe                      PilotDev.exe
 *   Windows 安装 %LOCALAPPDATA%\Programs\Pilot  …\Programs\Pilot Dev
 *   userData     Pilot                          Pilot Dev
 *   产物目录     pilot/release                  pilot/release-dev
 *   在线更新     参与                            关闭（面板显示「开发版」）
 *
 * 产物**不进**发布链路：`pilot/release-dev/` 被 gitignore，发布脚本只认
 * `pilot/release`，`upload-release-assets.mjs` 与 `write-desktop-manifest.mjs`
 * 还会显式拒绝带 `-dev` 的版本号。
 *
 * 用法（在 pilot/pilot 下，或从仓库根用 --cwd 无关的绝对调用）：
 *   node scripts/package-dev.mjs              当前平台，出安装包
 *   node scripts/package-dev.mjs --dir        只出免安装目录（最快，够用来自测）
 *   node scripts/package-dev.mjs --win        指定平台（mac / linux 同理）
 *   node scripts/package-dev.mjs --skip-build 复用现有 out/，只重新打包
 *
 * 退出码：0 = 产物就位；1 = 构建失败；2 = 用法错误。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(clientDir, 'package.json'), 'utf8'))

const DEV_OUTPUT = '../release-dev'
const DEV_APP_ID = 'com.pilot.agent.dev'
const DEV_PRODUCT_NAME = 'Pilot Dev'
const DEV_EXECUTABLE = 'PilotDev'

/** `1.5.2` → `1.5.2-dev`；已带后缀不叠加，`1.5.2-beta.3` → `1.5.2-dev`。 */
function devVersionOf(version) {
  const base = String(version).trim()
  if (/(^|[-.])dev(\.[0-9]+)?$/i.test(base)) return base
  return `${base.split('-')[0]}-dev`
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
const known = new Set(['--dir', '--win', '--mac', '--linux', '--skip-build', '--help', '-h'])
for (const flag of flags) {
  if (!known.has(flag)) {
    console.error(`未知参数 ${flag}\n`)
    printUsage()
    process.exit(2)
  }
}
if (flags.has('--help') || flags.has('-h')) {
  printUsage()
  process.exit(0)
}

function printUsage() {
  console.log(`用法: node scripts/package-dev.mjs [--dir] [--win|--mac|--linux] [--skip-build]

  --dir         只出未打包的目录（pilot/release-dev/win-unpacked 等），自测最快
  --win/mac/linux  指定平台；都不给时按当前平台
  --skip-build  跳过 typecheck 与 electron-vite 构建，直接复用 out/`)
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

const version = devVersionOf(pkg.version)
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

console.log(`\n✓ 开发版 ${version} 已产出到 pilot/${outputDisplay}/`)
console.log(`  安装包名与产品化版不同（带 Pilot-Dev 前缀），不会混进 pilot/release。`)
console.log(`  out/ 现在是 dev 通道的产物：下一次打产品包请照常跑 pnpm package:win / package:mac / package:linux，`)
console.log(`  它们会自己重新构建，不需要手工清理。`)
