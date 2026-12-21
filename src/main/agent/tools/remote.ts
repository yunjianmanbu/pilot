// 把活派给另一台受控的 Pilot（远程主机）。
//
// 这个工具让「本地忙不过来」变成一件可以执行的事：列出现在有哪些远程主机、
// 它们上面有哪些会话，然后把一段任务发进其中一条会话——那台电脑的 Pilot 拿起
// 这段任务在自己的工作区里干，本机只收一条回执。
//
// 判断（忙不忙、派给谁）在 `agent/remote-dispatch.ts` 里，是纯函数；这里只负责
// 取数据、发请求、把回包写成模型读得懂的一行行字。协议方法名沿用远程通道已有的
// `sessions.list` / `workspaces.list` / `sessions.create` / `chat.send`。
import type { AgentToolDefinition, ToolResult } from '../../../shared/types'
import type { ToolHost } from './spec'
import { REMOTE_PILOT, REMOTE_SSH } from './spec'
import { requireSpecialistRemote, requireSpecialistResource } from './resource-gate'
import {
  describeHostLoad,
  describeLocalLoad,
  hostLoadTrusted,
  hostPressure,
  isLocalBusy,
  pickHostByCapability,
  pickRemoteHost,
  type LocalLoad,
  type RemoteHostDescriptor,
  type RemotePick,
} from '../remote-dispatch'
import { hostProfile } from '../../host-profile'
import {
  normalizeCreatedSession,
  normalizeHostSnapshot,
  normalizeWorkspace,
  normalizeWorkspaceSnapshot,
  workspaceNameFromPath,
} from '../../remote/remote-shape'
import { describeHostProbe, RemoteProbeCache } from '../remote-probe'

// 派前探测的缓存：按主机 60 秒。模块级单例，让同一进程里连续的派单共享结果；
// 测试用下面的 resetRemoteProbeCache() 清掉，避免用例之间串结果。
const remoteProbeCache = new RemoteProbeCache()

/** 清空派前探测缓存（测试用）。 */
export function resetRemoteProbeCache(): void {
  remoteProbeCache.clear()
}

const STATE_LABEL: Record<RemoteHostDescriptor['state'], string> = {
  idle: '还没连上',
  connecting: '正在连接',
  online: '在线',
  error: '连接报错',
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

const ROLE_LABEL: Record<string, string> = { user: '用户', assistant: '远程 Pilot' }

/** 消息正文可能是字符串，也可能是多模态片段数组：只取文字部分。 */
function messageText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (!Array.isArray(value)) return ''
  return value
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object') {
        const text = (part as Record<string, unknown>)['text']
        return typeof text === 'string' ? text : ''
      }
      return ''
    })
    .join(' ')
    .trim()
}

/** `sessions.get` 回包的收窄视图：在不在跑、标题、工作区、最近几条对话。 */
interface RemoteSessionStatus {
  sessionId: string
  title: string
  workspacePath: string
  workspaceName: string
  running: boolean
  startedAt: string
  queueCount: number
  recent: Array<{ role: string; text: string }>
}

