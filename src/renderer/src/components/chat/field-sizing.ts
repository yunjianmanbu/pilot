/**
 * 浏览器能不能自己按内容算 textarea 高度（`field-sizing: content`，Chromium 123+）。
 *
 * 能就不该用 JS 量高度：读一次 `scrollHeight` 会强制浏览器立刻完成一次重排，
 * 而模型输出时页面上正积着一批还没布局的节点，那次重排会把它们一起做掉，
 * 按键的同步耗时于是随会话长度增长（1500 条消息的会话实测约 2.2 倍）。
 *
 * 这里是纯判定，不碰 `window`：`tests/**` 走的是 node 项目，没有 DOM lib，
 * 所以用 `globalThis` 上的索引访问拿 `CSS`，而不是裸写全局名。
 */
interface CssSupports {
  supports(property: string, value: string): boolean
}

function cssSupports(): CssSupports | undefined {
  return (globalThis as { CSS?: CssSupports }).CSS
}

export function supportsFieldSizing(css: CssSupports | undefined = cssSupports()): boolean {
  try {
    return Boolean(css?.supports('field-sizing', 'content'))
  } catch {
    // 判定本身失败时退回手动测量：老路一定可用，只是慢一点。
    return false
  }
}
