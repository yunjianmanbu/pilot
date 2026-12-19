/**
 * 运行记录的会话归属（M7）：`RunRecord.sessionId` 必须真落盘、重启回显。
 *
 * 为什么要有它：专员用量报表（`pilot/scripts/specialist-usage.mjs`）靠 run 的
 * `sessionId` 把一次运行算到「工位会话 → 专员」名下。这一列一旦在读侧被白名单
 * 归一化悄悄丢掉，重启之后所有 run 都会退化成「未归属」，而且没有任何报错。
 *
 * 所以这里两头下注：读磁盘 JSONL 的原始字节，再换一个新 Store 重新 load。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let userDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getLocale: () => 'zh-CN',
    getVersion: () => '2.6.16-test',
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
import { RUNS_DIR, runsFileName } from '../src/main/runs-store'
import { sanitizeWorkspace } from '../src/main/store-schema'
import type { RunRecord } from '../src/shared/types'

const cleanups: string[] = []
let root = ''
let workspacePath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-run-session-'))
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

function makeRun(id: string, sessionId: string): RunRecord {
  return {
    id,
    sessionId,
    prompt: '做点事',
    status: 'running',
    startedAt: '2026-12-16T00:00:00.000Z',
    steps: 1,
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    toolCalls: 1,
    toolErrors: 0,
  }
}

function runsFile(): string {
  return join(userDataDir, RUNS_DIR, runsFileName(workspacePath))
}

describe('RunRecord.sessionId 落盘与回显', () => {
  it('写入后磁盘 JSONL 带 sessionId，换一个 Store 重新 load 仍读得到', async () => {
    const store = await open()
    const workspace = await store.addWorkspace(workspacePath)
    const session = await store.createSession(workspace.path)
    await store.startRun(workspacePath, makeRun('run-1', session.id))
    await store.finishRun(workspacePath, 'run-1', { status: 'completed', steps: 3 })

    // 1) 磁盘字节里真有这一列（不是只在内存里）
    const disk = await readFile(runsFile(), 'utf8')
    expect(disk).toContain(`"sessionId":"${session.id}"`)

    // 2) 模拟重启：新实例只靠磁盘读回，finish 的补丁不能把 sessionId 冲掉
    const restarted = await open()
    const run = restarted.runs(workspacePath).find((entry) => entry.id === 'run-1')
    expect(run?.sessionId).toBe(session.id)
    expect(run?.status).toBe('completed')
    expect(run?.steps).toBe(3)
  })

  it('core 内嵌 runs 的读侧不是白名单：sessionId 原样保留', () => {
    const workspace = sanitizeWorkspace({
      path: workspacePath,
      runs: [makeRun('run-legacy', 'session-abc')],
    })
    expect(workspace?.runs[0]?.sessionId).toBe('session-abc')
  })

  it('老记录缺 sessionId 时照旧读出（不抛错，留给报表算「未归属」）', async () => {
    const store = await open()
    await store.addWorkspace(workspacePath)
    await store.flush()
    const legacy = makeRun('run-old', 'placeholder') as Partial<RunRecord>
    delete legacy.sessionId
    await mkdir(join(userDataDir, RUNS_DIR), { recursive: true })
    await writeFile(
      runsFile(),
      `${JSON.stringify({ t: 'meta', path: workspacePath })}\n${JSON.stringify({ t: 'run', run: legacy })}\n`,
      'utf8',
    )

    const restarted = await open()
    const run = restarted.runs(workspacePath).find((entry) => entry.id === 'run-old')
    expect(run?.id).toBe('run-old')
    expect(run?.sessionId).toBeUndefined()
  })
})
