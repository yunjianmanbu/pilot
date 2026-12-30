import devOnly from './dev-only-plugins.json'

/**
 * 只在开发版发放的内置插件（id）。清单本体在 `dev-only-plugins.json`：
 * 打包前的 `scripts/prepare-builtin-plugins.mjs` 读同一份文件把产品化版安装包里
 * 的这几个插件剔掉，主进程再用这里的名单挡一遍，两处不会各写各的。
 */
export const DEV_ONLY_PLUGIN_IDS: readonly string[] = devOnly.plugins

export function isDevOnlyPlugin(id: string): boolean {
  return DEV_ONLY_PLUGIN_IDS.includes(String(id ?? '').trim())
}
