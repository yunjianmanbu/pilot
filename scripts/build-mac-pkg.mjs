#!/usr/bin/env node
/**
 * 把 electron-builder 产出的 macOS `.app` 打成 `.pkg` 安装包，并在**安装那一刻**
 * 就把「登录窗口会话代理」的 LaunchAgent 一起装进 `/Library/LaunchAgents`。
 *
 * 为什么不用 dmg：dmg 只能拖一个 `.app` 进 /Applications，这个过程没有 root，
 * 所以会话代理（见 pilot/pilot/src/main/plugins/mac-session-proxy.ts）只能在运行期
 * 用 osascript 要一次管理员密码再写 LaunchAgent。`.pkg` 的安装器本身就是 root，
 * 负载里的 plist 直接落到 `/Library/LaunchAgents`，用户点一次安装就够了 ——
 * 和 ToDesk 的做法一样（那台 mac 上 /Library/LaunchAgents/com.youqu.todesk.session.plist
 * 就是它 pkg 的负载）。
 *
 * 产物：pilot/release/Pilot-<version>-mac-<arch>.pkg
 *
 * 用法（在任意目录执行；路径由脚本自身位置推导；只能在 macOS 上跑）：
 *   node pilot/scripts/build-mac-pkg.mjs                     # 按 package.json 版本打 arm64 + x64
 *   node pilot/scripts/build-mac-pkg.mjs --arch arm64        # 只打一个架构
 *   node pilot/scripts/build-mac-pkg.mjs --unsigned          # 不签名（本机冒烟用，退出码 0）
 *   node pilot/scripts/build-mac-pkg.mjs --app <Pilot.app> --arch arm64
 *                                                           # 指定 .app（默认从 release 的 mac 解包目录找）
 *   node pilot/scripts/build-mac-pkg.mjs --check             # 只校验已有 pkg（签名/负载/公证）
 *
 * 签名身份：`--identity "Developer ID Installer: …"` > 环境变量 PILOT_MAC_INSTALLER_IDENTITY
 * > 钥匙串里唯一/第一张 `Developer ID Installer`。都找不到时失败（退出码 2），
 * 除非显式给了 `--unsigned`。
 * 公证：环境变量 APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID，或
 * APPLE_KEYCHAIN_PROFILE / PILOT_NOTARY_PROFILE；都没配就跳过并提示。
 *
 * 退出码：0 成功；1 校验/打包失败；2 参数或环境不满足（非 macOS、缺签名身份）。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ---------------------------------------------------------------------------
// 与 src/main/plugins/mac-session-proxy.ts 共用的常量
// 一个字节都不能改：改一处就要同步另一处，tests/mac-pkg.test.ts 会把两份 plist
// 逐字符比对，对不上就红。
// ---------------------------------------------------------------------------
export const AGENT_LABEL = 'com.pilot.agent.sessionproxy'
export const AGENT_PLIST_NAME = `${AGENT_LABEL}.plist`
export const AGENT_PLIST_INSTALL_PATH = `/Library/LaunchAgents/${AGENT_PLIST_NAME}`
export const AGENT_TOKEN_PATH = '/Library/Application Support/Pilot/session-proxy.token'
export const AGENT_LOG_PATH = '/var/log/pilot-session-proxy.log'
export const PROXY_MODE_FLAG = '--session-proxy'
export const PKG_IDENTIFIER = 'com.pilot.agent'
export const DEFAULT_INSTALL_DIR = '/Applications'
export const DEFAULT_BUNDLE_NAME = 'Pilot.app'
export const DEFAULT_EXECUTABLE_NAME = 'Pilot'

function escapeXml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function shellQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`
}

/**
 * 进 pkg 负载那份 LaunchAgent。字段与 proxyPlistXml() 一致（ToDesk 那份能用的
 * 抄来的）：LimitLoadToSessionType 同时列 LoginWindow 与 Aqua，KeepAlive。
 *
 * 这里没有 `EnvironmentVariables`：socket 目录用默认的 /var/run，和运行期安装一致。
 */
