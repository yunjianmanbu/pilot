import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 「新建任务」的接线。判定落点的逻辑在 new-session-target.test.ts 里钉过，
 * 这里钉的是**按钮有没有按那条规则调用**：样式层最容易回归的错误就是
 * 顶部按钮又把当前筛选/当前打开的工作区当目标传了进去，于是逻辑再对，
 * 用户看到的仍是「建到我现在打开的目录里」。
 */
const RENDERER = path.join(__dirname, '..', 'src', 'renderer', 'src')

const read = (relative: string): string => readFileSync(path.join(RENDERER, relative), 'utf8')

/** 取出一段源码，方便只看某个按钮的 onClick。 */
function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  expect(from, `源码里找不到锚点：${start}`).toBeGreaterThan(-1)
  const to = source.indexOf(end, from)
  expect(to, `源码里找不到结束锚点：${end}`).toBeGreaterThan(from)
  return source.slice(from, to)
}

describe('新建任务按钮的工作区接线', () => {
  const sidebar = read('components/Sidebar.tsx')

  it('侧栏顶部按钮不带路径：全局动作落到默认工作区', () => {
    const top = slice(sidebar, 'className="sidebar-primary"', '</button>')
    expect(top).toContain('onNewSession()')
    // 以前是 onNewSession(activeProject || undefined)，把筛选/当前工作区当目标。
    expect(top).not.toContain('onNewSession(activeProject')
    expect(top).not.toContain('onNewSession(group')
  })

  it('分组头的 ＋ 仍然在自己的工作区里新建', () => {
    expect(sidebar).toContain('onNewSession(group.path)')
  })

  it('一个工作区也没有时按钮改成选文件夹，而不是报错', () => {
    const top = slice(sidebar, 'className="sidebar-primary"', '</button>')
    expect(top).toContain('onPickWorkspace()')
    expect(top).toContain('workspaces.length === 0')
  })

  it('App 的 newSession 走统一落点判定，而不是直接拿当前工作区', () => {
    const app = read('App.tsx')
    const body = slice(app, 'const newSession = useCallback(', 'const target =')
    expect(body.length).toBeGreaterThan(0)
    expect(app).toContain('resolveNewSessionTarget({')
    expect(app).toContain('defaultWorkspacePath: settings?.defaultWorkspacePath')
    // 回归：旧写法把「不传路径」直接解释成「当前打开的工作区」。
    expect(app).not.toContain('const target = workspacePath ?? activeWorkspaceRef.current;')
  })

  it('设置页能把已有工作区直接指定为默认工作区，不用先复制目录', () => {
    const dialog = read('components/SettingsDialog.tsx')
    // 只改指向的入口必须存在：此前只有「更换位置…」，它会先把整个目录复制过去，
    // 而 defaultWorkspacePath 为空时那个按钮还是禁用的，等于老用户没有入口可走。
    expect(dialog).toContain('useAsDefaultWorkspace')
    expect(dialog).toContain('updateSettings({ defaultWorkspacePath: path })')
    expect(dialog).toContain('workspaceCandidates')
    expect(dialog).toContain('!candidate.parentPath')
    // 外壳必须真把候选列表传进去，否则那块永远是空的。
    expect(read('App.tsx')).toContain('workspaceCandidates={workspaces}')
  })
})
