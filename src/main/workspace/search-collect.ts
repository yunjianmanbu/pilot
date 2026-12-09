import { spawn } from 'node:child_process'
import { access, readdir } from 'node:fs/promises'
import { delimiter, join, relative } from 'node:path'
import { MAX_SEARCH_FILE_BYTES, toPosix } from './shared'
import {
  emptyIgnoreCounts,
  ignoreRulesDisabled,
  isSkippedDir,
  readIgnoreFile,
  SEARCH_IGNORE_FILE,
  type IgnoreCounts,
  type IgnoreRule,
} from './search-ignore'
import { redactSecretLine } from './redact'
import { SEARCH_CONCURRENCY } from './search-concurrency'

/** 与既有行为一致：最多收集这么多文件。 */
export const MAX_SEARCH_FILES = 20_000
/** 极端工作区的兜底，达到后停止遍历并报告 truncated。 */
const HARD_VISIT_LIMIT = 200_000
/**
 * 并发读目录数与并发读文件数。串行读是主要瓶颈（实测 19.0s → 7.5s）。
 *
 * 具体数值由 `search-concurrency.ts` 按机器核数与内存推导，不再写死：4 核
 * 笔记本与 16 核工作站的最优队列深度差数倍，写死一个数两头都错。
 */
export { SEARCH_CONCURRENCY }
/** 列表缓存：15 秒内同一目录树反复搜索时省掉一次遍历。写操作会主动失效。 */
const LIST_CACHE_TTL_MS = 15_000
const LIST_CACHE_MAX_ENTRIES = 8
const RIPGREP_TIMEOUT_MS = 30_000
export const MAX_LINE_CHARS = 300

export interface SearchMatch {
  path: string
  line: number
  text: string
}

export interface CollectedTree {
  /** 相对工作区根的 posix 路径，已按码点排序（保证多次运行结果一致）。 */
  files: string[]
  rules: IgnoreRule[]
  counts: IgnoreCounts
  dirs: number
  dirsPruned: number
  truncated: boolean
  fromCache: boolean
}

interface CacheEntry extends Omit<CollectedTree, 'fromCache'> {
  createdAt: number
}

const listCache = new Map<string, CacheEntry>()

/** 写文件、改名、删目录之后调用：不能让缓存掩盖刚落盘的文件。 */
export function invalidateSearchCache(): void {
  listCache.clear()
}

async function readdirSafe(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    // 遍历期间被删除的目录（ENOENT）或把文件当目录（ENOTDIR）不该中断整次
    // 搜索：这是 `search_files` 在 tmp/ 下抛错中断的老问题。
    return []
  }
}

/**
 * 第一档（搜索专用目录剪枝）+ 第二档（逐层 .gitignore）+ 第四档（并发遍历、
 * 列表缓存、确定性排序）。
 *
 * 排序放在最后，因此并发只影响耗时、不影响结果：同一目录树两次搜索返回同一
 * 份文件列表。
 */