export function launchAgentPlistXml(options = {}) {
  const installDir = (options.installDir ?? DEFAULT_INSTALL_DIR).replace(/\/+$/, '')
  const bundleName = options.bundleName ?? DEFAULT_BUNDLE_NAME
  const executableName = options.executableName ?? DEFAULT_EXECUTABLE_NAME
  const execPath = `${installDir}/${bundleName}/Contents/MacOS/${executableName}`
  const workingDir = dirname(execPath)
  const programArguments = [execPath, PROXY_MODE_FLAG, '--no-sandbox', '--disable-gpu']
    .map((arg) => `\t\t<string>${escapeXml(arg)}</string>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${escapeXml(AGENT_LABEL)}</string>
	<key>ProgramArguments</key>
	<array>
${programArguments}
	</array>
	<key>LimitLoadToSessionType</key>
	<array>
		<string>LoginWindow</string>
		<string>Aqua</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>ThrottleInterval</key>
	<integer>5</integer>
	<key>ExitTimeOut</key>
	<integer>5</integer>
	<key>WorkingDirectory</key>
	<string>${escapeXml(workingDir)}</string>
	<key>StandardOutPath</key>
	<string>${escapeXml(AGENT_LOG_PATH)}</string>
	<key>StandardErrorPath</key>
	<string>${escapeXml(AGENT_LOG_PATH)}</string>
</dict>
</plist>
`
}

/**
 * pkg 的 postinstall：安装器以 root 跑这一步，所以不用再问密码。
 * 干的事与运行期安装脚本（proxyInstallScript）相同：补 token、load plist、
 * 把当前图形会话里的实例重启一遍换成新二进制。任何一步失败都不该让安装失败，
 * 所以全部 `|| true` 并固定 exit 0。
 */
export function postinstallScript() {
  return (
    [
      '#!/bin/sh',
      `PLIST=${shellQuote(AGENT_PLIST_INSTALL_PATH)}`,
      `LABEL=${shellQuote(AGENT_LABEL)}`,
      `TOKEN=${shellQuote(AGENT_TOKEN_PATH)}`,
      // 共享 token：首次安装时生成，交给控制台用户（0600），宿主侧凭它连 socket。
      'mkdir -p "$(dirname "$TOKEN")"',
      'if [ ! -s "$TOKEN" ]; then',
      '  (umask 077; /usr/bin/od -An -tx1 -N24 /dev/urandom | /usr/bin/tr -d " \\n" > "$TOKEN")',
      'fi',
      'CONSOLE_UID=$(stat -f%u /dev/console 2>/dev/null || echo 0)',
      'CONSOLE_GID=$(stat -f%g /dev/console 2>/dev/null || echo 0)',
      'if [ "$CONSOLE_UID" != "0" ]; then chown "$CONSOLE_UID:$CONSOLE_GID" "$TOKEN"; fi',
      'chmod 600 "$TOKEN"',
      'if [ -f "$PLIST" ]; then chown root:wheel "$PLIST"; chmod 644 "$PLIST"; fi',
      // 升级时先把旧实例退掉，再 load 新的；launchctl 老语法认不出时忽略。
      'launchctl unload -w "$PLIST" >/dev/null 2>&1 || true',
      'launchctl load -w -F "$PLIST" >/dev/null 2>&1 || true',
      // 已经解锁时会话里马上起一个 Aqua 实例；登录窗口会话的实例在锁屏/登录窗口出现时由 launchd 拉起。
      'if [ "$CONSOLE_UID" != "0" ]; then',
      '  launchctl kickstart -k "gui/$CONSOLE_UID/$LABEL" >/dev/null 2>&1 || true',
      'fi',
      'exit 0',
    ].join('\n') + '\n'
  )
}

/** pkg 产物名，与 electron-builder.yml 的 artifactName 规则一致。 */
export function pkgFileName(version, arch) {
  return `Pilot-${version}-mac-${arch}.pkg`
}

// ---------------------------------------------------------------------------
// 命令行
// ---------------------------------------------------------------------------
const scriptDir = dirname(fileURLToPath(import.meta.url))
const pilotRoot = resolve(scriptDir, '..')
// 工作区布局里桌面端在 pilot/pilot，拆出去的独立仓库里它就是根目录（脚本被
// split-repos.mjs 摆到 <repo>/scripts/ 下）。两种布局都认。
const appProjectDir = existsSync(join(pilotRoot, 'pilot', 'package.json')) ? join(pilotRoot, 'pilot') : pilotRoot

const argv = process.argv.slice(2)
const has = (name) => argv.includes(name)
const value = (name) => {
  const at = argv.indexOf(name)
  return at >= 0 ? argv[at + 1] : undefined
}
const releaseDir = resolve(value('--release') ?? join(pilotRoot, 'release'))
// 显式指定要打包的 .app：sign-mac-release.mjs 从 zip 解出来的临时 .app 不在
// electron-builder 的 release/mac-*/ 目录里。
const appArg = value('--app')

function fail(message, code = 1) {
  console.error(`✗ ${message}`)
  process.exit(code)
}

function run(cmd, args, { capture = false, silent = false } = {}) {
  // silent：参数里带证书密码，连命令行本身都不打。
  if (!silent && !capture) {
    console.log(`$ ${[cmd, ...args].map((s) => (/\s/.test(s) ? JSON.stringify(s) : s)).join(' ')}`)
  }
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: capture || silent ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    })
    return capture || silent ? String(out) : ''
  } catch (error) {
    const stderr = String(error?.stderr ?? '')
    const detail = stderr.trim() || String(error?.message ?? error)
    throw new Error(`${cmd} 失败：${detail}`)
  }
}

