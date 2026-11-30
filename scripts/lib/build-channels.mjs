/**
 * 产品化版与开发版的身份，以及「产品版安装器会不会误杀开发版」的可复用判定。
 *
 * 为什么需要这个文件（2026-11-30 实测）：产品版增量更新时，updater 静默启动 NSIS
 * 安装器（`src/main/updater.ts` 传 `/S --updated --force-run`）。安装器在
 * `app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh` 的
 * `FIND_PROCESS` / `KILL_PROCESS` 里这样判断「应用是否在跑」并清理：
 *
 *   Get-CimInstance Win32_Process
 *     | ? { $_.Path -and $_.Path.StartsWith('$INSTDIR', 'CurrentCultureIgnoreCase') }
 *     | % { Stop-Process -Id $_.ProcessId /F }
 *
 * 这是**纯字符串前缀**比较，而 `$INSTDIR` 不带尾部分隔符
 * （`%LOCALAPPDATA%\Programs\Pilot`）。开发版当时叫 `PilotDev`，装在
 * `…\Programs\PilotDev`，路径以 `…\Programs\Pilot` 开头 → 被当成产品版自己，
 * 主进程连同子进程一起被杀。实测表现就是「产品版更新重启，正在干活的 Pilot Dev
 * 里的那一轮直接消失」。
 *
 * 因此规则只有一条：**开发版的安装目录不能以产品版安装目录为字符串前缀，反之亦然。**
 * 名字取 `DevPilot` 后 `Programs\Pilot` 与 `Programs\DevPilot` 互不为前缀；但
 * `PilotDev`、`Pilot Dev`（带空格）都仍然命中，必须由出包前的自检拦住。
 *
 * 出包脚本 `scripts/package-dev.mjs` 与回归测试 `tests/installer-config.test.ts`
 * 共用本文件，避免两边各写一份判断后漂移。
 */

/** 产品化版身份；`executableName` 必须与 `electron-builder.yml` 的 `win.executableName` 一致（有测试锁）。 */
export const PRODUCT_CHANNEL = Object.freeze({
  appId: 'com.pilot.agent',
  executableName: 'Pilot',
  productName: 'Pilot',
})

/**
 * 开发版身份。`executableName` 同时决定 per-user 安装目录
 * （`%LOCALAPPDATA%\Programs\<名字>`），改动前先看本文件顶部的血泪史。
 */
export const DEV_CHANNEL = Object.freeze({
  appId: 'com.pilot.agent.dev',
  executableName: 'DevPilot',
  productName: 'Pilot Dev',
})

/**
 * electron-builder 的 per-user 安装目录。
 *
 * `multiUser.nsh` 的 `setInstallModePerUser` 里是
 * `StrCpy $INSTDIR "$0\${APP_FILENAME}"`，`$0` 默认 `$LocalAppData\Programs`。
 * 注册表里已有旧安装路径时它会沿用旧目录，那种历史残留由
 * `staleInstallDirs()` 负责发现。
 */
export function defaultInstallDir(executableName, localAppData = 'C:\\Users\\me\\AppData\\Local') {
  return `${localAppData}\\Programs\\${executableName}`
}

/**
 * 模拟 NSIS 的 `StartsWith(..., CurrentCultureIgnoreCase)`：纯字符串、不认路径边界。
 * 单独抽出来是因为「看起来是路径前缀」和「字符串前缀」在 Windows 上不是一回事。
 */
export function startsWithIgnoringCase(prefix, candidate) {
  return String(candidate).toLowerCase().startsWith(String(prefix).toLowerCase())
}

/**
 * `installer` 这个安装器静止时会杀掉 `other` 目录里的进程吗？
 * 判据就是 NSIS 那一行：`other` 路径字符串以安装器的 `$INSTDIR` 开头。
 */
export function installDirReaches(installer, other) {
  return startsWithIgnoringCase(installer, other)
}

/**
 * 路径是否真的落在安装目录里（含子目录）：NSIS 那条只做字符串前缀，凡是字符串
 * 命中但又不在目录层级内的，都是「隔壁那份同名前缀的安装」。
 * `src/main/update/kill-scope.ts` 的 `withinDir` 与这里同义，测试锁住两者一致。
 */
export function withinInstallDir(installDir, processPath) {
  const dir = String(installDir).replace(/[\\/]+$/, '').toLowerCase()
  const candidate = String(processPath).toLowerCase()
  return candidate === dir || candidate.startsWith(`${dir}\\`) || candidate.startsWith(`${dir}/`)
}

/**
 * 两个安装目录是否互相构成前缀（任一方向都代表一方更新会杀掉另一方）。
 * 返回命中的方向说明，空数组表示安全。
 */
export function installDirConflicts(a, b) {
  const problems = []
  if (installDirReaches(a, b)) problems.push(`「${b}」以「${a}」为前缀，更新 ${a} 时会杀掉 ${b} 的进程`)
  if (installDirReaches(b, a)) problems.push(`「${a}」以「${b}」为前缀，更新 ${b} 时会杀掉 ${a} 的进程`)
  return problems
}

/**
 * 出包前自检：两个通道的身份与安装目录必须互不干扰。
 * 返回问题描述数组；空数组表示可以出包。
 */
export function channelSeparationProblems({
  product = PRODUCT_CHANNEL,
  dev = DEV_CHANNEL,
  localAppData,
} = {}) {
  const problems = []
  if (product.appId === dev.appId) {
    problems.push(`两个通道共用 appId「${product.appId}」：注册表安装项、单实例锁与 userData 会互相覆盖`)
  }
  if (product.executableName === dev.executableName) {
    problems.push(`两个通道的 exe 名都是「${product.executableName}」：安装目录与任务栏身份无法区分`)
  }
  problems.push(
    ...installDirConflicts(
      defaultInstallDir(product.executableName, localAppData),
      defaultInstallDir(dev.executableName, localAppData),
    ),
  )
  return problems
}

/**
 * 在 `%LOCALAPPDATA%\Programs` 的目录名里找出「产品版安装器仍会误杀」的开发版残留。
 *
 * 换了 exe 名之后，旧机器上（或旧注册表 InstallLocation 指向的）目录还在原处，
 * 下一次产品版更新照样会把那里的进程清掉。出包后据此提示用户先卸载旧开发版。
 */
export function staleInstallDirs(dirNames, productExecutable = PRODUCT_CHANNEL.executableName) {
  return dirNames.filter(
    (name) =>
      name !== productExecutable &&
      startsWithIgnoringCase(productExecutable, name),
  )
}
