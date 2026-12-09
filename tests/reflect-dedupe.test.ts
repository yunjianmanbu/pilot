import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  dedupeReflectionFindings,
  groupReflectionFindings,
  reflectionFindingClusterKey,
  type ReflectionFinding,
  type ReflectionReport,
} from '../src/shared/reflect'
import { collectEvidence, renderEvidence } from '../src/main/reflect/evidence'

/**
 * 跨报告去重：同一处问题在 30 份报告里会换个说法反复出现，数字和行号都在变。
 * 这组用例锁三件事——线索键不被行号左右、历史里归并成一条并带次数、单份报告内不重复占位。
 */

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

async function setupStore(): Promise<Store> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-reflect-dedupe-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  const store = new Store()
  await store.load()
  return store
}

function finding(overrides: Partial<ReflectionFinding> = {}): ReflectionFinding {
  return {
    id: 'f1',
    topic: 'execution-efficiency',
    severity: 'medium',
    observation: '步数上限切开后续跑形成循环。',
    suggestion: '续跑时先读上次的执行轨迹。',
    ...overrides,
  }
}

describe('reflectionFindingClusterKey', () => {
  it('行号与路径书写顺序都不改变线索键：它们正是随代码移动的部分', () => {
    const a = finding({
      refs: [
        { path: 'src/main/agent/loop.ts', line: 286 },
        { path: 'src/main/store.ts', line: 2438 },
      ],
    })
    const b = finding({
      refs: [{ path: 'src/main/store.ts' }, { path: 'src/main/agent/loop.ts' }],
    })
    expect(reflectionFindingClusterKey(a)).toBe(reflectionFindingClusterKey(b))
    expect(reflectionFindingClusterKey(a)).toBe(
      'execution-efficiency|@src/main/agent/loop.ts,src/main/store.ts',
    )
  })

  it('没有代码位置时按归一化文本比较：数字变了仍是同一条', () => {
    const a = finding({ observation: '673 次运行中 358 次发生压缩（53%）。' })
    const b = finding({ observation: '712 次运行中 401 次发生压缩（56%）。' })
    expect(reflectionFindingClusterKey(a)).toBe(reflectionFindingClusterKey(b))
    expect(reflectionFindingClusterKey(a)).toContain('execution-efficiency|~')
  })

  it('问题域不同就不是同一条，避免跨域误归并', () => {
    const base = finding({ refs: [{ path: 'src/main/store.ts' }] })
    expect(reflectionFindingClusterKey(base)).not.toBe(
      reflectionFindingClusterKey({ ...base, topic: 'storage-performance' }),
    )
  })
})

describe('groupReflectionFindings', () => {
  const dated = (createdAt: string, reportId: string, item: ReflectionFinding) => ({
    reportId,
    createdAt,
    finding: item,
  })

  it('跨报告把同一线索归并成一条，并保留首见、最新与次数', () => {
    const refs = [{ path: 'src/main/agent/loop.ts' }]
    const clusters = groupReflectionFindings([
      dated('2026-11-01T00:00:00.000Z', 'r1', finding({ id: 'a', observation: '旧说法。', refs })),
      dated('2026-11-20T00:00:00.000Z', 'r3', finding({ id: 'b', observation: '最新说法。', refs })),
      dated('2026-11-10T00:00:00.000Z', 'r2', finding({ id: 'c', observation: '中间说法。', refs })),
    ])

    expect(clusters).toHaveLength(1)
    const cluster = clusters[0]!
    expect(cluster.count).toBe(3)
    expect(cluster.reports).toBe(3)
    expect(cluster.firstSeen).toBe('2026-11-01T00:00:00.000Z')
    expect(cluster.lastSeen).toBe('2026-11-20T00:00:00.000Z')
    // 展示与提示词都用最新一条：它最贴近当前状态。
    expect(cluster.latest.finding.id).toBe('b')
  })

  it('重复次数多的线索排在前面，单次出现的在后', () => {
    const repeated = [{ path: 'src/main/agent/loop.ts' }]
    const clusters = groupReflectionFindings([
      dated('2026-11-01T00:00:00.000Z', 'r1', finding({ id: 'x', observation: '一次。' })),
      dated('2026-11-01T00:00:00.000Z', 'r1', finding({ id: 'y', observation: '两次 1。', refs: repeated })),
      dated('2026-11-02T00:00:00.000Z', 'r2', finding({ id: 'z', observation: '两次 2。', refs: repeated })),
    ])

    expect(clusters.map((cluster) => cluster.count)).toEqual([2, 1])
  })
})

