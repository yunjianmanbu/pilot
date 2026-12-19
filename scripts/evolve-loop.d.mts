/**
 * 类型声明：测试（vitest + tsc）要 import 这个纯 ESM 脚本；没有声明文件时
 * `tsc -p tsconfig.node.json` 会报 TS7016。手法与 `pilot/scripts/lib/*.d.mts` 一致。
 *
 * 只声明测试与脚本之间真正有契约的入口，不追求覆盖 4000 行脚本的全部导出：
 * 多声明一个签名就多一处要和实现同步的地方。
 */

/** 一条 run 记录是本机持久化过的 JSON，字段很多且按需增加，这里不逐一建模。 */
export type RunLike = Record<string, unknown>

export interface RunsDirRead {
  runs: RunLike[]
  byWorkspace: Map<string, number>
  skipped: { badLines: number; unknownEvents: number }
}

export declare const RUNS_DIR: string
export declare function readRunsDir(dataDir: string): RunsDirRead
export declare function workspaceRuns(core: unknown, dataDir?: string): RunLike[]
export declare function defaultDataDir(): string

/** 工具报错信号：按 app 版本分出 current / stale / unknown 三桶。 */
export interface ToolErrorSignal {
  kind: string
  signature: string
  title: string
  tool: string
  count: number
  versions: { current: number; stale: number; unknown: number }
  stale: boolean
  samples: { at: string; text: string; version: string }[]
}

export declare function toolErrorSignals(messages: unknown[], latestVersion?: string): ToolErrorSignal[]
export declare function latestRunVersion(runs: unknown[]): string
export declare function withRunVersions(messages: unknown[], runs: unknown[]): unknown[]
