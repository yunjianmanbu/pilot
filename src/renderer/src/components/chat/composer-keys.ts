/**
 * 输入框里 Enter 的归属判定。
 *
 * 单独放一个不碰 React 的文件，只为一件事：把「这一次回车算哪种动作」钉成单测。
 * `composer.tsx` 的 onKeyDown 只按这里的结果去调用发送动作，不自己判断修饰键。
 *
 * 四条规则：
 * - 不带修饰键的 Enter = 按当前选择的投递方式发送（排队或插入）；
 * - Shift+Enter = 换行，交给浏览器默认行为；
 * - Ctrl+Enter / Cmd+Enter = 不管「排队 / 插入」选中哪个，都按「插入当前任务」发送。
 *   这是给运行中插话用的快捷方式：不用每次先点一下「插入」按钮；
 * - 输入法组合中的 Enter（`isComposing`）= 交给输入法上屏，不算发送；
 *   带 Alt 的组合键（AltGr 在部分键盘布局上也是 Alt）不抢。
 */

export type ComposerEnterIntent = 'send' | 'send-insert' | 'newline' | 'none'

export interface ComposerEnterEventLike {
  key: string
  shiftKey?: boolean
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  isComposing?: boolean
}

export function matchComposerEnter(event: ComposerEnterEventLike): ComposerEnterIntent {
  if (event.key !== 'Enter' || event.isComposing || event.altKey) return 'none'
  if (event.shiftKey) return 'newline'
  if (event.ctrlKey || event.metaKey) return 'send-insert'
  return 'send'
}
