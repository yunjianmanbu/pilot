import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { SKIP_DIRS } from './shared'

/**
 * 第二档：按各层 `.gitignore` 与工作区自己的排除清单剪枝。
 *
 * 设计前提是「宁可多扫一个目录，也不能漏掉用户要找的代码」，因此：
 * - 匹配按 git 的「最后匹配优先」语义：`!keep` 能救回同一条目。
 * - 额外一层保守回退：目录虽被忽略，但如果某条否定规则明确指向它内部
 *   （`!build/keep/x.ts`），不剪该目录——git 自己也救不回这种路径，但我们
 *   宁可多扫一层，把找到的结果交给模型判断。
 * - 无法解析的模式、读不出来的规则文件一律按「不跳过」处理。
 * - `PILOT_SEARCH_NO_IGNORE=1` 整体回退：只留 SKIP_DIRS 与搜索排除集。
 */

/** 工作区级排除清单，gitignore 语法，一行一条；用户可自行增删。 */
export const SEARCH_IGNORE_FILE = '.pilot/search-ignore'

/** 应急开关：忽略规则剪枝整体失效，回到第一档（只剪目录名）。 */
export function ignoreRulesDisabled(): boolean {
  const raw = (process.env['PILOT_SEARCH_NO_IGNORE'] ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'on' || raw === 'true' || raw === 'yes'
}

/** 搜索专用的额外剪枝，不改共享的 SKIP_DIRS（那份还管文件树可见性与回退点快照）。 */
export const SEARCH_EXTRA_SKIP_DIRS = new Set([
  '.build',
  'unpackage',
  'claude',
  'tmp-devcheck',
  'tmp-prodcheck',
  '.archive',
  '.tmp-promo',
])

export interface IgnoreRule {
  /** 规则文件所在目录，相对工作区根（'' 表示根）。 */
  base: string
  negate: boolean
  dirOnly: boolean
  anchored: boolean
  regex: RegExp
  source: string
  /**
   * 锚定规则里通配符之前那段「明确的目录前缀」，以 `/` 结尾
   * （`build/keep/*.json` → `build/keep/`；`build/keep` → `build/`）。
   * 否定规则靠它判断「这条规则是否指向某个已剪目录的内部」。
   */
  literalPrefix: string | null
}

export interface IgnoreCounts {
  /** 无法安全解析、被保守丢弃的规则数。 */
  skipped: number
  /** 读到但只在精确匹配时才生效的否定规则数。 */
  negations: number
  /** 读取失败的忽略文件数（ENOENT 不计）。 */
  unreadable: number
  /** 生效的规则总数。 */
  rules: number
  /** 因否定规则指向目录内部而保守放行的目录数。 */
  rescued: number
  /** 本次搜索是否整体关掉了规则剪枝（PILOT_SEARCH_NO_IGNORE）。 */
  disabled: boolean
}

export function emptyIgnoreCounts(): IgnoreCounts {
  return { skipped: 0, negations: 0, unreadable: 0, rules: 0, rescued: 0, disabled: false }
}

/**
 * 把一行 gitignore 语法编译成规则。返回 null 表示这行不参与剪枝（空行、
 * 注释、或无法安全解析的模式）。
 */
export function compileIgnorePattern(
  rawPattern: string,
  base: string,
  source: string,
): IgnoreRule | null {
  let pattern = rawPattern.replace(/\r$/, '').trim()
  if (!pattern || pattern.startsWith('#')) return null
  let negate = false
  if (pattern.startsWith('!')) {
    negate = true
    pattern = pattern.slice(1).trim()
    if (!pattern) return null
  }
  // anchored 必须在剥掉开头 `/` 之前判定：带任何内部斜杠就是锚定规则。
  const anchored = pattern.includes('/')
  let dirOnly = false
  if (pattern.endsWith('/')) {
    dirOnly = true
    pattern = pattern.replace(/\/+$/, '')
    if (!pattern) return null
  }
  if (pattern.startsWith('/')) pattern = pattern.slice(1)
  if (!pattern) return null
  const literalPrefix = anchored ? literalDirPrefix(pattern) : null
  const out = globToIgnoreRegex(pattern)
  // 无法安全解析（未闭合的字符类等）时整条丢弃：不剪比错剪安全。
  if (out === null) return null
  let regex: RegExp
  try {
    // 不区分大小写：Windows 与 macOS 的文件系统本身不区分大小写，规则跟文件系统走。
    regex = new RegExp(`^${out}$`, 'i')
  } catch {
    // 编译失败 = 无法安全解析，整条丢弃（不跳过任何东西）。
    return null
  }
  return { base, negate, dirOnly, anchored, regex, source, literalPrefix }
}

/**
 * 把一条 gitignore 模式编译成正则源。返回 null 表示无法安全解析。
 *
 * 必须支持的语法：`*`（不跨 `/`）、`**`（跨目录）、`?`、字符类 `[0-9]` / `[!a]`、
 * 反斜杠转义。字符类不能吞：`release[0-9]` 后面直接跟“星号 + 斜杠”这类产物
 * 目录规则一旦被当成字面量，第二档会静默漏掉一整棵发布产物树（实测 rg 剪了、这边没剪）。
 *
 * 注意：注释里不要写“星号紧跟斜杠”，那两字符会提前终止块注释。
 */
export function globToIgnoreRegex(pattern: string): string | null {
  let out = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!
    if (char === '\\') {
      const next = pattern[index + 1]
      if (next === undefined) return null
      out += escapeRegExpChar(next)
      index += 1
      continue
    }
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index += 1
        if (pattern[index + 1] === '/') index += 1
        out += '(?:.*/)?'
      } else {
        out += '[^/]*'
      }
      continue
    }
    if (char === '?') {
      out += '[^/]'
      continue
    }
    if (char === '[') {
      const close = pattern.indexOf(']', index + 1)
      if (close === -1) return null
      let body = pattern.slice(index + 1, close)
      // gitignore 的字符类不跨目录分隔符，带了就是写错了。
      if (!body || body.includes('/')) return null
      let negated = false
      if (body.startsWith('!') || body.startsWith('^')) {
        negated = true
        body = body.slice(1)
      }
      if (!body) return null
      let inner = ''
      for (const ch of body) {
        if (ch === '\\' || ch === ']') inner += '\\'
        inner += ch
      }
      out += '[' + (negated ? '^' : '') + inner + ']'
      index = close
      continue
    }
    out += escapeRegExpChar(char)
  }
  return out
}

