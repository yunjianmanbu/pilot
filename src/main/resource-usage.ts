/**
 * Live machine load for the top-bar meters: CPU busy share, memory in use and
 * the workspace volume's fill level.
 *
 * Node gives no instantaneous CPU figure — `os.cpus()` returns cumulative tick
 * counts per core — so a reading is the difference between two samples taken
 * `CPU_SAMPLE_MS` apart. That is a real measurement of the whole machine
 * (unlike `process.cpuUsage()`, which only sees this process) and needs no
 * native module. Concurrent callers share one in-flight sample, and a reading
 * that makes no progress counts as unknown rather than 0%.
 *
 * Memory is what the OS counts as in use, not `total - os.freemem()`: on macOS
 * `os.freemem()` only counts truly free pages, so reclaimable file cache shows
 * up as used and a healthy machine reads near 90%. macOS is read from `vm_stat`
 * (app + wired + compressor, the sum Activity Monitor calls "Memory Used"),
 * Linux from `MemAvailable` in `/proc/meminfo`, and anything else falls back to
 * `total - freemem`. The same reading is reported to other Pilots as host load,
 * so the scheduler's "memory tight" verdict uses this definition too.
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { cpus, freemem, totalmem } from 'node:os'
import { promisify } from 'node:util'
import type { ResourceUsage } from '../shared/types'
import { diskSpace } from './system-info'

const execFileAsync = promisify(execFile)

/** Long enough for the tick counters to move, short enough to keep the UI live. */
const CPU_SAMPLE_MS = 120

/** `vm_stat` is a tiny local command; a hung one must not stall the 2s meter. */
const MEMORY_COMMAND_TIMEOUT_MS = 1500

interface CpuTicks {
  idle: number
  total: number
}

function readTicks(): CpuTicks {
  let idle = 0
  let total = 0
  for (const cpu of cpus()) {
    const times = cpu.times
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  return { idle, total }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function measureCpuPercent(): Promise<number | null> {
  const before = readTicks()
  await delay(CPU_SAMPLE_MS)
  const after = readTicks()
  const total = after.total - before.total
  const idle = after.idle - before.idle
  // A machine that reported nothing between the samples gives no percentage;
  // 0% would read as "perfectly idle", which is a different claim.
  if (total <= 0 || idle < 0) return null
  return Math.min(100, Math.max(0, ((total - idle) / total) * 100))
}

/**
 * `vm_stat` 输出 → 已用内存字节数（App Memory + Wired + Compressor）。
 *
 * 不含 inactive / speculative / file-backed 这些可回收的文件缓存页，这正是
 * Activity Monitor「已用内存」的口径。缺少关键行时返回 null，由调用方退回
 * `total - freemem`，不拿半个解析结果冒充读数。
 */
export function parseDarwinUsedMemory(text: string, totalBytes?: number): number | null {
  const pageMatch = /page size of (\d+) bytes/i.exec(text)
  const pageSize = pageMatch ? Number(pageMatch[1]) : 4096
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null
  const pages: Record<string, number> = {}
  for (const raw of text.split(/\r?\n/)) {
    const match = /^"?([^":]+)"?\s*:\s+(\d+)\.?\s*$/.exec(raw.trim())
    if (!match) continue
    const key = (match[1] ?? '').trim().toLowerCase()
    const value = Number(match[2])
    if (Number.isFinite(value)) pages[key] = value
  }
  const wired = pages['pages wired down']
  const active = pages['pages active']
  const anonymous = pages['anonymous pages']
  const compressor =
    pages['pages occupied by compressor'] ?? pages['pages used by vm compressor'] ?? 0
  const app = anonymous ?? active
  if (app === undefined || wired === undefined) return null
  const used = (app + wired + compressor) * pageSize
  if (!Number.isFinite(used) || used < 0) return null
  return totalBytes !== undefined && totalBytes > 0 ? Math.min(used, totalBytes) : used
}

/**
 * `/proc/meminfo` 输出 → 已用内存字节数。
 *
 * 用 MemAvailable（含可回收缓存）而不是 MemFree，避免把页缓存算成已用。
 */
export function parseLinuxUsedMemory(text: string, totalBytes: number): number | null {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null
  const match = /^MemAvailable:\s+(\d+)\s*kB/m.exec(text)
  if (!match) return null
  const available = Number(match[1]) * 1024
  if (!Number.isFinite(available) || available < 0) return null
  return Math.max(0, Math.min(totalBytes, totalBytes - available))
}

async function darwinUsedMemory(totalBytes: number): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('vm_stat', [], {
      timeout: MEMORY_COMMAND_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    })
    return parseDarwinUsedMemory(stdout, totalBytes)
  } catch {
    return null
  }
}

async function linuxUsedMemory(totalBytes: number): Promise<number | null> {
  try {
    return parseLinuxUsedMemory(await readFile('/proc/meminfo', 'utf8'), totalBytes)
  } catch {
    return null
  }
}

async function usedMemoryBytes(totalBytes: number): Promise<number> {
  if (process.platform === 'darwin') {
    const used = await darwinUsedMemory(totalBytes)
    if (used !== null) return used
  } else if (process.platform === 'linux') {
    const used = await linuxUsedMemory(totalBytes)
    if (used !== null) return used
  }
  return Math.min(totalBytes, Math.max(0, totalBytes - freemem()))
}

let inFlight: Promise<number | null> | null = null

/** One shared CPU reading per moment: two mounted meters must not double-sample. */
function cpuPercent(): Promise<number | null> {
  if (inFlight) return inFlight
  const running = measureCpuPercent()
  inFlight = running
  const clear = (): void => {
    if (inFlight === running) inFlight = null
  }
  running.then(clear, clear)
  return running
}

/**
 * Current load snapshot. `diskRoot` selects the volume to report on; it is
 * measured by the existing `diskSpace`, so an exotic mount still degrades to
 * null numbers instead of throwing.
 */
export async function resourceUsage(diskRoot?: string): Promise<ResourceUsage> {
  const target = diskRoot?.trim() || process.cwd()
  const totalMemory = totalmem()
  const knownMemory = Number.isFinite(totalMemory) && totalMemory > 0
  const [cpu, disk, memoryUsed] = await Promise.all([
    cpuPercent(),
    diskSpace(target),
    knownMemory ? usedMemoryBytes(totalMemory) : Promise.resolve(null),
  ])
  const diskKnown =
    disk.freeBytes !== null && disk.totalBytes !== null && disk.totalBytes > 0
  return {
    cpuPercent: cpu,
    memoryUsedBytes: memoryUsed,
    memoryTotalBytes: knownMemory ? totalMemory : null,
    diskUsedBytes: diskKnown ? Math.max(0, (disk.totalBytes as number) - (disk.freeBytes as number)) : null,
    diskTotalBytes: diskKnown ? disk.totalBytes : null,
    measuredAt: new Date().toISOString(),
  }
}