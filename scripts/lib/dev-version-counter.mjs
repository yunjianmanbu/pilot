/**
 * 开发版版本计数器（`pilot/pilot/dev-version.json`）的读写。
 *
 * 为什么单独成文件：出包脚本（`package-dev.mjs`）要推进它、校验脚本
 * （`verify-open-source-version.mjs`）要读它、测试要证明「写进去的字节能被重新读回」。
 * 三处各写一遍解析逻辑，迟早漂成「出包写 lastDev、校验读 version」。
 *
 * 契约：
 * - 只有 `lastDev` 参与判定（x.y.z，不带 `-dev` 后缀）；
 * - 读侧对缺失、损坏、类型不对、版本不合规一律返回空串，由调用方决定怎么报；
 * - 写侧遇到不合规的号直接抛错——静默丢号会让下一次出包重号。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DEV_VERSION_FILE_NAME, nextDevVersion, parseVersion } from './open-source-version.mjs'

/** 计数器在客户端目录里的文件名（与 `package.json` 同级）。 */
export function devCounterPath(clientDir) {
  return path.join(clientDir, DEV_VERSION_FILE_NAME)
}

/**
 * 读开发版主干号；文件缺失、JSON 损坏、`lastDev` 不是 x.y.z 都返回 ''。
 * 返回 '' 表示「还没有计数器」，调用方按首次初始化处理。
 */
export function readDevCounter(file) {
  if (!file || !existsSync(file)) return ''
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const value = typeof raw?.lastDev === 'string' ? raw.lastDev.trim() : ''
    return parseVersion(value) ? value : ''
  } catch {
    return ''
  }
}

/**
 * 把刚出包的主干号写回计数器，并落盘。
 * 返回写入的字节数；写失败会抛错而不是返回 false，避免「以为占了号、其实没写」。
 */
export function writeDevCounter(file, core) {
  const value = String(core ?? '').trim()
  if (!parseVersion(value)) throw new Error(`开发版号不是 x.y.z：${core}`)
  mkdirSync(path.dirname(file), { recursive: true })
  const body = `${JSON.stringify(
    { lastDev: value, updatedAt: new Date().toISOString(), nextDev: nextDevVersion(value) },
    null,
    2,
  )}\n`
  writeFileSync(file, body, 'utf8')
  return Buffer.byteLength(body)
}