function escapeRegExpChar(char: string): string {
  return '\\^$+.|()[]{}'.includes(char) ? `\\${char}` : char
}

/**
 * 锚定规则里「到第一个通配符为止」那段字面路径，裁到最后一个完整的目录段。
 * 返回 null 表示模式的第一段就带通配符（例如星号打头的 `x/y` 反例：`*` 后面
 * 紧跟斜杠那种），无法确定目录范围。
 */
function literalDirPrefix(pattern: string): string | null {
  let end = pattern.length
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!
    if (char === '*' || char === '?' || char === '[' || char === '\\') {
      end = index
      break
    }
  }
  const literal = pattern.slice(0, end)
  const slash = literal.lastIndexOf('/')
  if (slash <= 0) return null
  return literal.slice(0, slash + 1)
}

export function parseIgnoreFile(
  text: string,
  base: string,
  source: string,
  counts: IgnoreCounts,
): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const rule = compileIgnorePattern(trimmed, base, source)
    if (!rule) {
      counts.skipped += 1
      continue
    }
    if (rule.negate) counts.negations += 1
    rules.push(rule)
  }
  counts.rules += rules.length
  return rules
}

export async function readIgnoreFile(
  absolutePath: string,
  base: string,
  source: string,
  counts: IgnoreCounts,
): Promise<IgnoreRule[]> {
  try {
    return parseIgnoreFile(await readFile(absolutePath, 'utf8'), base, source, counts)
  } catch (error) {
    // ENOENT 是常态（多数目录没有 .gitignore）；EACCES、非法编码才计为
    // unreadable。少一份规则最多是少剪枝，不会漏搜索。
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') counts.unreadable += 1
    return []
  }
}

/**
 * 这条规则是否命中该路径。目录剪枝只看目录本身，所以 isDir 一律传 true。
 * 未锚定规则匹配任意一层的名字（`cache` 同时命中 `cache/` 与 `x/cache/y/`）；
 * 带 `/` 的规则只从规则文件所在目录起算。
 */
export function matchesPath(rule: IgnoreRule, relPath: string, isDir: boolean): boolean {
  if (rule.dirOnly && !isDir) return false
  let subject = relPath
  if (rule.base) {
    if (!relPath.startsWith(`${rule.base}/`)) return false
    subject = relPath.slice(rule.base.length + 1)
  }
  if (rule.anchored) return rule.regex.test(subject)
  if (rule.regex.test(basename(relPath))) return true
  return subject.split('/').some((segment) => rule.regex.test(segment))
}

/** git 的「最后匹配优先」：由最后一条命中的规则决定，否定规则可以救回。 */
export function lastMatchingRule(
  relPath: string,
  isDir: boolean,
  rules: IgnoreRule[],
): IgnoreRule | null {
  let found: IgnoreRule | null = null
  for (const rule of rules) {
    if (matchesPath(rule, relPath, isDir)) found = rule
  }
  return found
}

/**
 * 保守回退：某条否定规则明确指向 `relPath` 内部时，返回那条规则。
 * 只认「字面前缀锁定在该目录之下」的情形，`!*.md` 这种全局否定不会
 * 让所有目录都免剪——那等于关掉第二档。
 */
export function negatedInside(relPath: string, rules: IgnoreRule[]): IgnoreRule | null {
  if (!relPath) return null
  const prefix = `${relPath}/`
  for (const rule of rules) {
    if (!rule.negate || !rule.literalPrefix) continue
    if (rule.literalPrefix.startsWith(prefix)) return rule
  }
  return null
}

export function ignoredByRules(relPath: string, isDir: boolean, rules: IgnoreRule[]): boolean {
  if (!relPath) return false
  const last = lastMatchingRule(relPath, isDir, rules)
  return Boolean(last && !last.negate)
}

export function isSkippedDir(
  name: string,
  relPath: string,
  rules: IgnoreRule[],
  counts?: IgnoreCounts,
): boolean {
  // 目录名硬排除不受否定规则影响：这些目录（node_modules、.git）内容量级
  // 与搜索结果完全不成比例，`!node_modules/x` 也不值得为它扫整棵子树。
  if (SKIP_DIRS.has(name) || SEARCH_EXTRA_SKIP_DIRS.has(name)) return true
  const last = lastMatchingRule(relPath, true, rules)
  if (!last) return false
  if (last.negate) return false
  const rescue = negatedInside(relPath, rules)
  if (rescue) {
    if (counts) counts.rescued += 1
    return false
  }
  return true
}
