// 只读 git 工具：状态、差异、日志。
//
// 以前是 git_status / git_diff / git_log 三个独立工具，schema 合计约 1,287 字符
// 且每一步都要下发；三者都是只读、参数几乎不重叠，合成一个 `git` 带
// `action: status | diff | log` 之后描述只需一份，参数按 action 各取所需。
// 旧名（git_status 等）只在历史会话记录与渲染层兼容里出现，不再下发。
// 工具定义与执行放在一起：改一个工具只动这一个文件。
import type { AgentToolDefinition, ToolResult } from '../../../shared/types'
import { isAbsolute, resolve } from 'node:path'
import { gitDiff, gitLog, gitStatus } from '../../workspace'
import { autonomyPathDenial } from '../../../shared/autonomy'
import { GIT } from './spec'
import type { ToolHost } from './spec'
import { rootFor } from './host'
import { requireOwnWorkspace } from '../workspace-boundary'

/**
 * git 工具在哪个仓库里跑。
 *
 * 完全自主档下 `repo` 可以是工作区外的绝对路径：git 工具全是只读命令，把它们放到
 * 别的仓库上跑不触碰写入边界；隐私路径仍拒。
 * 其余情况 `repo` 只是一个工作区别名。
 */
async function repoRoot(host: ToolHost, args: Record<string, unknown>): Promise<string> {
  const raw = typeof args['repo'] === 'string' ? args['repo'].trim() : ''
  if (raw !== '' && isAbsolute(raw)) {
    if (host.fullAutonomy !== true) {
      throw new Error(
        '没有开启完全自主档时，git 工具只能作用于工作区：请传已注册的 root 别名，不要传绝对路径。',
      )
    }
    const target = resolve(raw)
    const denial = autonomyPathDenial(target)
    if (denial) throw new Error(denial)
    // 只读 git 也把另一个工作区当成边界：那边的历史该在那边看。
    requireOwnWorkspace(host, target, '仓库路径')
    return target
  }
  return raw === '' ? rootFor(host, args) : rootFor(host, { root: raw })
}

const REPO_PROPERTY = {
  type: 'string',
  description:
    'Repository directory. Use a registered root alias, or in full-autonomy mode an absolute path to any repository outside the workspace.',
}

export const gitTools: AgentToolDefinition[] = [
  {
    name: GIT,
    description:
      'Read-only git. action "status" shows the branch and every uncommitted change (porcelain); "diff" shows uncommitted changes (stat=true for a compact summary first, path to limit, staged for the index); "log" lists recent commits (limit 1-50, path to filter). Pass repo to inspect another repository.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'diff', 'log'],
          description: 'Which read-only query to run. Defaults to status.',
        },
        repo: REPO_PROPERTY,
        path: { type: 'string', description: 'diff / log: limit to this file or directory.' },
        staged: { type: 'boolean', description: 'diff: show the staged index instead of the worktree.' },
        stat: { type: 'boolean', description: 'diff: compact summary only, no patch.' },
        limit: { type: 'number', description: 'log: commits to return, 1-50. Default 20.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    risk: 'read',
    source: 'builtin',
  },
]

/** 只读 git 工具。返回 null 表示本域没有这个工具。 */
export async function runGitTool(
  name: string,
  args: Record<string, unknown>,
  host: ToolHost,
  signal: AbortSignal,
): Promise<ToolResult | null> {
  if (name !== GIT) return null
  const scope = { fullAutonomy: host.fullAutonomy === true }
  const root = await repoRoot(host, args)
  // 没传 action 时按 status 处理：模型漏参数比多跑一次 status 更贵。
  const action = typeof args['action'] === 'string' && args['action'].trim() !== ''
    ? args['action'].trim()
    : 'status'
  if (action === 'status') {
    const output = await gitStatus(root, signal, scope)
    return { ok: true, output }
  }
  if (action === 'diff') {
    const output = await gitDiff(
      root,
      {
        ...(typeof args['path'] === 'string' ? { path: args['path'] } : {}),
        ...(typeof args['staged'] === 'boolean' ? { staged: args['staged'] } : {}),
        ...(typeof args['stat'] === 'boolean' ? { stat: args['stat'] } : {}),
      },
      signal,
      scope,
    )
    return { ok: true, output: output || '(no diff)' }
  }
  if (action === 'log') {
    const output = await gitLog(
      root,
      {
        ...(typeof args['limit'] === 'number' ? { limit: args['limit'] } : {}),
        ...(typeof args['path'] === 'string' ? { path: args['path'] } : {}),
      },
      signal,
      scope,
    )
    return { ok: true, output }
  }
  return {
    ok: false,
    output: '',
    error: `Unknown git action "${action}". Use one of: status, diff, log.`,
  }
}
