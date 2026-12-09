import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { trayClickAction } from '../src/main/window-action'

/**
 * macOS 上关窗只是把窗口 hide 起来（`window-tray` 的 close 处理），应用继续
 * 常驻 Dock。恢复入口是点 Dock 图标后由主进程的 `activate` 唤回窗口。
 *
 * 这里盯住那条曾经坏掉的链路：`activate` 以前只看
 * `BrowserWindow.getAllWindows().length === 0`，而隐藏的主窗口仍留在这个列表里，
 * 计数非零，于是点 Dock 什么都不发生。窗口对象在、Dock 图标在、窗口不出现。
 */
const root = path.join(__dirname, '..')
const read = (...parts: string[]): string =>
  readFileSync(path.join(root, ...parts), 'utf8')

const mainTs = read('src', 'main', 'index.ts')
const windowTray = read('src', 'main', 'window-tray.ts')

function activateBlock(): string {
  const start = mainTs.indexOf('app.on("activate"')
  return start === -1 ? '' : mainTs.slice(start, start + 900)
}

describe('macOS Dock 唤回主窗口', () => {
  it('activate 走 revealMainWindow，而不是只数窗口数量', () => {
    const block = activateBlock()
    expect(block).not.toBe('')
    expect(block).toContain('revealMainWindow()')
    // 隐藏的主窗口仍在 getAllWindows() 里：这条判断会让 Dock 点击变成空操作。
    expect(block).not.toContain('getAllWindows().length === 0')
  })

  it('隐藏但未销毁的窗口被唤回时是「显示」，销毁了才重建', () => {
    // 关窗即 hide 的路径留下的正是这个状态。
    expect(
      trayClickAction({ exists: true, visible: false, minimized: false }),
    ).toBe('show')
    // 真销毁了（托盘没建成、或走了别的退出路径）才建新窗口。
    expect(
      trayClickAction({ exists: false, visible: false, minimized: false }),
    ).toBe('create')
  })

  it('关窗仍是 hide，且 macOS 的提示指向 Dock 而不是托盘', () => {
    // 行为不变：任务继续跑，窗口只是藏起来。
    expect(windowTray).toContain('event.preventDefault()')
    expect(windowTray).toContain("process.platform === 'darwin'")
    expect(windowTray).toContain('Dock')
  })
})
