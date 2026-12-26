import { readFile, stat } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import {
  isBinary,
  MAX_SEARCH_FILE_BYTES,
  pathExists,
  resolveExisting,
  SKIP_DIRS,
  toPosix,
  workspaceRoot,
} from './shared'
import { redactSecretLine } from './redact'
import {
  collectTree,
  expandBraces,
  MAX_LINE_CHARS,
  resolveRipgrep,
  runRipgrep,
  rustRegexUnsupported,
  type SearchMatch,
} from './search-collect'
import { SEARCH_EXTRA_SKIP_DIRS, SEARCH_IGNORE_FILE } from './search-ignore'
import { ripgrepThreads, SEARCH_FILE_BLOCK } from './search-concurrency'

export type { SearchMatch }

/**
 * 搜索结果的 metadata。写成 type 而非 interface，才能直接给
 * ToolResult 的 `Record<string, unknown>` 赋值。忽略规则的三类计数
 * 必须对模型可见：结果变少时，它要能分清是「没命中」还是「被规则剪掉了」。
 */
export type SearchMetadata = {
  matches: number
  filesSearched: number
  globMatched: number
  truncated: boolean
  engine: 'ripgrep' | 'builtin'
  dirsPruned: number
  directories: number
  cacheHit: boolean
  ignore: {
    fromGitignore: number
    skipped: number
    negations: number
    unreadable: number
    rescued: number
    disabled: boolean
    workspaceFile: string | null
  }
  /**
   * true = 命中行太多，rg 被提前 kill：结果里的这部分不再保证是路径序前 N 条。
   * 与 truncated 分开报，否则模型会把「先停」当成「刚好搜完」。
   */
  overflow?: boolean
  fallback?: string
}

export interface SearchOptions {
  query: string
  path?: string
  glob?: string
  regex?: boolean
  caseSensitive?: boolean
  maxResults?: number
  context?: number
}

export function globToRegExp(glob: string): RegExp {
  // 花括号展开与 rg 参数构造共用同一份实现（search-collect.ts），两条引擎
  // 对 `*.{js,vue}` 的理解不会分家。
  const patterns = expandBraces(glob).map((raw) => {
    // A pattern with no slash is a bare filename pattern. Models pass it the
    // way ripgrep reads it — "*.ts" means "every *.ts below the search root"
    // — so match it at any depth instead of only at the root, where it would
    // silently select zero files.
    const trimmed = raw.replace(/^\.\//, '')
    const pattern = trimmed.includes('/') ? trimmed : `**/${trimmed}`
    let out = ''
    for (let index = 0; index < pattern.length; index += 1) {
      const char = pattern[index]!
      if (char === '*') {
        if (pattern[index + 1] === '*') {
          index += 1
          if (pattern[index + 1] === '/') index += 1
          out += '(?:.*/)?'
        } else {
          out += '[^/]*'
        }
      } else if (char === '?') {
        out += '[^/]'
      } else if ('\\^$+.|()[]{}'.includes(char)) {
        out += `\\${char}`
      } else {
        out += char
      }
    }
    return out
  })
  return new RegExp(`^(?:${patterns.join('|')})$`, process.platform === 'win32' ? 'i' : '')
}

interface ScanParams {
  base: string
  files: string[]
  query: string
  matcher: RegExp | null
  glob: RegExp | null
  caseSensitive: boolean
  maxResults: number
  /**
   * 整文件级预筛：false 表示「这个文件不可能有命中行」，直接跳过解码与分行。
   * 绝大多数文件不命中，这一步把逐行匹配的开销从「每个文件」降到「每个命中文件」。
   */
  mayMatch: (buffer: Buffer) => boolean
}

/**
 * 正则里的 `^` / `$` 在整段文本上一次 test 时指的是全文首尾，逐行 test 时才是
 * 行首行尾。含未转义锚点时两者不等价，一律不做预筛（宁可慢，不能漏）。
 */
function isAnchoredQuery(pattern: string): boolean {
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char !== '^' && char !== '$') continue
    let backslashes = 0
    for (let prev = index - 1; prev >= 0 && pattern[prev] === '\\'; prev -= 1) backslashes += 1
    if (backslashes % 2 === 0) return true
  }
  return false
}

/**
 * 预筛谓词。三条并行路径：
 * - 非正则：先按原始字节比对（源码里的 API 名大小写通常与查询一致），不中再退回
 *   解码一次后的小写包含。字节比对不解码、不分配，是主路径。
 * - 正则无锚点：解码一次后整段 test，命中才分行定位。
 * - 正则含锚点：不预筛。
 */
