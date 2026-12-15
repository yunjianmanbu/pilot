// 把活派给另一台受控的 Pilot（远程主机）。
//
// 这个工具让「本地忙不过来」变成一件可以执行的事：列出现在有哪些远程主机、
// 它们上面有哪些会话，然后把一段任务发进其中一条会话——那台电脑的 Pilot 拿起
// 这段任务在自己的工作区里干，本机只收一条回执。
//
// 判断（忙不忙、派给谁）在 `agent/remote-dispatch.ts` 里，是纯函数；这里只负责
// 取数据、发请求、把回包写成模型读得懂的一行行字。协议方法名沿用远程通道已有的
// `sessions.list` / `workspaces.list` / `sessions.create` / `chat.send`，不新增。
import type { AgentToolDefinition, ToolResult } from '../../../shared/types'
import type { ToolHost } from './spec'
import { REMOTE_PILOT, REMOTE_SSH } from './spec'
import { requireSpecialistRemote, requireSpecialistResource } from './resource-gate'
import {
  describeHostLoad,
  describeLocalLoad,
  hostPressure,
  isLocalBusy,
  pickRemoteHost,
  type LocalLoad,
  type RemoteHostDescriptor,
} from '../remote-dispatch'
import {
  normalizeCreatedSession,
  normalizeHostSnapshot,
  normalizeWorkspaceSnapshot,
} from '../../remote/remote-shape'

const STATE_LABEL: Record<RemoteHostDescriptor['state'], string> = {
  idle: '还没连上',
  connecting: '正在连接',
  online: '在线',
  error: '连接报错',
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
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
      'Hand work to another Pilot on another computer the user controls (a paired remote Pilot), so it runs there instead of here. Actions: list = remote Pilots with their online state plus how busy this machine is; sessions = that computer\'s sessions and workspaces; open = create a session on it (needs workspacePath); send = put a task into one of its sessions and let it run there (needs sessionId + content); dispatch = let Pilot decide — when this machine is busy it picks an online remote Pilot, reuses or creates a session and sends the task, otherwise it reports that locally is not busy and you should keep the work here. Use dispatch when the queue here is long and the work can be done in parallel on another machine. Never send credentials, private keys or .env contents through this tool: the task text travels to that machine as plain text.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'sessions', 'open', 'send', 'dispatch'],
        },
        hostId: {
          type: 'string',
          description: 'Remote host id from action=list. Omit when only one remote Pilot is online.',
        },
        sessionId: {
          type: 'string',
          description: 'send/dispatch: an existing session id on that remote computer.',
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
      }${host.error ? `，上次错误：${host.error}` : ''}）\n  ${describeHostLoad(host.load, now)}`,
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
    return {
      ok: true,
      output: [
        describeLocalLoad(load),
        hosts.length === 0
          ? '这台电脑还没有配对任何远程 Pilot：先在「远程」面板配对，之后就能把活派过去。'
          : `远程 Pilot（${hosts.length} 台）：`,
        ...hostLines(hosts),
      ].join('\n'),
      metadata: { hosts: hosts.length, localBusy: isLocalBusy(load), load },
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
    if (action === 'dispatch' && !explicitHost && !explicitSession && !isLocalBusy(load)) {
      return {
        ok: true,
        output: `${describeLocalLoad(load)}。这段活留在本地做更合适；确实要并行时给 hostId 再调一次 dispatch。`,
        metadata: { assigned: false, localBusy: false, load },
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
      const pick = pickRemoteHost(hosts, { text: content })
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
    // 对方的资源也回给调用方：派完活之后，接下去再派时它已经不是刚才那台了。
    const targetLoad = targetHost.load
    const targetPressure = hostPressure(targetLoad)
    return {
      ok: true,
      output: [
        `已把任务交给「${targetHost.name}」的会话 ${sessionId}，它在那边接着干，本机不用等。`,
        ...(why ? [`挑这一台的理由：${why}`] : []),
        ...(workspacePath ? [`落点工作区：${workspacePath}`] : []),
        // 派给一台已经在忙的机器不拦，但要说出来：下一段活最好换一台或等一等。
        ...(targetPressure.level === 'busy' || targetPressure.level === 'overloaded'
          ? [`提醒：${describeHostLoad(targetLoad)}（再往它身上派只会排队）`]
          : []),
      ].join('\n'),
      metadata: {
        assigned: true,
        hostId: targetHost.id,
        hostName: targetHost.name,
        sessionId,
        ...(workspacePath ? { workspacePath } : {}),
        localBusy: isLocalBusy(load),
        load,
        hostLoadLevel: targetPressure.level,
        ...(targetLoad ? { hostLoad: targetLoad } : {}),
      },
    }
  }

  return { ok: false, output: '', error: `未知的 action：${action}` }
}