export async function collectTree(
  base: string,
  startDirectory: string,
  singleFile: string | null,
): Promise<CollectedTree> {
  const counts = emptyIgnoreCounts()
  if (singleFile) {
    return {
      files: [toPosix(relative(base, singleFile))],
      rules: [],
      counts,
      dirs: 0,
      dirsPruned: 0,
      truncated: false,
      fromCache: false,
    }
  }

  const cacheKey = `${base}\u0000${startDirectory}`
  const cached = listCache.get(cacheKey)
  if (cached && Date.now() - cached.createdAt < LIST_CACHE_TTL_MS) {
    return { ...cached, fromCache: true }
  }

  const rules: IgnoreRule[] = []
  // 应急开关：规则剪枝整体关掉，只留 SKIP_DIRS 与搜索排除集。搜索漏东西时
  // 用户不必改文件就能验证「是不是忽略规则惹的祸」。
  if (ignoreRulesDisabled()) {
    counts.disabled = true
  } else {
    // 工作区自己的排除清单先进：`.pilot` 本身在 SKIP_DIRS 里，遍历不会进去。
    rules.push(
      ...(await readIgnoreFile(join(base, SEARCH_IGNORE_FILE), '', SEARCH_IGNORE_FILE, counts)),
    )
  }

  const files: string[] = []
  const queue: string[] = [startDirectory]
  let dirs = 0
  let dirsPruned = 0
  let truncated = false

  while (queue.length > 0 && !truncated) {
    const batch = queue.splice(0, SEARCH_CONCURRENCY)
    const listings = await Promise.all(
      batch.map(async (dir) => ({ dir, entries: await readdirSafe(dir) })),
    )
    for (const { dir, entries } of listings) {
      if (truncated) break
      dirs += 1
      const relDir = toPosix(relative(base, dir))
      // 先收这一层的 .gitignore，再判断本层子目录，规则顺序才正确。
      if (entries.some((entry) => entry.isFile() && entry.name === '.gitignore')) {
        if (!counts.disabled) {
          rules.push(
            ...(await readIgnoreFile(
              join(dir, '.gitignore'),
              relDir,
              relDir ? `${relDir}/.gitignore` : '.gitignore',
              counts,
            )),
          )
        }
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || entry.name === '.DS_Store') continue
        const absolute = join(dir, entry.name)
        const rel = toPosix(relative(base, absolute))
        if (entry.isDirectory()) {
          if (isSkippedDir(entry.name, rel, rules, counts)) {
            dirsPruned += 1
            continue
          }
          if (dirs >= HARD_VISIT_LIMIT) {
            truncated = true
            break
          }
          queue.push(absolute)
          continue
        }
        if (!entry.isFile()) continue
        // .gitignore 是被读取的配置，不是候选结果；列在结果里只会干扰模型。
        if (entry.name === '.gitignore') continue
        files.push(rel)
        if (files.length >= MAX_SEARCH_FILES) {
          truncated = true
          break
        }
      }
    }
  }

  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const entry: CacheEntry = {
    files,
    rules,
    counts,
    dirs,
    dirsPruned,
    truncated,
    createdAt: Date.now(),
  }
  if (listCache.size >= LIST_CACHE_MAX_ENTRIES) {
    const oldest = [...listCache.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]
    if (oldest) listCache.delete(oldest[0])
  }
  listCache.set(cacheKey, entry)
  return { ...entry, fromCache: false }
}

export interface RipgrepInfo {
  path: string
  source: string
}

let ripgrepCache: { value: RipgrepInfo | null } | null = null

function ripgrepCandidates(): Array<{ path: string; source: string }> {
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg'
  const candidates: Array<{ path: string; source: string }> = []
  const explicit = process.env['PILOT_RIPGREP']
  if (explicit) candidates.push({ path: explicit, source: 'PILOT_RIPGREP' })
  const resources = (process as unknown as { resourcesPath?: string }).resourcesPath
  if (resources) candidates.push({ path: join(resources, 'ripgrep', exe), source: 'resources' })
  // 打包后 __dirname 是 out/main，未打包（vitest）时是 src/main/workspace。
  for (const up of ['..', join('..', '..')]) {
    candidates.push({
      path: join(__dirname, up, '..', 'node_modules', '@vscode', 'ripgrep', 'bin', exe),
      source: 'node_modules',
    })
  }
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    if (dir) candidates.push({ path: join(dir, exe), source: 'PATH' })
  }
  return candidates
}

function probeBinary(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(path, ['--version'], { windowsHide: true })
    } catch {
      done(false)
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // 进程可能已经退出。
      }
      done(false)
    }, 3_000)
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })
    child.on('error', () => {
      clearTimeout(timer)
      done(false)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done(code === 0 && output.includes('ripgrep'))
    })
  })
}

