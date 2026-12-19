// 解析 macOS 代码签名身份：优先用稳定的本机自签身份，没有才退回 ad-hoc（`-`）。
//
// 为什么需要固定身份：ad-hoc 签名的 designated requirement 是 `cdhash H"…"`，
// 每次重新打包（代码变了）CDHash 就变，钥匙串里「始终允许」的授权和 TCC 的
// 文件夹授权都会随之失效，升级后要重新授权一遍。换成固定的自签证书后，
// designated requirement 由 bundle identifier + 证书决定，升级前后不变，
// 已有授权才能沿用。
//
// 身份从哪来：
// 1. 环境变量 `PILOT_MAC_SIGN_IDENTITY`（或 electron-builder 的 `CSC_NAME`）显式指定；
// 2. 本机钥匙串里名为 `Pilot Local Sign` 的代码签名身份（由 mac-local-sign-identity.mjs 创建）；
// 3. 都没有就退回 ad-hoc，保持旧行为。
const { execFileSync } = require('node:child_process')

const LOCAL_SIGN_IDENTITY_NAME = 'Pilot Local Sign'
const LOCAL_SIGN_IDENTITY_ENV = 'PILOT_MAC_SIGN_IDENTITY'

/** 默认执行器：只读查询 `security find-identity`，失败按「没有身份」处理。 */
function defaultRun(args) {
  try {
    return execFileSync('security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    return ''
  }
}

/**
 * 解析 `security find-identity -v -p codesigning` 的输出：
 *   `  1) 0123…ABCD "Pilot Local Sign"`
 * 返回 `[{ hash, name }]`。识别不了的行走忽略。
 */
function parseSigningIdentities(output) {
  const list = []
  const pattern = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.+)"\s*$/gm
  let match
  while ((match = pattern.exec(String(output ?? ''))) !== null) {
    list.push({ hash: match[1], name: match[2].trim() })
  }
  return list
}

function listSigningIdentities(run = defaultRun) {
  return parseSigningIdentities(run(['find-identity', '-v', '-p', 'codesigning']))
}

/**
 * 决定这次用哪个签名身份。
 * 返回 `{ identity, kind }`：kind = 'explicit' | 'local' | 'adhoc'。
 */
function resolveMacSignIdentity(options = {}) {
  const env = options.env ?? process.env
  const explicit = String(env[LOCAL_SIGN_IDENTITY_ENV] ?? env.CSC_NAME ?? '').trim()
  if (explicit) return { identity: explicit, kind: 'explicit' }
  const identities = listSigningIdentities(options.run ?? defaultRun)
  const local = identities.find((item) => item.name === LOCAL_SIGN_IDENTITY_NAME)
  if (local) return { identity: local.name, kind: 'local' }
  return { identity: '-', kind: 'adhoc' }
}

/** `codesign` 的参数：`--deep` 连 Frameworks/Helpers 一起签；两种身份都不盖时间戳。 */
function codesignSignArgs(identity, appPath) {
  return ['--force', '--deep', '--sign', identity, '--timestamp=none', appPath]
}

module.exports = {
  LOCAL_SIGN_IDENTITY_NAME,
  LOCAL_SIGN_IDENTITY_ENV,
  parseSigningIdentities,
  listSigningIdentities,
  resolveMacSignIdentity,
  codesignSignArgs,
}
