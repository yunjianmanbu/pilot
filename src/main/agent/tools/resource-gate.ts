// 资源开关的执行面。
//
// `SpecialistCapability`（src/shared/types.ts）在专员面板里是「开放给它的资源」：
// 新建时默认全开，用户可以逐项关掉。提示词只能劝，模型会绕；这个文件提供工具层
// 的硬判据，让「关掉」真的拒绝执行，并在错误里说清缺的是哪一项，模型才能准确
// 向用户复述「要打开哪个开关」。
//
// 判据只在「这次 run 属于某个专员」时生效：普通会话（用户在应用里自己对话）没有
// 职责记录，不受这些开关约束。这不是权限层，权限仍由路径 jail、受保护配置、
// deny 规则与审批档决定；这里只表达「用户没有把这一路资源交给这个专员」。
import type { Specialist, SpecialistCapability, SpecialistScope } from '../../../shared/types'
import type { ToolHost } from './spec'

/** 每一路资源的中文名，写进拒绝原因，避免模型把 `delegate` 这类 id 原样丢给用户。 */
const RESOURCE_LABEL: Record<SpecialistCapability, string> = {
  tools: '工具（读写文件、跑命令）',
  skills: '技能',
  mcp: 'MCP 服务器',
  schedule: '定时任务',
  spawn: '派生下级专员',
  'self-improve': '自我改进',
  workspace: '其他工作区',
  remote: '远程 Pilot',
  batch: '批量计划',
  delegate: '把任务派给其他专员',
  memory: '长期记忆',
}

/** 这一路资源对这个 run 是否开着。不是专员会话时一律放行。 */
export function specialistResourceOpen(
  host: ToolHost,
  resource: SpecialistCapability,
): boolean {
  const specialist = host.specialist?.()
  if (!specialist) return true
  return specialist.capabilities.includes(resource)
}

/**
 * 关掉时抛出可读的错误。调用点放在参数校验之前：先让模型知道「这条拒绝不是
 * 参数写错」，否则它会反复改参数重试同一件被禁止的事。
 */
export function requireSpecialistResource(
  host: ToolHost,
  resource: SpecialistCapability,
): void {
  if (specialistResourceOpen(host, resource)) return
  throw new Error(
    `这个专员没有开启「${RESOURCE_LABEL[resource]}」资源（capabilities 缺 ${resource}），这类操作被拒绝。` +
      '不要绕过：需要这类工作就说明用途并请用户在专员面板里把这一项打开；如果是本地就能完成的同类工作，自己做。',
  )
}

/**
 * 路径比较用的规范形式：统一斜杠、去掉末尾分隔符、Windows 盘符与整串都小写。
 * 不 resolve：这里比的是「用户勾的那个目录」，跑 `path.resolve` 会把相对路径按当前
 * 工作目录拼成别的东西，而记录侧只存绝对路径，两者不该混在一起。
 */
function normalizePath(value: string): string {
  const slashed = value.trim().replace(/\\/g, '/')
  const trimmed = slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** `path` 是 `root` 本身或它下面的目录。只看路径分段，不做前缀字符串比较（`/a/bc` 不在 `/a/b` 里）。 */
function isSameOrInside(path: string, root: string): boolean {
  const target = normalizePath(path)
  const base = normalizePath(root)
  if (!target || !base) return false
  if (target === base) return true
  return target.startsWith(base.endsWith('/') ? base : `${base}/`)
}

/** 专员记录上的路径集合：主仓库 + 成员仓库，`roots` 这一档的判定依据。已并入
 * `specialistWorkspaceInScope`，这里不再单独保留。 */

/**
 * 这个工作区是否在专员的职责范围内。不是专员会话时一律放行。
 *
 * 三档语义（与 `SpecialistScope` 一致）：
 *   - `all`：任何路径都行，包括之后才新增的工作区——这一档不靠清单，所以新工作区
 *     自动就在范围内；
 *   - `selected`：只认 `workspacePaths` 里勾的目录，而且允许子目录（勾了仓库根，
 *     仓库里的子项目也算）；清单为空就是全拒，不退回 `all`；
 *   - `roots`：只认主仓库与成员仓库（旧存档语义）。
 *
 * 另有一条不计入三档的例外：专员自己的工位目录永远在范围内。它是宿主对话的
 * 落脚点，不属于「用户另外交出去的资源」。
 */
/**
 * 同一套三档判据，但不依赖 ToolHost：派单要在「候选工作区列表」上筛，调用方
 * 手上只有专员记录与它自己的工位目录，没有一次 run 的 host。
 *
 * `specialist` 为 null（不是专员会话）一律放行。
 */
export function specialistWorkspaceInScope(
  specialist: Specialist | null,
  path: string,
  desk = '',
): boolean {
  if (!specialist) return true
  const target = path.trim()
  if (!target) return false
  const own = desk.trim()
  if (own && isSameOrInside(target, own)) return true
  if (specialist.scope === 'all') return true
  if (specialist.scope === 'selected') {
    const picked = specialist.workspacePaths ?? []
    return picked.some((root) => isSameOrInside(target, root))
  }
  const roots = [specialist.primaryRoot, ...specialist.memberRoots].filter(
    (entry) => entry.trim() !== '',
  )
  return roots.some((root) => isSameOrInside(target, root))
}

export function specialistWorkspaceAllowed(host: ToolHost, path: string): boolean {
  return specialistWorkspaceInScope(
    host.specialist?.() ?? null,
    path,
    host.deskWorkspace?.() ?? '',
  )
}

/** 工作区范围被拒时抛出可读错误；文案指向用户真正要去改的两个地方。 */
export function requireSpecialistWorkspace(host: ToolHost, path: string): void {
  if (specialistWorkspaceAllowed(host, path)) return
  const specialist = host.specialist?.()
  const scope: SpecialistScope = specialist?.scope ?? 'all'
  throw new Error(
    `工作区 ${path || '(空)'} 不在这个专员的范围内（scope=${scope}）——只允许 ${
      scope === 'roots' ? '它的主仓库与成员仓库' : '专员面板里勾选的那几个工作区'
    }。` +
      '不要换路径绕过去：要么请在专员面板里勾上这个工作区，要么把工作区范围改成「全部」；' +
      '如果是本地就能完成的同类工作，也可以自己做。',
  )
}

/**
 * 这个远程主机是否在专员的职责范围内。不是专员会话时一律放行。
 *
 * `all` 不靠清单：之后新配对的远程自动可用；`selected` 只认 `remoteHostIds`
 * 里点名的机器，新配对的要用户回来单独勾。
 */
export function specialistRemoteAllowed(host: ToolHost, hostId: string): boolean {
  const specialist = host.specialist?.()
  if (!specialist) return true
  if (specialist.remoteScope !== 'selected') return true
  const id = hostId.trim()
  if (!id) return false
  return (specialist.remoteHostIds ?? []).includes(id)
}

/** 远程范围被拒时的可读错误。派活前就问，而不是等对面回了错误再解释。 */
export function requireSpecialistRemote(host: ToolHost, hostId: string): void {
  if (specialistRemoteAllowed(host, hostId)) return
  throw new Error(
    `远程 Pilot ${hostId || '(空)'} 不在这个专员的范围内（remoteScope=selected，清单里没有它）——` +
      '只允许专员面板里勾选的那几台。不要换主机绕过去：要么请在专员面板里把这台勾上，' +
      '要么把远程范围改成「全部」（改完之后新配对的机器也自动可用）。',
  )
}
