/**
 * `build-channels.mjs` 的类型声明。
 *
 * `tsconfig.node.json` 没有开 `allowJs`，而 `tests/installer-config.test.ts` 要
 * typecheck 通过就必须有声明文件跟着这个 `.mjs`。
 */
export interface BuildChannel {
  readonly appId: string
  readonly executableName: string
  readonly productName: string
}

export declare const PRODUCT_CHANNEL: BuildChannel
export declare const DEV_CHANNEL: BuildChannel

export declare function defaultInstallDir(executableName: string, localAppData?: string): string
export declare function startsWithIgnoringCase(prefix: string, candidate: string): boolean
export declare function installDirReaches(installer: string, other: string): boolean
export declare function withinInstallDir(installDir: string, processPath: string): boolean
export declare function installDirConflicts(a: string, b: string): string[]
export declare function channelSeparationProblems(channels?: {
  product?: BuildChannel
  dev?: BuildChannel
  localAppData?: string
}): string[]
export declare function staleInstallDirs(dirNames: string[], productExecutable?: string): string[]
