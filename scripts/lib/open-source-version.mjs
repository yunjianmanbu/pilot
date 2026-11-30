/**
 * 开源线版本号规则：开源仓库对外声明的版本必须比产品版落后至少 N 个 minor。
 *
 * 为什么单独成文件：拆仓（split-repos.mjs）、推送（push-github / push-gitee）、
 * 发 Release（setup-github-repos.mjs）、只读校验（verify-open-source-version.mjs）
 * 四处判的是同一件事。各写一遍迟早漂成「拆仓写 1.3.4、Release 却打成 1.5.4」。
 *
 * 口径（用户原话）：「大版本」= 版本号中间那位（minor）。产品 1.5.4 时开源线最高
 * 只能是 1.3.999 —— 落后两个大版本 = 落后两个 minor，patch 位不参与这条判断。
 *
 * 纯函数、不做 IO：版本号从哪个文件读、写回哪里，由调用方决定。
 */

/** 默认落差：2 个 minor */
export const DEFAULT_MIN_MINOR_GAP = 2

/**
 * 开发版（Pilot Dev）领先产品版几个 minor。
 *
 * 三条线统一用 minor 度量落差（用户口径：开源那句「两个大版本」= 中间那位；
 * 开发版这句「两个迭代版本」同样按 minor 计），于是版本号本身就能读出层级：
 * 产品 1.5.4 → 开发版 1.7.4-dev.<时间戳>、开源版 1.3.4。三档各差 2，一眼可核对。
 *
 * 为什么不用 patch 计落差：patch 会被下一个产品版追上（产品 1.5.6 就与开发版
 * 1.5.6-dev 同号），版本号不再单调，开发版的本机增量更新会卡在「已是最新」。
 */
export const DEV_MINOR_LEAD = 2

/**
 * 各仓库的落差。只有桌面端是「产品版 / 开源版」双线：官网与 Release 安装包是产品版，
 * GitHub/Gitee 上的源码是开源版。手机端（pilot-link）与中继器（pilot-connector）没有
 * 第二条产品线，源码即产品、版本号必须与发布产物同号，所以落差不设限（0）。
 */
export const MIN_MINOR_GAP_BY_REPO = {
  pilot: 2,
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
 * 产品 minor 小于 N（例如刚跨到 2.x 的 2.0.0）时无法在同 major 内减出两个 minor，
 * 这时不猜，直接抛错让人用 `--open-source-version=<x.y.z>` 显式指定。
 */
export function deriveOpenSourceVersion(productVersion, minMinorGap = DEFAULT_MIN_MINOR_GAP) {
  const product = parseVersion(productVersion)
  if (!product) throw new Error(`产品版本号不是 x.y.z：${productVersion}`)
  if (product.minor < minMinorGap) {
    throw new Error(
      `产品 ${productVersion} 的 minor 小于 ${minMinorGap}，同 major 内减不出两个大版本；` +
        `跨 major 边界时用 --open-source-version=x.y.z 显式指定开源版本`,
    )
  }
  return formatVersion({ major: product.major, minor: product.minor - minMinorGap, patch: product.patch })
}

/**
 * 由产品版推出开发版主干版本：minor 加 lead，patch 跟随产品版（与开源线同构）。
 * 得到的是**主干**，真实开发版还要缀上 `-dev.<出包时间戳>`，见 package-dev.mjs。
 */
export function deriveDevVersion(productVersion, lead = DEV_MINOR_LEAD) {
  const product = parseVersion(productVersion)
  if (!product) throw new Error(`产品版本号不是 x.y.z：${productVersion}`)
  return formatVersion({ major: product.major, minor: product.minor + lead, patch: product.patch })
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
