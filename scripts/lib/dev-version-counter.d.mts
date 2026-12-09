/**
 * 类型声明：测试（vitest + tsc）要 import 这个纯 ESM 脚本；没有声明文件时
 * `tsc -p tsconfig.node.json` 会报 TS7016。手法与同目录的 release-channel.d.mts 一致。
 */

export declare function devCounterPath(clientDir: string): string
export declare function readDevCounter(file: string | null | undefined): string
export declare function writeDevCounter(file: string, core: string): number
