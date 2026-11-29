import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RunEvent } from '../src/shared/types'
import { MAX_SELF_HEAL_RECORDS, type SelfHealRecord } from '../src/shared/self-heal'

let userDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getLocale: () => 'zh-CN',
    getVersion: () => '0.0.0-test',
    getName: () => 'Pilot',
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
import { CORE_FILE } from '../src/main/session-store'
import { MAX_HEAL_ATTEMPTS, SelfHealService } from '../src/main/self-heal'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(root)
  return root
}

/** 真的落盘的 store：服务与 schema 清洗都走真实实现。 */
async function setupStore(): Promise<Store> {
  const root = await tempDir('pilot-self-heal-')
  userDataDir = join(root, 'user-data')
  const store = new Store()
  await store.load()
  return store
}

function harness(store: Store, options: { startFails?: boolean } = {}) {
  const events: RunEvent[] = []
  const prompts: string[] = []
  const workspaces: string[] = []
  let clock = 0
  const service = new SelfHealService({
    store,
    emit: (event) => events.push(event),
    startSession: async (workspacePath, prompt) => {
      workspaces.push(workspacePath)
      prompts.push(prompt)
      if (options.startFails) throw new Error('模型密钥未配置')
      return { sessionId: 'heal-session-1', queued: false }
    },
    // 固定时钟：冷却窗口的判定要能被测试精确控制。
    now: () => new Date(1_700_000_000_000 + clock),
  })
  return {
    service,
    events,
    prompts,
    workspaces,
    advance: (ms: number) => {
      clock += ms
    },
  }
}

async function proposeOnce(service: SelfHealService, workspacePath: string, error = 'error TS2322: 类型不匹配') {
  return service.propose({ sessionId: 'session-1', runId: 'run-1', workspacePath, error })
}

describe('SelfHealService propose', () => {
  it('records a pending proposal and pushes it to the renderer', async () => {
    const store = await setupStore()
    const workspace = await tempDir('pilot-heal-ws-')
    const { service, events } = harness(store)

    const record = await proposeOnce(service, workspace)
    expect(record).toMatchObject({ status: 'pending', kind: 'type', attempts: 0, source: 'runner' })
    expect(record?.workspace).toBe(workspace.replace(/\\/g, '/').split('/').pop())
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'self-heal.proposed' })

    // 落盘：重启后仍能看到待确认的提案。
    const reloaded = new Store()
    await reloaded.load()
    expect(reloaded.selfHealRecords()).toHaveLength(1)
    expect(reloaded.selfHealRecords()[0]).toMatchObject({ id: record?.id, status: 'pending' })
  })

  it('keeps quiet when the same error shows up again inside the cooldown window', async () => {
    const store = await setupStore()
    const workspace = await tempDir('pilot-heal-ws-')
    const { service, events, advance } = harness(store)

    expect(await proposeOnce(service, workspace)).not.toBeNull()
    advance(60_000)
    expect(await proposeOnce(service, workspace)).toBeNull()
    // 冷却只看同一句错误：换了报错就应当重新提。
    expect(await proposeOnce(service, workspace, 'vite build failed: cannot resolve ./x')).not.toBeNull()
    // 过了窗口，同一句错误可以再提一次。
    advance(10 * 60 * 1000)
    expect(await proposeOnce(service, workspace)).not.toBeNull()
    expect(events.filter((event) => event.type === 'self-heal.proposed')).toHaveLength(3)
  })

  it('never proposes a heal for a provider failure', async () => {
    // 真跑回归：隔离实例里用失效密钥跑一轮，401 变成了一条 pending 提案并弹框，
    // 修复步骤还是「先看日志定位抛错的那一行」。改代码修不好一个失效的密钥，
    // 这里从服务层句柄看：不提、不落盘、不发事件。
    const store = await setupStore()
    const workspace = await tempDir('pilot-heal-ws-')
    const { service, events } = harness(store)

    const record = await service.propose({
      sessionId: 'session-1',
      runId: 'run-1',
      workspacePath: workspace,
      error:
        'DeepSeek rejected the API key (401). Check it in Settings. Authentication Fails, Your api key: ****test is invalid',
    })

    expect(record).toBeNull()
    expect(events).toHaveLength(0)
    expect(store.selfHealRecords()).toHaveLength(0)
  })

  it('stops proposing once this workspace already failed to heal twice', async () => {
    const store = await setupStore()
    const workspace = await tempDir('pilot-heal-ws-')
    const { service, advance } = harness(store)

    for (let index = 0; index < MAX_HEAL_ATTEMPTS; index += 1) {
      const record = await proposeOnce(service, workspace, `error TS1005: 第 ${index} 次`)
      expect(record).not.toBeNull()
      await service.decline(record!.id)
      await store.updateSelfHealRecord(record!.id, { status: 'failed' })
      advance(11 * 60 * 1000)
    }
    expect(await proposeOnce(service, workspace, 'error TS9999: 第三次')).toBeNull()
  })

  it('ignores cancelled, paused and unrecoverable runs', async () => {
    const store = await setupStore()
    const workspace = await tempDir('pilot-heal-ws-')
    const { service } = harness(store)
    const base = { sessionId: 's', runId: 'r', workspacePath: workspace }

    expect(await service.propose({ ...base, error: 'x', cancelled: true })).toBeNull()
    expect(await service.propose({ ...base, error: 'x', paused: true })).toBeNull()
    expect(await service.propose({ ...base, error: 'context length exceeded' })).toBeNull()
    expect(store.selfHealRecords()).toHaveLength(0)
  })
})

