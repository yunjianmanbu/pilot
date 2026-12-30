/**
 * 开源线版本号规则：开源仓库对外声明的版本必须比产品版落后至少 N 个 minor。
 *
 * 为什么单独成文件：拆仓（split-repos.mjs）、推送（push-github / push-gitee）、
 * 发 Release（setup-github-repos.mjs）、只读校验（verify-open-source-version.mjs）
 * 四处判的是同一件事。各写一遍迟早漂成「拆仓写 1.3.4、Release 却打成 1.5.4」。
 *
 * 口径：「大版本」= 版本号中间那位（minor），patch 位不参与这条判断；落差按仓库
 * 在 MIN_MINOR_GAP_BY_REPO 里给数（桌面端 1，手机端与中继器不设落差）。
 *
 * 历史：桌面端落差原为 2。2026-12-30 按用户要求把开源线升到 2.7.0（当时产品
 * 2.8.0，落后 1 个 minor），落差随之改为 1。
 *
 * 纯函数、不做 IO：版本号从哪个文件读、写回哪里，由调用方决定。
 */

/** 默认落差：1 个 minor */
export const DEFAULT_MIN_MINOR_GAP = 1

/**
 * 开发版（Pilot Dev）自己的版本计数器文件名，与 `pilot/pilot/package.json` 同级。
 *
 * 开发版不再由产品版派生（旧口径是「产品 minor + 2」），而是**独立自增**：
 * 每次出包取 `lastDev` 再末位 +1，出包成功后把新号写回。要发产品版时直接取
 * `lastDev` 去掉 `-dev.<时间戳>` 后缀即可（见 `productVersionFromDev`），于是
 * 「产品版 = 刚测过的那一版」是恒等式，不需要人工对齐两条线的号。
 */
export const DEV_VERSION_FILE_NAME = 'dev-version.json'

/**
 * 各仓库的落差。只有桌面端是「产品版 / 开源版」双线：官网与 Release 安装包是产品版，
 * GitHub/Gitee 上的源码是开源版。手机端（pilot-link）与中继器（pilot-connector）没有
 * 第二条产品线，源码即产品、版本号必须与发布产物同号，所以落差不设限（0）。
 */
export const MIN_MINOR_GAP_BY_REPO = {
  // 2026-12-30 起为 1：产品 2.8.0 时开源线按用户要求取 2.7.0
  pilot: 1,
  'pilot-link': 0,
  'pilot-connector': 0,
}

/**
 * 各仓库版本号所在的文件（相对仓库根）与字段名。
 * setup-github-repos.mjs 的 `versionFile` / `versionKey` 是同一份信息的另一处副本：
 * 改这里就要改那里，两边都读同一个 minor 落差表来判断。
 */
export const OPEN_SOURCE_VERSION_FILE = {
  pilot: { file: 'package.json', key: 'version' },
  'pilot-link': { file: 'manifest.json', key: 'versionName' },
  'pilot-connector': { file: 'package.json', key: 'version' },
}

/**
 * 已经公开、不再追溯的历史版本：规则从这批版本之后才生效，之前发出去的不改。
 * 写成显式清单而不是「小于某值就豁免」——豁免是一次性动作，不该随时间自动放宽。
 */
export const EXEMPT_OPEN_VERSIONS = {
  pilot: ['1.5.3'],
}

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)$/

