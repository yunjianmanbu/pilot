export declare const AGENT_LABEL: string
export declare const AGENT_PLIST_NAME: string
export declare const AGENT_PLIST_INSTALL_PATH: string
export declare const AGENT_TOKEN_PATH: string
export declare const AGENT_LOG_PATH: string
export declare const PROXY_MODE_FLAG: string
export declare const PKG_IDENTIFIER: string
export declare const DEFAULT_INSTALL_DIR: string
export declare const DEFAULT_BUNDLE_NAME: string
export declare const DEFAULT_EXECUTABLE_NAME: string
export declare function launchAgentPlistXml(options?: {
  installDir?: string
  bundleName?: string
  executableName?: string
}): string
export declare function postinstallScript(): string
export declare function pkgFileName(version: string, arch: string): string