function normalizeRemoteSessionStatus(raw: unknown): RemoteSessionStatus | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const session = (value['session'] ?? {}) as Record<string, unknown>
  if (!session || typeof session !== 'object') return null
  const sessionId = str(session['id']) || str(value['sessionId'])
  if (!sessionId) return null
  const workspacePath = str(session['workspacePath']) || str(value['workspacePath'])
  const activeRun = value['activeRun']
  const run =
    activeRun && typeof activeRun === 'object' ? (activeRun as Record<string, unknown>) : null
  const messages = Array.isArray(session['messages']) ? session['messages'] : []
  const recent: Array<{ role: string; text: string }> = []
  for (let index = messages.length - 1; index >= 0 && recent.length < 3; index -= 1) {
    const item = messages[index]
    if (!item || typeof item !== 'object') continue
    const message = item as Record<string, unknown>
    const role = str(message['role'])
    if (role !== 'user' && role !== 'assistant') continue
    // 内部控制续跑提示不是用户真正说的话，不当成「最近消息」。
    if (message['control'] === true) continue
    const text = messageText(message['content']).replace(/\s+/g, ' ')
    if (!text) continue
    recent.unshift({ role, text: text.slice(0, 160) })
  }
  return {
    sessionId,
    title: str(session['title']),
    workspacePath,
    workspaceName: str(value['workspaceName']) || workspaceNameFromPath(workspacePath),
    running: run !== null || session['running'] === true,
    startedAt: run ? str(run['startedAt']) : '',
    // 对端 sessions.get 的 session.queueCount 是排队条数；老回包只有 queue 数组。
    queueCount:
      typeof session['queueCount'] === 'number'
        ? session['queueCount']
        : Array.isArray(session['queue'])
          ? session['queue'].length
          : 0,
    recent,
  }
}

export const remoteSshTools: AgentToolDefinition[] = [
  {
    name: REMOTE_SSH,
    description:
      'Run a shell command on another Pilot the user controls (a paired remote Pilot). It first tries an SSH tunnel to that machine; when the tunnel cannot be established it automatically falls back to the paired relay connection. Needs hostId and command; optional cwd and timeoutMs. Every call asks the user for approval first.',
    inputSchema: {
      type: 'object',
      properties: {
        hostId: { type: 'string', description: 'Remote Pilot id from remote_pilot list' },
        command: { type: 'string', description: 'Shell command to run on the remote machine' },
        cwd: { type: 'string', description: 'Working directory on the remote machine' },
        timeoutMs: { type: 'number', description: 'Timeout in milliseconds' },
      },
      required: ['hostId', 'command'],
    },
    risk: 'exec',
  },
]

export const remotePilotTools: AgentToolDefinition[] = [
  {
    name: REMOTE_PILOT,
    description:
      'Hand work to another Pilot on another computer the user controls (a paired remote Pilot), so it runs there instead of here. Actions: list = remote Pilots, their online state and local load; sessions = that computer\'s sessions and workspaces; open = create a session on it (needs workspacePath); send = put a task into one of its sessions and let it run there (needs sessionId + content); dispatch = let Pilot decide — when this machine is busy it picks an online remote Pilot, sends the task, reusing the last session or creating one; otherwise: keep the work here; status/stop = state or stop (needs sessionId); workspaces = that computer\'s workspaces and the folders it authorizes for new ones; workspace-create = create a workspace folder there (needs name, optional root/path); workspace-open = register an existing folder as a workspace (needs root + path); session-delete = delete one session there (needs sessionId). Workspace actions register with activate:false and never switch what that computer is working on. Use dispatch to run work in parallel on another machine. Never send credentials, private keys or .env contents through this tool: the task text travels to that machine as plain text.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'sessions',
            'open',
            'send',
            'dispatch',
            'status',
            'stop',
            'workspaces',
            'workspace-create',
            'workspace-open',
            'session-delete',
          ],
        },
        hostId: {
          type: 'string',
          description: 'Remote host id from action=list. Omit when only one remote Pilot is online.',
        },
        sessionId: {
          type: 'string',
          description:
            'send/dispatch/status/stop: session id there.',
        },
        workspacePath: {
          type: 'string',
          description:
            'open/dispatch: workspace path on the remote computer. Required by open; for dispatch omit it when the remote Pilot has exactly one workspace.',
        },
        content: {
          type: 'string',
          description: 'send/dispatch: the task text to hand over, written the way the user would say it.',
        },
        root: {
          type: 'string',
          description:
            'workspace-create/workspace-open: authorized root folder on the remote computer (one of workspaces roots). Optional when it has exactly one.',
        },
        name: {
          type: 'string',
          description: 'workspace-create: folder name of the new workspace (also its label).',
        },
        path: {
          type: 'string',
          description:
            'workspace-open: existing folder relative to the root; workspace-create: optional parent folder relative to the root.',
        },
      },
      required: ['action'],
    },
    risk: 'control',
    source: 'builtin',
  },
]

