/**
 * 一份源码，两种构建。
 *
 * - production／产品化版：productName「Pilot」、appId `com.pilot.agent`，官网、
 *   GitHub、Gitee 上发出去的就是它，参与在线更新，清单 `latest.json` 由它写。
 * - dev／开发版：productName「Pilot Dev」、appId `com.pilot.agent.dev`，只装在本机。
 *   安装目录（`%LOCALAPPDATA%\Programs\Pilot Dev`）、userData（`Pilot Dev`）、
 *   可执行文件名、开始菜单快捷方式、产物目录（`pilot/release-dev`）全部与产品化版
 *   分开，因此两个版本可以同时装在一台机器上互不覆盖；它不参与在线更新，免得被
 *   一份 stable 安装包顶掉，也不写任何发布清单。
 *
 * 判定刻意放在运行时、从「版本号后缀 + 是否已打包」推导，而不是编译期注入常量：
 * 同一份 `out/` 产物既能打产品包也能打 dev 包，切换通道只需给 electron-builder
 * 一个参数（`-c.extraMetadata.version=1.5.2-dev` + `-c.appId=…dev`），源码里不需要
 * 任何 `if (dev)` 开关，也就不存在「忘了改回来导致产品包被打上 dev 标记」的路径。
 */

export type BuildChannel = 'production' | 'dev'

/** 产品化版身份，与 electron-builder.yml 的 appId / productName 一致。 */
export const PRODUCTION_APP_ID = 'com.pilot.agent'
export const PRODUCTION_PRODUCT_NAME = 'Pilot'

/** 开发版身份：独立 appId，Windows 上才有独立的任务栏身份与安装注册项。 */
export const DEV_APP_ID = 'com.pilot.agent.dev'
export const DEV_PRODUCT_NAME = 'Pilot Dev'

/** 开发版版本号后缀，`1.5.2` → `1.5.2-dev`。 */
export const DEV_VERSION_SUFFIX = '-dev'

/** 开发版产物的落地目录（相对 pilot/），发布脚本只认 pilot/release。 */
export const DEV_OUTPUT_DIR = 'release-dev'

/** 开发版的电脑标识（`deviceId`）后缀，见 `deviceIdForChannel`。 */
export const DEV_DEVICE_ID_SUFFIX = '-dev'

/** 显式指定通道时用的环境变量，取值 production 或 dev。 */
export const CHANNEL_ENV = 'PILOT_BUILD_CHANNEL'

export interface ChannelInput {
  /** `app.getVersion()`：已打包的 dev 版由 electron-builder 写成 `1.5.2-dev`。 */
  version: string
  /** `app.isPackaged`：从源码 `pnpm dev` 跑起来的一律算开发版。 */
  isPackaged: boolean
  /** 允许强制覆盖（CI、测试、临时用源码树跑产品身份）。 */
  env?: Record<string, string | undefined>
}

/**
 * 当前进程属于哪个通道。优先级：显式环境变量 > 版本号后缀 > 是否已打包。
 *
 * 版本号后缀优先于 `isPackaged`，是因为「本机装的开发版」本身就是一个已打包的
 * 安装包（NSIS 装出来的），它只能靠版本后缀把自己认出来。
 */
export function resolveBuildChannel(input: ChannelInput): BuildChannel {
  const forced = (input.env?.[CHANNEL_ENV] ?? '').trim().toLowerCase()
  if (forced === 'dev' || forced === 'production') return forced
  if (versionHasDevTag(input.version)) return 'dev'
  return input.isPackaged ? 'production' : 'dev'
}

/** 版本号是否带开发版后缀（大小写与多余空格都不影响判定）。 */
export function versionHasDevTag(version: string): boolean {
  // `1.5.2-dev` 与 `1.5.2-dev.3` 都算；顺便认 `-DEV` 这种手写变体。
  return /(^|[-.])dev(\.[0-9]+)?$/i.test(version.trim())
}

/**
 * 开发版版本号。已经带后缀的不再叠加，避免 `1.5.2-dev-dev`。
 */
