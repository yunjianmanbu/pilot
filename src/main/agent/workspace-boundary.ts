// 工作区之间的隔离边界。
//
// 一条会话只在自己的工作区里干活：`host.root` 是它的落脚点。普通会话不能顺手
// `cd` 进另一个已注册工作区，甚至用 `pilot_app open-workspace` 把用户的界面切走。
// 日报会话跑到别的项目源码里翻文件就是这么发生的。
//
// 这里补的就是那条边界：**别的注册工作区**要越过，只有用户在会话里显式授权
// 才能放行，否则拒绝并说明正确做法（去那边开会话）。工作区之外的散目录、系统
// 可执行文件不受影响，完全自主档原有的「读绝对路径」能力只收窄在工作区之间这一层。
import { isAbsolute, resolve } from 'node:path'
import type { ToolHost } from './tools/spec'

/** 路径比较用的规范形式：统一斜杠、去末尾分隔符、Windows 下小写。 */
function normalize(value: string): string {
  const slashed = value.trim().replace(/\\/g, '/')
  const trimmed = slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/**
 * Git Bash / MSYS 的盘符路径还原成 Windows 绝对路径：`/e/code/x` → `E:\code\x`，
 * `/cygdrive/e/code/x` 同理。模型在 shell 里常按 Git Bash 习惯写这种路径：
 * `path.win32.isAbsolute('/e/...')` 虽然为真，但 `resolve` 出来是「当前盘符:\e\...」，
 * 和注册表里的 `E:\...` 不是同一个字符串，子串匹配和相对跳转都看不到它。
 */
export function msysToWindowsPath(value: string): string | null {
  if (process.platform !== 'win32') return null
  const match = /^(?:\/cygdrive)?\/([a-zA-Z])(?:\/(.*))?$/.exec(value.trim())
  const letter = match?.[1]
  if (!letter) return null
  const drive = `${letter.toUpperCase()}:\\`
  const rest = (match[2] ?? '').replace(/\//g, '\\')
  return rest ? `${drive}${rest}` : drive
}

/** `target` 是 `root` 本身或它下面的路径。只看路径分段，不做字符串前缀比较。 */
export function insideRoot(target: string, root: string): boolean {
  const t = normalize(target)
  const b = normalize(root)
  if (!t || !b) return false
  if (t === b) return true
  return t.startsWith(b.endsWith('/') ? b : `${b}/`)
}

/** 命令 cwd 的绝对基准：相对路径按工作区根解析，绝对路径原样规范化。 */
export function commandBase(host: ToolHost, cwd: unknown): string {
  const raw = typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : '.'
  const msys = msysToWindowsPath(raw)
  if (msys) return msys
  return isAbsolute(raw) ? resolve(raw) : resolve(host.root, raw)
}

/** 本会话可以自由使用的位置：工作区根，以及完全自主档下允许写入的自身源码根。 */
function ownRoots(host: ToolHost): string[] {
  return [host.root, host.selfSourceRoot]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    .map((value) => resolve(value))
}

/** 命中「另一个已注册工作区」时返回它；本会话自己的范围与系统路径都返回 null。 */
export function foreignWorkspace(
  target: string,
  host: ToolHost,
): { path: string; name: string } | null {
  const list = host.workspaces?.() ?? []
  if (list.length === 0) return null
  const own = ownRoots(host)
  if (own.some((root) => insideRoot(target, root))) return null
  const hit = list.find((entry) => entry.path.trim() !== '' && insideRoot(target, entry.path))
  if (!hit) return null
  // 用户在会话里显式授权过的工作区（见 `workspace-grant.ts`）：普通会话唯一的
  // 合法跨区通道。授权根可以写得比工作区更宽（例如授权一个父目录），所以判的是
  // 「目标工作区在授权根之内」。授权只对本会话有效，用户说一句撤销就恢复隔离。
  const granted = host.crossWorkspaceRoots?.() ?? []
  if (granted.some((root) => root.trim() !== '' && insideRoot(hit.path, root))) return null
  return { path: hit.path, name: hit.name || hit.path }
}

/**
 * 越界拒绝。带上是哪个工作区、哪个目标，调用方（runner 的 executeTool）据此弹出
 * 授权卡片；没有审批通道的地方（子智能体等）照旧把 message 交给模型看。
 */
export class WorkspaceBoundaryError extends Error {
  readonly target: string
  readonly workspace: { path: string; name: string }

  constructor(message: string, target: string, workspace: { path: string; name: string }) {
    super(message)
    this.name = 'WorkspaceBoundaryError'
    this.target = target
    this.workspace = workspace
  }
}

export function isWorkspaceBoundaryError(error: unknown): error is WorkspaceBoundaryError {
  return error instanceof WorkspaceBoundaryError
}

function refused(
  host: ToolHost,
  target: string,
  hit: { path: string; name: string },
  label: string,
): WorkspaceBoundaryError {
  return new WorkspaceBoundaryError(
    `跨工作区访问被拒绝：${label}指向 ${target}，那是另一个工作区「${hit.name}」（${hit.path}）。` +
      `本会话的工作区是 ${host.root}，工作区之间默认不互通。` +
      '正确做法：到那个工作区里新开会话做这件事。' +
      '如果用户确实要在这个会话里做，系统会在跨区工具调用前弹出授权卡片，用户点允许后本会话即可继续访问那个工作区。' +
      '卡片没被允许之前不要动手，也不要换路径、换命令或改调用方式绕开这条边界。',
    target,
    hit,
  )
}

/**
 * 路径必须留在自己的范围内。
 *
 * 相对路径按本会话的工作区根解析后再判：`cwd = "../jiangnanjinzu-workspace"`
 * 与它的绝对路径写法是同一件事，只判绝对路径等于留了一个相对跳转的口子。
 * 只读评审会话（`host.roots`）有自己的别名白名单，这里不重复判断。
 */
export function requireOwnWorkspace(host: ToolHost, path: unknown, label = '这个路径'): void {
  if (typeof path !== 'string') return
  const target = path.trim()
  if (!target) return
  if (host.roots && host.roots.length > 0) return
  const msys = msysToWindowsPath(target)
  const absolute = msys ?? (isAbsolute(target) ? target : resolve(host.root, target))
  const hit = foreignWorkspace(absolute, host)
  if (hit) throw refused(host, msys ?? target, hit, label)
}

/** 命令串里以 `..` 开头的跳转：`../别的项目`、`..`、`..\\x`（已归一成 `/`）。 */
// 末尾的 `(?![\w.])` 把「展开语法 `...args`」「`git diff ..HEAD`」这类不是路径的
// 点排除在外：`..` 后面紧跟字母或点就不是目录跳转。
const RELATIVE_JUMP = /(?:^|[\s"'`(=;|&,*\[])(\.\.(?:\/[^\s"'`;|&)\]]*)?)(?![\w.])/g

/** 命令串里的 MSYS 盘符路径 token：`/e/code/x`、`/cygdrive/e/code/x`。 */
const MSYS_PATH_TOKEN = /(?:^|[\s"'`(=;|&,<>:])((?:\/cygdrive)?\/[a-zA-Z](?:\/[^\s"'`;|&)<>]*)?)/g

/** 路径 token 的结束字符：空白、引号、shell 分隔符与常见中文标点。 */
const PATH_TOKEN_STOP = /[\s"'`;|&<>),\]}，。；：、！？（）【】「」]/

/**
 * 命令文本里以 `root` 开头的完整路径 token（每个出现位置向后延伸到分隔符，去重）。
 *
 * 只拿 `root` 本身判跨区会误伤「祖先工作区」：注册表里同时存在 `E:\code\CMCC`
 * 与它下面的 `E:\code\CMCC\工作日志` 时，命令里写自己工作区的绝对路径就包含了
 * 祖先的路径字符串。判的必须是命令真正指向的完整路径，而不是它的一段前缀。
 */
function pathTokensFrom(text: string, root: string, ownRoots: string[] = []): string[] {
  const seen = new Set<string>()
  const found: string[] = []
  let from = 0
  for (;;) {
    const at = text.indexOf(root, from)
    if (at < 0) break
    from = at + root.length
    let end = quotedEnd(text, at, from)
    if (end < 0) {
      end = from
      while (end < text.length && !PATH_TOKEN_STOP.test(text[end] ?? '')) end += 1
      end = ownRootEnd(text, at, end, ownRoots)
      while (end < text.length && !PATH_TOKEN_STOP.test(text[end] ?? '')) end += 1
    }
    const token = text.slice(at, end)
    if (seen.has(token)) continue
    seen.add(token)
    found.push(token)
  }
  return found
}

/**
 * 没加引号、名字里又带空格的路径：`cat E:/code/CMCC/my child/src/a.ts`（或 Git Bash 里
 * 写成 `my\ child`，归一后是 `my/ child`）。按分隔符切出的 `e:/code/cmcc/my` 是半截路径，
 * 落到祖先工作区里就会被当成跨区。这里按本会话自己的根把它接回去：
 * 半截 token 是自己的根的前缀、且原文这一段（把 `/ ` 还原成空格）正好等于那个根时，
 * 把结束位置推到根的末尾，由调用方继续往后扫到分隔符。
 */
function ownRootEnd(text: string, at: number, end: number, ownRoots: string[]): number {
  const token = text.slice(at, end)
  for (const root of ownRoots) {
    // 原文要么原样写空格，要么按 Git Bash 习惯写成 `my\ child`（归一后是 `my/ child`）。
    for (const variant of [root, root.replace(/ /g, '/ ')]) {
      if (variant.startsWith(token) && text.startsWith(variant, at)) return at + variant.length
    }
  }
  return end
}

/**
 * 命令串按 shell 控制符切成片段：`;`、`&&`、`||`、`|`、换行、括号。
 * 引号里的控制符不算，否则 `cat "E:/a/b;c.ts"` 会被从中间切开、闭引号丢失。
 */
function commandSegments(text: string): string[] {
  const out: string[] = []
  let start = 0
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? ''
    if (quote) {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (';&|\n()'.includes(ch)) {
      out.push(text.slice(start, i))
      start = i + 1
    }
  }
  out.push(text.slice(start))
  return out
}

/**
 * 片段是不是 `cd <目录>`：是则返回目录（去引号、动态写法如 `$VAR`/`*`/`-` 返回 null）；
 * 不是 cd 片段返回 undefined。追踪 cwd 用：`cd src && cat ../package.json` 的 `..`
 * 是相对 `src` 而不是工作区根。
 */
function cdTarget(segment: string): string | null | undefined {
  const match = /^\s*(?:cd|chdir)\s+(.*)$/i.exec(segment)
  if (!match) return undefined
  const rest = (match[1] ?? '').trim()
  const quoted = /^(["'])(.*?)\1/.exec(rest)
  const arg = quoted ? (quoted[2] ?? '') : (rest.split(/\s+/)[0] ?? '')
  if (arg === '' || arg === '-' || arg.startsWith('$') || /[*?]/.test(arg)) return null
  return arg
}

/** 取出命令行里所有 MSYS 盘符路径并还原成 Windows 绝对路径（去重）。 */
function msysPathsInCommand(text: string): string[] {
  if (process.platform !== 'win32') return []
  const seen = new Set<string>()
  const found: string[] = []
  for (const match of text.matchAll(MSYS_PATH_TOKEN)) {
    const windows = msysToWindowsPath(match[1] ?? '')
    if (!windows) continue
    const key = normalize(windows)
    if (seen.has(key)) continue
    seen.add(key)
    found.push(windows)
  }
  return found
}

/** 取出命令串里所有相对跳转目标，按出现顺序去重。 */
function relativeJumps(text: string): string[] {
  const seen = new Set<string>()
  for (const match of text.matchAll(RELATIVE_JUMP)) {
    const token = (match[1] ?? '').trim()
    if (!token) continue
    const start = (match.index ?? 0) + match[0].length - token.length
    const quoted = quotedEnd(text, start, start + token.length)
    seen.add(quoted >= 0 ? text.slice(start, quoted) : token)
  }
  return [...seen]
}

/**
 * 路径 token 被引号包住时以配对的闭引号结尾：`"E:/code/my child/src"` 中间的空格
 * 不是分隔符。截到空格会得到 `e:/code/parent/my` 这种半截路径，它对不上子工作区、
 * 却仍落在父工作区里，于是子工作区里访问自己的文件被误判成跨区。
 * 没被引号包住时返回 -1，调用方退回按分隔符切。
 */
function quotedEnd(text: string, at: number, from: number): number {
  const quote = at > 0 ? (text[at - 1] ?? '') : ''
  if (quote !== '"' && quote !== "'") return -1
  const close = text.indexOf(quote, from)
  return close > from ? close : -1
}

/**
 * 命令文本里点名了另一个工作区：绝对路径字面量，或按 `base` 解析后落进去的相对跳转。
 *
 * `run_shell` / `start_process` 不经过路径参数，模型可以直接 `cd "E:/code/CMCC/别的项目"`
 * 或写 `cd ../别的项目`。这里扫的是命令串里的字面量：误报（比如命令里只是打印一段文字、
 * 或 Python 的 `from .. import`）比漏放一个跨工作区命令代价小，错误文案会说明正确做法。
 */
export function requireOwnCommand(
  host: ToolHost,
  command: unknown,
  label = '这条命令',
  base: string = host.root,
): void {
  if (typeof command !== 'string' || command.trim() === '') return
  if (host.roots && host.roots.length > 0) return
  const text = normalize(command)
  const own = ownRoots(host).map(normalize)
  for (const entry of host.workspaces?.() ?? []) {
    const root = normalize(entry.path)
    if (root === '' || !text.includes(root)) continue
    for (const token of pathTokensFrom(text, root, own)) {
      const absolute = resolve(token)
      const hit = foreignWorkspace(absolute, host)
      if (!hit) continue
      // Git Bash 里空格写成 `\ ` 的路径（归一后是 `/ `）：按真正的空格再看一次。
      const unescaped = token.includes('/ ') ? resolve(token.replace(/\/ /g, ' ')) : null
      if (unescaped && !foreignWorkspace(unescaped, host)) continue
      throw refused(host, absolute, hit, label)
    }
  }
  // 相对跳转不含工作区绝对路径，上面的子串匹配看不到；沿命令里的 `cd` 逐段推进 cwd，
  // 每段按当时的 cwd 解析后再判一次。
  let cwd = base
  for (const segment of commandSegments(text)) {
    const cd = cdTarget(segment)
    if (cd !== undefined) {
      if (cd !== null) {
        const msys = msysToWindowsPath(cd)
        cwd = msys ?? (isAbsolute(cd) ? resolve(cd) : resolve(cwd, cd))
        const hit = foreignWorkspace(cwd, host)
        if (hit) throw refused(host, cwd, hit, label)
      }
      continue
    }
    for (const token of relativeJumps(segment)) {
      const absolute = resolve(cwd, token)
      const hit = foreignWorkspace(absolute, host)
      if (hit) throw refused(host, absolute, hit, label)
    }
  }
  // Git Bash 里模型常写 `cd /e/code/别的项目`：它既不是注册表里的 `E:/...` 形态，
  // 也不含 `..`，上面两轮扫描都看不到；还原成 Windows 路径后再判一次。
  for (const windows of msysPathsInCommand(text)) {
    const hit = foreignWorkspace(windows, host)
    if (hit) throw refused(host, windows, hit, label)
  }
}
