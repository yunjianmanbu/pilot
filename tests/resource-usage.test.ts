import { describe, expect, it } from 'vitest'
import {
  USAGE_ALERT_PERCENT,
  USAGE_WARN_PERCENT,
  usageLevel,
  usagePercent,
} from '../src/shared/system-info'
import {
  parseDarwinUsedMemory,
  parseLinuxUsedMemory,
  resourceUsage,
} from '../src/main/resource-usage'

describe('usagePercent', () => {
  it('returns the used share clamped to 0..100', () => {
    expect(usagePercent(50, 200)).toBe(25)
    expect(usagePercent(0, 100)).toBe(0)
    expect(usagePercent(100, 100)).toBe(100)
    // 统计口径异常（已用大于总量）时不能画出超过满格的条。
    expect(usagePercent(200, 100)).toBe(100)
  })

  it('reports unknown instead of a fake number', () => {
    expect(usagePercent(null, 100)).toBeNull()
    expect(usagePercent(50, null)).toBeNull()
    expect(usagePercent(50, 0)).toBeNull()
    expect(usagePercent(-1, 100)).toBeNull()
    expect(usagePercent(Number.NaN, 100)).toBeNull()
    expect(usagePercent(50, Number.POSITIVE_INFINITY)).toBeNull()
  })
})

describe('usageLevel', () => {
  it('bands usage at the two headroom thresholds', () => {
    expect(usageLevel(0)).toBe('ok')
    expect(usageLevel(USAGE_WARN_PERCENT - 0.5)).toBe('ok')
    expect(usageLevel(USAGE_WARN_PERCENT)).toBe('warn')
    expect(usageLevel(USAGE_ALERT_PERCENT - 0.5)).toBe('warn')
    expect(usageLevel(USAGE_ALERT_PERCENT)).toBe('alert')
    expect(usageLevel(100)).toBe('alert')
  })

  it('keeps an unreadable sample neutral so the bar does not turn red', () => {
    expect(usageLevel(null)).toBe('ok')
    expect(usageLevel(Number.NaN)).toBe('ok')
  })
})

describe('parseDarwinUsedMemory', () => {
  const vmStat = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                               18235.',
    'Pages active:                            844193.',
    'Pages inactive:                          500000.',
    'Pages speculative:                        18932.',
    'Pages throttled:                              0.',
    'Pages wired down:                        167000.',
    'Pages purgeable:                          12345.',
    '"Translation faults":                  12345678.',
    'File-backed pages:                       600000.',
    'Anonymous pages:                         300000.',
    'Pages stored in compressor:               40000.',
    'Pages occupied by compressor:             25000.',
  ].join('\n')

  it('counts app + wired + compressor and leaves file cache out', () => {
    // (300000 + 167000 + 25000) × 16384；inactive / file-backed 缓存不计入。
    expect(parseDarwinUsedMemory(vmStat)).toBe(492000 * 16384)
  })

  it('falls back to active pages on older vm_stat output', () => {
    const older = [
      'Mach Virtual Memory Statistics: (page size of 4096 bytes)',
      'Pages free:                               100.',
      'Pages active:                            200.',
      'Pages inactive:                          900.',
      'Pages wired down:                         50.',
      'Pages used by VM compressor:              10.',
    ].join('\n')
    expect(parseDarwinUsedMemory(older)).toBe(260 * 4096)
  })

  it('clamps to the total and refuses a half-parsed reading', () => {
    expect(parseDarwinUsedMemory(vmStat, 1024)).toBe(1024)
    expect(parseDarwinUsedMemory('Mach Virtual Memory Statistics: (page size of 16384 bytes)')).toBeNull()
  })
})

describe('parseLinuxUsedMemory', () => {
  const meminfo = [
    'MemTotal:       16384000 kB',
    'MemFree:         1000000 kB',
    'MemAvailable:    8192000 kB',
    'Buffers:          200000 kB',
    'Cached:          7000000 kB',
  ].join('\n')

  it('uses MemAvailable so page cache is not counted as used', () => {
    expect(parseLinuxUsedMemory(meminfo, 16384000 * 1024)).toBe(8192000 * 1024)
  })

  it('returns null when MemAvailable is missing', () => {
    expect(parseLinuxUsedMemory('MemTotal:       16384000 kB\nMemFree:   1000 kB', 16384000 * 1024)).toBeNull()
  })
})

describe('resourceUsage', () => {
  it('measures CPU, memory and the workspace volume', async () => {
    const usage = await resourceUsage(process.cwd())
    expect(usage.cpuPercent === null || (usage.cpuPercent >= 0 && usage.cpuPercent <= 100)).toBe(
      true,
    )
    expect(usage.memoryTotalBytes).toBeGreaterThan(0)
    expect(usage.memoryUsedBytes).toBeGreaterThanOrEqual(0)
    expect(usage.memoryUsedBytes).toBeLessThanOrEqual(usage.memoryTotalBytes as number)
    expect(usage.diskTotalBytes).toBeGreaterThan(0)
    expect(usage.diskUsedBytes).toBeGreaterThanOrEqual(0)
    expect(Number.isNaN(Date.parse(usage.measuredAt))).toBe(false)
  })

  it('shares one CPU sample between concurrent callers', async () => {
    const [first, second] = await Promise.all([resourceUsage(), resourceUsage()])
    // 并发调用复用同一次采样，所以 CPU 读数必然一致。
    expect(first.cpuPercent).toBe(second.cpuPercent)
  })

  it('degrades to null disk numbers on a missing volume', async () => {
    const usage = await resourceUsage('Z:\\pilot-no-such-volume\\nope')
    expect(usage.diskUsedBytes).toBeNull()
    expect(usage.diskTotalBytes).toBeNull()
  })
})