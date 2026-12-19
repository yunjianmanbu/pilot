/**
 * 专员用量报表（N4）的聚合口径。
 *
 * `pilot/scripts/specialist-usage.mjs` 把三份落盘数据拼在一起：core 里的
 * `specialists` / `specialistDispatches`、`sessions/*.json` 的归属、以及
 * `runs/*.jsonl` 的运行记录。这里只测纯函数：归属优先级、时间窗、未归属桶、
 * 成功率与耗时口径。CLI 实跑靠命令验收（node pilot/scripts/specialist-usage.mjs）。
 */
import { describe, expect, it } from 'vitest'
import {
  aggregateSpecialistUsage,
  buildOwnership,
  durationOf,
  formatDuration,
  formatUsageMarkdown,
  mergeRunEvents,
  parseArgs,
  UNATTRIBUTED_LABEL,
} from '../scripts/specialist-usage.mjs'

const NOW = Date.parse('2026-12-16T12:00:00.000Z')
const RECENT = '2026-12-15T10:00:00.000Z'
const OLD = '2026-10-01T10:00:00.000Z'

const specialists = [
  { id: 'sp-1', name: '专员001', sessionId: 'desk-1' },
  { id: 'sp-2', name: '专员002', sessionId: 'desk-2' },
]

const dispatches = [
  { id: 'd-1', specialistId: 'sp-1', sessionId: 'land-1', createdAt: RECENT },
  { id: 'd-2', specialistId: 'sp-1', sessionId: 'land-2', createdAt: RECENT },
  { id: 'd-3', specialistId: 'sp-1', sessionId: 'land-3', createdAt: OLD },
]

function run(id: string, sessionId: string | undefined, extra: Record<string, unknown> = {}) {
  return {
    id,
    ...(sessionId === undefined ? {} : { sessionId }),
    status: 'completed',
    startedAt: RECENT,
    finishedAt: '2026-12-15T10:01:00.000Z',
    steps: 4,
    totalTokens: 100,
    ...extra,
  }
}

describe('parseArgs', () => {
  it('默认 30 天、不输出 json', () => {
    expect(parseArgs([])).toEqual({ days: 30, dirs: [], json: false, help: false })
  })

  it('--days 7 --dir x --json 正确解析', () => {
    expect(parseArgs(['--days', '7', '--dir', 'x', '--json'])).toEqual({
      days: 7,
      dirs: ['x'],
      json: true,
      help: false,
    })
  })

  it('非法 --days 与未知参数抛 RangeError', () => {
    expect(() => parseArgs(['--days', '0'])).toThrow(RangeError)
    expect(() => parseArgs(['--days', 'abc'])).toThrow(RangeError)
    expect(() => parseArgs(['--nope'])).toThrow(RangeError)
    expect(() => parseArgs(['--days'])).toThrow(RangeError)
  })
})

describe('mergeRunEvents', () => {
  it('run 事件建记录、patch 覆盖字段，坏行只计数不抛错', () => {
    const text = [
      JSON.stringify({ t: 'meta', path: 'E:/w' }),
      JSON.stringify({ t: 'run', run: { id: 'r1', sessionId: 's1', status: 'running', steps: 0 } }),
      '{broken',
      JSON.stringify({ t: 'patch', id: 'r1', patch: { status: 'completed', steps: 5 } }),
      '',
    ].join('\n')
    const merged = mergeRunEvents(text)
    expect(merged.badLines).toBe(1)
    expect(merged.runs).toHaveLength(1)
    expect(merged.runs[0]).toMatchObject({ id: 'r1', sessionId: 's1', status: 'completed', steps: 5 })
  })

  it('孤立的 patch（没有对应的 run 行）忽略', () => {
    const merged = mergeRunEvents(JSON.stringify({ t: 'patch', id: 'ghost', patch: { steps: 9 } }))
    expect(merged.runs).toEqual([])
  })
})

describe('buildOwnership 归属优先级', () => {
  it('会话文件的 specialistId 优先于工位会话与派单落点', () => {
    const owner = buildOwnership({
      specialists,
      dispatches,
      sessions: [{ id: 'land-1', specialistId: 'sp-2' }],
    })
    expect(owner.get('land-1')).toBe('sp-2')
    expect(owner.get('desk-1')).toBe('sp-1')
    expect(owner.get('land-2')).toBe('sp-1')
    expect(owner.get('land-3')).toBe('sp-1') // 旧派单落点也会建档，归属来源一致
    expect(owner.has('ghost-session')).toBe(false)
  })

  it('派单落点之间按 createdAt 先到先得', () => {
    const owner = buildOwnership({
      dispatches: [
        { specialistId: 'sp-2', sessionId: 'same', createdAt: '2026-12-01T00:00:00.000Z' },
        { specialistId: 'sp-1', sessionId: 'same', createdAt: '2026-12-02T00:00:00.000Z' },
      ],
    })
    expect(owner.get('same')).toBe('sp-2')
  })
})

