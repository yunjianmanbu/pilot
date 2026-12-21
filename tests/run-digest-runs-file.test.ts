import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { latestRunVersion, readRunsDir, toolErrorSignals, withRunVersions, workspaceRuns } from '../scripts/evolve-loop.mjs'

/**
 * run 记录已从 `pilot-core.json` 外置到 `<userData>/runs/<哈希>.jsonl`。
 *
 * 这件事没有任何测试盯着，代价是周报脚本在真实数据上一路报「0 条 run」、
 * `observe` 报「执行记录 32」——都是只读 core 造成的静默失效。这里补上三条判据：
 * 文件能被读回、同一 run 的多行事件合并成一条、core 与文件两份同 id 不重复计数。
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const digestScript = join(repoRoot, 'pilot', 'scripts', 'run-digest.mjs')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 造一个最小 userData：core + runs/。fileEvents 可以接收 workspacePath，免得在参数里引用自己。 */
function makeDataDir({
  coreRuns = [],
  fileEvents = [],
}: {
  coreRuns?: unknown[]
  fileEvents?: unknown[] | ((workspacePath: string) => unknown[])
}) {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-digest-'))
  dirs.push(dir)
  const workspacePath = join(dir, 'ws')
  writeFileSync(
    join(dir, 'pilot-core.json'),
    JSON.stringify({ version: 3, workspaces: [{ path: workspacePath, name: 'ws', runs: coreRuns }] }),
    'utf8',
  )
  if (typeof fileEvents === 'function' || fileEvents.length > 0) {
    const events = typeof fileEvents === 'function' ? fileEvents(workspacePath) : fileEvents
    mkdirSync(join(dir, 'runs'), { recursive: true })
    writeFileSync(
      join(dir, 'runs', 'ws_hash.jsonl'),
      events.map((event) => JSON.stringify(event)).join('\n') + '\n',
      'utf8',
    )
  }
  return { dir, workspacePath }
}

const nowIso = () => new Date().toISOString()

describe('readRunsDir 读取外置的 runs/*.jsonl', () => {
  it('run 与它的 patch 合并成一条，而不是按事件数虚增', () => {
    const { dir } = makeDataDir({
      fileEvents: [
        { t: 'meta', path: 'C:/ws' },
        { t: 'run', run: { id: 'r1', startedAt: nowIso(), status: 'running' } },
        { t: 'patch', id: 'r1', patch: { status: 'completed', finishedAt: nowIso(), totalTokens: 10 } },
      ],
    })
    const result = readRunsDir(dir)
    expect(result.runs).toHaveLength(1)
    expect(result.runs[0]?.status).toBe('completed')
    expect(result.runs[0]?.totalTokens).toBe(10)
    expect(result.runs[0]?.workspacePath).toBe('C:/ws')
    expect(result.byWorkspace.get('C:/ws')).toBe(1)
    expect(result.skipped).toEqual({ badLines: 0, unknownEvents: 0 })
  })

  it('坏行与未知事件被计数，不静默吞掉', () => {
    const { dir } = makeDataDir({
      fileEvents: [
        { t: 'meta', path: 'C:/ws' },
        { t: 'run', run: { id: 'r1', startedAt: nowIso(), status: 'completed' } },
        { t: 'brand-new-event' },
      ],
    })
    writeFileSync(join(dir, 'runs', 'ws_hash.jsonl'), '{"t":"run",\nnot json\n', { flag: 'a' })
    const result = readRunsDir(dir)
    expect(result.runs).toHaveLength(1)
    expect(result.skipped.unknownEvents).toBe(1)
    expect(result.skipped.badLines).toBeGreaterThanOrEqual(1)
  })

  it('没有 runs 目录时返回空的、不抛错', () => {
    const { dir } = makeDataDir({})
    expect(readRunsDir(dir).runs).toEqual([])
  })
})

describe('workspaceRuns 同时读 core 与 runs 文件', () => {
  it('新存档只有文件时也能读到（旧实现这里返回空）', () => {
    const { dir } = makeDataDir({
      fileEvents: [
        { t: 'meta', path: 'C:/ws' },
        { t: 'run', run: { id: 'r1', startedAt: '2026-12-01T00:00:00.000Z', status: 'completed' } },
        { t: 'run', run: { id: 'r2', startedAt: '2026-12-02T00:00:00.000Z', status: 'failed' } },
      ],
    })
    const core = { workspaces: [{ path: 'C:/ws', runs: [] }] }
    expect(workspaceRuns(core, dir)).toHaveLength(2)
    expect(workspaceRuns(core)).toHaveLength(0)
  })

  it('core 与文件里同一个 id 只算一条，保留信息更全的那份', () => {
    const { dir } = makeDataDir({
      fileEvents: [
        { t: 'meta', path: 'C:/ws' },
        { t: 'run', run: { id: 'r1', startedAt: '2026-12-01T00:00:00.000Z', status: 'running' } },
        { t: 'patch', id: 'r1', patch: { status: 'completed', finishedAt: '2026-12-01T00:10:00.000Z' } },
      ],
    })
    const core = {
      workspaces: [{ path: 'C:/ws', runs: [{ id: 'r1', startedAt: '2026-12-01T00:00:00.000Z', status: 'running' }] }],
    }
    const rows = workspaceRuns(core, dir)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('completed')
  })
})