export function devVersionOf(version: string): string {
  const base = version.trim()
  if (versionHasDevTag(base)) return base
  // 去掉已有的预发布段再拼，`1.5.2-beta.3` → `1.5.2-dev`，否则 semver 不合法。
  const core = base.split('-')[0] ?? base
  return `${core}${DEV_VERSION_SUFFIX}`
}

export function isDevChannel(channel: BuildChannel): boolean {
  return channel === 'dev'
}

/**
 * 自进化（内视 / 模块自检 / 反思 / 自主优化 / 自升级循环 / 自愈记录）是否开放。
 *
 * 只有开发版开放：这些能力要读本机源码树、跑脚本、消耗用户自己的 token，
 * 而且入口分散在设置、标题栏徽标和手机面板里，对普通使用者只会变成噪音。
 * 产品化版据此隐藏全部入口与通知，并且不启动后台采样与自动复盘。
 */
export function evolutionEnabledFor(channel: BuildChannel): boolean {
  return channel === 'dev'
}

/**
 * 专员（独立工作台会话与派单）是否开放。
 *
 * 暂时只在开发版开放：产品化版隐藏专员入口、面板与相关工具，等产品侧准备好再
 * 放开（把这里改成恒为 true 即可恢复）。与自进化一样由主进程在启动时注入，
 * 渲染层通过 bootstrap 的 `specialists` 字段拿到同一个值。
 */
export function specialistsEnabledFor(channel: BuildChannel): boolean {
  return channel === 'dev'
}

/**
 * 「电脑标识」：手机端配对、会话资源里显示的这台机器的名字。
 *
 * 两个版本装在同一台机器上时 hostname 完全相同，手机列表里就会出现两条一模
 * 一样的记录。dev 版加 `-dev` 后缀，扫到的二维码与已配对设备列表都能一眼分
 * 清是哪一份；产品化版原样返回，不做任何改写。
 */
export function deviceNameForChannel(name: string, channel: BuildChannel): string {
  const base = name.trim()
  if (channel !== 'dev') return base
  return /-dev$/i.test(base) ? base : `${base}${DEV_VERSION_SUFFIX}`
}

/**
 * 「这台电脑」的身份串（companion 的 `deviceId`）：手机端按它区分是哪一台。
 *
 * 两个版本的 userData 目录虽然分开，但 `companion.json` 里的 UUID 来自同一份
 * 历史数据/同一次迁移时会是同一个值，手机端（`pilot-link/lib/storage.js` 的
 * `deviceStorageKey`）就把两套安装当成同一台电脑，后配对的一个覆盖前一个的
 * room —— 表现就是「之前连上了，现在连不上」。dev 版在这里加后缀，产品化版
 * 原样返回，手机里因此会出现两条各自独立的「电脑」。
 *
 * 幂等：已经带后缀的不再叠加（派生值会被写回 `companion.json`）。
 */
export function deviceIdForChannel(deviceId: string, channel: BuildChannel): string {
  const base = deviceId.trim()
  if (channel !== 'dev') return base
  return base.toLowerCase().endsWith(DEV_DEVICE_ID_SUFFIX) ? base : `${base}${DEV_DEVICE_ID_SUFFIX}`
}

/** 显示名：窗口标题、托盘提示、安装目录都用它。 */
export function productNameOf(channel: BuildChannel): string {
  return channel === 'dev' ? DEV_PRODUCT_NAME : PRODUCTION_PRODUCT_NAME
}

export function appIdOf(channel: BuildChannel): string {
  return channel === 'dev' ? DEV_APP_ID : PRODUCTION_APP_ID
}

/**
 * 窗口标题按通道换名字。
 *
 * 页面自带的 `<title>Pilot</title>` 会覆盖 `BrowserWindow` 的 `title`，而文档
 * 窗口的标题又带文件名（`Pilot · 报告.md`）。两个版本装在同一台机器上时，标题
 * 是任务栏、Alt+Tab 和窗口列表里唯一能分辨两者的地方，所以统一在这里把前缀换成
 * 当前通道的显示名；产品化版原样返回，不做任何多余改写。
 */
export function titleForChannel(title: string, channel: BuildChannel): string {
  if (channel !== 'dev') return title
  return title.replace(/^Pilot(?!\s+Dev)\b/, DEV_PRODUCT_NAME)
}
