import { describe, expect, it } from 'vitest'
import { resolveNewSessionTarget } from '../src/renderer/src/new-session-target'

/**
 * 「新建任务」落到哪个工作区。这里钉的是产品对用户的那句承诺：
 * 点新建任务，文件落在**默认**工作区里，不是当下屏幕上打开的那个。
 * 少一条判定，用户在用别的目录处理文件时，任务就会静默地建到那个目录去。
 */
const workspaces = [
  { path: 'E:\\work\\default-ws' },
  { path: 'E:\\work\\other-ws' },
  { path: 'E:\\work\\default-ws\\TASK-20261203-101500', parentPath: 'E:\\work\\default-ws' },
]

describe('新建任务的工作区落点', () => {
  it('没给路径时落到默认工作区，而不是当前打开的工作区', () => {
    expect(
      resolveNewSessionTarget({
        defaultWorkspacePath: 'E:\\work\\default-ws',
        workspaces,
        activeWorkspace: 'E:\\work\\other-ws',
      }),
    ).toBe('E:\\work\\default-ws')
  })

  it('调用方给了路径（分组头的 ＋、选完文件夹）就用它', () => {
    expect(
      resolveNewSessionTarget({
        requested: 'E:\\work\\other-ws',
        defaultWorkspacePath: 'E:\\work\\default-ws',
        workspaces,
        activeWorkspace: 'E:\\work\\default-ws',
      }),
    ).toBe('E:\\work\\other-ws')
  })

  it('空串等同于没给路径，仍然走默认工作区', () => {
    expect(
      resolveNewSessionTarget({
        requested: '',
        defaultWorkspacePath: 'E:\\work\\default-ws',
        workspaces,
        activeWorkspace: 'E:\\work\\other-ws',
      }),
    ).toBe('E:\\work\\default-ws')
  })

  it('按登记名匹配：分隔符、尾斜杠与大小写不同也认得出同一个目录', () => {
    expect(
      resolveNewSessionTarget({
        defaultWorkspacePath: 'e:/WORK/default-ws/',
        workspaces,
        activeWorkspace: 'E:\\work\\other-ws',
      }),
    ).toBe('E:\\work\\default-ws')
  })

  it('默认工作区目录已被删掉（不在登记表里）时退回当前工作区，不报错', () => {
    expect(
      resolveNewSessionTarget({
        defaultWorkspacePath: 'E:\\work\\deleted-ws',
        workspaces,
        activeWorkspace: 'E:\\work\\other-ws',
      }),
    ).toBe('E:\\work\\other-ws')
  })

  it('任务目录不能当默认工作区：上一个任务目录里不该长出下一个任务', () => {
    expect(
      resolveNewSessionTarget({
        defaultWorkspacePath: 'E:\\work\\default-ws\\TASK-20261203-101500',
        workspaces,
        activeWorkspace: 'E:\\work\\other-ws',
      }),
    ).toBe('E:\\work\\other-ws')
  })

  it('没设过默认工作区时沿用当前工作区，老用户不受影响', () => {
    expect(
      resolveNewSessionTarget({
        defaultWorkspacePath: '',
        workspaces,
        activeWorkspace: 'E:\\work\\other-ws',
      }),
    ).toBe('E:\\work\\other-ws')
  })

  it('一个工作区都没有时返回 null，由调用方弹选文件夹', () => {
    expect(
      resolveNewSessionTarget({ defaultWorkspacePath: '', workspaces: [], activeWorkspace: null }),
    ).toBeNull()
  })
})
