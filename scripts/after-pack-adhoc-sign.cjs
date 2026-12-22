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
//
// 升级不丢授权：本机有固定签名身份「Pilot Local Sign」时**必须**用它签。
// 以前签名失败会静默退回 ad-hoc，而 ad-hoc 的 designated requirement 绑在
// CDHash 上，每次重新打包都变，macOS 会把它当成另一个应用，TCC 里已授权的
// 屏幕录制 / 文件目录授权全部作废、升级后要重新申请一遍（2.8.10-dev 就这样
// 丢过屏幕录制授权）。所以现在固定身份签名失败直接中止打包，只有显式设
// PILOT_MAC_ALLOW_ADHOC_FALLBACK=1 才允许退回 ad-hoc。
const { execFileSync } = require('node:child_process')
const { existsSync } = require('node:fs')
const path = require('node:path')
const { resolveMacSignIdentity, codesignSignArgs } = require('./mac-sign-identity.cjs')

const ALLOW_ADHOC_FALLBACK_ENV = 'PILOT_MAC_ALLOW_ADHOC_FALLBACK'

/**
 * 固定身份签名失败后怎么办：'fail'（默认，中止打包）或 'adhoc-fallback'。
 * 抽成纯函数便于单测，也保证提示语和代码在同一处。
 */
function planSignFailure(env = process.env) {
  if (String(env[ALLOW_ADHOC_FALLBACK_ENV] ?? '') === '1') {
    return { action: 'adhoc-fallback' }
  }
  return { action: 'fail' }
}

/** 固定身份签名失败时的报错文案：说清为什么不能退回、怎么修、怎么强退。 */
function signFailureMessage(identity, detail) {
  return [
    `固定签名身份「${identity}」签名失败：${detail}`,
    '退回 ad-hoc 会让指定要求（designated requirement）随 CDHash 变化，',
    '升级后 macOS 视为新应用，屏幕录制等已授权项要重新申请，所以默认中止打包。',
    '常见原因：打包跑在 SSH / 非交互会话，登录钥匙串对该会话不可用（errSecInternalComponent）。',
    '修复：在已登录桌面的「终端」里打包（钥匙串会话可用），或先执行 security unlock-keychain。',
    `确实要接受丢授权的 ad-hoc 包：设 ${ALLOW_ADHOC_FALLBACK_ENV}=1 重跑。`,
  ].join('\n')
}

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

  // 有固定的本机自签身份就优先用它（升级后 designated requirement 不变，钥匙串和
  // 文件夹授权才能沿用）。签名失败不再静默退回 ad-hoc：见文件头的说明。
  const { identity, kind } = resolveMacSignIdentity()
  if (kind !== 'adhoc') {
    try {
      run(codesignSignArgs(identity, appPath))
      run(['--verify', '--deep', appPath])
      console.log(`✓ 已用固定签名身份「${identity}」签署 ${appName}.app（升级后沿用已有授权）`)
      return
    } catch (error) {
      const detail = error?.message ?? String(error)
      if (planSignFailure().action === 'fail') {
        throw new Error(signFailureMessage(identity, detail))
      }
      console.warn(
        `· 固定签名身份「${identity}」签名失败，已按 ${ALLOW_ADHOC_FALLBACK_ENV}=1 退回 ad-hoc：${detail}`,
      )
    }
  }

  run(codesignSignArgs('-', appPath))
  run(['--verify', '--deep', appPath])
  console.log(`✓ 已对 ${appName}.app 做 ad-hoc 签名（无 Developer ID，未公证）`)
}

module.exports.ALLOW_ADHOC_FALLBACK_ENV = ALLOW_ADHOC_FALLBACK_ENV
module.exports.planSignFailure = planSignFailure
module.exports.signFailureMessage = signFailureMessage
