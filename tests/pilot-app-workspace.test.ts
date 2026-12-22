/**
 * `pilot_app` 的工作区管理动作：创建 / 改名 / 改路径 / 删除。
 *
 * 要证明的事与 `pilot-app-tool.test.ts` 相同，另加一条硬约束：
 * 删除工作区在权限层被强制要求审批——任何档位（含全部自动）与 allow 规则都绕不过。
 */
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalMode, PermissionRules, RunEvent } from '../src/shared/types'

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

const hub = vi.hoisted(() => ({ listeners: [] as Array<(event: unknown) => void> }))

vi.mock('../src/main/diagnostics', () => ({
  observeEvents: (listener: (event: unknown) => void) => {
    hub.listeners.push(listener)
    return () => {
      const index = hub.listeners.indexOf(listener)
      if (index >= 0) hub.listeners.splice(index, 1)
    }
  },
  broadcast: () => undefined,
}))

import { Store } from '../src/main/store'
import { createPilotAppHost } from '../src/main/agent/app-bridge'
import { runAppTool } from '../src/main/agent/tools/app'
import { pilotTools } from '../src/main/agent/tools'
import { PILOT_APP } from '../src/main/agent/tools/spec'
import { evaluatePermission } from '../src/main/agent/permissions'
import { resolveToolPolicy } from '../src/main/agent/permission-policy'
import { defaults } from '../src/main/store-schema'
import type { ToolHost } from '../src/main/agent/tools/spec'

const cleanups: string[] = []
let root = ''
let workspacePath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-app-workspace-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  workspacePath = join(root, 'workspace')
  await mkdir(workspacePath, { recursive: true })
})

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

/**
 * `crossRoots` 模拟「用户当场授权跨工作区」（workspace-grant.ts 的语义）：
 * 普通会话删别的工作区前，该工作区得在这份授权根里，否则会被边界拒绝。
 */
async function harness(crossRoots: string[] = []) {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path, { title: '第一个会话' })
  const events: RunEvent[] = []
  const app = createPilotAppHost({
    store,
    broadcast: (event) => events.push(event),
    applyTheme: () => undefined,
    checkpointRoot: join(userDataDir, 'checkpoints'),
    sessionId: session.id,
  })
  const host: ToolHost = {
    root: workspace.path,
    sessionId: session.id,
    remember: async () => ({ id: 'mem-1' }),
    updatePlan: () => {},
    proposeSelfUpdate: async () => ({ version: 1 }),
    pilotApp: app,
    // 正式宿主会把已登记工作区清单交给边界判断：别的已注册工作区对普通会话是跨区。
    workspaces: () => store.workspaces().map((entry) => ({ path: entry.path, name: entry.name })),
    ...(crossRoots.length > 0 ? { crossWorkspaceRoots: () => crossRoots } : {}),
  }
  return { store, host, events, sessionId: session.id }
}

const exists = async (path: string) =>
  await stat(path)
    .then(() => true)
    .catch(() => false)

