// 并发度随机器配置自适应：档位公式要有断言，否则换个机器就悄悄退化。
// 判据：核数买队列深度、内存买峰值预算，两者取小，再夹在 [8, 48]。
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildRipgrepArgs,
  SEARCH_CONCURRENCY,
} from '../src/main/workspace/search-collect'
import {
  builtinConcurrency,
  CONCURRENCY_MAX,
  CONCURRENCY_MIN,
  FILES_PER_UNIT,
  ripgrepThreads,
  SEARCH_FILE_BLOCK,
} from '../src/main/workspace/search-concurrency'

const GiB = 1024 ** 3

function args(extra: { threads?: number | null } = {}): string[] {
  return buildRipgrepArgs({
    query: 'needle',
    regex: false,
    caseSensitive: false,
    maxResults: 80,
    skipDirNames: ['node_modules'],
    ...extra,
  })
}

afterEach(() => {
  delete process.env['PILOT_SEARCH_CONCURRENCY']
  delete process.env['PILOT_RG_THREADS']
})

describe('内置扫描并发度', () => {
  it('scales with cores on a normal machine', () => {
    // 16 核 16GB：实测 blockSize 192（= 48×4）在曲线上见底，中位 1740ms。
    expect(builtinConcurrency({ cpuCount: 16, totalMemBytes: 16 * GiB })).toBe(48)
    // 8 核 8GB：3×核数先成为约束（内存允许 82）。
    expect(builtinConcurrency({ cpuCount: 8, totalMemBytes: 8 * GiB })).toBe(24)
    // 4 核 4GB：同上，12。
    expect(builtinConcurrency({ cpuCount: 4, totalMemBytes: 4 * GiB })).toBe(12)
  })

  it('never drops below the floor or above the ceiling', () => {
    expect(builtinConcurrency({ cpuCount: 1, totalMemBytes: 512 * 1024 ** 2 })).toBe(CONCURRENCY_MIN)
    expect(builtinConcurrency({ cpuCount: 64, totalMemBytes: 128 * GiB })).toBe(CONCURRENCY_MAX)
  })

  it('caps by memory when many cores come with little RAM', () => {
    // 32 核 2GB：核数算出来 96，但 128MB 的峰值预算只放得下 32 个并发单位，
    // 再往上只是把内存峰值顶高 —— 这个用例是「核数不是唯一依据」的证据。
    const value = builtinConcurrency({ cpuCount: 32, totalMemBytes: 2 * GiB })
    expect(value).toBe(32)
    expect(value).toBeLessThan(CONCURRENCY_MAX)
  })

  it('honours PILOT_SEARCH_CONCURRENCY and ignores junk', () => {
    process.env['PILOT_SEARCH_CONCURRENCY'] = '7'
    expect(builtinConcurrency({ cpuCount: 16, totalMemBytes: 16 * GiB })).toBe(7)
    process.env['PILOT_SEARCH_CONCURRENCY'] = 'abc'
    expect(builtinConcurrency({ cpuCount: 16, totalMemBytes: 16 * GiB })).toBe(48)
    process.env['PILOT_SEARCH_CONCURRENCY'] = '-3'
    expect(builtinConcurrency({ cpuCount: 16, totalMemBytes: 16 * GiB })).toBe(48)
  })

  it('exports a process-wide constant so repeated searches stay reproducible', () => {
    expect(SEARCH_CONCURRENCY).toBeGreaterThanOrEqual(CONCURRENCY_MIN)
    expect(SEARCH_CONCURRENCY).toBeLessThanOrEqual(CONCURRENCY_MAX)
  })

  it('derives the file block from the same constant the scan uses', () => {
    // 两处各写一个字面量是本文件最容易被改坏的形态：并发改了、块大小没改，
    // 扫描就悄悄退回半速。这里钉住单一来源。
    expect(SEARCH_FILE_BLOCK).toBe(SEARCH_CONCURRENCY * FILES_PER_UNIT)
  })
})

describe('rg 线程数', () => {
  it('leaves the decision to ripgrep by default', () => {
    // 实测默认与 --threads 15/16/24 无差别，替它决定没有收益。
    expect(ripgrepThreads()).toBeNull()
  })

  it('lets a diagnostic run pin the thread count', () => {
    process.env['PILOT_RG_THREADS'] = '4'
    expect(ripgrepThreads()).toBe(4)
    process.env['PILOT_RG_THREADS'] = '0'
    expect(ripgrepThreads()).toBeNull()
  })

  it('wires the pinned value into the argument table only when set', () => {
    // 参数表是纯函数：没给 threads 就不该出现 --threads，否则默认最优被覆盖。
    expect(args()).not.toContain('--threads')
    expect(args({ threads: 6 })).toEqual(expect.arrayContaining(['--threads', '6']))
  })
})
