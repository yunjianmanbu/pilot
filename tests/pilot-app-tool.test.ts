/**
 * `pilot_app`：会话操作 Pilot 自己（改名、切会话、搜索、主题、通知、导入包）。
 *
 * 两件事必须证明，否则这个工具只是「看起来能用」：
 *   1. 副作用真的落到磁盘并能重启回显 —— 改名只改内存的话用户重启就丢了；
 *   2. 界面收到该收的事件 —— 只改主进程状态时用户看到的是「说了没反应」。
 * 所以每条写操作都断言广播事件，改名再额外走一遍「磁盘字节 → 新 Store」。
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunEvent } from '../src/shared/types'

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

/** 主进程广播出去的 run 事件：这里替身掉 diagnostics，只记下要断言的类型。 */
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
import { normalizePackScope } from '../src/shared/workspace-pack'
import { writeWorkspacePack } from '../src/main/workspace-pack'
import { PILOT_APP } from '../src/main/agent/tools/spec'
import type { ToolHost } from '../src/main/agent/tools/spec'

const cleanups: string[] = []
let root = ''
let workspacePath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-app-tool-'))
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

interface Harness {
  store: Store
  host: ToolHost
  events: RunEvent[]
  themes: string[]
  sessionId: string
  otherSessionId: string
  stubHost: (overrides?: Partial<ToolHost>) => ToolHost
}

async function harness(): Promise<Harness> {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path, { title: '第一个会话' })
  const other = await store.createSession(workspace.path, { title: '第二个会话' })
  await store.addMessage(other.id, {
    id: 'm-1',
    role: 'user',
    content: '帮我看看中继器为什么断线',
    createdAt: new Date().toISOString(),
  })
  const events: RunEvent[] = []
  const themes: string[] = []
  const app = createPilotAppHost({
    store,
    broadcast: (event) => events.push(event),
    applyTheme: (theme) => themes.push(theme),
    checkpointRoot: join(userDataDir, 'checkpoints'),
    sessionId: session.id,
  })
  // ToolHost 里 remember / updatePlan / proposeSelfUpdate 是必需成员（记忆、计划、自我进化都在
  // 正式宿主上提供）。这个用例只关心 pilot_app 的几个动作，给成最小可用的桩即可。
  const stubHost = (overrides: Partial<ToolHost> = {}): ToolHost => ({
    root: workspace.path,
    sessionId: session.id,
    remember: async () => ({ id: 'mem-1' }),
    updatePlan: () => {},
    proposeSelfUpdate: async () => ({ version: 1 }),
    ...overrides,
  })
  return {
    store,
    host: stubHost({ pilotApp: app }),
    stubHost,
    events,
    themes,
    sessionId: session.id,
    otherSessionId: other.id,
  }
}

/**
 * 磁盘上的会话分片字节：证明改名真的写进文件，而不只是内存里改了。
 * core 只存索引与设置（v2 起会话按 shard 存），所以这里读 `sessions/` 目录。
 */
async function shardText(): Promise<string> {
  const dir = join(userDataDir, 'sessions')
  const files = await readdir(dir)
  const parts = await Promise.all(files.map((file) => readFile(join(dir, file), 'utf8')))
  return parts.join('\n')
}

