/**
 * 手机端「新建任务」的落点。
 *
 * 桌面端的「新建任务」早就落到默认工作区（`default-workspace.test.ts`），手机端
 * 却要玩家先选目录：只有 `workspaces.list` 回传默认工作区、`sessions.create` 在
 * 没带路径时优先用它，手机才能一拍即用。这里把这两条契约钉住。
 *
 * 用最小 host 替身而不是真 Store：这两个函数只读 store 的四个方法，目录创建与
 * 落盘由 store 自己的测试覆盖。
 */
import { describe, expect, it } from 'vitest'
import { createSession } from '../src/main/companion/handlers/views'
import { handleWorkspaceRequest } from '../src/main/companion/handlers/workspace'
import type { CompanionServer } from '../src/main/companion/server'

const PREFERRED = 'C:\\Users\\me\\Documents\\Pilot'
const OTHER = 'C:\\Users\\me\\work\\other'

function fakeHost(options: {
  workspaces: string[]
  defaultPath?: string | null
  activePath?: string | null
  created?: string[]
}): CompanionServer {
  const created = options.created ?? []
  return {
    options: {
      store: {
        workspaces: () => options.workspaces.map((path) => ({ path, name: path })),
        defaultWorkspacePath: () => options.defaultPath ?? null,
        activeWorkspace: () => options.activePath ?? null,
        phoneRoots: () => [],
        createSession: async (path: string) => {
          created.push(path)
          return { id: 'session-1', workspacePath: path }
        },
      },
    },
  } as unknown as CompanionServer
}

async function createdPath(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<string> {
  const session = (await createSession(host, params)) as unknown as { workspacePath: string }
  return session.workspacePath
}

describe('手机端新建任务的落点', () => {
  it('workspaces.list 回传设置里的默认工作区', async () => {
    const host = fakeHost({
      workspaces: [OTHER, PREFERRED],
      defaultPath: PREFERRED,
      activePath: OTHER,
    })
    const data = (await handleWorkspaceRequest(
      host,
      'workspaces.list',
      {},
      {} as never,
    )) as { defaultWorkspacePath: string }

    expect(data.defaultWorkspacePath).toBe(PREFERRED)
  })

  it('默认工作区失效时回传当前工作区，手机端不会拿到空串', async () => {
    const host = fakeHost({ workspaces: [OTHER], defaultPath: null, activePath: OTHER })
    const data = (await handleWorkspaceRequest(
      host,
      'workspaces.list',
      {},
      {} as never,
    )) as { defaultWorkspacePath: string }

    expect(data.defaultWorkspacePath).toBe(OTHER)
  })

  it('sessions.create 不带路径时落到默认工作区，而不是最近打开的那个', async () => {
    const host = fakeHost({
      workspaces: [OTHER, PREFERRED],
      defaultPath: PREFERRED,
      activePath: OTHER,
    })

    expect(await createdPath(host, {})).toBe(PREFERRED)
  })

  it('明确指定了工作区就按指定的来', async () => {
    const host = fakeHost({
      workspaces: [OTHER, PREFERRED],
      defaultPath: PREFERRED,
      activePath: PREFERRED,
    })

    expect(await createdPath(host, { workspacePath: OTHER })).toBe(OTHER)
  })

  it('默认工作区没了才退回当前工作区', async () => {
    const host = fakeHost({
      workspaces: [OTHER, PREFERRED],
      defaultPath: null,
      activePath: OTHER,
    })

    expect(await createdPath(host, {})).toBe(OTHER)
  })

  it('空白路径当成没传，仍然落默认工作区', async () => {
    const host = fakeHost({
      workspaces: [OTHER, PREFERRED],
      defaultPath: PREFERRED,
      activePath: OTHER,
    })

    expect(await createdPath(host, { workspacePath: '   ' })).toBe(PREFERRED)
  })
})
