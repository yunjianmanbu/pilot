/**
 * `release-channel.mjs` 的类型声明：脚本本身是纯 ESM，但测试（vitest + tsc）要 import
 * 它，没有声明文件时 `tsc -p tsconfig.node.json` 会报 TS7016。
 */

export declare function isDevReleaseVersion(version: unknown): boolean
export declare function isDevArtifactName(name: unknown): boolean
export declare function assertReleaseVersion(version: string, source: string): void
export declare function assertReleaseArtifact(name: string, source: string): void