describe('pilot_app 工具', () => {
  it('已注册到模型可见的工具列表里，且是控制类工具', () => {
    const tool = pilotTools.find((entry) => entry.name === PILOT_APP)
    expect(tool).toBeDefined()
    expect(tool?.risk).toBe('control')
    const schema = tool?.inputSchema as { required?: string[]; properties?: Record<string, unknown> }
    expect(schema.required).toEqual(['action'])
    expect(Object.keys(schema.properties ?? {})).toContain('sessionId')
  })

  it('改名落到磁盘、重启后回显，并广播会话列表刷新', async () => {
    const h = await harness()
    const result = await runAppTool(
      PILOT_APP,
      { action: 'rename-session', title: '中继排障记录' },
      h.host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.output).toContain('中继排障记录')

    expect(await shardText()).toContain('中继排障记录')
    const restarted = new Store()
    await restarted.load()
    expect(restarted.session(h.sessionId)?.title).toBe('中继排障记录')

    const types = h.events.map((event) => event.type)
    expect(types).toContain('sessions.changed')
    expect(types).toContain('session.changed')
  })

  it('切会话时广播 session.activated，主进程 activeSession 同步', async () => {
    const h = await harness()
    const result = await runAppTool(
      PILOT_APP,
      { action: 'open-session', sessionId: h.otherSessionId },
      h.host,
    )
    expect(result?.ok).toBe(true)
    const activated = h.events.find((event) => event.type === 'session.activated')
    expect(activated).toEqual({
      type: 'session.activated',
      sessionId: h.otherSessionId,
      workspacePath,
    })
    expect(h.store.activeSession()).toBe(h.otherSessionId)
  })

  it('切主题既广播 settings.changed 也换原生窗口配色', async () => {
    const h = await harness()
    const result = await runAppTool(PILOT_APP, { action: 'set-theme', theme: 'light' }, h.host)
    expect(result?.output).toContain('浅色')
    expect(h.themes).toEqual(['light'])
    expect(h.events.some((event) => event.type === 'settings.changed')).toBe(true)
    expect(h.store.settingsView().theme).toBe('light')
  })

  it('搜索会话命中消息正文', async () => {
    const h = await harness()
    const result = await runAppTool(
      PILOT_APP,
      { action: 'search-sessions', query: '中继器' },
      h.host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.output).toContain(h.otherSessionId)
    expect(result?.output).toContain('中继器')
  })

  it('列出会话与工作区时报告真实数量', async () => {
    const h = await harness()
    const sessions = await runAppTool(PILOT_APP, { action: 'list-sessions' }, h.host)
    expect(sessions?.output).toContain('第一个会话')
    expect(sessions?.output).toContain('第二个会话')
    const workspaces = await runAppTool(PILOT_APP, { action: 'list-workspaces' }, h.host)
    expect(workspaces?.output).toContain('2 个会话')
  })

  it('新建会话后广播刷新并切过去', async () => {
    const h = await harness()
    const result = await runAppTool(PILOT_APP, { action: 'new-session', title: '第三个' }, h.host)
    expect(result?.output).toContain('第三个')
    expect(h.store.sessions(workspacePath).some((item) => item.title === '第三个')).toBe(true)
    expect(h.events.some((event) => event.type === 'sessions.changed')).toBe(true)
  })

  it('读通知时能拿到主进程广播过的提示', async () => {
    const h = await harness()
    // 主进程那边的通知只活在广播里：这里把一条 notice 推进观察者。
    for (const listener of hub.listeners) {
      listener({ type: 'notice', level: 'warn', message: '中继器未连接', topic: 'companion' })
    }
    const result = await runAppTool(PILOT_APP, { action: 'read-notices' }, h.host)
    expect(result?.output).toContain('中继器未连接')
    expect(result?.output).toContain('WARN/companion')
  })

  it('导入不存在的包时报错而不是假装成功', async () => {
    const h = await harness()
    await expect(
      runAppTool(
        PILOT_APP,
        { action: 'import-workspace-pack', filePath: join(root, 'missing.pilotpack.zip') },
        h.host,
      ),
    ).rejects.toThrow(/导入失败/)
  })

  it('导入真实工作区包：文件落盘、会话重映射、列表可刷新，重启后仍在', async () => {
    const h = await harness()
    await writeFile(join(workspacePath, 'README.md'), '# demo\n')
    const scope = normalizePackScope({
      sessions: true,
      files: true,
      settings: false,
      secrets: false,
      checkpoints: false,
    })
    const packPath = join(root, 'demo.pilotpack.zip')
    await writeWorkspacePack({
      snapshot: h.store.workspacePackSnapshot(workspacePath, scope),
      scope,
      manifest: {
        createdAt: new Date().toISOString(),
        appVersion: '1.5.4',
        platform: 'win32',
        workspace: { name: 'demo', path: workspacePath },
        origin: 'test-host',
      },
      workspacePath,
      checkpointRoot: join(userDataDir, 'checkpoints'),
      target: packPath,
    })

    const targetPath = join(root, 'imported-demo')
    const result = await runAppTool(
      PILOT_APP,
      { action: 'import-workspace-pack', filePath: packPath, targetPath },
      h.host,
    )
    expect(result?.ok).toBe(true)
    expect(result?.output).toContain('已导入到')

    // 新工作区进了列表（侧栏的数据源就是 workspaces()）。
    expect(h.store.workspaces().map((entry) => entry.path)).toContain(targetPath)
    // 同源包里的会话 id 与本机那份重复：导入时必须重映射，不能顶掉原来的会话。
    const imported = h.store.sessions(targetPath)
    expect(imported.map((entry) => entry.title).sort()).toEqual(['第一个会话', '第二个会话'])
    expect(imported.some((entry) => entry.id === h.sessionId)).toBe(false)
    const bodies = imported.flatMap((entry) =>
      (h.store.session(entry.id)?.messages ?? []).map((message) => message.content),
    )
    expect(bodies.join('\n')).toContain('中继器为什么断线')
    // 工作区文件真的写到目标目录，而不是只写进了 store。
    expect(await readFile(join(targetPath, 'README.md'), 'utf8')).toBe('# demo\n')
    // 界面收到「该工作区会话变了」，否则列表要等用户手动切过去才刷新。
    expect(
      h.events.some(
        (event) => event.type === 'sessions.changed' && event.workspacePath === targetPath,
      ),
    ).toBe(true)
    // 重启回显：导入结果必须落盘。
    const restarted = new Store()
    await restarted.load()
    expect(restarted.workspaces().map((entry) => entry.path)).toContain(targetPath)
    expect(restarted.sessions(targetPath)).toHaveLength(2)
  })

  it('未知动作与缺参数都给出可读错误', async () => {
    const h = await harness()
    await expect(runAppTool(PILOT_APP, { action: 'delete-session' }, h.host)).rejects.toThrow(
      /未知的 action/,
    )
    await expect(runAppTool(PILOT_APP, { action: 'rename-session' }, h.host)).rejects.toThrow(
      /title/,
    )
  })

  it('宿主没接应用层（只读评审）时明确报不可用', async () => {
    const h = await harness()
    await expect(
      runAppTool(PILOT_APP, { action: 'overview' }, h.stubHost()),
    ).rejects.toThrow(/不能操作 Pilot 界面/)
  })
})
