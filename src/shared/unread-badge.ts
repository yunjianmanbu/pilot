/**
 * 「跑完了但还没看」在窗口层的文案与标题格式。
 *
 * 纯函数放在 shared 里：主进程用它画窗口标题与托盘提示，测试直接引用同一份
 * 实现，不为了断言一句中文去起一个 Electron。
 *
 * 桌面端不弹框，所以完成后能被看见的只有三个地方：侧栏行徽标、侧栏顶部提示条、
 * 以及窗口自己（标题前缀 + 任务栏闪烁 + 托盘提示）。前两个只在用户看着侧栏时
 * 有效，后一组是用户在别的窗口里干活时唯一的信号。
 */

/** 窗口标题：有未读时前面加 `(N)`，任务栏按钮与 Alt+Tab 列表都能看到。 */
export function unreadWindowTitle(base: string, count: number): string {
  const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
  return normalized > 0 ? `(${normalized}) ${base}` : base
}

/** 托盘提示：鼠标停在托盘图标上就能读到还有几条没看。 */
export function unreadTrayTooltip(base: string, count: number, english: boolean): string {
  const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
  if (normalized <= 0) return base
  if (english) {
    return `${base} · ${normalized} ${normalized === 1 ? 'task' : 'tasks'} finished`
  }
  return `${base} · ${normalized} 个任务已完成待查看`
}