describe('SelfHealService confirm / decline / settle', () => {
  it('starts a fix session in the failed workspace and settles as healed', async () => {
    const store = await setupStore()
    const workspace = await tempDir('pilot-heal-ws-')
    const { service, prompts, events } = harness(store)
    const record = await proposeOnce(service, workspace)

    const running = await service.confirm(record!.id)
    expect(running).toMatchObject({ status: 'running', healSessionId: 'heal-session-1', attempts: 1 })
    // 交给修复会话的是「先复现 → 最小改动 → 重跑验证」的指令，不是一段源码补丁。
    expect(prompts[0]).toContain('【自愈】')
    expect(prompts[0]).toContain('不要提交、不要发布')

    await service.settle('heal-session-1', 'completed', '改了 src/a.ts，tsc 通过')
    const settled = store.selfHealRecords()[0]!
    expect(settled).toMatchObject({ status: 'healed', outcome: '改了 src/a.ts，tsc 通过' })
    expect(settled.finishedAt).toBeTruthy()
    expect(events.map((event) => event.type)).toEqual([
      'self-heal.proposed',
      'self-heal.changed',
      'self-heal.changed',
    ])
  })

  it('marks the record failed when the fix session itself fails', async () => {
    const store = await setupStore()
    const workspace = await tempDir('pilot-heal-ws-')
    const { service } = harness(store)
    const record = await proposeOnce(service, workspace)
    await service.confirm(record!.id)

    await service.settle('heal-session-1', 'failed', '')
    expect(store.selfHealRecords()[0]!).toMatchObject({ status: 'failed' })
    expect(store.selfHealRecords()[0]!.outcome).toContain('failed')

    // 不是自己跟踪的会话不该被改写：用户手动开的会话不是修复会话。
    await service.settle('someone-else', 'completed', '无关结论')
    expect(store.selfHealRecords()[0]!.status).toBe('failed')
  })

  it('opens the failed workspace before starting, so a record from a previous run still heals', async () => {
    const store = await setupStore()
    const workspace = await tempDir('pilot-heal-ws-')
    const { service, workspaces } = harness(store)
    const record = await proposeOnce(service, workspace)
    // 真实桌面实例里的那条路径：目录还在，但重启后没打开过这个工作区，
    // createSession 会抛 Workspace is not open，用户就只收到一句内部英文错误。
    expect(store.workspaces().some((entry) => entry.path === workspace)).toBe(false)

    const running = await service.confirm(record!.id)
    expect(running).toMatchObject({ status: 'running', attempts: 1 })
    expect(running?.outcome).toBeUndefined()
    // 工作区被补登记，且交给修复会话的是规范化后的路径。
    expect(store.workspaces().some((entry) => entry.path === workspaces[0])).toBe(true)
    // 自愈在后台修，不该抢用户当前打开的工作区。
    expect(store.activeWorkspace()).not.toBe(workspaces[0])
  })

  it('records why a fix session could not be opened', async () => {
    const store = await setupStore()
    const workspace = await tempDir('pilot-heal-ws-')
    const { service } = harness(store, { startFails: true })
    const record = await proposeOnce(service, workspace)

    const failed = await service.confirm(record!.id)
    expect(failed).toMatchObject({ status: 'failed', attempts: 1 })
    expect(failed?.outcome).toContain('没能开出修复会话')
  })

  it('skips a proposal whose workspace is gone, and remembers a decline', async () => {
    const store = await setupStore()
    const workspace = await tempDir('pilot-heal-ws-')
    const { service } = harness(store)
    const record = await proposeOnce(service, workspace)
    await rm(workspace, { recursive: true, force: true })

    const skipped = await service.confirm(record!.id)
    expect(skipped).toMatchObject({ status: 'skipped' })
    expect(skipped?.outcome).toContain('工作区已不存在')

    // 第二段：拒绝也是终态，重复点不会把它改回 pending。
    const other = await proposeOnce(service, await tempDir('pilot-heal-ws2-'), 'vite build failed')
    expect(await service.decline(other!.id)).toMatchObject({ status: 'declined' })
    expect(await service.confirm(other!.id)).toMatchObject({ status: 'declined' })
  })
})