describe('dedupeReflectionFindings', () => {
  it('同一份报告里同簇只留第一条，其余静默丢弃', () => {
    const refs = [
      { path: 'src/main/agent/loop.ts' },
      { path: 'src/main/store.ts' },
    ]
    const kept = dedupeReflectionFindings([
      finding({ id: 'first', observation: '压缩后约束漂移。', refs }),
      finding({ id: 'second', observation: '压缩耗时占了总时长的一半。', refs }),
      finding({ id: 'third', observation: '另一处问题。', refs: [{ path: 'src/main/reflect/evidence.ts' }] }),
    ])

    // 保留第一条：输出顺序就是模型认定的重要性。
    expect(kept.map((item) => item.id)).toEqual(['first', 'third'])
  })
})

function report(overrides: Partial<ReflectionReport> = {}): ReflectionReport {
  return {
    id: 'reflect-1',
    createdAt: '2026-11-01T00:00:00.000Z',
    trigger: 'schedule',
    model: 'mock-reflector',
    topics: ['execution-efficiency'],
    skipped: [],
    summary: '步数上限与压缩。',
    findings: [],
    evidence: 'workspaces=1',
    durationMs: 1000,
    email: null,
    ...overrides,
  }
}

describe('collectEvidence history', () => {
  it('同一位置提过两次时合并成一条，并带上次数与首见日期', async () => {
    const store = await setupStore()
    const refs = [{ path: 'src/main/agent/loop.ts', line: 286 }]
    // 旧报告在前、新报告在后地写入 store：store 内部按新的在前保存。
    await store.addReflectionReport(
      report({
        id: 'old',
        createdAt: '2026-11-01T00:00:00.000Z',
        findings: [
          finding({ id: 'old#1', observation: '续跑形成循环（旧说法）。', refs }),
        ],
      }),
    )
    await store.addReflectionReport(
      report({
        id: 'new',
        createdAt: '2026-11-20T00:00:00.000Z',
        findings: [
          finding({
            id: 'new#1',
            observation: '续跑形成循环（新说法）。',
            refs: [{ path: 'src/main/agent/loop.ts', line: 302 }],
          }),
        ],
      }),
    )

    const history = collectEvidence(store).history ?? []
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      reportId: 'new',
      repeats: 2,
      firstSeen: '2026-11-01T00:00:00.000Z',
      observation: '续跑形成循环（新说法）。',
    })

    const text = renderEvidence(collectEvidence(store), false)
    expect(text).toContain('已经提过的结论')
    // 一条线索只占一行，并且直说这条已经提过几遍、从哪天开始。
    expect(text).toContain('已提过 2 次，首见 2026-11-01')
    expect(text.split('续跑形成循环').length - 1).toBe(1)
  })

  it('任一次被标成已处理，整条线索都按已处理带出去', async () => {
    const store = await setupStore()
    const refs = [{ path: 'src/main/agent/loop.ts' }]
    await store.addReflectionReport(
      report({
        id: 'old',
        createdAt: '2026-11-01T00:00:00.000Z',
        findings: [finding({ id: 'old#1', observation: '旧说法。', refs, status: 'done' })],
      }),
    )
    await store.addReflectionReport(
      report({
        id: 'new',
        createdAt: '2026-11-20T00:00:00.000Z',
        findings: [finding({ id: 'new#1', observation: '新说法。', refs })],
      }),
    )

    const history = collectEvidence(store).history ?? []
    expect(history).toHaveLength(1)
    // 代码改过之后模型还在报同一处，多半是在读旧账单：标成已处理才能拦住它。
    expect(history[0]?.status).toBe('done')
    expect(renderEvidence(collectEvidence(store), false)).toContain('已处理')
  })

  it('只提过一次的线索不写次数，避免每行都拖一串噪音', async () => {
    const store = await setupStore()
    await store.addReflectionReport(
      report({
        id: 'only',
        createdAt: '2026-11-01T00:00:00.000Z',
        findings: [finding({ id: 'only#1', observation: '只提过一次的问题。' })],
      }),
    )

    const history = collectEvidence(store).history ?? []
    expect(history[0]?.repeats).toBe(1)
    expect(history[0]?.firstSeen).toBeUndefined()
    expect(renderEvidence(collectEvidence(store), false)).not.toContain('已提过')
  })
})
