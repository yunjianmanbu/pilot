/**
 * 开发版专属插件的进程级闸门（内网穿透、远程桌面，名单见
 * `shared/dev-only-plugins.json`）。
 *
 * 为什么不直接在调用点读 `processBuildChannel()`：`manifest`、`builtin` 这些模块被
 * 大量单元测试与 `pilot serve` 直接 import，不该为了一个布尔值把 `electron` 拉进
 * 测试环境。这里保存一个纯值，由 `index.ts` 在启动时按构建通道写入：
 *
 *   - 开发版（Pilot Dev，或从源码跑）：true —— 内置列表含这两个插件，装过的照常加载；
 *   - 产品化版：false —— 内置列表不出现、装不上；`~/.pilot/plugins` 里开发版装过的
 *     同名副本也不列出、不加载（两份版本共用这一个插件目录）。
 *
 * 默认 true：`pilot serve` 与测试沿用原有行为，只有明确判定为产品的进程才关。
 */
let enabled = true

/** 启动时注入一次；之后整个进程生命周期内不变。 */
export function setDevOnlyPluginsEnabled(value: boolean): void {
  enabled = value
}

export function devOnlyPluginsEnabled(): boolean {
  return enabled
}