describe('Store self-heal records', () => {
  it('keeps the newest MAX_SELF_HEAL_RECORDS entries across reloads', async () => {
    const store = await setupStore()
    for (let index = 0; index < MAX_SELF_HEAL_RECORDS + 5; index += 1) {
      await store.addSelfHealRecord({
        id: `heal_${index}`,
        at: new Date(1_700_000_000_000 + index * 1000).toISOString(),
        workspacePath: 'E:/work/demo',
        workspace: 'demo',
        sessionId: `s${index}`,
        runId: `r${index}`,
        error: `error TS1005: ${index}`,
        kind: 'type',
        diagnose: '按 type 类失败处理',
        plan: ['先跑类型检查'],
        files: [],
        status: 'pending',
        attempts: 0,
        evidence: [],
        source: 'runner',
      })
    }

    const reloaded = new Store()
    await reloaded.load()
    expect(reloaded.selfHealRecords()).toHaveLength(MAX_SELF_HEAL_RECORDS)
    // 新记录在最前面：面板按写入顺序展示，最近一次失败要在顶上。
    expect(reloaded.selfHealRecords()[0]!.id).toBe(`heal_${MAX_SELF_HEAL_RECORDS + 4}`)

    await reloaded.clearSelfHealRecords()
    const cleared = new Store()
    await cleared.load()
    expect(cleared.selfHealRecords()).toEqual([])
  })

  it('drops a corrupted record instead of failing the whole load', async () => {
    const store = await setupStore()
    await store.addSelfHealRecord({
      id: 'heal_ok',
      at: '2026-01-01T00:00:00.000Z',
      workspacePath: 'E:/work/demo',
      workspace: 'demo',
      sessionId: 's1',
      runId: 'r1',
      error: 'error TS2322',
      kind: 'type',
      diagnose: 'd',
      plan: ['p'],
      files: [],
      status: 'pending',
      attempts: 0,
      evidence: [],
      source: 'runner',
    })
    // 直接改快照，模拟旧版本或手改留下的坏条目。
    const snapshotPath = join(userDataDir, CORE_FILE)
    const { readFile, writeFile } = await import('node:fs/promises')
    const snapshot = JSON.parse(await readFile(snapshotPath, 'utf8')) as Record<string, unknown>
    const records = snapshot['selfHealRecords'] as unknown[]
    records.push({ id: '', workspacePath: '' })

    await writeFile(snapshotPath, JSON.stringify(snapshot), 'utf8')
    const reloaded = new Store()
    await reloaded.load()
    expect(reloaded.selfHealRecords().map((entry: SelfHealRecord) => entry.id)).toEqual(['heal_ok'])
  })
})