/** 'v1.5.4' / '1.5.4' → { major, minor, patch }；不是 x.y.z 返回 null */
export function parseVersion(raw) {
  if (typeof raw !== 'string') return null
  const m = VERSION_RE.exec(raw.trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

export function formatVersion(v) {
  return `${v.major}.${v.minor}.${v.patch}`
}

/** 线性序号：把 major/minor 压成可相减的整数（假定 minor < 1000，够用到很远） */
export function minorSeq(version) {
  return version.major * 1000 + version.minor
}

export function minMinorGapFor(repo) {
  return MIN_MINOR_GAP_BY_REPO[repo] ?? 0
}

/** 该版本是否在「已开源、不追溯」清单里 */
export function isExemptOpenVersion(repo, version) {
  const parsed = parseVersion(version)
  if (!parsed) return false
  return (EXEMPT_OPEN_VERSIONS[repo] ?? []).some((item) => {
    const p = parseVersion(item)
    return p !== null && p.major === parsed.major && p.minor === parsed.minor && p.patch === parsed.patch
  })
}

/**
 * 由产品版推出开源线版本：major 不变、minor 减 N、patch 跟随产品版。
 *
 * 为什么 patch 也跟着产品版走：这样每条产品版本都唯一对应一个开源版本，不需要在仓库里
 * 另存一份「开源线自己的 patch 计数器」，也就没有计数器与产品版脱节的可能。
 *
 * 产品 minor 小于 N（例如 2.0.0 而要求落后 2 个 minor）时无法在同 major 内减出
 * 那么多 minor，这时不猜，直接抛错让人用 `--open-source-version=<x.y.z>` 显式指定。
 */
export function deriveOpenSourceVersion(productVersion, minMinorGap = DEFAULT_MIN_MINOR_GAP) {
  const product = parseVersion(productVersion)
  if (!product) throw new Error(`产品版本号不是 x.y.z：${productVersion}`)
  if (product.minor < minMinorGap) {
    throw new Error(
      `产品 ${productVersion} 的 minor 小于 ${minMinorGap}，同 major 内减不出 ${minMinorGap} 个 minor；` +
        `跨 major 边界时用 --open-source-version=x.y.z 显式指定开源版本`,
    )
  }
  return formatVersion({ major: product.major, minor: product.minor - minMinorGap, patch: product.patch })
}

/**
 * 开发版号去掉 `-dev.<时间戳>` 后缀就是产品版号：`1.10.9-dev.202612031602` → `1.10.9`。
 *
 * 这是「要发产品版了」那一步的唯一入口：产品版号不另存一份，直接取自测过的那个
 * 开发版，避免两条线的号在人工抄写时错开一格。不是版本号时返回 null。
 */
export function productVersionFromDev(devVersion) {
  const core = String(devVersion ?? '')
    .trim()
    .replace(/-dev(\.[0-9]+)?$/i, '')
  const parsed = parseVersion(core)
  return parsed ? formatVersion(parsed) : null
}

/**
 * 计数器首次缺失时的起点：沿用旧的「产品版 minor + lead」口径。
 *
 * 只在 `dev-version.json` 不存在（换机器、清理过工作区）时用一次，日常出包不参与。
 * 为什么不从产品版号原样起步：本机往往已经装过更高号的开发版（例如 1.10.9），
 * 从 1.8.9 起步会直接降级，客户端的「检查更新」判定为更旧而不装。用旧公式算出的
 * 值不小于历史号，从这里往末位自增就不会倒退。
 */
export const DEV_BOOTSTRAP_MINOR_LEAD = 2

/** 见 DEV_BOOTSTRAP_MINOR_LEAD：仅用于初始化开发版计数器。 */
export function bootstrapDevVersion(productVersion, lead = DEV_BOOTSTRAP_MINOR_LEAD) {
  const product = parseVersion(productVersion)
  if (!product) throw new Error(`产品版本号不是 x.y.z：${productVersion}`)
  return formatVersion({ major: product.major, minor: product.minor + lead, patch: product.patch })
}

/**
 * 下一个开发版主干：默认末位 +1（`1.10.9` → `1.10.10`）。
 *
 * 为什么要 +1 而不是原样复用：开发版带 `-dev.<时间戳>` 才单调，主干若不动，
 * 同一天的两次出包会落在同一个产品号上，「产品版取最新开发版」就分不清是哪一个。
 * 需要按代际跳号时传 `step`（`'minor'` / `'major'`）。
 */
export function nextDevVersion(current, step = 'patch') {
  const parsed = parseVersion(current)
  if (!parsed) throw new Error(`开发版号不是 x.y.z：${current}`)
  if (step === 'minor') return formatVersion({ major: parsed.major, minor: parsed.minor + 1, patch: 0 })
  if (step === 'major') return formatVersion({ major: parsed.major + 1, minor: 0, patch: 0 })
  return formatVersion({ major: parsed.major, minor: parsed.minor, patch: parsed.patch + 1 })
}

/**
 * 门禁判定。`ok` 为真只有三种情况：落差不设限（gap ≤ 0）、差距够大、或该版本在豁免清单里
 * （豁免由调用方用 isExemptOpenVersion 判断后自己放行：豁免是「历史不改」，不是「现在也能发」）。
 *
 * 返回里带 `allowedMax`，用于失败时告诉人「最多只能是哪个版本」。
 */
export function checkOpenSourceVersion({
  productVersion,
  openSourceVersion,
  minMinorGap = DEFAULT_MIN_MINOR_GAP,
}) {
  const product = parseVersion(productVersion)
  const open = parseVersion(openSourceVersion)
  const base = { productVersion, openSourceVersion, minMinorGap, gap: null, allowedMax: '—' }
  if (!product) return { ...base, ok: false, reason: `产品版本号不是 x.y.z：${productVersion}` }
  if (!open) return { ...base, ok: false, reason: `开源版本号不是 x.y.z：${openSourceVersion}` }

  const gap = minorSeq(product) - minorSeq(open)
  const maxSeq = minorSeq(product) - minMinorGap
  const allowedMax =
    maxSeq >= 0
      ? formatVersion({ major: Math.floor(maxSeq / 1000), minor: maxSeq % 1000, patch: 999 })
      : '—'
  const detail = { ...base, gap, allowedMax }

  if (minMinorGap <= 0) return { ...detail, ok: true, reason: '' }
  if (gap >= minMinorGap) return { ...detail, ok: true, reason: '' }
  if (gap < minMinorGap) {
    if (gap <= 0) {
      return {
        ...detail,
        ok: false,
        reason: `开源版本 ${openSourceVersion} 不比产品版 ${productVersion} 旧，要求落后至少 ${minMinorGap} 个 minor`,
      }
    }
    return {
      ...detail,
      ok: false,
      reason: `只落后 ${gap} 个 minor，要求至少 ${minMinorGap} 个（开源线最高只能到 ${allowedMax}）`,
    }
  }
  return { ...detail, ok: true, reason: '' }
}
