/**
 * `ctx.handle` 的 handler **拿不到 `IpcMainInvokeEvent`**。
 *
 * 注册表把同一个 handler 同时喂给两条调用路径：
 *
 * - 桌面端 `ipcMain.handle(channel, (event, ...args) => runHandler(plain, args))`
 *   —— 只把 `args` 交下去，`event` 被丢掉；
 * - 浏览器/服务器 `invokeDesktopBridge` —— 根本没有 window 对象、没有 event。
 *
 * 所以 `ctx.handle('x', (event: IpcMainInvokeEvent, index: number) => …)` 这种
 * 写法不会报错，也不会在类型上被拦：`event` 实际收到的是第一个业务参数，
 * 后续参数整体前移一位。它只在点击时才暴露，表现为「点了没反应」。
 *
 * 真实事故：文档窗口的三个标签通道都这么写了，`event.sender.id` 让切换和关闭
 * 全部变成无声的空操作（`Cannot read properties of undefined (reading 'sender')`
 * 还被渲染层的 `.catch(() => …)` 吞掉）。发送者校验由 `assertTrustedSender`
 * 单独完成，handler 不需要也不应该要 event。
 *
 * 这条守卫扫描全部 `src/main/ipc/*.ts`：新增一个要 event 的 handler 就地失败，
 * 不必等用户点到才发现。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const IPC_DIR = fileURLToPath(new URL('../src/main/ipc/', import.meta.url))

interface Offender {
  file: string
  line: number
  text: string
}

/** 找出 `ctx.handle(` 之后前两个 token 里出现 `IpcMainInvokeEvent` 的写法。 */
function offenders(): Offender[] {
  const found: Offender[] = []
  for (const entry of readdirSync(IPC_DIR)) {
    if (!entry.endsWith('.ts')) continue
    const source = readFileSync(`${IPC_DIR}${entry}`, 'utf8')
    const lines = source.split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] as string
      const at = line.indexOf('ctx.handle(')
      if (at < 0) continue
      // handler 可能换行书写，取「当前行 + 下两行」一起看签名首段。
      const window = [line, lines[index + 1] ?? '', lines[index + 2] ?? '']
        .join(' ')
        .slice(at)
      if (/ctx\.handle\('[^']*',\s*\(?\s*(?:event|_event|evt)\s*:\s*IpcMainInvokeEvent/.test(window)) {
        found.push({ file: entry, line: index + 1, text: line.trim() })
      }
    }
  }
  return found
}

describe('ctx.handle 不接收 IpcMainInvokeEvent', () => {
  it('src/main/ipc 下没有把 event 当第一个参数的 handler', () => {
    expect(offenders()).toEqual([])
  })

  it('守卫本身能认出这种写法', () => {
    // 用同一段正则校验样本，保证断言不是因为正则永远不会命中才通过的。
    const sample = "  ctx.handle('pilot:doc-tab-close', (event: IpcMainInvokeEvent, index: number) => {"
    const matched = /ctx\.handle\('[^']*',\s*\(?\s*(?:event|_event|evt)\s*:\s*IpcMainInvokeEvent/.test(
      sample,
    )
    expect(matched).toBe(true)
  })
})
