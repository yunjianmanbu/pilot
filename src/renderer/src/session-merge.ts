import type { SessionSummary, WorkspaceSummary } from '../../shared/types'

/**
 * 刷新某个工作区的会话时，用它返回的新列表换掉旧列表。
 *
 * 要换掉的只有两种行：这个工作区自己的，和它下面 TASK-* 任务目录的（也就是
 * `parentWorkspacePath === 该工作区` 的）。不能用路径前缀判断——
 * `E:\code\CMCC` 与 `E:\code\CMCC\jiangnanjinzu-workspace` 同时是独立工作区时，
 * 前缀比较会把兄弟工作区的会话一起剔掉，而 `listSessions('E:\code\CMCC')`
 * 只返回它自己的，于是那些分组在侧栏里成片消失。
 */
/**
 * 一条会话是否归某个工作区：它自己的，或它下面 TASK-* 任务目录的。
 *
 * 判据看 `parentWorkspacePath` 而不是路径前缀。两者相差的不只是一个边界：
 * 前缀比较会把「子目录恰好也是一个独立工作区」的兄弟工作区一起算进来，
 * 刷新父工作区时那边的会话就被当成旧行删掉了。
 */
export function belongsToWorkspace(
  entry: SessionSummary,
  workspacePath: string,
): boolean {
  return (
    entry.workspacePath === workspacePath ||
    entry.parentWorkspacePath === workspacePath
  )
}

export function replaceWorkspaceSessions(
  previous: SessionSummary[],
  workspacePath: string,
  list: SessionSummary[],
): SessionSummary[] {
  return [
    ...previous.filter((entry) => !belongsToWorkspace(entry, workspacePath)),
    ...list,
  ]
}

/**
 * 工作区路径的比较键：统一斜杠、去掉结尾斜杠、忽略大小写。
 * 侧栏分组、项目筛选、新任务落点都拿它比对，口径必须一致。
 */
export function workspaceKey(path: string): string {
  return path.trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 侧栏缺了哪些工作区。
 *
 * 侧栏的分组是从会话清单派生的，所以一个还没有会话（或会话刚被删光）的工作区
 * 根本不会出现，用户看到的就是「加了目录但列表里没有它」。这里把它们补齐。
 *
 * - 任务目录（带 `parentPath`）不算项目：它挂在父工作区的分组里；
 * - 按工作区筛选时只补选中的那个，其它照旧隐藏；
 * - 搜索时只补名字或路径命中的，不能让一个无关的空组一直占着位置。
 */
export function missingWorkspaceGroups(
  presentKeys: Set<string>,
  workspaces: WorkspaceSummary[],
  options: { projectKey?: string; needle?: string } = {},
): Array<{ key: string; path: string; name: string }> {
  const projectKey = options.projectKey ?? ''
  const needle = options.needle ?? ''
  const missing: Array<{ key: string; path: string; name: string }> = []
  for (const workspace of workspaces) {
    if (workspace.parentPath) continue
    const key = workspaceKey(workspace.path)
    if (projectKey && key !== projectKey) continue
    if (presentKeys.has(key)) continue
    if (needle) {
      const haystack = `${workspace.name}\n${workspace.path}`.toLowerCase()
      if (!haystack.includes(needle)) continue
    }
    missing.push({ key, path: workspace.path, name: workspace.name })
  }
  return missing
}
