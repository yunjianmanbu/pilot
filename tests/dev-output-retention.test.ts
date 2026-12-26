import { describe, expect, it } from 'vitest'
import {
  DEFAULT_KEEP_DAYS,
  selectExpiredOutputs,
} from '../scripts/lib/dev-output-retention.mjs'

/**
 * 产物清理的判据：只删 `release-dev*` 目录、只删超过保留期的、不动本轮产物。
 * 删错了丢的是刚打的包，所以三条边界各钉一条用例。
 */
const DAY = 24 * 60 * 60 * 1000
const now = Date.UTC(2026, 11, 23, 12, 0, 0)
const daysAgo = (days: number): number => now - days * DAY

describe('selectExpiredOutputs', () => {
  it('只挑出超过保留期的 release-dev 目录', () => {
    const entries = [
      { name: 'release-dev', mtimeMs: daysAgo(30) },
      { name: 'release-dev-9', mtimeMs: daysAgo(8) },
      { name: 'release-dev-10', mtimeMs: daysAgo(6) },
      { name: 'release', mtimeMs: daysAgo(30) },
      { name: 'pilot-link', mtimeMs: daysAgo(30) },
    ]
    expect(selectExpiredOutputs(entries, { now })).toEqual(['release-dev', 'release-dev-9'])
  })

  it('本轮产物与 keep 名单里的目录永远不选，哪怕时间已经很旧', () => {
    const entries = [
      { name: 'release-dev-1', mtimeMs: daysAgo(40) },
      { name: 'release-dev-2', mtimeMs: daysAgo(40) },
    ]
    expect(selectExpiredOutputs(entries, { now, keep: ['release-dev-2'] })).toEqual(['release-dev-1'])
  })

  it('默认保留天数是 7 天，keepDays=0 表示不清理', () => {
    expect(DEFAULT_KEEP_DAYS).toBe(7)
    const entries = [{ name: 'release-dev-3', mtimeMs: daysAgo(100) }]
    expect(selectExpiredOutputs(entries, { now, keepDays: 0 })).toEqual([])
    expect(selectExpiredOutputs(entries, { now, keepDays: 3 })).toEqual(['release-dev-3'])
  })
})
