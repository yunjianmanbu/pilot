// 无 Apple Developer ID 时的 ad-hoc 签名（electron-builder 的 afterPack 钩子）。
//
// 为什么需要：arm64 的 Electron app 没有有效签名时，macOS 在启动阶段就会杀掉
// 进程，用户看到的是「已损坏」。electron-builder 找不到签名身份时直接跳过签名，
// 所以打出来的 arm64 包在 Apple Silicon 上必然打不开。
//
// 钩子位置选 afterPack（.app 已生成、dmg / zip 还没打），而不是 afterSign：
// afterPack 一定执行，afterSign 在「跳过签名」时不一定被调用。
//
// 已经有有效签名（本地配了 CSC_LINK / CSC_NAME，或 electron-builder 自己签过）
// 时这里什么都不做，不会覆盖 Developer ID 签名。
const { execFileSync } = require('node:child_process')
const { existsSync } = require('node:fs')
const path = require('node:path')

module.exports = async function afterPackAdhocSign(context) {
  if (context.electronPlatformName !== 'darwin') {
    console.log(`· afterPack: ${context.electronPlatformName} 不需要 ad-hoc 签名，跳过`)
    return
  }
  if (process.env.CSC_LINK || process.env.CSC_NAME) {
    console.log('· afterPack: 已配置签名身份，交给 electron-builder 签名')
    return
  }

  const appName = context.packager.appInfo.productFilename
  const appPath = path.join(context.appOutDir, `${appName}.app`)
  if (!existsSync(appPath)) throw new Error(`找不到打包产物：${appPath}`)

  // 不带 --strict：下载来的 Electron 里常有扩展属性残留，--strict 会把它误判成
  // 签名无效，从而每次都重复签一遍。
  const run = (args) => execFileSync('codesign', args, { stdio: 'pipe' })

  try {
    run(['--verify', '--deep', appPath])
    console.log(`· ${appName}.app 已有有效签名，跳过 ad-hoc 签名`)
    return
  } catch {
    // 未签名或签名无效：继续走 ad-hoc
  }

  run(['--force', '--deep', '--sign', '-', appPath])
  run(['--verify', '--deep', appPath])
  console.log(`✓ 已对 ${appName}.app 做 ad-hoc 签名（无 Developer ID，未公证）`)
}
