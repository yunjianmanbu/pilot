import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { readRunsDir, workspaceRuns } from '../scripts/evolve-loop.mjs'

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
