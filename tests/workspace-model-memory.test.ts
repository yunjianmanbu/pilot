/**
 * 工作区记住的会话模型：在一个工作区里选过模型 A 之后，该工作区新建任务默认就是 A，
 * 不影响别的工作区、不盖住系统默认设置，并且真的落盘（重启后仍然生效）。
 *
 * 这条规则的产品含义：用户不必每建一个任务就重选一次模型，但仍然能在任务里手动换。
 */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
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

import { Store } from '../src/main/store'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

interface Fixture {
  store: Store
  /** 主工作区：用户在这里选模型。 */
  workspace: string
  /** 另一个工作区：不该受到影响。 */
  other: string
}

/** 两个独立工作区，全局会话模型是 `primary`。 */
async function setup(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-workspace-model-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  await mkdir(userDataDir, { recursive: true })
  const store = new Store()
  await store.load()
  const first = await mkdir(join(root, 'project'), { recursive: true }).then(() =>
    store.addWorkspace(join(root, 'project'), { activate: false }),
  )
  const second = await mkdir(join(root, 'another'), { recursive: true }).then(() =>
    store.addWorkspace(join(root, 'another'), { activate: false }),
  )
  await store.updateSettings({
    modelResources: [
      {
        id: 'primary',
        label: '主模型',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        enabled: true,
        apiKey: 'sk-personal',
      },
      {
        id: 'second',
        label: '备用模型',
        baseUrl: 'https://api.example.com',
        model: 'other-model',
        enabled: true,
        apiKey: 'sk-other',
      },
    ],
    sessionModelId: 'primary',
  })
  return { store, workspace: first.path, other: second.path }
}

async function coreWorkspaceRecord(path: string): Promise<Record<string, unknown> | undefined> {
  const core = JSON.parse(await readFile(join(userDataDir, 'pilot-core.json'), 'utf8')) as {
    workspaces?: Array<Record<string, unknown>>
  }
  return core.workspaces?.find((record) => record['path'] === path)
}

describe('workspace remembers the chosen session model', () => {
  it('starts a new task in the same workspace with the model that workspace last picked', async () => {
    const { store, workspace } = await setup()
    // 没有选过的工作区仍跟随全局。
    const first = await store.createSession(workspace)
    expect(first.sessionModelId).toBe('')
    expect(store.sessionModelTarget(first.id)?.model).toBe('deepseek-chat')

    await store.setSessionModel(first.id, 'second')
    const next = await store.createSession(workspace)
    expect(next.sessionModelId).toBe('second')
    expect(store.sessionModelTarget(next.id)?.model).toBe('other-model')
    // 系统默认没有被改动：别的会话（含别的任务）仍跟随全局。
    expect(store.sessionModelTarget()?.model).toBe('deepseek-chat')
  })

  it('keeps the memory per workspace instead of making it a new global default', async () => {
    const { store, workspace, other } = await setup()
    const task = await store.createSession(workspace)
    await store.setSessionModel(task.id, 'second')

    const elsewhere = await store.createSession(other)
    expect(elsewhere.sessionModelId).toBe('')
    expect(store.sessionModelTarget(elsewhere.id)?.model).toBe('deepseek-chat')

    // 另一个工作区选了自己的模型，不会覆盖第一个工作区的记忆。
    await store.setSessionModel(elsewhere.id, 'primary')
    const again = await store.createSession(workspace)
    expect(again.sessionModelId).toBe('second')
  })

  it('forgets the memory when the task goes back to following the global model', async () => {
    const { store, workspace } = await setup()
    const task = await store.createSession(workspace)
    await store.setSessionModel(task.id, 'second')
    await store.setSessionModel(task.id, '')

    const next = await store.createSession(workspace)
    expect(next.sessionModelId).toBe('')
    expect(store.sessionModelTarget(next.id)?.model).toBe('deepseek-chat')
  })

  it('writes the memory to disk and reads it back after a restart', async () => {
    const { store, workspace } = await setup()
    const task = await store.createSession(workspace)
    await store.setSessionModel(task.id, 'second')

    // 1) 磁盘上真的有这条记忆（只写不读的字段在这里会露馅）。
    expect((await coreWorkspaceRecord(workspace))?.['sessionModelId']).toBe('second')

    // 2) 冷启动（新 Store 只靠磁盘）后新建任务仍然默认用它。
    const reloaded = new Store()
    await reloaded.load()
    const next = await reloaded.createSession(workspace)
    expect(next.sessionModelId).toBe('second')
  })

  it('falls back to the global model when the remembered resource was removed or disabled', async () => {
    const { store, workspace } = await setup()
    const task = await store.createSession(workspace)
    await store.setSessionModel(task.id, 'second')

    await store.updateSettings({
      modelResources: [
        {
          id: 'primary',
          label: '主模型',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-chat',
          enabled: true,
          apiKey: 'sk-personal',
        },
        {
          id: 'second',
          label: '备用模型',
          baseUrl: 'https://api.example.com',
          model: 'other-model',
          enabled: false,
          apiKey: 'sk-other',
        },
      ],
    })

    const next = await store.createSession(workspace)
    expect(next.sessionModelId).toBe('')
    expect(store.sessionModelTarget(next.id)?.model).toBe('deepseek-chat')
  })

  it('does not let a review session rewrite the workspace memory', async () => {
    const { store, workspace } = await setup()
    const task = await store.createSession(workspace)
    await store.setSessionModel(task.id, 'second')

    const review = await store.createSession(workspace, {
      kind: 'review',
      review: { roots: [{ name: 'project', path: workspace }], sessions: 'workspace' },
    })
    // 复盘会话本身从全局出发，且在那里选模型不会污染工作区记忆。
    expect(review.sessionModelId).toBe('')
    await store.setSessionModel(review.id, 'primary')
    const next = await store.createSession(workspace)
    expect(next.sessionModelId).toBe('second')
  })

  it('remembers on the main workspace even when tasks live in their own folder', async () => {
    const { store, workspace } = await setup()
    // 「每个任务一个文件夹」只对默认工作区生效：先把这个工作区设成默认工作区。
    await store.updateSettings({ defaultWorkspacePath: workspace })
    await store.updateSettings({ taskFolderMode: true })
    const task = await store.createSession(workspace)
    // 任务会话落在 TASK-* 子目录里，但记忆必须写回主工作区。
    expect(task.workspacePath.startsWith(workspace)).toBe(true)
    expect(task.workspacePath).not.toBe(workspace)

    await store.setSessionModel(task.id, 'second')
    const next = await store.createSession(workspace)
    expect(next.sessionModelId).toBe('second')
    expect((await coreWorkspaceRecord(workspace))?.['sessionModelId']).toBe('second')
  })
})
