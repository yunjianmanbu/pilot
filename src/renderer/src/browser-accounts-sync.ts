/**
 * 账号库变更的窗口内广播。
 *
 * 账号页、会话页提醒条、设置里的入口是三个独立组件，各自读同一份快照。
 * 在账号页登记 / 绑定 / 打开后，会话页那条提醒必须立刻跟着变，否则用户会
 * 看到「已经选了号，会话里还在问用哪个」。用一个自定义事件代替 prop 层层传递。
 */
export const BROWSER_ACCOUNTS_CHANGED = 'pilot:browser-accounts-changed'

export function notifyBrowserAccountsChanged(): void {
  try {
    window.dispatchEvent(new Event(BROWSER_ACCOUNTS_CHANGED))
  } catch {
    // 非浏览器环境（测试里的纯逻辑）忽略即可。
  }
}
