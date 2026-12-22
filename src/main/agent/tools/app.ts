// `pilot_app`：把 Pilot 应用自己的操作面（改会话名、切会话、建会话、搜索、
// 工作区管理、切主题、读通知、导入工作区包）开放给会话。
//
// 边界：
//   - 改模型参数、改审批档位不在这个工具里。删除工作区是唯一带硬限制的破坏性动作：
//     权限层（`permissions.ts` 的 delete-workspace 分支）对它强制弹审批卡片，任何档位
//     （含全部自动）与 allow 规则都绕不过；卡片上写明工作区名、路径与是否连磁盘一起删。
//   - 删除默认只移除 Pilot 的登记记录，不碰磁盘文件；连磁盘目录一起删必须 deleteFiles=true。
//   - 创建/改名/改路径不弹卡片（自动档直接执行），但仍受专员范围与工作区边界约束。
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
  'create-workspace',
  'rename-workspace',
  'update-workspace-path',
  'delete-workspace',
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
      '  create-workspace — register a directory as a workspace without switching the UI to it (workspacePath;',
      '    optional name). A missing directory is created first.',
      '  rename-workspace — change a workspace display name (workspacePath + name); no disk changes.',
      '  update-workspace-path — repoint a workspace registration to an existing folder (workspacePath +',
      '    targetPath). Only the registration moves: files are not copied, sessions/runs follow the new path.',
      '  delete-workspace — remove a workspace registration (workspacePath); deleteFiles=true also deletes',
      '    the folder on disk. This action ALWAYS needs the user to confirm an approval card, in every mode.',
      '  set-theme — switch dark/light (the user sees the window repaint at once).',
      '  read-notices — the notification history the bell shows (level/message/topic, newest first).',
      '  import-workspace-pack — import a `.pilotpack.zip` (another agent/user pack) without a file dialog;',
      '    files are written under targetPath, or next to the active workspace when omitted.',
      'Deleting sessions, changing model settings or approval modes are NOT available here:',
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
          description:
            'Workspace directory for list-sessions / new-session / open-workspace / create-workspace / rename-workspace / update-workspace-path / delete-workspace.',
        },
        name: {
          type: 'string',
          description:
            'Display name for create-workspace (optional) or the new name for rename-workspace.',
        },
        deleteFiles: {
          type: 'boolean',
          description:
            'delete-workspace only: true also deletes the folder on disk (needs user approval). Default false: only the registration is removed.',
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
            'New existing folder for update-workspace-path, or the directory the pack is imported into for import-workspace-pack. Omit the latter to create a new folder next to the active workspace.',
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

    case 'create-workspace': {
      const path = str(args, 'workspacePath') || str(args, 'targetPath')
      if (!path) throw new Error('create-workspace 需要 workspacePath（目录的绝对路径）')
      requireSpecialistWorkspace(host, path)
      // 普通会话只能建在自己范围内：别的工作区不能靠这一步顺手登记进来。
      requireOwnWorkspace(host, path, '要创建的工作区')
      const created = await app.createWorkspace(path, { name: str(args, 'name') || undefined })
      return {
        ok: true,
        output: `${created.created ? '已创建并登记' : '已登记（目录之前就在列表里，名称已刷新）'}工作区「${created.name}」（${created.path}），没有切换界面当前工作区。侧栏工作区列表已刷新。`,
      }
    }

    case 'rename-workspace': {
      const path = str(args, 'workspacePath')
      const name = str(args, 'name') || str(args, 'title')
      if (!path) throw new Error('rename-workspace 需要 workspacePath（要改名的工作区）')
      if (!name) throw new Error('rename-workspace 需要 name（新的显示名称）')
      requireSpecialistWorkspace(host, path)
      requireOwnWorkspace(host, path, '要改名的工作区')
      const renamed = await app.renameWorkspace(path, name)
      return {
        ok: true,
        output: `已把工作区（${renamed.path}）改名为「${renamed.name}」，只改显示名，没有动磁盘。侧栏列表已刷新。`,
      }
    }

    case 'update-workspace-path': {
      const path = str(args, 'workspacePath')
      const target = str(args, 'targetPath')
      if (!path) throw new Error('update-workspace-path 需要 workspacePath（当前登记的工作区路径）')
      if (!target) throw new Error('update-workspace-path 需要 targetPath（已经存在的新目录）')
      requireSpecialistWorkspace(host, path)
      requireSpecialistWorkspace(host, target)
      requireOwnWorkspace(host, path, '要改路径的工作区')
      requireOwnWorkspace(host, target, '新路径')
      const moved = await app.updateWorkspacePath(path, target)
      return {
        ok: true,
        output: `工作区「${moved.name}」的登记路径已从 ${moved.previousPath} 改为 ${moved.path}。这只改登记指向，没有搬动磁盘文件（新目录必须事先存在）；该工作区的会话、运行记录与专员范围已一并跟着换。`,
      }
    }

    case 'delete-workspace': {
      const path = str(args, 'workspacePath')
      if (!path) throw new Error('delete-workspace 需要 workspacePath（要移除的工作区）')
      requireSpecialistWorkspace(host, path)
      requireOwnWorkspace(host, path, '要移除的工作区')
      // 审批卡由权限层在调用之前弹出（删除工作区强制 ask，任何档位都绕不过）。
      const deleteFiles = args['deleteFiles'] === true
      const removed = await app.deleteWorkspace(path, { deleteFiles })
      return {
        ok: true,
        output: deleteFiles
          ? `已移除工作区「${removed.name}」（${removed.path}），并按确认删除了磁盘上的该目录。`
          : `已移除工作区「${removed.name}」（${removed.path}）的登记记录；磁盘上的目录保留未动。`,
      }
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