/**
 * 第三档：找可用的 ripgrep。找不到就返回 null，调用方降级到内置扫描 ——
 * 这是唯一保证「没有二进制也能搜」的地方，绝不让搜索功能依赖一个下载包。
 */
export async function resolveRipgrep(): Promise<RipgrepInfo | null> {
  if (ripgrepCache) return ripgrepCache.value
  let found: RipgrepInfo | null = null
  for (const candidate of ripgrepCandidates()) {
    try {
      await access(candidate.path)
    } catch {
      continue
    }
    if (await probeBinary(candidate.path)) {
      found = candidate
      break
    }
  }
  ripgrepCache = { value: found }
  return found
}

/**
 * 第三档的语义对齐：判断一条正则是否用了 Rust regex crate 不支持的语法。
 *
 * 内置引擎用 JS RegExp，rg 用 Rust regex，两者并非同一方言。不预先判定时，
 * 这类查询在 rg 下会以 exit 2 失败 → 白白起一次子进程并降级，拿到 fallback
 * 噪音；判定后直接走内置路径，结果相同且 metadata 能说明原因。
 *
 * 返回不支持的特性名，null 表示两边都能编译。判定宁可严格（多走内置）也不能
 * 漏判：漏判的后果是搜索报错，误判的代价只是慢一点。
 */
export function rustRegexUnsupported(pattern: string): string | null {
  if (pattern.includes('(?=') || pattern.includes('(?!')) return 'lookahead'
  if (pattern.includes('(?<=') || pattern.includes('(?<!')) return 'lookbehind'
  if (pattern.includes('(?>')) return 'atomic-group'
  if (pattern.includes('(?P=')) return 'named-backreference'
  // 反向引用 \1..\9；字符类里的八进制转义 Rust 也不支持，一并当不支持处理。
  if (/\\[1-9]/.test(pattern)) return 'backreference'
  return null
}

export interface RipgrepRun {
  matches: SearchMatch[]
  filesSearched: number
  /**
   * true = 命中行数撞到收集上限，进程被提前 kill。此时 matches 只是「已输出的
   * 那部分」，不保证是全局路径序的前 N 条；调用方必须用 metadata 说明这一点。
   */
  overflowed: boolean
}

/** 一次 rg 最多收这么多命中行，超过就 kill。命中 5 万行时任何 maxResults 都
 * 只是冰山一角，继续收只会把内存和 JSON 解析时间换成一堆用不上的结果。 */
export const MAX_RIPGREP_MATCHES = 50_000

/** 与内置路径的输出顺序对齐：路径码点序，同文件内按行号升序。 */
export function compareMatches(a: SearchMatch, b: SearchMatch): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1
  return a.line - b.line
}

export interface RipgrepArgsOptions {
  query: string
  regex: boolean
  caseSensitive: boolean
  glob?: string
  maxResults: number
  ignoreFile?: string | null
  skipDirNames: Iterable<string>
  /** 搜索起点，相对 base 的 posix 路径；`.` 表示工作区根。 */
  searchRoot?: string
  /** 忽略规则是否生效；false 时（应急开关）两侧只靠目录名硬排除。 */
  ignoreEnabled?: boolean
  /**
   * true 才传 `--sort path`。实测该参数让 rg 退化为单线程（`rg --help`：
   * "Always single-threaded"），本仓库同一次搜索 10.2s vs 2.6s。默认关闭，
   * 结果由 runRipgrep 自己排序，与内置路径的路径序一致。
   */
  sortByPath?: boolean
  /**
   * 显式线程数；不传时由 rg 按可用并行度自己决定（实测默认即最优：中位
   * 1833ms，与 `--threads 15/16/24` 的 1873/1884/1823ms 无差别）。
   * 只有 `PILOT_RG_THREADS` 排障时才走到这里。
   */
  threads?: number | null
}

