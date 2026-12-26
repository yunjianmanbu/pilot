// 抓屏失败的诊断：把 Electron 的 `Failed to get sources.` 翻译成用户能照着做的提示。
//
// macOS 锁屏（或在登录窗口）时 `desktopCapturer.getSources` 与「没给屏幕录制权限」
// 抛出的是同一句 `Failed to get sources.`，只看错误信息分不出是哪种。区别在于锁屏时
// `ioreg -n Root -d1` 的 `CGSSessionScreenIsLocked` 为 `Yes`（布尔输出是 `Yes`/`No`，
// 二进制 plist 形式才是 `true`），所以只在抓屏失败后查一次，正常路径不跑子进程。
//
// 2026-12-18 现场：mac-mini 的 TCC 里 `com.pilot.agent.dev` 的 ScreenCapture 已是
// auth_value=2，但 21:39:53 ToDesk 发出 SACLockScreenImmediate 把屏幕锁住，抓屏一直报
// `Failed to get sources.`；远程解锁后恢复正常。

import { SCREEN_LOCKED_MARKER } from '../../shared/remote-desktop-lock'

/** `ioreg -n Root -d1` 文本输出里是否写着屏幕已锁定。 */
export function parseIoregScreenLocked(stdout: string): boolean {
  return /"CGSSessionScreenIsLocked"\s*=\s*(?:Yes|true)/.test(stdout)
}

/**
 * 屏幕录制授权是不是明确没生效。`systemPreferences.getMediaAccessStatus('screen')`
 * 给的是 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown'，只有前两个
 * 里的 granted 与「还不知道」的 unknown 不算没给；读不到（非 macOS）时也不作判断。
 */
export function permissionMissing(status: string | undefined | null): boolean {
  if (!status) return false
  return status !== 'granted' && status !== 'unknown'
}

/**
 * 抓屏失败时给用户看的原因：授权没生效、锁屏、休眠各说各的。
 *
 * 2026-12-24 现场：mac-mini 上屏幕锁着，同时 tccd 对 `com.pilot.agent.dev` 记的
 * `kTCCServiceScreenCapture` 是旧签名留下的条目（`Failed to match existing code
 * requirement`）。这时只报「屏幕已锁定」会把人引去解锁，真正该做的是重新授权，
 * 所以授权明确没生效时先报授权。
 */
export function describeScreenCaptureFailure(reason: {
  locked: boolean
  platform: NodeJS.Platform
  /** macOS 的屏幕录制授权状态；省略或读不到时不作判断。 */
  screenPermission?: string | null
  /** 登录窗口会话代理状态：'ready' 已装且在跑，'missing' 没装；省略表示没查。 */
  proxy?: 'ready' | 'missing'
}): string {
  // 锁屏且代理在跑：这次是代理自己没抓到（多半是它自己的屏幕录制授权没生效），
  // 与 Electron app 的授权无关，所以排在授权分支前面。
  if (reason.platform === 'darwin' && reason.locked && reason.proxy === 'ready') {
    return `被控电脑的${SCREEN_LOCKED_MARKER}，登录窗口会话代理在跑但也没拿到画面（可以在窗口左下角输入密码解锁，或到那台 mac 上给 Pilot 授予屏幕录制权限：系统设置 → 隐私与安全性 → 屏幕录制，把 Pilot 勾上），再点「重试」`
  }
  if (reason.platform === 'darwin' && permissionMissing(reason.screenPermission)) {
    return '没有抓到屏幕画面：这台 mac 上 Pilot 的屏幕录制权限没有生效（应用更新或重新安装后授权常会失效）。请在那台电脑上打开 系统设置 → 隐私与安全性 → 屏幕录制，把 Pilot 从列表里移除后再重新添加（或取消勾选再勾选），然后点「重试」'
  }
  if (reason.platform === 'darwin' && reason.locked) {
    const install = reason.proxy === 'missing'
      ? '；要支持锁屏时远程解锁，请在那台 mac 上打开「手机连接」→「本机权限与授权」，点「登录窗口会话代理」的安装按钮'
      : ''
    return `被控电脑的${SCREEN_LOCKED_MARKER}，抓不到画面：请先在那台电脑上解锁（或在系统设置里关闭自动锁屏），再点「重试」${install}`
  }
  if (reason.platform === 'darwin') {
    return '没有抓到屏幕画面：屏幕可能处于休眠状态，或未授予屏幕录制权限（系统设置 → 隐私与安全性 → 屏幕录制），也请确认屏幕没有锁定'
  }
  return '没有抓到屏幕画面：请检查系统的屏幕录制权限，并确认屏幕没有锁定或休眠'
}
