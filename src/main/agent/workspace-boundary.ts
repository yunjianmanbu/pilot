// 工作区之间的隔离边界。
//
// 一条会话只在自己的工作区里干活：`host.root` 是它的落脚点。专员的资源范围判据
// （`resource-gate.ts` 的 `specialistWorkspaceInScope`）管的是「专员能跨到哪些工作区」，
// 但它在 `host.specialist` 为空时默认全放行——普通会话于是可以顺手 `cd` 进另一个已注册
// 工作区，甚至用 `pilot_app open-workspace` 把用户的界面切走。日报会话跑到别的项目
// 源码里翻文件就是这么发生的。
//
// 这里补的就是那条边界：**别的注册工作区**要越过，必须有座位（专员）并且范围覆盖，
// 否则拒绝并说明正确做法（去那边开会话 / 让专员派单）。工作区之外的散目录、系统
// 可执行文件不受影响，完全自主档原有的「读绝对路径」能力只收窄在工作区之间这一层。
import { isAbsolute, resolve } from 'node:path'
import type { ToolHost } from './tools/spec'
import { specialistWorkspaceInScope } from './tools/resource-gate'

/** 路径比较用的规范形式：统一斜杠、去末尾分隔符、Windows 下小写。 */
function normalize(value: string): string {
  const slashed = value.trim().replace(/\\/g, '/')
  const trimmed = slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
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
  const desk = host.deskWorkspace?.() ?? ''
  const seat = host.specialist?.() ?? null
  const hit = list.find((entry) => entry.path.trim() !== '' && insideRoot(target, entry.path))
  if (!hit) return null
  // 座位覆盖到那个工作区时放行：这就是专员的职责范围。
  if (seat && specialistWorkspaceInScope(seat, hit.path, desk)) return null
  // 用户在会话里显式授权过的工作区（见 `workspace-grant.ts`）：普通会话唯一的
  // 合法跨区通道。授权根可以写得比工作区更宽（例如授权一个父目录），所以判的是
  // 「目标工作区在授权根之内」。授权只对本会话有效，用户说一句撤销就恢复隔离。
  const granted = host.crossWorkspaceRoots?.() ?? []
  if (granted.some((root) => root.trim() !== '' && insideRoot(hit.path, root))) return null
  return { path: hit.path, name: hit.name || hit.path }
}

function refused(host: ToolHost, target: string, hit: { path: string; name: string }, label: string): Error {
  return new Error(
    `跨工作区访问被拒绝：${label}指向 ${target}，那是另一个工作区「${hit.name}」（${hit.path}）。` +
      `本会话的工作区是 ${host.root}，工作区之间默认不互通。` +
      '正确做法：到那个工作区里新开会话做这件事，或者交给专员派单——专员可以跨工作区调度。' +
      '用户确实要在这个会话里做的话，请他回一句「允许你访问 ' +
      hit.name +
      '」——那是本会话的临时授权，说到就生效、说一句撤销就收回，不需要改设置；他授权之前不要动手。' +
      '不要换路径、换命令或改调用方式绕开这条边界。',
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
  const absolute = isAbsolute(target) ? target : resolve(host.root, target)
  const hit = foreignWorkspace(absolute, host)
  if (hit) throw refused(host, target, hit, label)
}

/** 命令串里以 `..` 开头的跳转：`../别的项目`、`..`、`..\\x`（已归一成 `/`）。 */
const RELATIVE_JUMP = /(?:^|[\s"'`(=;|&,*\[])(\.\.(?:\/[^\s"'`;|&)\]]*)?)/g

/** 取出命令串里所有相对跳转目标，按出现顺序去重。 */
function relativeJumps(text: string): string[] {
  const seen = new Set<string>()
  for (const match of text.matchAll(RELATIVE_JUMP)) {
    const token = (match[1] ?? '').trim()
    if (token) seen.add(token)
  }
  return [...seen]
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
  for (const entry of host.workspaces?.() ?? []) {
    const root = normalize(entry.path)
    if (root === '' || !text.includes(root)) continue
    const hit = foreignWorkspace(entry.path, host)
    if (!hit) continue
    throw refused(host, entry.path, hit, label)
  }
  // 相对跳转不含工作区绝对路径，上面的子串匹配看不到；按 cwd 基准解析后再判一次。
  for (const token of relativeJumps(text)) {
    const absolute = resolve(base, token)
    const hit = foreignWorkspace(absolute, host)
    if (hit) throw refused(host, absolute, hit, label)
  }
}