function tryRun(cmd, args) {
  try {
    return { ok: true, out: run(cmd, args, { capture: true }) }
  } catch (error) {
    return { ok: false, out: String(error?.message ?? error) }
  }
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024).toFixed(1)} KB`
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** electron-builder 的 --mac 解包目录：x64 落在 mac/，arm64 落在 mac-arm64/。 */
function candidateAppDirs(arch) {
  if (appArg) return [resolve(appArg)]
  const names = arch === 'x64' ? ['mac-x64', 'mac'] : [`mac-${arch}`]
  return names.map((name) => join(releaseDir, name, 'Pilot.app'))
}

function readBundleInfo(appDir) {
  const plist = join(appDir, 'Contents', 'Info.plist')
  if (!existsSync(plist)) return null
  const read = (key) => {
    const result = tryRun('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plist])
    return result.ok ? result.out.trim() : ''
  }
  const executableName = read('CFBundleExecutable')
  if (!executableName) return null
  return { bundleName: appDir.split('/').pop(), executableName }
}

/** 在指定钥匙串里找 Developer ID Installer 身份（不传就是整个搜索列表）。 */
function findInstallerIdentities(keychain = '') {
  const args = ['find-identity', '-v']
  if (keychain) args.push(keychain)
  const result = tryRun('security', args)
  if (!result.ok) return []
  const found = []
  for (const line of result.out.split('\n')) {
    const match = line.match(/"(Developer ID Installer: .*)"/)
    if (match) found.push(match[1])
  }
  return found
}

function resolveInstallerIdentity(keychain = '') {
  const explicit = value('--identity') ?? process.env.PILOT_MAC_INSTALLER_IDENTITY
  if (explicit) return explicit
  const found = findInstallerIdentities(keychain)
  if (found.length > 0) {
    if (found.length > 1) console.log(`· 钥匙串里有 ${found.length} 张 Developer ID Installer，用第一张：${found[0]}`)
    return found[0]
  }
  return ''
}

/**
 * CI 里证书在 secret 里（base64 的 .p12），不能指望它已经躺在 runner 的钥匙串里：
 * 建一个临时钥匙串导入、交给 productsign，用完删掉（私钥密码不落日志）。
 */
function withInstallerKeychain(fn) {
  const base64 = process.env.PILOT_MAC_INSTALLER_CERT
  if (!base64) return fn({ identity: resolveInstallerIdentity(), keychain: '' })
  const password = process.env.PILOT_MAC_INSTALLER_CERT_PASSWORD ?? ''
  const dir = mkdtempSync(join(tmpdir(), 'pilot-installer-'))
  const keychain = join(dir, 'installer.keychain-db')
  const p12 = join(dir, 'installer.p12')
  try {
    writeFileSync(p12, Buffer.from(base64, 'base64'))
    run('security', ['create-keychain', '-p', password, keychain], { silent: true })
    run('security', ['unlock-keychain', '-p', password, keychain], { silent: true })
    run(
      'security',
      ['import', p12, '-k', keychain, '-P', password, '-T', '/usr/bin/productsign', '-T', '/usr/bin/security'],
      { silent: true },
    )
    const identity = resolveInstallerIdentity(keychain)
    if (!identity) throw new Error('PILOT_MAC_INSTALLER_CERT 里没有 Developer ID Installer 身份（是不是导入了 Application 证书？）')
    return fn({ identity, keychain })
  } finally {
    tryRun('security', ['delete-keychain', keychain])
    rmSync(dir, { recursive: true, force: true })
  }
}

function notarize(pkg) {
  const profile = process.env.PILOT_NOTARY_PROFILE || process.env.APPLE_KEYCHAIN_PROFILE
  const appleId = process.env.APPLE_ID
  const password = process.env.APPLE_APP_SPECIFIC_PASSWORD
  const teamId = process.env.APPLE_TEAM_ID
  if (profile) {
    run('xcrun', ['notarytool', 'submit', pkg, '--wait', '--keychain-profile', profile])
  } else if (appleId && password && teamId) {
    run('xcrun', ['notarytool', 'submit', pkg, '--wait', '--apple-id', appleId, '--password', password, '--team-id', teamId])
  } else {
    console.log('· 未配置公证凭据（APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID 或 APPLE_KEYCHAIN_PROFILE），跳过公证')
    return false
  }
  run('xcrun', ['stapler', 'staple', pkg])
  run('xcrun', ['stapler', 'validate', pkg])
  return true
}

function buildOne({ version, arch, identity, keychain, unsigned }) {
  const appDir = candidateAppDirs(arch).find((dir) => existsSync(join(dir, 'Contents', 'Info.plist')))
  if (!appDir) {
    throw new Error(
      `找不到 mac-${arch} 的 .app（找过：${candidateAppDirs(arch).join('、')}）。先在 macOS 上跑 pnpm package:mac 让 electron-builder 出 .app 与 zip。`,
    )
  }
  const info = readBundleInfo(appDir)
  if (!info) throw new Error(`${appDir} 的 Info.plist 读不出 CFBundleExecutable`)

  const stageDir = join(releaseDir, `.pkg-stage-${arch}`)
  const scriptsDir = join(releaseDir, `.pkg-scripts-${arch}`)
  const outPath = join(releaseDir, pkgFileName(version, arch))
  rmSync(stageDir, { recursive: true, force: true })
  rmSync(scriptsDir, { recursive: true, force: true })
  rmSync(outPath, { force: true })

  console.log(`\n▶ ${arch}：${appDir.split('/').slice(-2).join('/')} → ${pkgFileName(version, arch)}`)

  // 负载：/Applications/Pilot.app + /Library/LaunchAgents/com.pilot.agent.sessionproxy.plist。
  // ditto 保住扩展属性、符号链接与权限位，cp -R 会丢掉签名相关的信息。
  mkdirSync(join(stageDir, 'Applications'), { recursive: true })
  mkdirSync(join(stageDir, 'Library', 'LaunchAgents'), { recursive: true })
  run('ditto', [appDir, join(stageDir, 'Applications', info.bundleName)])
  writeFileSync(
    join(stageDir, 'Library', 'LaunchAgents', AGENT_PLIST_NAME),
    launchAgentPlistXml({ bundleName: info.bundleName, executableName: info.executableName }),
    'utf8',
  )
  chmodSync(join(stageDir, 'Library', 'LaunchAgents', AGENT_PLIST_NAME), 0o644)

  mkdirSync(scriptsDir, { recursive: true })
  writeFileSync(join(scriptsDir, 'postinstall'), postinstallScript(), 'utf8')
  chmodSync(join(scriptsDir, 'postinstall'), 0o755)

  const unsignedPath = join(releaseDir, `.pkg-unsigned-${arch}.pkg`)
  rmSync(unsignedPath, { force: true })
  run('pkgbuild', [
    '--root',
    stageDir,
    '--scripts',
    scriptsDir,
    '--identifier',
    PKG_IDENTIFIER,
    '--version',
    String(version),
    '--install-location',
    '/',
    unsignedPath,
  ])

  let signed = false
  if (identity) {
    const signArgs = ['--sign', identity, '--timestamp']
    if (keychain) signArgs.push('--keychain', keychain)
    signArgs.push(unsignedPath, outPath)
    run('productsign', signArgs)
    signed = true
  } else if (unsigned) {
    console.log('· 没有 Developer ID Installer 身份，按 --unsigned 出未签名 pkg')
    renameSync(unsignedPath, outPath)
  } else {
    throw new Error(
      '没有 Developer ID Installer 签名身份：pkg 未签名的话用户装的时候会被 Gatekeeper 拦下。' +
        '把证书装进钥匙串，或用 --identity / PILOT_MAC_INSTALLER_IDENTITY 指定；本机冒烟可以加 --unsigned。',
    )
  }
  rmSync(unsignedPath, { force: true })

  const notarized = signed ? notarize(outPath) : false

  rmSync(stageDir, { recursive: true, force: true })
  rmSync(scriptsDir, { recursive: true, force: true })

  const size = statSync(outPath).size
  console.log(`✓ ${outPath.split('/').pop()}  ${formatBytes(size)}  sha256 ${sha256(outPath)}`)
  console.log(`  ${signed ? `已签名：${identity}` : '未签名'}${notarized ? '，已公证并 stapled' : ''}`)
  return outPath
}

function checkOne(version, arch) {
  const pkg = join(releaseDir, pkgFileName(version, arch))
  if (!existsSync(pkg)) {
    console.error(`✗ 找不到 ${pkg}`)
    return false
  }
  let ok = true
  const signature = tryRun('pkgutil', ['--check-signature', pkg])
  if (!signature.ok || !signature.out.includes('Developer ID Installer')) {
    console.error(`✗ ${pkg.split('/').pop()} 没有 Developer ID Installer 签名`)
    console.error(signature.out.trim())
    ok = false
  } else {
    console.log(`[ OK ] ${pkg.split('/').pop()} 安装器签名：Developer ID Installer`)
  }
  const payload = tryRun('pkgutil', ['--payload-files', pkg])
  const files = payload.ok ? payload.out.split('\n') : []
  const hasAgent = files.some((line) => line.includes(`Library/LaunchAgents/${AGENT_PLIST_NAME}`))
  const hasApp = files.some((line) => /Applications\/Pilot\.app\/?$/.test(line.replace(/^\.?\//, '')))
  if (!hasAgent) {
    console.error(`✗ ${pkg.split('/').pop()} 负载里没有 Library/LaunchAgents/${AGENT_PLIST_NAME}`)
    ok = false
  }
  if (!hasApp) {
    console.error(`✗ ${pkg.split('/').pop()} 负载里没有 Applications/Pilot.app`)
    ok = false
  }
  if (ok) console.log(`[ OK ] ${pkg.split('/').pop()} 负载含 LaunchAgents plist 与 Pilot.app`)
  const gate = tryRun('spctl', ['-a', '-vv', '-t', 'install', pkg])
  if (!gate.ok || !/accepted/.test(gate.out)) {
    console.error(`✗ ${pkg.split('/').pop()} 未通过 Gatekeeper 安装包校验（多半是没公证）`)
    console.error(gate.out.trim())
    ok = false
  } else {
    console.log(`[ OK ] ${pkg.split('/').pop()} Gatekeeper 安装包校验通过`)
  }
  console.log(`  ${formatBytes(statSync(pkg).size)}  sha256 ${sha256(pkg)}`)
  return ok
}

function main() {
  if (process.platform !== 'darwin') {
    fail('.pkg 只能在 macOS 上打（pkgbuild / productsign 只在 macOS 上存在）。请到 Mac 或 GitHub Actions 的 macos job 上跑。', 2)
  }
  const version = value('--version') ?? JSON.parse(readFileSync(join(appProjectDir, 'package.json'), 'utf8')).version
  if (!/^\d+\.\d+\.\d+$/.test(String(version ?? ''))) {
    fail(`版本号不合法：${version}`, 2)
  }
  const archArg = value('--arch') ?? 'both'
  if (!['both', 'arm64', 'x64'].includes(archArg)) fail(`--arch 只支持 both / arm64 / x64，收到 ${archArg}`, 2)
  const archs = archArg === 'both' ? ['arm64', 'x64'] : [archArg]

  if (has('--check')) {
    let ok = true
    for (const arch of archs) {
      if (!checkOne(version, arch)) ok = false
    }
    if (!ok) process.exit(1)
    console.log(`\n[ OK ] ${archs.length} 个 mac 安装包校验通过`)
    return
  }

  const unsigned = has('--unsigned')
  const built = withInstallerKeychain(({ identity, keychain }) => {
    if (!identity && !unsigned) {
      fail(
        '钥匙串里没有 Developer ID Installer 身份。把证书装进钥匙串，或用 --identity / PILOT_MAC_INSTALLER_IDENTITY / PILOT_MAC_INSTALLER_CERT 指定；本机冒烟可以加 --unsigned。',
        2,
      )
    }
    const files = []
    for (const arch of archs) {
      files.push(buildOne({ version, arch, identity, keychain, unsigned }))
    }
    return files
  })
  console.log(`\n[ OK ] ${built.length} 个 .pkg 已生成：`)
  for (const file of built) console.log(`  ${file}`)
  console.log('接下来：node pilot/scripts/refresh-desktop-manifest.mjs --version ' + version)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    fail(String(error?.message ?? error), 1)
  }
}
