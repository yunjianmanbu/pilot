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

/** `ioreg -n Root -d1` 文本输出里是否写着屏幕已锁定。 */
export function parseIoregScreenLocked(stdout: string): boolean {
  return /"CGSSessionScreenIsLocked"\s*=\s*(?:Yes|true)/.test(stdout)
}

/** 抓屏失败时给用户看的原因：锁屏、休眠/权限各说各的。 */
export function describeScreenCaptureFailure(reason: {
  locked: boolean
  platform: NodeJS.Platform
}): string {
  if (reason.platform === 'darwin' && reason.locked) {
    return '被控电脑的屏幕已锁定，抓不到画面：请先在那台电脑上解锁（或在系统设置里关闭自动锁屏），再点「重试」'
  }
  if (reason.platform === 'darwin') {
    return '没有抓到屏幕画面：屏幕可能处于休眠状态，或未授予屏幕录制权限（系统设置 → 隐私与安全性 → 屏幕录制），也请确认屏幕没有锁定'
  }
  return '没有抓到屏幕画面：请检查系统的屏幕录制权限，并确认屏幕没有锁定或休眠'
}
