/**
 * 远程桌面的「屏幕已锁定」识别。
 *
 * 被控端抓屏失败时，`main/plugins/screen-diagnosis.ts` 给出的锁屏提示里一定带
 * `SCREEN_LOCKED_MARKER` 这行字样；控制端的远程桌面窗口凭它区分「锁屏」和别的原因
 * （授权没生效、休眠），只在锁屏时才给出输入锁屏密码的入口。
 */
export const SCREEN_LOCKED_MARKER = '屏幕已锁定'

/** 这句抓屏失败原因是不是「屏幕已锁定」。 */
export function isScreenLockedFailure(reason: string): boolean {
  return reason.includes(SCREEN_LOCKED_MARKER)
}
