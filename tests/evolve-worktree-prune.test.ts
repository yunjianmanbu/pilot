// 自升级的候选项是一棵临时 git worktree（`<仓库>/tmp/evolve/worktrees/<名>`）：
// 要在里面开会话就得先登记成工作区，而脚本收尾（clean / cancel / revert）会把整棵目录删掉。
// 目录没了登记还在，就会一直占工作区名额（上限 200）、列表里留一条点不开的空条目。
// 这里钉住「只摘掉这种自升级临时树」，并且用户自己的项目（哪怕暂时不在盘上）一条都不能动。
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

import { Store, isEvolveCandidateTree } from '../src/main/store'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-evolve-prune-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  return root
}

describe('isEvolveCandidateTree', () => {
  it('只认 tmp/evolve/worktrees 下的路径，Windows 与 POSIX 写法都算', () => {
    expect(isEvolveCandidateTree('E:\\code\\agent\\manbu-agent-workspace\\tmp\\evolve\\worktrees\\pilot-20261212-1010')).toBe(true)
    expect(isEvolveCandidateTree('/home/u/proj/tmp/evolve/worktrees/pilot-20261212-1010')).toBe(true)
    expect(isEvolveCandidateTree('E:\\code\\agent\\manbu-agent-workspace\\pilot\\pilot')).toBe(false)
    // 只是名字里带 tmp 的用户项目不算候选树：删它的登记就等于删用户的工作区。
    expect(isEvolveCandidateTree('E:\\code\\client\\tmp\\projects')).toBe(false)
    expect(isEvolveCandidateTree('/mnt/usb/tmp/evolve')).toBe(false)
  })
})

describe('消失的自升级候选树不再占工作区名额', () => {
  it('目录已删的候选树在启动时被摘掉，会话与其它工作区不受影响', async () => {
    const root = await makeRoot()
    const treePath = join(root, 'tmp', 'evolve', 'worktrees', 'pilot-20261212-1010')
    await mkdir(treePath, { recursive: true })
    const normalPath = join(root, 'my-project')
    await mkdir(normalPath, { recursive: true })

    const first = new Store()
    await first.load()
    await first.addWorkspace(treePath, { activate: false })
    await first.addWorkspace(normalPath, { activate: false })
    const candidateSession = await first.createSession(treePath)
    const normalSession = await first.createSession(normalPath)
    // 脚本收尾：整棵候选目录连 worktree 一起删掉，登记留在 core 里。
    await rm(join(root, 'tmp'), { recursive: true, force: true })

    const second = new Store()
    await second.load()

    const paths = second.workspaces().map((workspace) => workspace.path)
    expect(paths).toContain(normalPath)
    expect(paths.some((path) => isEvolveCandidateTree(path))).toBe(false)
    // 候选树这一轮起的会话跟着走，正常项目的会话一条都不许掉。
    expect(second.session(candidateSession.id)).toBeNull()
    expect(second.session(normalSession.id)?.id).toBe(normalSession.id)
    expect(second.activeWorkspace()).not.toBe(treePath)
  })

  it('目录暂时不在盘上的用户项目保留登记（拔了移动硬盘、网络盘掉线）', async () => {
    const root = await makeRoot()
    const usbPath = join(root, 'offline-project')

    const first = new Store()
    await first.load()
    // 目录还没建就先不登记（addWorkspace 会检查），所以先建后删来复现「拔盘」。
    await mkdir(usbPath, { recursive: true })
    await first.addWorkspace(usbPath, { activate: false })
    await rm(usbPath, { recursive: true, force: true })

    const second = new Store()
    await second.load()

    expect(second.workspaces().map((workspace) => workspace.path)).toContain(usbPath)
  })

  it('清理是幂等的：没有候选树时直接返回空数组，不动任何登记', async () => {
    const root = await makeRoot()
    const normalPath = join(root, 'proj-a')
    await mkdir(normalPath, { recursive: true })

    const store = new Store()
    await store.load()
    await store.addWorkspace(normalPath, { activate: false })
    expect(await store.pruneVanishedEvolveWorktrees()).toEqual([])
    expect(store.workspaces().map((workspace) => workspace.path)).toEqual([normalPath])
  })

  it('目录还在的候选树不动：这一轮可能正在里面写改动', async () => {
    const root = await makeRoot()
    const treePath = join(root, 'tmp', 'evolve', 'worktrees', 'pilot-20261212-1111')
    await mkdir(treePath, { recursive: true })

    const store = new Store()
    await store.load()
    await store.addWorkspace(treePath, { activate: false })
    expect(await store.pruneVanishedEvolveWorktrees()).toEqual([])
    expect(store.workspaces().map((workspace) => workspace.path)).toContain(treePath)
  })
})