function buildMayMatch(
  query: string,
  matcher: RegExp | null,
  caseSensitive: boolean,
): (buffer: Buffer) => boolean {
  const needle = Buffer.from(query, 'utf8')
  const queryLower = query.toLowerCase()
  if (!matcher) {
    return (buffer) => {
      if (buffer.includes(needle)) return true
      if (caseSensitive) return false
      return buffer.toString('utf8').toLowerCase().includes(queryLower)
    }
  }
  if (isAnchoredQuery(query)) return () => true
  return (buffer) => matcher.test(buffer.toString('utf8'))
}

async function scanOneFile(params: ScanParams, rel: string): Promise<{ read: boolean; hits: SearchMatch[] }> {
  if (params.glob && !params.glob.test(rel)) return { read: false, hits: [] }
  const absolute = join(params.base, rel)
  let buffer: Buffer
  try {
    // 不再先 stat：readFile 失败（目录、被删、无权限）与超限都在下面判，
    // 每个文件少一次 syscall —— 本仓库一次搜索 4459 个文件，这个开销不小。
    buffer = await readFile(absolute)
  } catch {
    return { read: false, hits: [] }
  }
  if (buffer.length > MAX_SEARCH_FILE_BYTES) return { read: false, hits: [] }
  if (isBinary(buffer)) return { read: false, hits: [] }
  if (!params.mayMatch(buffer)) return { read: true, hits: [] }
  const lines = buffer.toString('utf8').split('\n')
  const hits: SearchMatch[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    const matched = params.matcher
      ? params.matcher.test(line)
      : params.caseSensitive
        ? line.includes(params.query)
        : line.toLowerCase().includes(params.query.toLowerCase())
    if (!matched) continue
    hits.push({
      path: rel,
      line: index + 1,
      text: redactSecretLine(line.trim().slice(0, MAX_LINE_CHARS), rel),
    })
  }
  return { read: true, hits }
}

/**
 * 第四档：块内并发、块间串行的扫描。
 *
 * 结果是确定的：文件顺序来自 `collectTree` 的排序，块内按同一顺序合并，
 * 达到 maxResults 就停。并发只压缩等待时间，不改变截断点 —— 否则同一个
 * 查询两次返回的文件集不同，而调用方还以为结果完整。
 *
 * 块大小 = `SEARCH_FILE_BLOCK`（机器自适应并发 × 4）：实测同时在飞 192 个
 * 文件时最快（中位 1740ms，64 个则 1834ms），而并发值本身由核数与内存推导，
 * 见 `search-concurrency.ts`。两边引用同一个常量，改一处不会让另一处漂移。
 */
async function scanBuiltin(params: ScanParams): Promise<{
  matches: SearchMatch[]
  filesSearched: number
  truncated: boolean
}> {
  const matches: SearchMatch[] = []
  const blockSize = SEARCH_FILE_BLOCK
  let filesSearched = 0
  let truncated = false
  for (let offset = 0; offset < params.files.length && !truncated; offset += blockSize) {
    const block = params.files.slice(offset, offset + blockSize)
    const results = await Promise.all(block.map((rel) => scanOneFile(params, rel)))
    for (const result of results) {
      if (result.read) filesSearched += 1
      for (const hit of result.hits) {
        if (matches.length >= params.maxResults) {
          truncated = true
          break
        }
        matches.push(hit)
      }
      if (truncated) break
    }
  }
  return { matches, filesSearched, truncated }
}

async function readTextForContext(base: string, rel: string): Promise<string[]> {
  try {
    return (await readFile(join(base, rel), 'utf8')).split('\n')
  } catch {
    return []
  }
}

/**
 * 引擎选择的实测依据（本仓库 4459 个候选文件，`tests/zz-bench-search-real.test.ts`）：
 *
 * | 查询 | 内置 | ripgrep（无 --sort）|
 * | --- | --- | --- |
 * | 字面量 invalidateSearchCache | 1.7-2.3s | 2.6-2.7s |
 * | 大小写不敏感字面量 SEARCH_CONCURRENCY | 1.7s | 2.7s |
 * | 正则 regExp\( | 1.0s | 1.6-1.8s |
 * | 带 path 收窄的 setTheme | 0.25s | 0.8s |
 *
 * 内置快在「整文件一次字节预筛」：先 `Buffer.includes` 判整个文件有没有可能命中，
 * 绝大多数文件到此结束，不做解码、不匹配。ripgrep 是逐行正则，即使 `-F` 也要
 * 每行进一次匹配器；小文件多的仓库里这个常数差就是全部差距。所以默认用内置，
 * 只有当内置的能力边界不够用时才交给 rg：
 * - 候选文件撞到 2 万上限（内置看不全，rg 不受这个限制）；
 * - 选中级剔除规则（rg 理解完整 git 语义，内置只做了保守子集）。
 *
 * `PILOT_SEARCH_ENGINE=builtin|ripgrep` 可强制指定，用于排障与对拍。
 */