/**
 * `{js,vue}` 这类花括号写法内置路径支持（globToRegExp），rg 的 globset 不支持，
 * 所以必须展开成多条 `-g` —— 不展开时 `*.{js,vue}` 在 rg 下会匹配零个文件，
 * 同一查询在装了 rg 的机器上突然没结果。
 */
export function expandBraces(glob: string): string[] {
  const expanded: string[] = []
  const queue = [glob]
  while (queue.length > 0 && expanded.length < 64) {
    const current = queue.shift()!
    const open = current.indexOf('{')
    const close = open === -1 ? -1 : current.indexOf('}', open + 1)
    if (open !== -1 && close !== -1) {
      const before = current.slice(0, open)
      const options = current.slice(open + 1, close).split(',')
      const after = current.slice(close + 1)
      for (const option of options) queue.push(before + option + after)
    } else {
      expanded.push(current)
    }
  }
  return expanded
}

/**
 * 构造 rg 参数。纯函数，方便断言「两条路径读的是同一套规则」——
 * 语义对齐的信心就靠这一份可测的参数表，而不是靠跑一遍二进制。
 */
export function buildRipgrepArgs(options: RipgrepArgsOptions): string[] {
  const args = [
    // 不传 --no-ignore：让 rg 自己按同一批 .gitignore 剪枝（它比手写实现更完整），
    // 再用下面四个 --no-ignore-* 掐掉内置路径根本不读的来源。
    '--json',
    '--no-config',
    '--no-ignore-global',
    '--no-ignore-parent',
    '--no-ignore-dot',
    '--no-ignore-exclude',
    '--no-require-git',
    '--hidden',
    '--max-filesize',
    String(MAX_SEARCH_FILE_BYTES),
    '--max-count',
    String(options.maxResults),
  ]
  // 应急开关打开时内置路径根本不读规则文件，rg 也必须不读，否则同一查询
  // 在两条引擎下结果差一大截。
  if (options.ignoreEnabled === false) args.push('--no-ignore')
  // 默认并行收集，排序交给调用方：rg 的并行是它比手写实现快的唯一原因，
  // 而 `--sort path` 会把它退化成单线程。
  if (options.sortByPath) args.push('--sort', 'path')
  if (typeof options.threads === 'number' && options.threads > 0) {
    args.push('--threads', String(options.threads))
  }
  if (options.ignoreFile) args.push('--ignore-file', options.ignoreFile)
  if (options.regex) {
    args.push(options.caseSensitive ? '-s' : '-i')
    args.push('-e', options.query)
  } else {
    args.push('-F')
    args.push(options.caseSensitive ? '-s' : '-i')
    args.push('-e', options.query)
  }
  if (options.glob) {
    for (const pattern of expandBraces(options.glob.replace(/^\.\//, ''))) {
      args.push('-g', pattern)
    }
  }
  args.push('-g', '!.DS_Store')
  // 内置路径把 .gitignore 当配置而不是候选结果（它只读不入列表），rg 也会
  // 把文件本身当成待搜内容，必须一致。
  args.push('-g', '!.gitignore')
  for (const name of options.skipDirNames) {
    args.push('-g', `!${name}/`)
  }
  // cwd 固定在工作区根，glob 与内置路径的 rel 因此是同一套坐标系。
  args.push(options.searchRoot && options.searchRoot !== '.' ? options.searchRoot : '.')
  return args
}

/**
 * 解析一行 rg --json 输出。返回 null 表示这行不产生结果（summary、坏 JSON、
 * 字段不全）。路径统一成相对工作区根的 posix 形式，文本走脱敏和截断 ——
 * 换引擎不能把凭据或超长行带进模型上下文。
 */
export function parseRipgrepEvent(
  line: string,
  base: string,
  cwd: string,
): { match: SearchMatch | null; filesSearched: number | null } {
  if (!line.trim()) return { match: null, filesSearched: null }
  let event: any
  try {
    event = JSON.parse(line)
  } catch {
    return { match: null, filesSearched: null }
  }
  if (event?.type === 'summary') {
    const searches = event.data?.stats?.searches
    return { match: null, filesSearched: typeof searches === 'number' ? searches : null }
  }
  if (event?.type !== 'match') return { match: null, filesSearched: null }
  const rawPath: unknown = event.data?.path?.text
  const lineNumber: unknown = event.data?.line_number
  const text: unknown = event.data?.lines?.text
  if (typeof rawPath !== 'string' || typeof lineNumber !== 'number') {
    return { match: null, filesSearched: null }
  }
  const rel = toPosix(relative(base, join(cwd, rawPath.replace(/\\/g, '/'))))
  const body = typeof text === 'string' ? text : ''
  return {
    match: {
      path: rel,
      line: lineNumber,
      text: redactSecretLine(body.trim().slice(0, MAX_LINE_CHARS), rel),
    },
    filesSearched: null,
  }
}

/** 测试用：清掉二进制探测缓存，让下一次 resolveRipgrep 重新扫。 */
export function resetRipgrepCache(): void {
  ripgrepCache = null
}

/**
 * 用 ripgrep 跑一次搜索。返回 null 表示「这次不该由它回答」（启动失败、超时、
 * 非 0/1 退出码、无法解析输出），调用方降级到内置扫描。
 *
 * 语义对齐点见 buildRipgrepArgs 与 parseRipgrepEvent 的注释：参数、路径规范化、
 * 脱敏、截断、排序都与内置路径一一对应，两处各有断言。
 */
export async function runRipgrep(
  binary: string,
  options: {
    base: string
    /** 命中行上限，达到后 kill；默认 MAX_RIPGREP_MATCHES。 */
    maxMatches?: number
  } & RipgrepArgsOptions,
): Promise<RipgrepRun | null> {
  const args = buildRipgrepArgs(options)
  const cwd = options.base
  const maxMatches = options.maxMatches ?? MAX_RIPGREP_MATCHES

  return new Promise((resolve) => {
    let settled = false
    const finish = (value: RipgrepRun | null) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, args, { cwd, windowsHide: true })
    } catch {
      finish(null)
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // 已退出。
      }
      finish(null)
    }, RIPGREP_TIMEOUT_MS)

    const matches: SearchMatch[] = []
    let filesSearched = 0
    let buffer = ''
    let stderr = ''
    let overflowed = false

    const handleLine = (line: string) => {
      if (overflowed) return
      const parsed = parseRipgrepEvent(line, options.base, cwd)
      if (parsed.filesSearched !== null) filesSearched = parsed.filesSearched
      if (!parsed.match) return
      matches.push(parsed.match)
      if (matches.length >= maxMatches) {
        // 命中极多：再收下去只是把内存和解析时间换成一堆用不上的结果。
        overflowed = true
        try {
          child.kill()
        } catch {
          // 已退出。
        }
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const parts = buffer.split('\n')
      buffer = parts.pop() ?? ''
      for (const part of parts) handleLine(part)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', () => {
      clearTimeout(timer)
      finish(null)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (!overflowed && buffer.trim()) handleLine(buffer)
      if (overflowed) {
        // kill 会截断最后一行输出，buffer 里可能是半条 JSON，不解析。
        matches.sort(compareMatches)
        finish({ matches, filesSearched, overflowed: true })
        return
      }
      if (code !== 0 && code !== 1) {
        // 2 = 真正的错误（正则非法、选项不支持）。交给内置路径重试，
        // 它会用自己的方式报错或给出结果。
        finish(null)
        return
      }
      if (code === 1 && matches.length === 0 && stderr.trim()) {
        finish(null)
        return
      }
      // 并行输出是无序的：排序后调用方的 slice(0, maxResults) 才等于
      // 「全局路径序前 N 条」，这也是两条引擎结果能逐条对上前提。
      matches.sort(compareMatches)
      finish({ matches, filesSearched, overflowed: false })
    })
  })
}
