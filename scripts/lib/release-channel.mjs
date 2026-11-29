/**
 * 发布链路的通道闸门：只放产品化版过去。
 *
 * 背景：同一套代码现在能出两种包——产品化版（Pilot）和本机自测用的开发版
 * （Pilot Dev，版本号 `-dev` 后缀，产物名带 `Pilot-Dev-`）。开发版必须留在本机，
 * 一旦进了 `pilot/release`、`latest.json`、GitHub Release 或官网，所有装了产品化版
 * 的用户都会被推上一份「本机自测包」。
 *
 * 所以每个发布脚本在动手前先过这里。判据只有两条，都不看人：
 *   - 版本号是不是带 `-dev` 后缀；
 *   - 产物名是不是带 `Pilot-Dev-` 前缀。
 *
 * 为什么独立成模块：write-desktop-manifest / upload-release-assets /
 * verify-release 三处都要用，各写一遍正则迟早会出现「一处改了一处没改」。
 */

/** `1.5.2-dev`、`1.5.2-dev.3`、`1.5.2-DEV` 都算开发版。 */
const DEV_VERSION_PATTERN = /(^|[-.])dev(\.[0-9]+)?$/i
/** package-dev.mjs 产出的文件名，例如 `Pilot-Dev-1.5.2-dev-x64-setup.exe`。 */
const DEV_ARTIFACT_PATTERN = /pilot-dev-/i

export function isDevReleaseVersion(version) {
  return DEV_VERSION_PATTERN.test(String(version ?? '').trim())
}

export function isDevArtifactName(name) {
  return DEV_ARTIFACT_PATTERN.test(String(name ?? ''))
}

/**
 * @param {string} version 版本号
 * @param {string} source 调用点说明，出现在报错里
 * @throws {Error} 是开发版
 */
export function assertReleaseVersion(version, source) {
  if (!isDevReleaseVersion(version)) return
  throw new Error(
    `${source}：${version} 是开发版（-dev 后缀），不能进发布链路。` +
      `开发版只装在本机，发布请用产品化版本号（例如 ${String(version).split('-')[0]}）。`,
  )
}

/**
 * @param {string} name 产物文件名
 * @param {string} source 调用点说明，出现在报错里
 * @throws {Error} 是开发版产物
 */
export function assertReleaseArtifact(name, source) {
  if (!isDevArtifactName(name)) return
  throw new Error(
    `${source}：${name} 是开发版产物（Pilot-Dev- 前缀），不能上传或写进清单。` +
      `开发版产物在 pilot/release-dev/，产品化版在 pilot/release/。`,
  )
}
