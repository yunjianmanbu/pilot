/**
 * `dev-output-retention.mjs` 的类型声明：脚本本身是纯 ESM，但测试（vitest + tsc）
 * 要 import 它，没有声明文件时 `tsc -p tsconfig.node.json` 会报 TS7016。
 */

export declare const DEFAULT_KEEP_DAYS: number

export interface OutputDirEntry {
  name: string
  mtimeMs: number
}

export interface RetentionOptions {
  now?: number
  keepDays?: number
  keep?: string[]
}

export declare function selectExpiredOutputs(
  entries: OutputDirEntry[],
  options?: RetentionOptions,
): string[]
