// `pilot_app`：把 Pilot 应用自己的操作面（改会话名、切会话、建会话、搜索、
// 开工作区、切主题、读通知、导入工作区包）开放给会话。
//
// 边界：
//   - 只做「不改变功能语义」的动作：没有删会话/删工作区/改模型参数/改审批档位。
//     破坏性操作仍然只能在界面上点（那里有确认与回滚点）。
//   - 全部动作都通过 `ToolHost.pilotApp` 落到主进程，并在之后广播事件让界面刷新，
//     所以用户在对话框里说完，侧栏与标题栏会真的跟着变，而不是只改了一份内存。
import type { AgentToolDefinition, ToolResult } from '../../../shared/types'
import { PILOT_APP } from './spec'
import type { ToolHost } from './spec'
import { requireSpecialistWorkspace } from './resource-gate'
import { requireOwnWorkspace } from '../workspace-boundary'

const ACTION_LIST = [
  'overview',
  'list-sessions',
  'search-sessions',
  'rename-session',
  'open-session',
  'new-session',
  'list-workspaces',
  'open-workspace',
  'set-theme',
  'read-notices',
  'import-workspace-pack',
] as const

export const appTools: AgentToolDefinition[] = [
  {
    name: PILOT_APP,
    description: [
      'Operate the Pilot app itself (the window the user is looking at), not the workspace files.',
      'Actions:',
      '  overview — current workspace/session, theme, approval mode, session and notice counts.',
      '  list-sessions — sessions of a workspace (default: the active one), newest first.',
      '  search-sessions — full-text search across session messages; returns snippets with session ids.',
      '  rename-session — rename a session; the sidebar list refreshes immediately.',
      '  open-session — switch the UI to that session (opens its workspace first if needed).',
      '  new-session — create an empty session in a workspace and open it.',
      '  list-workspaces — every known workspace with its session count.',
      '  open-workspace — add/open a workspace directory and show its first session.',
      '  set-theme — switch dark/light (the user sees the window repaint at once).',
      '  read-notices — the notification history the bell shows (level/message/topic, newest first).',
      '  import-workspace-pack — import a `.pilotpack.zip` (another agent/user pack) without a file dialog;',
      '    files are written under targetPath, or next to the active workspace when omitted.',
      'Destructive edits (deleting sessions or workspaces, changing model settings) are NOT available here:',
      'those options need the user in the UI. Do not claim you performed them.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...ACTION_LIST],
          description: 'Which app operation to run.',
        },
        sessionId: {
          type: 'string',
          description: 'Target session for rename-session / open-session. Defaults to the current session.',
        },
        title: {
          type: 'string',
          description: 'New title for rename-session, or the title of new-session.',
        },
        workspacePath: {
          type: 'string',
          description: 'Workspace directory for list-sessions / new-session / open-workspace.',
        },
        query: {
          type: 'string',
          description: 'Search text for search-sessions (empty returns nothing).',
        },
        limit: {
          type: 'number',
          description: 'Max rows for search-sessions / list-sessions / read-notices. Default 20.',
        },
        theme: {
          type: 'string',
          enum: ['dark', 'light'],
          description: 'Target theme for set-theme.',
        },
        filePath: {
          type: 'string',
          description: 'Absolute path of the `.pilotpack.zip` for import-workspace-pack.',
        },
        targetPath: {
          type: 'string',
          description:
            'Directory the pack is imported into for import-workspace-pack. Omit to create a new folder next to the active workspace.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    risk: 'control',
    source: 'builtin',
  },
]

function str(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  return typeof value === 'string' ? value.trim() : ''
}

function num(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function line(label: string, value: unknown): string {
  return `- ${label}: ${value === '' || value === undefined || value === null ? '—' : String(value)}`
}

export async function runAppTool(
  name: string,
  args: Record<string, unknown>,
  host: ToolHost,
): Promise<ToolResult | null> {
  if (name !== PILOT_APP) return null
  const app = host.pilotApp
  if (!app) {
    throw new Error('这个会话不能操作 Pilot 界面（只读评审会话或宿主未接应用层）')
  }

  const action = str(args, 'action')
  const limit = Math.max(1, Math.min(num(args, 'limit', 20), 100))
  const sessionId = str(args, 'sessionId') || host.sessionId || ''

  switch (action) {
    case 'overview': {
      const view = app.overview()
      return {
        ok: true,
        output: [
          line('当前工作区', view.workspaceName ? `${view.workspaceName} (${view.workspacePath})` : view.workspacePath),
          line('当前会话', view.sessionId ?? '(无)'),
          line('主题', view.theme),
          line('审批档位', view.approvalMode),
          line('该工作区会话数', view.sessions),
          line('主进程留存的通知', `${view.notices} 条（read-notices 可看内容）`),
        ].join('\n'),
      }
    }

    case 'list-sessions': {
      const scopePath = str(args, 'workspacePath')
      // 只看会话也一样算「访问了别的工作区」：范围外的目录连名字都不该被列出来。
      if (scopePath) requireSpecialistWorkspace(host, scopePath)
      const rows = app.listSessions(scopePath || undefined).slice(0, limit)
      if (rows.length === 0) return { ok: true, output: '这个工作区还没有会话。' }
      return {
        ok: true,
        output: rows
          .map((row) => `- ${row.title}｜${row.id}｜${row.messageCount} 条消息${row.running ? '｜运行中' : ''}`)
          .join('\n'),
      }
    }

    case 'search-sessions': {
      const query = str(args, 'query')
      if (!query) return { ok: true, output: '查询为空：请给出要搜索的关键词。' }
      const hits = app.searchSessions(query, limit)
      if (hits.length === 0) return { ok: true, output: `没有匹配「${query}」的消息。` }
      return {
        ok: true,
        output: hits
          .map((hit) => `- ${hit.title}（${hit.sessionId}）/ ${hit.role}: ${hit.snippet.replace(/\s+/g, ' ').slice(0, 200)}`)
          .join('\n'),
      }
    }

    case 'rename-session': {
      const target = str(args, 'sessionId') || sessionId
      const title = str(args, 'title')
      if (!target) throw new Error('rename-session 需要 sessionId（或在一个会话里调用）')
      if (!title) throw new Error('rename-session 需要新名称 title')
      const updated = await app.renameSession(target, title)
      return { ok: true, output: `已把会话 ${updated.id} 改名为「${updated.title}」，侧栏列表已刷新。` }
    }

    case 'open-session': {
      const target = str(args, 'sessionId')
      if (!target) throw new Error('open-session 需要 sessionId')
      const opened = await app.openSession(target)
      return { ok: true, output: `界面已切到「${opened.title}」（${opened.workspacePath}）。` }
    }

    case 'new-session': {
      const scopePath = str(args, 'workspacePath')
      if (scopePath) {
        requireSpecialistWorkspace(host, scopePath)
        requireOwnWorkspace(host, scopePath, '新会话所在的工作区')
      }
      const created = await app.createSession(
        scopePath || undefined,
        str(args, 'title') || undefined,
      )
      return { ok: true, output: `已新建会话「${created.title}」（${created.id}）在 ${created.workspacePath}。` }
    }

    case 'list-workspaces': {
      const rows = app.listWorkspaces()
      if (rows.length === 0) return { ok: true, output: '还没有任何工作区。' }
      return {
        ok: true,
        output: rows.map((row) => `- ${row.name}｜${row.path}｜${row.sessionCount} 个会话`).join('\n'),
      }
    }

    case 'open-workspace': {
      const path = str(args, 'workspacePath')
      if (!path) throw new Error('open-workspace 需要 workspacePath（绝对目录）')
      // 先判范围再开：开关没勾、或范围里没有这个目录时，不去碰主进程的工作区表。
      requireSpecialistWorkspace(host, path)
      // 已注册的另一个工作区不能靠这个工具切过去：它会把用户的界面从当前工作区拿走，
      // 后续工具调用也可能跟着跑在那儿（写日报的会话就是这么跑的）。
      requireOwnWorkspace(host, path, '要打开的工作区')
      const opened = await app.openWorkspace(path)
      return { ok: true, output: `已打开工作区 ${opened.name}（${opened.sessions} 个会话）。` }
    }

    case 'set-theme': {
      const theme = str(args, 'theme') || 'dark'
      if (theme !== 'dark' && theme !== 'light') throw new Error(`主题只能是 dark 或 light，收到：${theme}`)
      const applied = await app.setTheme(theme)
      return { ok: true, output: `界面已切换到${applied === 'dark' ? '深色' : '浅色'}模式。` }
    }

    case 'read-notices': {
      const rows = app.notices(limit)
      if (rows.length === 0) {
        return {
          ok: true,
          output: '主进程最近没有广播过通知。注意：界面里自己产生的提示（已复制、设置已保存）不进这里。',
        }
      }
      return {
        ok: true,
        output: rows
          .map((row) => {
            const at = new Date(row.at).toISOString().slice(11, 19)
            return `- [${at}] ${row.level.toUpperCase()}${row.topic ? `/${row.topic}` : ''}: ${row.message}`
          })
          .join('\n'),
      }
    }

    case 'import-workspace-pack': {
      const filePath = str(args, 'filePath')
      if (!filePath) throw new Error('import-workspace-pack 需要 filePath（.pilotpack.zip 的绝对路径）')
      const result = await app.importPack(filePath, str(args, 'targetPath') || undefined)
      if (!result.ok) {
        throw new Error(`导入失败：${result.error ?? '未知原因'}`)
      }
      const rows = [
        `已导入到 ${result.workspacePath ?? '(未知目录)'}`,
        line('会话', result.sessions),
        line('消息', result.messages),
        line('待办', result.todos),
        line('定时任务', result.scheduled),
        line('工作区文件', result.files),
        line('回退点文件', result.checkpoints),
      ]
      if (result.warnings.length > 0) rows.push(`- 提醒：${result.warnings.join('；')}`)
      rows.push('侧栏会话列表已刷新；如果看不到新工作区，用 open-workspace 指向上面那个目录。')
      return { ok: true, output: rows.join('\n') }
    }

    default:
      throw new Error(`未知的 action：${action || '(空)'}。可用：${ACTION_LIST.join(' / ')}`)
  }
}