describe('run-digest 端到端', () => {
  it('数据只在外置文件里时，周报能统计出 run 与完成率', () => {
    const finished = nowIso()
    const { dir } = makeDataDir({
      fileEvents: (workspacePath) => [
        { t: 'meta', path: '' },
        {
          t: 'run',
          run: { id: 'r1', startedAt: finished, status: 'running', workspacePath, steps: 12, totalTokens: 900 },
        },
        { t: 'patch', id: 'r1', patch: { status: 'completed', finishedAt: finished } },
        { t: 'run', run: { id: 'r2', startedAt: finished, status: 'failed', workspacePath, steps: 30 } },
        { t: 'run', run: { id: 'r3', startedAt: finished, status: 'completed', workspacePath, steps: 7 } },
      ],
    })
    const stdout = execFileSync(
      process.execPath,
      [digestScript, '--data-dir', dir, '--days', '7', '--json', '--no-save', '--no-source'],
      { cwd: repoRoot, encoding: 'utf8', timeout: 60_000 },
    )
    const report = JSON.parse(stdout)
    expect(report.summary.runs).toBe(3)
    expect(report.summary.settled).toBe(3)
    expect(report.summary.completed).toBe(2)
  })

  it('只有 core（旧存档）时行为不变，不会因为加了文件读取而丢掉旧数据', () => {
    const at = nowIso()
    const { dir } = makeDataDir({
      coreRuns: [
        { id: 'old1', startedAt: at, status: 'completed', steps: 5 },
        { id: 'old2', startedAt: at, status: 'max_steps', steps: 99 },
      ],
    })
    const stdout = execFileSync(
      process.execPath,
      [digestScript, '--data-dir', dir, '--days', '7', '--json', '--no-save', '--no-source'],
      { cwd: repoRoot, encoding: 'utf8', timeout: 60_000 },
    )
    const report = JSON.parse(stdout)
    expect(report.summary.runs).toBe(2)
    expect(report.summary.statuses.max_steps).toBe(1)
  })
})

describe('报错信号按 app 版本区分旧版残留', () => {
  const staleSignature = 'ERROR: 计划门：这是本轮第一次修改操作。请先调用 update_plan'
  const currentSignature = 'ERROR: 计划门：本轮已执行过一次改动，请先更新计划'

  it('只有旧版本写下的同一句报错才标 stale，拿不到版本算未知', () => {
    const messages = [
      { id: 'm1', role: 'tool', name: 'update_plan', isError: true, content: staleSignature, runId: 'old', createdAt: '2026-12-01T00:00:00Z' },
      { id: 'm2', role: 'tool', name: 'update_plan', isError: true, content: currentSignature, runId: 'new', createdAt: '2026-12-02T00:00:00Z' },
      { id: 'm3', role: 'tool', name: 'update_plan', isError: true, content: 'ERROR: 未知来源的报错', runId: 'gone', createdAt: '2026-12-02T00:00:00Z' },
    ]
    const runs = [
      { id: 'old', appVersion: '2.6.15-dev.1', startedAt: '2026-12-01T00:00:00Z' },
      { id: 'new', appVersion: '2.6.16-dev.2', startedAt: '2026-12-02T00:00:00Z' },
    ]
    expect(latestRunVersion(runs)).toBe('2.6.16-dev.2')
    const signals = toolErrorSignals(withRunVersions(messages, runs), latestRunVersion(runs)) as {
      signature: string
      stale: boolean
      versions: { current: number; stale: number; unknown: number }
    }[]
    const old = signals.find((signal) => signal.signature.includes('这是本轮第一次修改操作'))
    expect(old?.stale).toBe(true)
    expect(old?.versions).toEqual({ current: 0, stale: 1, unknown: 0 })
    const current = signals.find((signal) => signal.signature.includes('本轮已执行过一次改动'))
    expect(current?.stale).toBe(false)
    expect(current?.versions).toEqual({ current: 1, stale: 0, unknown: 0 })
    const unknown = signals.find((signal) => signal.signature.includes('未知来源'))
    expect(unknown?.stale).toBe(false)
    expect(unknown?.versions.unknown).toBe(1)
  })

  it('周报把只在旧版本出现的报错单列，不放进「需要动手的」', () => {
    const at = nowIso()
    const { dir } = makeDataDir({
      fileEvents: (workspacePath) => [
        { t: 'meta', path: '' },
        { t: 'run', run: { id: 'r-old', startedAt: at, status: 'completed', workspacePath, appVersion: '2.6.15-dev.1' } },
        {
          t: 'run',
          run: {
            id: 'r-new',
            startedAt: new Date(Date.now() + 1000).toISOString(),
            status: 'completed',
            workspacePath,
            appVersion: '2.6.16-dev.2',
          },
        },
      ],
    })
    mkdirSync(join(dir, 'sessions'), { recursive: true })
    const message = (id: string, content: string, runId: string) => ({
      id,
      role: 'tool',
      name: 'update_plan',
      isError: true,
      content,
      runId,
      createdAt: at,
    })
    writeFileSync(
      join(dir, 'sessions', 's1.messages.jsonl'),
      [
        message('m1', staleSignature, 'r-old'),
        message('m2', staleSignature, 'r-old'),
        message('m3', currentSignature, 'r-new'),
        message('m4', currentSignature, 'r-new'),
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    )
    const stdout = execFileSync(
      process.execPath,
      [digestScript, '--data-dir', dir, '--days', '7', '--no-save', '--no-source'],
      { cwd: repoRoot, encoding: 'utf8', timeout: 60_000 },
    )
    const start = stdout.indexOf('## 需要动手的')
    const staleAt = stdout.indexOf('旧版本残留信号')
    expect(start).toBeGreaterThanOrEqual(0)
    expect(staleAt).toBeGreaterThan(start)
    const actionable = stdout.slice(start, staleAt)
    expect(actionable).not.toContain('这是本轮第一次修改操作')
    expect(actionable).toContain('本轮已执行过一次改动')
  })
})
