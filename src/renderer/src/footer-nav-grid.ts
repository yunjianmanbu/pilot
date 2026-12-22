/**
 * 侧栏底部入口网格（`.footer-nav`）的方向键落点。
 *
 * 这个网格是 CSS 固定的 4 列（`01-tokens-base-shell.css` 里的
 * `grid-template-columns: repeat(4, minmax(0, 1fr))`，没有媒体查询改它），
 * 所以「上下」就是 ±4 格，而不是 ±1：按上下却只挪一格，视觉上等于横着走。
 *
 * 越界一律不动（返回 null），与 `sidebar-groups.ts` 的 `nextSessionId` 同一套
 * 习惯：到边就是到边，绕回第一格会让人瞬间失去「我在第几行」的位置感。
 */

/** 网格列数：与 CSS 的 `repeat(4, …)` 保持一致，改样式必须同时改这里。 */
export const FOOTER_NAV_COLUMNS = 4

/**
 * 返回这次按键应该移动到的格子下标；`null` 表示「不归这里管」或「已经在边上」，
 * 两种情况的处理方式相同——不拦截按键、不移动焦点。
 *
 * @param current 当前聚焦的格子下标（越界会被钳到合法范围）
 * @param count 入口总数
 * @param key 键盘事件里的 `event.key`
 * @param columns 网格列数，默认 4（测试里用来验证非满行的情况）
 */
export function nextFooterNavIndex(
  current: number,
  count: number,
  key: string,
  columns: number = FOOTER_NAV_COLUMNS,
): number | null {
  if (count <= 0 || columns <= 0) return null
  // 入口数量会在运行中变化（比如某个入口按权限消失），越界的旧下标先钳回来，
  // 否则按下键会从一个不存在的格子往外算，落点全错。
  const at = Math.min(Math.max(Math.trunc(current) || 0, 0), count - 1)

  switch (key) {
    case 'ArrowLeft':
      return at > 0 ? at - 1 : null
    case 'ArrowRight':
      return at < count - 1 ? at + 1 : null
    case 'ArrowUp':
      return at - columns >= 0 ? at - columns : null
    case 'ArrowDown':
      // 最后一行不满时（15 项 4 列 → 末行只有 3 格），最后一行再按下就没有落点：
      // 落到最后一项会让焦点横着跳一格，和「往下」的直觉相悖。
      return at + columns < count ? at + columns : null
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return null
  }
}

/** 底栏入口里与「选中唯一」有关的最小形状。 */
export interface FooterActiveEntry {
  key: string
  active?: boolean
}

/**
 * 让底栏同时只有一格处于选中状态。
 *
 * 「反馈」是浮在页面上的弹框，没有自己的 view：弹框打开时 view 还停在上一个页面，
 * 页面那一格与「反馈」会同时标 active，底栏亮两格（用户报的「点击反馈后显示两个
 * 都选中」）。传入独占格的 key（弹框打开时是 'feedback'）就只保留那一格，其余
 * 一律让位；传 null（弹框关着）原样返回，不改任何东西。
 */
export function soleFooterActive<T extends FooterActiveEntry>(
  items: T[],
  exclusiveKey: string | null,
): T[] {
  if (!exclusiveKey) return items
  return items.map((item) => ({ ...item, active: item.key === exclusiveKey }))
}
