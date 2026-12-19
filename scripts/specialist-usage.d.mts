/**
 * 类型声明：tests/specialist-usage.test.ts 要 import 这个纯 ESM 脚本；没有声明文件时
 * `tsc -p tsconfig.node.json` 会报 TS7016/TS2305。只声明测试真正用到的导出。
 */

/** 一条 run 记录 / 派单 / 会话 JSON，字段按需增加，这里不逐一建模。 */
export type JsonLike = Record<string, unknown>

export interface UsageArgs {
  days: number
  dirs: string[]
  json: boolean
  help: boolean
}

export interface UsageRow {
  specialistId: string
  name: string
  dispatches: number
  runs: number
  avgSteps: number | null
  totalTokens: number
  avgDurationMs: number | null
  completed: number
  failed: number
  successRate: number | null
}

export interface UnattributedUsage {
  runs: number
  avgSteps: number | null
  totalTokens: number
  avgDurationMs: number | null
  completed: number
  failed: number
  successRate: number | null
}

export interface UsageResult {
  days: number
  from: string
  to: string
  rows: UsageRow[]
  unattributed: UnattributedUsage
}

export declare const DEFAULT_DAYS: number
export declare const MIN_DAYS: number
export declare const MAX_DAYS: number
export declare const DEFAULT_DIR_NAMES: string[]
export declare const UNATTRIBUTED_LABEL: string

export declare function parseArgs(argv?: string[]): UsageArgs
export declare function appDataRoot(env?: Record<string, string | undefined>): string
export declare function resolveDataDirs(env?: Record<string, string | undefined>): string[]
export declare function mergeRunEvents(text: string): { runs: JsonLike[]; badLines: number }
export declare function readSessionFiles(dataDir: string): JsonLike[]
export declare function readRunsFromDir(dataDir: string): { runs: JsonLike[]; badLines: number; files: number }
export declare function buildOwnership(input: {
  specialists?: JsonLike[]
  dispatches?: JsonLike[]
  sessions?: JsonLike[]
}): Map<string, string>
export declare function durationOf(run: JsonLike | undefined): number | null
export declare function aggregateSpecialistUsage(input?: {
  specialists?: JsonLike[]
  dispatches?: JsonLike[]
  sessions?: JsonLike[]
  runs?: JsonLike[]
  days?: number
  now?: number
}): UsageResult
export declare function formatDuration(ms: number | null): string
export declare function formatUsageMarkdown(result: UsageResult, options?: { dataDirs?: string[] }): string
export declare function main(argv?: string[]): number