describe('aggregateSpecialistUsage', () => {
  it('派单与 run 按专员归桶，时间窗外的不计入', () => {
    const result = aggregateSpecialistUsage({
      specialists,
      dispatches,
      sessions: [{ id: 'land-2', specialistId: 'sp-1' }],
      runs: [
        run('r1', 'desk-1', { steps: 4, totalTokens: 100, finishedAt: '2026-12-15T10:00:30.000Z' }),
        run('r2', 'land-1', { steps: 6, totalTokens: 200, status: 'failed' }),
        run('r3', 'land-2', { steps: 2, totalTokens: 50 }),
        run('r4', 'desk-1', { startedAt: OLD }),
        run('r5', undefined),
        run('r6', 'unknown-session'),
      ],
      days: 30,
      now: NOW,
    })

    const first = result.rows.find((row) => row.specialistId === 'sp-1')!
    expect(first.dispatches).toBe(2) // d-3 在 30 天外
    expect(first.runs).toBe(3)
    expect(first.avgSteps).toBeCloseTo(4)
    expect(first.totalTokens).toBe(350)
    expect(first.avgDurationMs).toBe(50_000) // 30s + 60s + 60s，平均
    expect(first.completed).toBe(2)
    expect(first.failed).toBe(1)
    expect(first.successRate).toBeCloseTo(2 / 3)

    const second = result.rows.find((row) => row.specialistId === 'sp-2')!
    expect(second.runs).toBe(0)
    expect(second.successRate).toBeNull()
    expect(second.avgSteps).toBeNull()

    // 老记录缺 sessionId 与陌生会话都进「未归属」，不混进任何专员
    expect(result.unattributed.runs).toBe(2)
    expect(result.unattributed.totalTokens).toBe(200)
    expect(result.unattributed.successRate).toBe(1)
    // 按 run 数降序，专员001 排前面
    expect(result.rows[0]?.specialistId).toBe('sp-1')
  })

  it('days 追加大后旧记录重新纳入时间窗', () => {
    const result = aggregateSpecialistUsage({
      specialists,
      dispatches,
      runs: [run('r4', 'desk-1', { startedAt: OLD })],
      days: 365,
      now: NOW,
    })
    expect(result.rows.find((row) => row.specialistId === 'sp-1')?.runs).toBe(1)
    expect(result.unattributed.runs).toBe(0)
  })

  it('耗时倒挂或缺失时不计入平均耗时', () => {
    expect(durationOf({ startedAt: RECENT, finishedAt: '2026-12-15T09:00:00.000Z' })).toBeNull()
    expect(durationOf({ startedAt: RECENT })).toBeNull()
    expect(durationOf({ startedAt: RECENT, finishedAt: '2026-12-15T10:00:10.000Z' })).toBe(10_000)
  })
})

describe('formatUsageMarkdown', () => {
  it('表头齐全，每行是专员，末尾有「未归属」行', () => {
    const result = aggregateSpecialistUsage({
      specialists,
      dispatches,
      runs: [run('r1', 'desk-1'), run('r5', undefined)],
      days: 30,
      now: NOW,
    })
    const md = formatUsageMarkdown(result, { dataDirs: ['C:/data/Pilot Dev'] })
    expect(md).toContain('| 专员 | 派单数 | run 数 | 平均步数 | 总 token | 平均耗时 | 成功率 |')
    expect(md).toContain('| 专员001 | 2 | 1 | 4.0 | 100 | 1分 | 100.0% |')
    expect(md).toContain('| 专员002 | 0 | 0 | — | 0 | — | — |')
    expect(md).toContain(`| ${UNATTRIBUTED_LABEL} | — | 1 |`)
    expect(md).toContain('C:/data/Pilot Dev')
  })

  it('formatDuration 分段输出', () => {
    expect(formatDuration(null)).toBe('—')
    expect(formatDuration(45_000)).toBe('45秒')
    expect(formatDuration(92_000)).toBe('1分32秒')
    expect(formatDuration(3_600_000)).toBe('1时0分')
  })
})
