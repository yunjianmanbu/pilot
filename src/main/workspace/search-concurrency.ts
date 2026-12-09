/**
 * 搜索并发度按机器配置自适应。
 *
 * 为什么需要它：并发写死一个数字，在两种机器上都错 —— 4 核 4GB 的旧笔记本上
 * 堆 64 个并发读会顶高内存峰值，16 核 128GB 的机器上又用不到一半带宽。
 *
 * 实测依据（本机 16 核，仓库根 4459 个候选文件，`invalidateSearchCache`）：
 * 内置路径的 blockSize（同时在飞的文件数）各档中位耗时 —— 48:1928ms /
 * 64:1834ms / 128:1814ms / 192:1740ms / 256:1767ms / 384:1832ms。当前默认
 * blockSize=64 处在曲线的慢侧，192 附近最好，也就是「并发 ≈ 3×核数」。
 *
 * 内置路径的 CPU 部分是主线程串行的（Promise.all 只让 IO 并发），所以核数
 * 并不直接买到算力，它买的是 IO 队列深度；真正的约束是内存峰值 —— 每块最多
 * `blockSize` 个文件同时在内存里，单个文件上限 MAX_SEARCH_FILE_BYTES(1MB)，
 * 所以 blockSize 不能超过「峰值预算 / 1MB」。
 *
 * rg 侧不传 `--threads`：实测默认值与显式 `--threads 15/16/24` 无差别
 * （中位 1833 / 1873 / 1884 / 1823ms），rg 已按可用并行度自己决定线程数，
 * 替它做决定没有收益。这里只提供 `PILOT_RG_THREADS` 供排障时对齐。
 */
import { cpus, totalmem } from 'node:os'

/** 下限：再低就退化成一两个并发，小机器上遍历也变慢。 */
export const CONCURRENCY_MIN = 8
/** 上限：实测曲线在 blockSize=192（并发 48）见底，再高只增加内存峰值。 */
export const CONCURRENCY_MAX = 48
/** 每核对应的在飞文件数（实测 16 核最优 blockSize 192 ≈ 3×核数 × 4）。 */
const FILES_PER_CORE = 3
/**
 * 峰值内存预算占物理内存的比例。一个并发块里同时在飞 `concurrency × 4` 个
 * 文件，单个文件上限 1MB，所以峰值 ≈ `concurrency × 4MB`（最坏情况；多数
 * 文件远小于 1MB，这是保守估算）。
 */
const MEMORY_BUDGET_RATIO = 0.04
const MEMORY_BUDGET_MIN_BYTES = 128 * 1024 * 1024

/** 单文件读取上限，与 `MAX_SEARCH_FILE_BYTES` 一致；不 import 是为了避免循环依赖。 */
const MAX_FILE_BYTES = 1024 * 1024
/** 一个并发单位同时在飞的文件数（scanBuiltin 的块大小 = 并发 × 该值）。 */
export const FILES_PER_UNIT = 4

export interface HostProfile {
  cpuCount: number
  totalMemBytes: number
}

/** 当前机器的关键事实；纯函数 `builtinConcurrency` 可以注入别的值做断言。 */
export function hostProfile(): HostProfile {
  return {
    cpuCount: Math.max(1, cpus().length),
    totalMemBytes: Math.max(0, totalmem()),
  }
}

function envInt(name: string): number | null {
  const raw = (process.env[name] ?? '').trim()
  if (!raw) return null
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.floor(value)
}

/**
 * 内置扫描的并发文件数（一个 Promise.all 块的大小 = 该值 × 4）。
 *
 * `PILOT_SEARCH_CONCURRENCY` 可覆盖，用于排障和低配机器上人工降档。
 */
export function builtinConcurrency(profile: HostProfile = hostProfile()): number {
  const override = envInt('PILOT_SEARCH_CONCURRENCY')
  if (override !== null) return Math.min(override, 512)
  const cpuBased = profile.cpuCount * FILES_PER_CORE
  const budget = Math.max(MEMORY_BUDGET_MIN_BYTES, profile.totalMemBytes * MEMORY_BUDGET_RATIO)
  const memoryBased = Math.floor(budget / (FILES_PER_UNIT * MAX_FILE_BYTES))
  return Math.max(CONCURRENCY_MIN, Math.min(cpuBased, memoryBased, CONCURRENCY_MAX))
}

/**
 * rg 的线程数；null 表示不传 `--threads`，让 rg 按可用并行度自己决定
 * （实测默认就是最优）。`PILOT_RG_THREADS` 只在排障时用来钉住。
 */
export function ripgrepThreads(): number | null {
  const override = envInt('PILOT_RG_THREADS')
  if (override === null) return null
  return Math.min(override, 128)
}

/** 进程内算一次：并发度随搜索反复调用不变，结果才可复现。 */
export const SEARCH_CONCURRENCY = builtinConcurrency()

/**
 * 内置扫描一次发出去的文件数（scanBuiltin 的块大小）。
 *
 * 与并发单位的关系是固定的：`SEARCH_CONCURRENCY` 也是目录遍历的批大小，
 * 它太小（8~48）不够把磁盘队列塔满，所以扫描文件时按 `× FILES_PER_UNIT`
 * 放大 —— 实测 16 核上块 192（中位 1740ms）优于 64（1834ms）。
 * 这两处必须用同一份数值，否则改了一边另一边会静默退化。
 */
export const SEARCH_FILE_BLOCK = SEARCH_CONCURRENCY * FILES_PER_UNIT
