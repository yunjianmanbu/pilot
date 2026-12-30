/**
 * 移除工作区：三件事必须同时成立，否则用户看到的就不是「移除了」。
 *   1. 移除的是默认工作区时，设置里那个路径要跟着换掉——否则下次启动
 *      `ensureDefaultWorkspace()` 看见目录还在磁盘上，会把它重新登记回来，
 *      用户感受是「删了又自己回来」。
 *   2. 移除的是当前打开的工作区时，当前会话要落到剩下的工作区上，
 *      不能留在一条已经删掉的会话 id 上（主区会显示空白）。
 *   3. 移除别的分组时，默认工作区与当前工作区都不许跟着动。
 */
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let userDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getLocale: () => 'zh-CN',
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error('not available in tests')
    },
    decryptString: () => {
      throw new Error('not available in tests')
    },
  },
}))

import { Store } from '../src/main/store'

const cleanups: string[] = []
let root = ''

async function coreText(): Promise<string> {
  return readFile(join(userDataDir, 'pilot-core.json'), 'utf8')
}

/** 模拟一次冷启动：新 Store 读同一份磁盘文件。 */
async function restart(): Promise<Store> {
  const store = new Store()
  await store.load()
  return store
}

/** 与主进程启动流程一致：「文档 / Pilot」作为系统默认位置。 */
function systemDir(): string {
  return join(root, 'Documents', 'Pilot')
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-ws-remove-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  await mkdir(userDataDir, { recursive: true })
})

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('移除工作区', () => {
  it('默认工作区不能移除：请求被拒，列表、设置与磁盘都不动', async () => {
    const own = join(root, 'only-project')
    await mkdir(own, { recursive: true })
    const store = new Store()
    await store.load()
    const registered = await store.addWorkspace(own)
    const defaulted = (await store.ensureDefaultWorkspace(systemDir()))!
    // 默认工作区是 Pilot 自己的目录，不是他加的那个项目。
    expect(defaulted).not.toBe(registered.path)
    expect(store.settings().defaultWorkspacePath).toBe(defaulted)

    // 默认工作区是「新建任务」的落点，删掉之后下次开工只会落回 Pilot 目录。
    await expect(store.removeWorkspace(defaulted)).rejects.toThrow(/默认工作区不能移除/)
    // 路径写法不同（斜杠方向、盘符大小写）也是同一个目录，一样要拒。
    const slashed = defaulted.replace(/\\/g, '/').toUpperCase()
    await expect(store.removeWorkspace(slashed)).rejects.toThrow(/默认工作区不能移除/)

    // 拒绝之后什么都没变：条目还在、默认值还指着它、磁盘上也没被改掉。
    expect(store.settings().defaultWorkspacePath).toBe(defaulted)
    expect(store.defaultWorkspacePath()).toBe(defaulted)
    expect(store.workspaces().map((workspace) => workspace.path).sort()).toEqual(
      [defaulted, registered.path].sort(),
    )
    expect(await coreText()).toContain(JSON.stringify(defaulted).slice(1, -1))

    const reopened = await restart()
    expect(reopened.defaultWorkspacePath()).toBe(defaulted)
    expect(reopened.workspaces().some((workspace) => workspace.path === defaulted)).toBe(true)
  })

  it('把默认工作区改到另一个之后，原来那个就能移除', async () => {
    const first = join(root, 'first')
    const second = join(root, 'second')
    await mkdir(first, { recursive: true })
    await mkdir(second, { recursive: true })
    const store = new Store()
    await store.load()
    const firstRec = await store.addWorkspace(first)
    const secondRec = await store.addWorkspace(second)
    await store.updateSettings({ defaultWorkspacePath: firstRec.path })
    await expect(store.removeWorkspace(firstRec.path)).rejects.toThrow(/默认工作区不能移除/)

    // 用户要换地方：改默认 → 原来那个变回普通工作区，移除恢复可用。
    await store.updateSettings({ defaultWorkspacePath: secondRec.path })
    await store.removeWorkspace(firstRec.path)

    expect(store.settings().defaultWorkspacePath).toBe(secondRec.path)
    expect(store.defaultWorkspacePath()).toBe(secondRec.path)
    expect(store.workspaces().map((workspace) => workspace.path)).toEqual([secondRec.path])

    const reopened = await restart()
    expect(reopened.settings().defaultWorkspacePath).toBe(secondRec.path)
    expect(reopened.workspaces().map((workspace) => workspace.path)).toEqual([secondRec.path])
  })

  it('移除当前打开的工作区后，当前工作区与当前会话一起回落到剩下的那里', async () => {
    const keep = join(root, 'keep')
    const drop = join(root, 'drop')
    await mkdir(keep, { recursive: true })
    await mkdir(drop, { recursive: true })
    const store = new Store()
    await store.load()
    const keepRec = await store.addWorkspace(keep)
    const keepSession = await store.createSession(keepRec.path)
    const dropRec = await store.addWorkspace(drop)
    const dropSession = await store.createSession(dropRec.path)
    store.setActiveWorkspace(dropRec.path)
    store.setActiveSession(dropSession.id)
    await store.save()

    await store.removeWorkspace(dropRec.path)

    expect(store.activeWorkspace()).toBe(keepRec.path)
    // 停在一条已删除的会话 id 上，主区只会显示空白。
    expect(store.activeSession()).toBe(keepSession.id)
    expect(store.session(dropSession.id)).toBeNull()

    const reopened = await restart()
    expect(reopened.activeWorkspace()).toBe(keepRec.path)
    expect(reopened.activeSession()).toBe(keepSession.id)
  })

  it('移除别的工作区时，默认工作区与当前工作区都不动', async () => {
    const home = join(root, 'home')
    const other = join(root, 'other')
    await mkdir(home, { recursive: true })
    await mkdir(other, { recursive: true })
    const store = new Store()
    await store.load()
    const homeRec = await store.addWorkspace(home)
    const otherRec = await store.addWorkspace(other)
    const homeSession = await store.createSession(homeRec.path)
    store.setActiveWorkspace(homeRec.path)
    store.setActiveSession(homeSession.id)
    await store.updateSettings({ defaultWorkspacePath: homeRec.path })

    await store.removeWorkspace(otherRec.path)

    expect(store.settings().defaultWorkspacePath).toBe(homeRec.path)
    expect(store.activeWorkspace()).toBe(homeRec.path)
    expect(store.activeSession()).toBe(homeSession.id)
    expect(store.workspaces().map((workspace) => workspace.path)).toEqual([homeRec.path])
  })

  it('移除工作区会连带丢掉它下面的任务目录与会话', async () => {
    const parent = join(root, 'parent')
    const other = join(root, 'other')
    await mkdir(parent, { recursive: true })
    await mkdir(other, { recursive: true })
    const store = new Store()
    await store.load()
    const parentRec = await store.addWorkspace(parent)
    const otherRec = await store.addWorkspace(other)
    // 「每个任务一个文件夹」只对默认工作区生效，而默认工作区本身不可移除：
    // 先让任务目录长在 parent 下面，再把默认位置挪走。
    await store.updateSettings({ defaultWorkspacePath: parentRec.path })
    await store.updateSettings({ taskFolderMode: true })
    const task = await store.createSession(parentRec.path, { title: '整理资料' })
    expect(task.workspacePath).not.toBe(parentRec.path)

    await store.updateSettings({ defaultWorkspacePath: otherRec.path })
    await store.removeWorkspace(parentRec.path)

    expect(store.workspaces().map((workspace) => workspace.path)).toEqual([otherRec.path])
    expect(store.session(task.id)).toBeNull()
    const reopened = await restart()
    expect(reopened.session(task.id)).toBeNull()
    expect(reopened.workspaces().map((workspace) => workspace.path)).toEqual([otherRec.path])
    // 任务目录仍在磁盘上：移除只清 Pilot 的本地数据。
    expect(await realpath(task.workspacePath).catch(() => null)).toBeTruthy()
  })
})
