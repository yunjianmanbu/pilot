/**
 * `release-plan.mjs` 的类型声明：脚本本身是纯 ESM，但测试（vitest + tsc）要 import
 * 它，没有声明文件时 `tsc -p tsconfig.node.json` 会报 TS7016。
 */

export type ReleaseStepKind = 'read' | 'write'

export interface ReleaseStep {
  id: string
  title: string
  kind: ReleaseStepKind
  optional?: boolean
}

export declare const RELEASE_STEPS: ReleaseStep[]
export declare const STEP_IDS: string[]
export declare const USAGE: string

export interface ReleasePlan {
  apply: boolean
  dry: boolean
  version: string
  openVersion: string
  only: string[]
  from: string
  skip: string[]
  user: string
  server: string
  remoteOwner: string
  allowDirty: boolean
  withSite: boolean
  skipFullVerify: boolean
  /** 本轮要同步的平台键；为空表示按脚本默认处理全部平台 */
  platforms: string[]
  list: boolean
  help: boolean
  errors: string[]
  /** 预检读到的开源线版本（buildCommands 的兜底来源） */
  detectedOpenVersion?: string
}

export interface ReleaseCommand {
  id: string
  title: string
  kind: ReleaseStepKind
  bin?: 'node' | 'powershell'
  script?: string
  args?: string[]
  /** DRY 模式下这一步是否也能真跑（带 --dry / --check） */
  dryRuns?: boolean
  /** 非空表示本轮跳过这一步 */
  skip?: string
}

export declare function parseArgs(argv?: string[]): ReleasePlan
export declare function resolveReleasePlatforms(
  platforms: Record<string, { file?: string }> | undefined,
  version: string,
  fileExists: (file: string) => boolean,
): { include: string[]; missing: Array<{ platform: string; expected: string }> }
export declare function selectSteps(plan: ReleasePlan): ReleaseStep[]
export declare function validateProductVersion(version: unknown): { ok: boolean; reason: string }
export declare function buildCommands(plan: ReleasePlan): ReleaseCommand[]
export declare function formatCommand(step: ReleaseCommand): string