/** 没指定 hostId 时，唯一一台在线的主机就是默认目标；多台时必须点名。 */
function resolveHost(
  hosts: RemoteHostDescriptor[],
  hostId: string,
): { host: RemoteHostDescriptor } | { error: string } {
  if (hostId) {
    const hit = hosts.find((host) => host.id === hostId)
    if (!hit) return { error: `找不到 id 为 ${hostId} 的远程主机（用 action=list 看现有主机）` }
    if (hit.state !== 'online') {
      return { error: `远程主机「${hit.name}」现在${STATE_LABEL[hit.state]}，等它连上再派` }
    }
    return { host: hit }
  }
  const online = hosts.filter((host) => host.state === 'online')
  const [only] = online
  if (online.length === 1 && only) return { host: only }
  if (online.length === 0) return { error: '现在没有在线的远程 Pilot，这段活只能留在本地做' }
  return {
    error: `有 ${online.length} 台远程 Pilot 在线（${online
      .map((host) => `${host.name}=${host.id}`)
      .join('、')}），用 hostId 指定派给哪一台`,
  }
}

function hostLines(hosts: RemoteHostDescriptor[], now: number = Date.now()): string[] {
  return hosts.map(
    (host) =>
      `- ${host.name}（id ${host.id}，${STATE_LABEL[host.state]}，${
        host.kind === 'cli' ? '常驻节点' : '桌面版'
      }${host.error ? `，上次错误：${host.error}` : ''}）\n  ${describeHostLoad(host.load, now)}${
        host.loadError ? `\n  最近一次资源上报失败：${host.loadError}（上面的数字可能是更早一次成功的结果）` : ''
      }`,
  )
}

