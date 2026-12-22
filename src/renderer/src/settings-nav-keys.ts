/**
 * 设置左侧索引的方向键落点（规范 §4：上下跨组连续、左右在组间跳）。
 *
 * 与 `settings-sections.ts` 一样是纯函数，DOM 侧只负责量出「每组有几条可选条目」
 * 与「焦点在第几条」，落点规则在这里算，测试不必挂载整个设置弹窗。
 * Enter / Space 不在这里处理：条目本来就是 `<button>`，浏览器原生就会触发点击。
 */
export function settingsNavTarget(
  groupSizes: number[],
  index: number,
  key: string,
): number | null {
  const total = groupSizes.reduce((sum, size) => sum + size, 0)
  if (total <= 0 || index < 0 || index >= total) return null
  // 上下：整张索引当作一条连续清单，走到头就停在原地（不循环回绕，免得迷路）。
  if (key === 'ArrowDown') return index + 1 < total ? index + 1 : index
  if (key === 'ArrowUp') return index - 1 >= 0 ? index - 1 : index
  // 左右：落到相邻分组的第一个条目；该方向没有组时停在原地。
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return null

  let cursor = 0
  let groupIndex = 0
  for (let g = 0; g < groupSizes.length; g++) {
    const size = groupSizes[g] ?? 0
    if (index < cursor + size) {
      groupIndex = g
      break
    }
    cursor += size
  }
  const step = key === 'ArrowLeft' ? -1 : 1
  for (
    let next = groupIndex + step;
    next >= 0 && next < groupSizes.length;
    next += step
  ) {
    if ((groupSizes[next] ?? 0) <= 0) continue
    let start = 0
    for (let g = 0; g < next; g++) start += groupSizes[g] ?? 0
    return start
  }
  return index
}