describe('pilot_app 工作区管理', () => {
  it('schema 暴露 name / deleteFiles，且动作清单含四个新动作', () => {
    const tool = pilotTools.find((entry) => entry.name === PILOT_APP)
    const schema = tool?.inputSchema as { properties?: Record<string, unknown> }
    expect(Object.keys(schema.properties ?? {})).toEqual(
      expect.arrayContaining(['name', 'deleteFiles', 'workspacePath', 'targetPath']),
    )
    for (const action of [
      'create-workspace',
      'rename-workspace',
      'update-workspace-path',
      'delete-workspace',
    ]) {
      expect(String(tool?.description ?? '')).toContain(action)
    }
  })

  it('create-workspace 建目录并登记、不抢当前工作区，重启后仍在', async () => {
    const h = await harness()
    const target = join(root, 'new-project')
    const result = await runAppTool(
      PILOT_APP,
      { action: 'create-workspace', workspacePath: target, name: '新项目' },
      h.host,
    )
    expect(result?.ok).toBe(true)
    expect(await exists(target)).toBe(true)
    expect(h.store.workspaces().some((entry) => entry.name === '新项目')).toBe(true)
    expect(h.store.activeWorkspace()).toBe(workspacePath)
    expect(h.events.some((event) => event.type === 'workspace.changed')).toBe(true)

    const restarted = new Store()
    await restarted.load()
    expect(restarted.workspaces().some((entry) => entry.name === '新项目')).toBe(true)
  })

  it('rename-workspace 只改显示名，不重命名磁盘目录', async () => {
    const h = await harness()
    const result = await runAppTool(
      PILOT_APP,
      { action: 'rename-workspace', workspacePath, name: '改过的名字' },
      h.host,
    )
    expect(result?.ok).toBe(true)
    expect(h.store.workspaces().find((entry) => entry.path === workspacePath)?.name).toBe(
      '改过的名字',
    )
    expect(await exists(workspacePath)).toBe(true)
    expect(h.events.some((event) => event.type === 'workspace.changed')).toBe(true)

    const restarted = new Store()
    await restarted.load()
    expect(restarted.workspaces().find((entry) => entry.path === workspacePath)?.name).toBe(
      '改过的名字',
    )
  })

  it('update-workspace-path 把登记与会话指向新目录，并广播刷新', async () => {
    const h = await harness()
    const target = join(root, 'moved-project')
    await mkdir(target, { recursive: true })
    const result = await runAppTool(
      PILOT_APP,
      { action: 'update-workspace-path', workspacePath, targetPath: target },
      h.host,
    )
    expect(result?.ok).toBe(true)
    expect(h.store.workspaces().some((entry) => entry.path === workspacePath)).toBe(false)
    expect(h.store.workspaces().some((entry) => entry.path === target)).toBe(true)
    expect(h.store.session(h.sessionId)?.workspacePath).toBe(target)
    const types = h.events.map((event) => event.type)
    expect(types).toContain('workspace.changed')
    expect(types).toContain('sessions.changed')

    const restarted = new Store()
    await restarted.load()
    expect(restarted.session(h.sessionId)?.workspacePath).toBe(target)
  })

  it('delete-workspace 默认只移除登记，磁盘目录保留', async () => {
    const extra = join(root, 'extra-project')
    const h = await harness([root])
    await mkdir(extra, { recursive: true })
    await h.store.addWorkspace(extra, { activate: false })
    await h.store.save()

    const result = await runAppTool(
      PILOT_APP,
      { action: 'delete-workspace', workspacePath: extra },
      h.host,
    )
    expect(result?.ok).toBe(true)
    expect(h.store.workspaces().some((entry) => entry.path === extra)).toBe(false)
    expect(await exists(extra)).toBe(true)
    expect(h.events.some((event) => event.type === 'workspace.changed')).toBe(true)

    const restarted = new Store()
    await restarted.load()
    expect(restarted.workspaces().some((entry) => entry.path === extra)).toBe(false)
  })

  it('delete-workspace 在 deleteFiles=true 时才删除磁盘目录', async () => {
    const extra = join(root, 'throwaway-project')
    const h = await harness([root])
    await mkdir(extra, { recursive: true })
    await h.store.addWorkspace(extra, { activate: false })
    await h.store.save()

    const result = await runAppTool(
      PILOT_APP,
      { action: 'delete-workspace', workspacePath: extra, deleteFiles: true },
      h.host,
    )
    expect(result?.ok).toBe(true)
    expect(await exists(extra)).toBe(false)
  })

  it('最后一个工作区拒绝删除', async () => {
    const h = await harness()
    await expect(
      runAppTool(PILOT_APP, { action: 'delete-workspace', workspacePath }, h.host),
    ).rejects.toThrow(/至少要保留一个工作区/)
  })

  it('工作区外（未登记且非自己）的删除 / 改路径也被边界拒绝', async () => {
    const h = await harness()
    const other = join(root, 'other-workspace')
    await mkdir(other, { recursive: true })
    await h.store.addWorkspace(other, { activate: false })
    await h.store.save()
    await expect(
      runAppTool(PILOT_APP, { action: 'delete-workspace', workspacePath: other }, h.host),
    ).rejects.toThrow(/工作区/)
  })
})

describe('delete-workspace 的审批硬约束', () => {
  const tool = pilotTools.find((entry) => entry.name === PILOT_APP)!
  const baseRules = (overrides: Partial<PermissionRules> = {}): PermissionRules => ({
    allow: [],
    ask: [],
    deny: [],
    ...overrides,
  })
  const call = (args: Record<string, unknown>) => ({
    id: 'call-1',
    name: PILOT_APP,
    arguments: { action: 'delete-workspace', workspacePath, ...args },
  })
  const verdict = (mode: ApprovalMode, rules: PermissionRules = baseRules()) =>
    evaluatePermission({
      mode,
      tool,
      call: call({}),
      workspacePath,
      rules,
      sandboxed: false,
      sandboxAutoAllow: true,
    })

  it('全部自动 / 手动 / 接受编辑档位都强制 ask，and allow 规则也绕不过', () => {
    for (const mode of ['auto', 'manual', 'ask', 'acceptEdits'] as ApprovalMode[]) {
      const v = verdict(mode, baseRules({ allow: ['pilot_app', 'pilot_app(delete-workspace)'] }))
      expect(v.action, mode).toBe('ask')
      expect(v.source, mode).toBe('protected')
    }
  })

  it('plan / dontAsk 档位直接拒绝，不静默执行', () => {
    expect(verdict('plan').action).toBe('deny')
    expect(verdict('dontAsk').action).toBe('deny')
  })

  it('create / rename / update-path 在全部自动档位下不受影响（直接 allow）', () => {
    for (const action of ['create-workspace', 'rename-workspace', 'update-workspace-path']) {
      const v = evaluatePermission({
        mode: 'auto',
        tool,
        call: { id: 'call-2', name: PILOT_APP, arguments: { action, workspacePath } },
        workspacePath,
        rules: baseRules(),
        sandboxed: false,
        sandboxAutoAllow: true,
      })
      expect(v.action, action).toBe('allow')
    }
  })

  it('策略层 resolveToolPolicy 对全部自动模式仍返回 ask（不被分类器或授权升级）', async () => {
    const settings = defaults().settings
    const decision = await resolveToolPolicy({
      tool,
      call: call({}),
      review: null,
      approvalMode: () => 'auto' as ApprovalMode,
      workspacePath,
      settings: { ...settings, defaultApprovalMode: 'auto' },
      sandboxEnabled: false,
      learningEnabled: false,
      classify: async () => ({ decision: 'allow' as const, reason: 'test', failed: false }),
      classifierModel: 'test-model',
      prompt: 'test',
      transcript: () => [],
      signal: new AbortController().signal,
      onClassifierAllow: () => undefined,
      onClassifierBlock: () => ({ consecutive: 0, total: 0, pause: false }),
      onPauseAllAuto: async () => undefined,
    })
    expect(decision.decision).toBe('ask')
    expect(String(decision.reason ?? '')).toContain('确认')
  })
})
