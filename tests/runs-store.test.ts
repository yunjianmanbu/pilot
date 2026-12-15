import { mkdir, mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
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
import { MAX_RUNS_PER_WORKSPACE, RUNS_DIR, runsFileName } from '../src/main/runs-store'
import type { RunRecord } from '../src/shared/types'

const cleanups: string[] = []
let root = ''
let workspacePath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-runs-'))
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

async function open(): Promise<Store> {
  const store = new Store()
  await store.load()
  return store
}

async function openWorkspace(): Promise<{ store: Store; sessionId: string }> {
  const store = await open()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  return { store, sessionId: session.id }
}

function makeRun(index: number, sessionId: string): RunRecord {
  return {
    id: `run-${index}`,
    sessionId,
    prompt: `第 ${index} 次任务`,
    status: 'running',
    startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    steps: 1,
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    toolCalls: 1,
    toolErrors: 0,
    // 真实记录里这一项占 core 体积的 95%，测试里也要有，才证明它没被写进 core。
    usageSteps: [
      {
        step: 1,
        promptTokens: 10,
        cacheHitTokens: 0,
        cacheMissTokens: 10,
        completionTokens: 5,
        contextTokens: 10,
        modelMs: 12,
        toolCalls: 1,
        toolErrors: 0,
      },
    ],
  }
}

async function coreText(): Promise<string> {
  return readFile(join(userDataDir, 'pilot-core.json'), 'utf8')
}

function runsFile(): string {
  return join(userDataDir, RUNS_DIR, runsFileName(workspacePath))
}

describe('运行记录外置（runs/*.jsonl）', () => {
  it('core 里不再出现运行记录，但读接口照旧', async () => {
    const { store, sessionId } = await openWorkspace()
    await store.startRun(workspacePath, makeRun(1, sessionId))
    await store.finishRun(workspacePath, 'run-1', { status: 'completed', finishedAt: '2026-01-01T00:00:01.000Z' })
    await store.flush()

    const core = await coreText()
    expect(core).not.toContain('usageSteps')
    expect(core).not.toContain('run-1')

    const disk = await readFile(runsFile(), 'utf8')
    expect(disk).toContain('usageSteps')
    expect(disk.trim().split('\n').length).toBeGreaterThanOrEqual(2)

    const run = store.runs(workspacePath)[0]
    expect(run?.status).toBe('completed')
    expect(run?.usageSteps?.length).toBe(1)
  })

  it('结束与打分的增量重启后仍在（追加写不是只在内存里生效）', async () => {
    const { store, sessionId } = await openWorkspace()
    await store.startRun(workspacePath, makeRun(1, sessionId))
    await store.finishRun(workspacePath, 'run-1', {
      status: 'failed',
      finishedAt: '2026-01-01T00:00:09.000Z',
      error: 'tool timeout',
    })
    await store.setFeedback(workspacePath, 'run-1', { rating: 1, note: '跑偏了' } as never)

    const restarted = await open()
    const run = restarted.runs(workspacePath)[0]
    expect(run?.status).toBe('failed')
    expect(run?.error).toBe('tool timeout')
    expect(run?.finishedAt).toBe('2026-01-01T00:00:09.000Z')
    expect(run?.feedback?.note).toBe('跑偏了')
  })

  it('检查点扫描原因与 codeIntel 调用数重启后仍在（不是只写内存）', async () => {
    const { store, sessionId } = await openWorkspace()
    await store.startRun(workspacePath, makeRun(1, sessionId))
    await store.finishRun(workspacePath, 'run-1', {
      status: 'completed',
      finishedAt: '2026-01-01T00:00:30.000Z',
      checkpointMs: 8_123,
      checkpointScans: { full: 1, fast: 7, reused: 4 },
      codeIntelCalls: 9,
    })

    // 先看磁盘字节：只改内存或只让同一个 Store 实例读得到，重启就丢了。
    const disk = await readFile(runsFile(), 'utf8')
    expect(disk).toContain('"checkpointScans"')
    expect(disk).toContain('"codeIntelCalls":9')

    const restarted = await open()
    const run = restarted.runs(workspacePath)[0]
    expect(run?.checkpointScans).toEqual({ full: 1, fast: 7, reused: 4 })
    expect(run?.codeIntelCalls).toBe(9)
    expect(run?.checkpointMs).toBe(8_123)
  })

  it('旧记录没有续跑和验证字段时原样读取，不伪造已验证事实', async () => {
    const { store, sessionId } = await openWorkspace()
    await store.startRun(workspacePath, makeRun(1, sessionId))
    await store.flush()
    const text = await readFile(runsFile(), 'utf8')
    expect(text).not.toContain('continuationReason')
    expect(text).not.toContain('verification')

    const restarted = await open()
    const run = restarted.runs(workspacePath)[0]
    expect(run?.continuationReason).toBeUndefined()
    expect(run?.continuationAttempt).toBeUndefined()
    expect(run?.verification).toBeUndefined()
    expect(restarted.evidence(workspacePath).candidates).toEqual([])
  })

  it(`只保留最近 ${MAX_RUNS_PER_WORKSPACE} 条，重启后条数一致`, async () => {
    const { store, sessionId } = await openWorkspace()
    for (let index = 0; index < 250; index += 1) {
      await store.startRun(workspacePath, makeRun(index, sessionId))
    }
    expect(store.runs(workspacePath).length).toBe(MAX_RUNS_PER_WORKSPACE)

    const restarted = await open()
    const runs = restarted.runs(workspacePath)
    expect(runs.length).toBe(MAX_RUNS_PER_WORKSPACE)
    // 保留的都是新的：run-249 在、run-0 不在。
    expect(runs[0]?.id).toBe('run-249')
    expect(runs.some((run) => run.id === 'run-0')).toBe(false)
  })

  it('老 core 里的 runs 启动时迁移到文件，随后 core 被写瘦', async () => {
    // 先造一个「旧版本」的数据目录：runs 直接躺在 core 里。
    await mkdir(userDataDir, { recursive: true })
    const legacy = {
      version: 3,
      settings: { theme: 'dark' },
      workspaces: [
        {
          path: workspacePath,
          name: 'workspace',
          addedAt: '2026-01-01T00:00:00.000Z',
          lastOpenedAt: '2026-01-01T00:00:00.000Z',
          memory: [],
          profiles: [],
          // 旧版本的数组是 `unshift` 写的：新的在前。
          runs: [{ ...makeRun(8, 'session-legacy'), status: 'completed' }, makeRun(7, 'session-legacy')],
        },
      ],
      sessions: [],
      scheduled: [],
      activeWorkspace: workspacePath,
      activeSession: null,
    }
    await writeFile(join(userDataDir, 'pilot-core.json'), JSON.stringify(legacy), 'utf8')

    const store = await open()
    expect(store.runs(workspacePath).map((run) => run.id)).toEqual(['run-8', 'run-7'])
    expect(existsSync(runsFile())).toBe(true)

    const core = await coreText()
    expect(core).not.toContain('usageSteps')

    const restarted = await open()
    expect(restarted.runs(workspacePath).map((run) => run.id)).toEqual(['run-8', 'run-7'])
  })

  it('老 core 迁移后体积降到原来的三分之一以下（这就是本方案的目的）', async () => {
    // 旧版本 core 的体量几乎全在 usageSteps 上：一条 run 一步一个样本，
    // 长任务几十到几百步。这里按真实形状造 40 条，每条约 60 步。
    await mkdir(userDataDir, { recursive: true })
    const heavyRun = (index: number) => {
      const run = makeRun(index, 'session-heavy')
      run.status = 'completed'
      run.steps = 60
      run.usageSteps = Array.from({ length: 60 }, (_, step) => ({
        step: step + 1,
        promptTokens: 18_000,
        cacheHitTokens: 12_000,
        cacheMissTokens: 6_000,
        completionTokens: 300,
        contextTokens: 20_000,
        modelMs: 4_200,
        toolCalls: 2,
        toolErrors: 0,
      }))
      return run
    }
    const legacy = {
      version: 3,
      settings: { theme: 'dark' },
      workspaces: [
        {
          path: workspacePath,
          name: 'workspace',
          addedAt: '2026-01-01T00:00:00.000Z',
          lastOpenedAt: '2026-01-01T00:00:00.000Z',
          memory: [],
          profiles: [],
          runs: Array.from({ length: 40 }, (_, index) => heavyRun(40 - index)),
        },
      ],
      sessions: [],
      scheduled: [],
      activeWorkspace: workspacePath,
      activeSession: null,
    }
    const before = JSON.stringify(legacy).length
    await writeFile(join(userDataDir, 'pilot-core.json'), JSON.stringify(legacy), 'utf8')

    const store = await open()
    expect(store.runs(workspacePath)).toHaveLength(40)
    await store.flush()

    const after = (await coreText()).length
    const runsBytes = (await readFile(runsFile(), 'utf8')).length
    // 记录整体搬到了文件里（体积没有缩水），core 只剩轻量副本。
    expect(runsBytes).toBeGreaterThan(200_000)
    expect(after).toBeLessThan(before / 3)
    expect(await coreText()).not.toContain('usageSteps')
  })

  it('未收尾的记录在重启后不再显示为运行中', async () => {
    const { store, sessionId } = await openWorkspace()
    await store.startRun(workspacePath, makeRun(3, sessionId))
    await store.flush()

    const restarted = await open()
    expect(restarted.runs(workspacePath)[0]?.status).toBe('interrupted')
  })

  it('删除工作区会清掉它的运行记录文件', async () => {
    const { store, sessionId } = await openWorkspace()
    await store.startRun(workspacePath, makeRun(1, sessionId))
    expect(existsSync(runsFile())).toBe(true)

    await store.removeWorkspace(workspacePath)
    expect(existsSync(runsFile())).toBe(false)
    // 目录本身不该被删（用户代码在里面）。
    expect(existsSync(workspacePath)).toBe(true)
    const left = await readdir(join(userDataDir, RUNS_DIR))
    expect(left).toEqual([])
  })

  it('压缩后文件不随重复追加无限增长', async () => {
    const { store, sessionId } = await openWorkspace()
    await store.startRun(workspacePath, makeRun(0, sessionId))
    // 同一个任务被反复继续：每次 finish + feedback 都是追加。
    for (let index = 0; index < 400; index += 1) {
      await store.finishRun(workspacePath, 'run-0', { steps: index + 1 })
    }
    await store.flush()

    const size = (await readFile(runsFile(), 'utf8')).length
    // 不压缩的话这里是 400+ 条增量（约 40 KB）；压缩后只剩一条完整记录。
    expect(size).toBeLessThan(10_000)
    const lines = (await readFile(runsFile(), 'utf8')).trim().split('\n')
    expect(lines.length).toBeLessThanOrEqual(3)
  })
})