function engineOverride(): 'builtin' | 'ripgrep' | null {
  const raw = (process.env['PILOT_SEARCH_ENGINE'] ?? '').trim().toLowerCase()
  if (raw === 'builtin' || raw === 'ripgrep') return raw
  return null
}

function chooseEngine(input: {
  rgEligible: boolean
  truncated: boolean
  override: 'builtin' | 'ripgrep' | null
}): { engine: 'ripgrep' | 'builtin'; reason: string | null } {
  if (input.override === 'builtin') return { engine: 'builtin', reason: 'builtin-forced' }
  if (!input.rgEligible) return { engine: 'builtin', reason: null }
  if (input.override === 'ripgrep') return { engine: 'ripgrep', reason: null }
  if (input.truncated) return { engine: 'ripgrep', reason: null }
  return { engine: 'builtin', reason: 'builtin-preferred' }
}

export async function searchFiles(
  root: string,
  options: SearchOptions,
): Promise<{ output: string; metadata: SearchMetadata }> {
  const query = options.query
  if (!query) throw new Error('query must be a non-empty string')
  const start = await resolveExisting(root, options.path ?? '.')
  const startInfo = await stat(start)
  const singleFile = startInfo.isFile() ? start : null
  const startDirectory = singleFile ? dirname(singleFile) : start
  const base = await workspaceRoot(root)
  const maxResults = Math.min(200, Math.max(1, Number(options.maxResults ?? 80) || 80))
  // 正则编译失败时给模型一句能改的错，而不是把 Raw SyntaxError 抛出去。
  let matcher: RegExp | null = null
  if (options.regex) {
    try {
      matcher = new RegExp(query, options.caseSensitive ? '' : 'i')
    } catch (error) {
      throw new Error(
        `Invalid regular expression ${JSON.stringify(query)} (${(error as Error).message}); drop regex or fix the pattern`,
      )
    }
  }
  const glob = options.glob ? globToRegExp(options.glob) : null

  const tree = await collectTree(base, startDirectory, singleFile)
  // 工作区忽略文件是否存在，与「从 .gitignore 读到多少条规则」无关；
  // metadata 要报告前者，否则排障时会以为这个文件已经建好了。
  const workspaceIgnoreFile = await pathExists(join(base, SEARCH_IGNORE_FILE))
  const params: ScanParams = {
    base,
    files: tree.files,
    query,
    matcher,
    glob,
    caseSensitive: Boolean(options.caseSensitive),
    maxResults,
    mayMatch: buildMayMatch(query, matcher, Boolean(options.caseSensitive)),
  }

  let matches: SearchMatch[] = []
  let filesSearched = 0
  let truncated = tree.truncated
  let overflow = false
  let engine: 'ripgrep' | 'builtin' = 'builtin'
  let fallback: string | null = null

  const binary = await resolveRipgrep()
  // 单文件搜索不交给 rg：它只能给一个目录，撒出去就是“搜整个目录”而不是
  // “搜这一个文件”，候选集直接变大。内置路径只有一文件，快得多也准。
  const singleOk = !singleFile || !glob || glob.test(tree.files[0] ?? '')
  // 第二档的保守回退（否定规则指向已剪目录内部）是内置路径独有的语义：
  // rg 按 git 语义无法把被忽略目录里的例外文件救回来。此时若交给 rg，
  // 同一查询会因为装了二进制而少一部分结果，所以改由内置路径独占回答。
  const unsupported = options.regex ? rustRegexUnsupported(query) : null
  // rg 能接的前提（与快慢无关，而是语义/能力边界）。
  const rgEligible =
    Boolean(binary) && !singleFile && singleOk && !unsupported && tree.counts.rescued === 0 && tree.files.length > 0
  const choice = chooseEngine({
    rgEligible,
    truncated: tree.truncated,
    override: engineOverride(),
  })
  const useRipgrep = choice.engine === 'ripgrep'
  if (useRipgrep && binary) {
    const ignoreFilePath = join(base, SEARCH_IGNORE_FILE)
    const ignoreFile = !tree.counts.disabled && workspaceIgnoreFile ? ignoreFilePath : null
    const searchRoot = toPosix(relative(base, startDirectory)) || '.'
    const run = await runRipgrep(binary.path, {
      base,
      searchRoot,
      query,
      regex: Boolean(options.regex),
      caseSensitive: Boolean(options.caseSensitive),
      ...(options.glob ? { glob: options.glob } : {}),
      maxResults,
      ignoreFile,
      ignoreEnabled: !tree.counts.disabled,
      skipDirNames: [...SKIP_DIRS, ...SEARCH_EXTRA_SKIP_DIRS],
      // 默认 null：让 rg 按可用并行度自己定线程数（实测默认即最优）。
      threads: ripgrepThreads(),
    })
    if (run) {
      engine = 'ripgrep'
      matches = run.matches.slice(0, maxResults)
      filesSearched = run.filesSearched
      truncated = truncated || run.matches.length >= maxResults
      overflow = run.overflowed
    } else {
      fallback = 'ripgrep-run-failed'
    }
  } else if (choice.reason === 'builtin-forced') {
    // 显式指定引擎时这是选择而不是降级，即使机器上没装 rg 也不报 ripgrep-missing。
    fallback = 'builtin-forced'
  } else if (!binary) {
    fallback = 'ripgrep-missing'
  } else if (singleFile) {
    fallback = 'single-file'
  } else if (unsupported) {
    // JS 正则支持、Rust regex 不支持（lookaround、反向引用等）：内置路径能答。
    fallback = `rust-regex-unsupported:${unsupported}`
  } else if (tree.counts.rescued > 0) {
    fallback = 'ignore-rescue'
  } else if (tree.files.length === 0) {
    // 没有候选文件时 rg 没东西可搜，也不会被启动；说明原因，别让 engine=builtin 看上去像选择。
    fallback = 'no-candidate-files'
  } else if (choice.reason) {
    // 默认策略主动选了内置：报出来，别让 engine=builtin 看上去像 rg 挂了。
    fallback = choice.reason
  }

  if (engine === 'builtin') {
    const scanned = await scanBuiltin(params)
    matches = scanned.matches
    truncated = truncated || scanned.truncated
    // rg 用的是它自己的搜索计数，内置路径用它实际读过的文件数（更贴近本工具的语义）。
    filesSearched = scanned.filesSearched
  }

  const metadata: SearchMetadata = {
    matches: matches.length,
    filesSearched,
    globMatched: tree.files.length,
    truncated,
    engine,
    dirsPruned: tree.dirsPruned,
    directories: tree.dirs,
    cacheHit: tree.fromCache,
    ignore: {
      fromGitignore: tree.counts.rules,
      skipped: tree.counts.skipped,
      negations: tree.counts.negations,
      unreadable: tree.counts.unreadable,
      rescued: tree.counts.rescued,
      disabled: tree.counts.disabled,
      workspaceFile: workspaceIgnoreFile ? SEARCH_IGNORE_FILE : null,
    },
    ...(overflow ? { overflow: true } : {}),
    ...(fallback ? { fallback } : {}),
  }

  const scope = options.path && options.path !== '.' ? ` in ${options.path}` : ''
  const context = Math.min(5, Math.max(0, Number(options.context ?? 0) || 0))

  if (matches.length === 0) {
    const globMatched = glob ? tree.files.filter((rel) => glob.test(rel)).length : tree.files.length
    const reason =
      tree.files.length === 0
        ? tree.dirsPruned > 0
          ? ` Every directory under ${options.path ?? '.'} was excluded by ignore rules (${tree.dirsPruned} pruned); use path and glob to search inside one, set PILOT_SEARCH_NO_IGNORE=1 to skip the rules, or edit ${SEARCH_IGNORE_FILE}.`
          : ` No readable text file was found under ${options.path ?? '.'}; check the path or read_file with a directory path first.`
        : globMatched === 0
          ? ` The glob ${JSON.stringify(options.glob)} selected no file paths under ${options.path ?? '.'}.`
          : ''
    return {
      output: `No matches${scope} (searched ${filesSearched} files).${reason}`,
      metadata,
    }
  }

  if (context === 0) {
    const output = matches.map((match) => `${match.path}:${match.line}: ${match.text}`).join('\n')
    return {
      output: `${output}${
        truncated ? '\n…（reached result limit; narrow the glob or query）' : ''
      }`,
      metadata,
    }
  }

  const grouped = new Map<string, number[]>()
  for (const match of matches) {
    const bucket = grouped.get(match.path) ?? []
    bucket.push(match.line)
    grouped.set(match.path, bucket)
  }
  const blocks: string[] = []
  for (const [path, lineNumbers] of grouped) {
    const lines = await readTextForContext(base, path)
    for (const lineNumber of lineNumbers) {
      const from = Math.max(1, lineNumber - context)
      const to = Math.min(lines.length, lineNumber + context)
      const body: string[] = []
      for (let current = from; current <= to; current += 1) {
        const text = (lines[current - 1] ?? '').trim().slice(0, MAX_LINE_CHARS)
        body.push(`${path}:${current}: ${redactSecretLine(text, path)}`)
      }
      blocks.push(body.join('\n'))
    }
  }
  return {
    output: `${blocks.join('\n--\n')}${
      truncated ? '\n…（reached result limit; narrow the glob or query）' : ''
    }`,
    metadata,
  }
}
