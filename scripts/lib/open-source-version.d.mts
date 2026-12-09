/**
 * 类型声明：脚本本身是纯 ESM，但测试（vitest + tsc）要 import 它，没有声明文件时
 * `tsc -p tsconfig.node.json` 会报 TS7016。手法与同目录的 release-channel.d.mts 一致。
 */

export interface SemverParts {
  major: number
  minor: number
  patch: number
}

export interface OpenSourceVersionVerdict {
  ok: boolean
  productVersion: string
  openSourceVersion: string
  minMinorGap: number
  gap: number | null
  allowedMax: string
  reason: string
}

export declare const DEFAULT_MIN_MINOR_GAP: number
export declare const DEV_VERSION_FILE_NAME: string
export declare const DEV_BOOTSTRAP_MINOR_LEAD: number
export declare const MIN_MINOR_GAP_BY_REPO: Record<string, number>
export declare const OPEN_SOURCE_VERSION_FILE: Record<string, { file: string; key: string }>
export declare const EXEMPT_OPEN_VERSIONS: Record<string, string[]>

export declare function parseVersion(raw: unknown): SemverParts | null
export declare function formatVersion(version: SemverParts): string
export declare function minorSeq(version: SemverParts): number
export declare function minMinorGapFor(repo: string): number
export declare function isExemptOpenVersion(repo: string, version: string): boolean
export declare function deriveOpenSourceVersion(productVersion: string, minMinorGap?: number): string
export declare function bootstrapDevVersion(productVersion: string, lead?: number): string
export declare function productVersionFromDev(devVersion: string): string | null
export declare function nextDevVersion(current: string, step?: 'patch' | 'minor' | 'major'): string
export declare function checkOpenSourceVersion(input: {
  productVersion: string
  openSourceVersion: string
  minMinorGap?: number
}): OpenSourceVersionVerdict