export async function runRemoteSshTool(
  name: string,
  args: Record<string, unknown>,
  host: ToolHost,
): Promise<ToolResult | null> {
  if (name !== REMOTE_SSH) return null
  requireSpecialistResource(host, 'remote')
  const remote = host.remotePilots
  if (!remote) throw new Error('这个宿主没有接远程连接服务，无法执行远程 SSH')
  if (!remote.ssh) throw new Error('当前版本不支持远程 SSH')
  const hostId = str(args['hostId'])
  const command = str(args['command'])
  if (!command) return { ok: false, output: '', error: '缺少要执行的命令' }
  const hosts = remote.hosts()
  const target = resolveHost(hosts, hostId)
  if ('error' in target) return { ok: false, output: '', error: target.error }
  requireSpecialistRemote(host, target.host.id)
  const cwd = str(args['cwd'])
  const rawTimeout = Number(args['timeoutMs'])
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : undefined
  const outcome = await remote.ssh(target.host.id, {
    command,
    ...(cwd ? { cwd } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
  })
  const lines = [
    `经由${outcome.transport === 'tunnel' ? ' SSH 隧道' : ' companion 中继'}在「${target.host.name}」上执行`, 
    ...(outcome.tunnelError ? [`SSH 隧道未通（${outcome.tunnelError}），已自动回落中继`] : []),
    ...(outcome.result.stdout ? [`stdout:\n${outcome.result.stdout}`] : []),
    ...(outcome.result.stderr ? [`stderr:\n${outcome.result.stderr}`] : []),
    ...(outcome.result.timedOut ? ['命令超时'] : []),
  ]
  const failed = outcome.result.exitCode !== 0 || outcome.result.timedOut
  return {
    ok: !failed,
    output: lines.join('\n'),
    ...(failed 
      ? { error: outcome.result.timedOut ? '远程命令超时' : `远程命令退出码 ${outcome.result.exitCode}` }
      : {}),
    metadata: {
      hostId: target.host.id,
      transport: outcome.transport,
      exitCode: outcome.result.exitCode,
      ...(outcome.tunnelError ? { tunnelError: outcome.tunnelError } : {}),
    },
  }
}

export async function runRemotePilotTool(
  name: string,
  args: Record<string, unknown>,
  host: ToolHost,
): Promise<ToolResult | null> {
  if (name !== REMOTE_PILOT) return null
  // 远程派活会把任务文本真的发到另一台机器上跑，是资源清单里最容易越界的一路。
  requireSpecialistResource(host, 'remote')
  const remote = host.remotePilots
  if (!remote) throw new Error('这个宿主没有接远程连接服务，无法调度远程 Pilot')

  const action = str(args['action']) || 'list'
  const hostId = str(args['hostId'])
  const hosts = remote.hosts()
  // 没有负载快照时按「不忙」算：宁可让模型自己判断，也不假装忙碌把活推走。
  const load: LocalLoad = remote.load?.() ?? { activeRuns: 0, queuedMessages: 0 }

  if (action === 'list') {
    // 在线主机顺手探一次（结果按主机缓存 60 秒）：把「哪台配了模型、有哪些工作区」
    // 摊在列表里，派单前不必再逐台问人。探测失败（旧对端 / 网络抖动）只是不写这一行。
    const probeSummaries = await Promise.all(
      hosts.map(async (host) => {
        if (host.state !== 'online') return ''
        const probe = await remoteProbeCache.probe(
          (id, method, params) => remote.request(id, method, params),
          host.id,
        )
        return probe ? describeHostProbe(probe) : ''
      }),
    )
    const lines = hostLines(hosts).flatMap((line, index) => {
      const summary = probeSummaries[index]
      return summary ? [line, `  对端情况：${summary}`] : [line]
    })
    const inventory = hosts
      .map((host, index) => ({ hostId: host.id, name: host.name, probe: probeSummaries[index] }))
      .filter((entry) => entry.probe !== '')
    return {
      ok: true,
      output: [
        describeLocalLoad(load),
        hosts.length === 0
          ? '这台电脑还没有配对任何远程 Pilot：先在「远程」面板配对，之后就能把活派过去。'
          : `远程 Pilot（${hosts.length} 台）：`,
        ...lines,
      ].join('\n'),
      metadata: { hosts: hosts.length, localBusy: isLocalBusy(load), load, inventory },
    }
  }

  if (action === 'sessions') {
    const target = resolveHost(hosts, hostId)
    if ('error' in target) return { ok: false, output: '', error: target.error }
    // 主机定了、请求还没发：先判它是否在这个专员的远程范围内。
    requireSpecialistRemote(host, target.host.id)
    const snapshot = normalizeHostSnapshot(
      await remote.request(target.host.id, 'sessions.list', {}),
    )
    const lines = [
      `${target.host.name} 上有 ${snapshot.workspaces.length} 个工作区、${snapshot.sessions.length} 条会话：`,
      ...snapshot.workspaces
        .slice(0, 10)
        .map((workspace) => `- 工作区 ${workspace.name}：${workspace.path}`),
      ...snapshot.sessions
        .slice(0, 15)
        .map(
          (session) =>
            `- 会话 ${session.title || '(未命名)'}（${session.workspaceName}，id ${session.id}）`,
        ),
    ]
    return {
      ok: true,
      output: lines.join('\n'),
      metadata: { hostId: target.host.id, sessions: snapshot.sessions.length },
    }
  }

  if (action === 'workspaces' || action === 'workspace-create' || action === 'workspace-open') {
    const target = resolveHost(hosts, hostId)
    if ('error' in target) return { ok: false, output: '', error: target.error }
    requireSpecialistRemote(host, target.host.id)
    // 参数先校验再看对端：缺参数时连 workspaces.list 都不发。
    const requestedPath = str(args['path'])
    const name = str(args['name'])
    if (action === 'workspace-open' && !requestedPath) {
      return { ok: false, output: '', error: 'workspace-open 需要 path（相对授权目录的文件夹）' }
    }
    if (action === 'workspace-create' && !name) {
      return { ok: false, output: '', error: 'workspace-create 需要 name（新工作区的文件夹名）' }
    }
    const snapshot = normalizeWorkspaceSnapshot(
      await remote.request(target.host.id, 'workspaces.list', {}),
    )
    if (action === 'workspaces') {
      const lines = [
        `「${target.host.name}」上有 ${snapshot.workspaces.length} 个工作区：`,
        ...snapshot.workspaces.map((workspace) => `- ${workspace.name}：${workspace.path}`),
        snapshot.roots.length > 0
          ? `可新建工作区的授权目录：${snapshot.roots.join('、')}`
          : '这台电脑还没有授权任何「可新建工作区的目录」；可以在它上面授权一个目录，或先用它已有的工作区（action=sessions 能列出）。',
      ]
      return {
        ok: true,
        output: lines.join('\n'),
        metadata: {
          hostId: target.host.id,
          workspaces: snapshot.workspaces.length,
          ...(snapshot.roots.length > 0 ? { roots: snapshot.roots } : {}),
        },
      }
    }
    if (snapshot.roots.length === 0) {
      return {
        ok: false,
        output: '',
        error: `「${target.host.name}」还没有配置「可新建工作区的授权目录」：请先在那台电脑上授权一个目录`,
      }
    }
    let root = str(args['root'])
    if (!root) {
      if (snapshot.roots.length > 1) {
        return {
          ok: false,
          output: '',
          error: `「${target.host.name}」有多个授权目录（${snapshot.roots.join('、')}），请用 root 指定用哪一个`,
        }
      }
      root = snapshot.roots[0] ?? ''
    }
    const params: Record<string, unknown> =
      action === 'workspace-open'
        ? { root, path: requestedPath }
        : { root, name, ...(requestedPath ? { path: requestedPath } : {}) }
    const raw = await remote.request(
      target.host.id,
      action === 'workspace-open' ? 'workspaces.open' : 'workspaces.create',
      params,
    )
    const workspace = normalizeWorkspace(raw)
    if (!workspace) {
      return { ok: false, output: '', error: `「${target.host.name}」没有返回工作区路径` }
    }
    // 对端按 activate:false 登记：不切它正在用的工作区，也不动已有会话。
    return {
      ok: true,
      output: `${action === 'workspace-open' ? '已打开' : '已新建'}「${target.host.name}」上的工作区 ${workspace.name}（${workspace.path}）。下一步用 action=open 在这个工作区里建会话，或直接 action=send。`,
      metadata: {
        hostId: target.host.id,
        workspacePath: workspace.path,
        workspaceName: workspace.name,
      },
    }
  }

  if (action === 'session-delete') {
    const target = resolveHost(hosts, hostId)
    if ('error' in target) return { ok: false, output: '', error: target.error }
    requireSpecialistRemote(host, target.host.id)
    const sessionId = str(args['sessionId'])
    if (!sessionId) {
      return {
        ok: false,
        output: '',
        error: 'session-delete 需要 sessionId（先 action=sessions 看它有哪些会话）',
      }
    }
    await remote.request(target.host.id, 'sessions.delete', { sessionId })
    return {
      ok: true,
      output: `已删除「${target.host.name}」上的会话 ${sessionId}。`,
      metadata: { hostId: target.host.id, sessionId, deleted: true },
    }
  }

  if (action === 'status' || action === 'stop') {
    const target = resolveHost(hosts, hostId)
    if ('error' in target) return { ok: false, output: '', error: target.error }
    requireSpecialistRemote(host, target.host.id)
    const sessionId = str(args['sessionId'])
    if (!sessionId) {
      return {
        ok: false,
        output: '',
        error: `${action} 需要 sessionId（先 action=sessions 看它有哪些会话）`,
      }
    }
    if (action === 'stop') {
      await remote.request(target.host.id, 'chat.stop', { sessionId })
      return {
        ok: true,
        output: `已请「${target.host.name}」停止会话 ${sessionId} 的任务。`,
        metadata: { hostId: target.host.id, sessionId, stopped: true },
      }
    }
    const status = normalizeRemoteSessionStatus(
      await remote.request(target.host.id, 'sessions.get', { sessionId }),
    )
    if (!status) {
      return {
        ok: false,
        output: '',
        error: `「${target.host.name}」没有返回会话 ${sessionId} 的状态（可能已被删除）`,
      }
    }
    const lines = [
      `「${target.host.name}」的会话「${status.title || '(未命名)'}」：${status.running ? '运行中' : '空闲'}${
        status.running && status.startedAt ? `（开始于 ${status.startedAt}）` : ''
      }`,
      ...(status.queueCount > 0 ? [`排队中的消息：${status.queueCount} 条`] : []),
      `工作区：${status.workspaceName || '(未知)'}${
        status.workspacePath ? `（${status.workspacePath}）` : ''
      }`,
      ...(status.recent.length === 0
        ? ['最近还没有对话消息。']
        : [
            '最近消息：',
            ...status.recent.map(
              (item) => `- ${ROLE_LABEL[item.role] ?? item.role}：${item.text}`,
            ),
          ]),
    ]
    return {
      ok: true,
      output: lines.join('\n'),
      metadata: {
        hostId: target.host.id,
        sessionId,
        running: status.running,
        title: status.title,
        ...(status.workspacePath ? { workspacePath: status.workspacePath } : {}),
        queueCount: status.queueCount,
      },
    }
  }

  if (action === 'open') {
    const target = resolveHost(hosts, hostId)
    if ('error' in target) return { ok: false, output: '', error: target.error }
    requireSpecialistRemote(host, target.host.id)
    const workspacePath = str(args['workspacePath'])
    if (!workspacePath) {
      return { ok: false, output: '', error: 'open 需要 workspacePath（先 action=sessions 看它有哪些工作区）' }
    }
    const created = normalizeCreatedSession(
      await remote.request(target.host.id, 'sessions.create', { workspacePath }),
    )
    return {
      ok: true,
      output: `已在「${target.host.name}」的 ${created.workspaceName} 里建好会话 ${created.sessionId}（${created.workspacePath}）。下一步用 action=send 把任务发进去。`,
      metadata: {
        hostId: target.host.id,
        sessionId: created.sessionId,
        workspacePath: created.workspacePath,
      },
    }
  }

  if (action === 'send' || action === 'dispatch') {
    const content = str(args['content'])
    if (!content) throw new Error('content 不能为空：要派给远程的任务原文')

    const explicitHost = hostId !== ''
    const explicitSession = str(args['sessionId']) !== ''
    // dispatch 的自动分支：本地不忙、也不是用户点名要派，就不动，让当前会话自己干。
    // 例外：这件事对主机有硬要求（如 iOS 打包要 darwin + xcodebuild），本机不满足而
    // 有在线主机满足——本机再不忙也做不了，照样派出（理由会写进回执）。
    let capabilityPick: RemotePick | null = null
    if (action === 'dispatch' && !explicitHost && !explicitSession && !isLocalBusy(load)) {
      capabilityPick = pickHostByCapability(hosts, { text: content, local: hostProfile() })
      if (!capabilityPick) {
        return {
          ok: true,
          output: `${describeLocalLoad(load)}。这段活留在本地做更合适；确实要并行时给 hostId 再调一次 dispatch。`,
          metadata: { assigned: false, localBusy: false, load },
        }
      }
    }

    /** dispatch 的「派不出去就退回本地」：返回 ok 且 assigned:false，任务不会被扔掉。 */
    const stayLocal = (reason: string): ToolResult =>
      action === 'dispatch'
        ? {
            ok: true,
            output: `${reason} 这段活请留在本地继续做。`,
            metadata: { assigned: false, localBusy: isLocalBusy(load), load },
          }
        : { ok: false, output: '', error: reason }

    // 先定主机：点名的按点名校验；dispatch 未点名时按内容自动挑一台；
    // send 未点名则要求唯一在线主机，多台时请调用方指定。
    let targetHost: RemoteHostDescriptor | null = null
    let why = ''
    if (hostId) {
      const resolved = resolveHost(hosts, hostId)
      if ('error' in resolved) return stayLocal(resolved.error)
      targetHost = resolved.host
    } else if (action === 'dispatch') {
      const pick = capabilityPick ?? pickRemoteHost(hosts, { text: content })
      if (!pick) return stayLocal('现在没有在线的远程 Pilot。')
      targetHost = pick.host
      why = pick.why
    } else {
      const resolved = resolveHost(hosts, '')
      if ('error' in resolved) return stayLocal(resolved.error)
      targetHost = resolved.host
    }

    let sessionId = str(args['sessionId'])
    let workspacePath = str(args['workspacePath'])
    // 三条分支（点名 / 自动选 / 唯一在线）都落到这里，越界的主机一律拒绝，
    // 自动选出来的那台也不例外，否则「自动」就成了绕范围的另一条路。
    requireSpecialistRemote(host, targetHost.id)
    // 派前先探一次对端（按主机缓存 60 秒）：对端没配模型 key 时派过去也跑不起来，
    // 以前是发出去才由对端报错，用户只看到「没发出去」。探测失败（旧版对端不认识
    // host.probe、或这一轮网络抖动）按「未知」处理，照常派单，不挡路。
    const probe = await remoteProbeCache.probe(
      (id, method, params) => remote.request(id, method, params),
      targetHost.id,
    )
    if (probe?.modelConfigured === false) {
      const reason = `「${targetHost.name}」对端未配置模型，请先在其设置里填模型 key。`
      const probeMeta = {
        ...(probe.appVersion ? { hostVersion: probe.appVersion } : {}),
        modelConfigured: false,
        ...(probe.workspaces !== null ? { hostWorkspaces: probe.workspaces } : {}),
      }
      // dispatch 是「派不出去就退回本地」的模式：任务不丢，assigned:false；
      // send 是点名要发：直接报错，同样不派出。
      return action === 'dispatch'
        ? {
            ok: true,
            output: `${reason} 这段活请留在本地继续做，配好模型后再派。`,
            metadata: { assigned: false, localBusy: isLocalBusy(load), load, ...probeMeta },
          }
        : { ok: false, output: '', error: reason, metadata: { assigned: false, ...probeMeta } }
    }
    // 没有给 sessionId 时先看上一次派给这台主机的台账：命中就复用那条会话，
    // 否则每派一次都会在对方工作区新开一条只跑过一轮的会话。
    let reused = false
    if (!sessionId) {
      const recent = remote.recentDispatch?.(targetHost.id, workspacePath || undefined) ?? null
      if (recent?.sessionId) {
        sessionId = recent.sessionId
        if (!workspacePath && recent.workspacePath) workspacePath = recent.workspacePath
        reused = true
      }
    }
    if (action === 'dispatch' && !sessionId) {
      if (!workspacePath) {
        const snapshot = normalizeWorkspaceSnapshot(
          await remote.request(targetHost.id, 'workspaces.list', {}),
        )
        const [firstRoot] = snapshot.roots
        if (snapshot.roots.length === 1 && firstRoot) {
          workspacePath = firstRoot
        } else if (snapshot.roots.length === 0) {
          return {
            ok: true,
            output: `「${targetHost.name}」上没有可用的工作区，无法为这段活开会话。`,
            metadata: { assigned: false, localBusy: isLocalBusy(load), load },
          }
        } else {
          return {
            ok: true,
            output: [
              `「${targetHost.name}」上有多个工作区，派活前请指定 workspacePath（或者先 action=open）：`,
              ...snapshot.workspaces
                .slice(0, 10)
                .map((workspace) => `- ${workspace.name}：${workspace.path}`),
            ].join('\n'),
            metadata: { assigned: false, localBusy: isLocalBusy(load), load },
          }
        }
      }
    }

    if (!sessionId) {
      if (!workspacePath) {
        return stayLocal('send/dispatch 需要 sessionId，或给 workspacePath 让它那边新建一条会话。')
      }
      const created = normalizeCreatedSession(
        await remote.request(targetHost.id, 'sessions.create', { workspacePath }),
      )
      sessionId = created.sessionId
      workspacePath = created.workspacePath
    }

    await remote.request(targetHost.id, 'chat.send', { sessionId, content })
    // 发出去才记台账：记录失败不影响这次派单——任务已经在那边跑了，
    // 不该因为本地记一笔出错就报告「没派出去」。
    try {
      await remote.recordDispatch?.({
        hostId: targetHost.id,
        hostName: targetHost.name,
        sessionId,
        ...(workspacePath ? { workspacePath } : {}),
        content,
      })
    } catch {
      // 台账只是控制端的辅助索引，失败时静默跳过。
    }
    // 专员派的活要进专员台账：工作台看板读的是 specialistDispatches，不是上面那份
    // 远程台账。不记这一笔，专员工作台上就看不到「已派给哪台机器」。普通会话不记。
    const owner = host.specialist?.() ?? null
    if (owner && remote.recordSpecialistDispatch) {
      try {
        await remote.recordSpecialistDispatch({
          specialistId: owner.id,
          sessionId,
          ...(workspacePath ? { workspacePath } : {}),
          hostId: targetHost.id,
          targetName: targetHost.name,
          content,
          source: 'agent',
        })
      } catch {
        // 留痕失败不影响已经发出去的派单。
      }
    }
    // 对方的资源也回给调用方：派完活之后，接下去再派时它已经不是刚才那台了。
    const targetLoad = targetHost.load
    const targetPressure = hostPressure(targetLoad)
    return {
      ok: true,
      output: [
        `已把任务交给「${targetHost.name}」的会话 ${sessionId}，它在那边接着干，本机不用等。`,
        ...(reused ? [`复用上次派给它的会话 ${sessionId}，没有新建会话。`] : []),
        ...(why ? [`挑这一台的理由：${why}`] : []),
        ...(workspacePath ? [`落点工作区：${workspacePath}`] : []),
        ...(probe ? [`对端情况：${describeHostProbe(probe)}`] : []),
        // 派给一台已经在忙的机器不拦，但要说出来：下一段活最好换一台或等一等。
        ...(targetPressure.level === 'busy' || targetPressure.level === 'overloaded'
          ? [`提醒：${describeHostLoad(targetLoad)}（再往它身上派只会排队）`]
          : []),
        // 资源上报失败时，回执里的负载数字是旧值：明说，免得下一轮调度拿它当现状。
        ...(targetHost.loadError
          ? [`提醒：最近一次资源上报失败（${targetHost.loadError}），上面的负载数字可能已过时。`]
          : []),
      ].join('\n'),
      metadata: {
        assigned: true,
        hostId: targetHost.id,
        hostName: targetHost.name,
        sessionId,
        ...(reused ? { reused: true } : {}),
        ...(workspacePath ? { workspacePath } : {}),
        // 探测结果随回执一并给出：看板/回执引用对端版本与模型是否配好。
        ...(probe?.appVersion ? { hostVersion: probe.appVersion } : {}),
        ...(probe && probe.modelConfigured !== null
          ? { modelConfigured: probe.modelConfigured }
          : {}),
        ...(probe && probe.workspaces !== null ? { hostWorkspaces: probe.workspaces } : {}),
        localBusy: isLocalBusy(load),
        load,
        hostLoadLevel: targetPressure.level,
        // false = 回执里的 hostLoad 不可信（上报失败、没报过或已过期）。
        hostLoadTrusted: hostLoadTrusted(targetLoad) && !targetHost.loadError,
        ...(targetLoad ? { hostLoad: targetLoad } : {}),
      },
    }
  }

  return { ok: false, output: '', error: `未知的 action：${action}` }
}
