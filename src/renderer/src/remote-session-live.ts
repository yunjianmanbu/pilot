/**
 * 远程会话的增量运行态：电脑控制端（A 端）以前只能每 2.5 秒拉一次完整的
 * `sessions.get` 来「发现变化」，界面永远慢半拍，长会话还要反复传整份历史。
 * 被控端（B 端）其实和手机端一样在推送 `RunEvent`（正文/推理增量、工具调用与
 * 结果、运行结束），手机端靠它做流式渲染。这里把同一份事件归约成 `LiveRun`，
 * 渲染层用与本机会话同一套 `ProcessBox` / 流式气泡把当前轮画出来。
 *
 * 全部是纯函数（除缓存表外），可以直接单测；请求与定时器留在组件里。
 * `lastEventAt` 记录本会话最近一次事件的时间，组件据此判断事件链路是否还活着：
 * 活着就完全不轮询，断流（对端旧版本不发事件，或连接抖动）才回落到低频兜底拉取。
 */
import type { RunEvent, Session } from '../../shared/types'
import { t } from './i18n'
import {
  applyLiveDelta,
  createToolView,
  emptyLiveRun,
  inferRisk,
  settleLiveAnswer,
  trackAnswerCall,
  type LiveRun,
  type ProcessPart,
} from './ui'

export interface RemoteLiveState {
  sessionId: string
  live: LiveRun | null
  /** 本轮结束（run.completed / run.failed）：组件据此拉一次完整历史，拉完清掉 live。 */
  reload: boolean
  /** 运行失败提示（run.failed 的 message）。 */
  error: string
  /** 本会话最近一次事件到达的墙钟时间；0 表示还没收到过。 */
  lastEventAt: number
}

export function emptyRemoteLive(sessionId: string): RemoteLiveState {
  return { sessionId, live: null, reload: false, error: '', lastEventAt: 0 }
}

/** 同一轮的事件取现有 live；新 runId 到来时从空运行开始，不接续上一轮的文本。 */
function baseLive(state: RemoteLiveState, runId: string, now: number): LiveRun {
  const current = state.live
  if (current && current.runId === runId) return current
  return { ...emptyLiveRun(state.sessionId), runId, startedAt: now }
}

/**
 * 归约一条运行事件。不属于本会话的事件原样返回（同一台被控机上别的会话、
 * 或全局通知都不会影响这条远程会话）。未知事件类型忽略，但已到达的会话事件
 * 仍刷新 `lastEventAt`，它们同样证明事件链路是活的。
 */
export function reduceRemoteLive(
  state: RemoteLiveState,
  event: RunEvent,
  now = Date.now(),
): RemoteLiveState {
  if (!event || typeof event !== 'object') return state
  const eventSessionId = 'sessionId' in event ? event.sessionId : ''
  if (eventSessionId !== state.sessionId) return state
  const touched = state.lastEventAt === now ? state : { ...state, lastEventAt: now }

  switch (event.type) {
    case 'run.started':
      return {
        ...touched,
        live: { ...emptyLiveRun(event.sessionId), runId: event.runId, startedAt: now },
        reload: false,
        error: '',
      }
    case 'step.started': {
      const live = baseLive(touched, event.runId, now)
      return { ...touched, live: { ...live, step: event.step } }
    }
    case 'message.started': {
      const live = baseLive(touched, event.runId, now)
      // 与 App.tsx 的 message.started 同一规则：答案冻结之后又开写的新消息归入过程，
      // 但截断续写（freeze:false）不冻结，否则续写会被卡在步骤框里。
      const settled = live.answer
        ? settleLiveAnswer(live, `n-msg-${live.runId}-${live.step}`, { freeze: false })
        : live
      return {
        ...touched,
        live: { ...settled, content: '', reasoning: '', status: 'running' },
      }
    }
    case 'message.delta': {
      const live = baseLive(touched, event.runId, now)
      return { ...touched, live: applyLiveDelta(live, { text: event.text }) }
    }
    case 'reasoning.delta': {
      const live = baseLive(touched, event.runId, now)
      return { ...touched, live: applyLiveDelta(live, { reasoning: event.text }) }
    }
    case 'tool.call': {
      const before = baseLive(touched, event.runId, now)
      if (before.tools.some((tool) => tool.id === event.call.id)) return touched
      const tool = createToolView(event.call, event.risk)
      const reasoning = before.reasoning.trim() ? before.reasoning : ''
      const settled = settleLiveAnswer(before, `n-${tool.id}`)
      const tracked = trackAnswerCall(before, settled, `n-${tool.id}`)
      const parts: ProcessPart[] = [...(tracked.parts ?? [])]
      if (
        reasoning &&
        !parts.some((part) => part.kind === 'reasoning' && part.key === `r-${before.step}`)
      ) {
        parts.push({ kind: 'reasoning', key: `r-${before.step}`, text: reasoning, at: tool.at })
      }
      parts.push({ kind: 'tool', key: tool.id, toolId: tool.id })
      return {
        ...touched,
        live: {
          ...tracked,
          reasoning: '',
          processReasoning: reasoning
            ? [...tracked.processReasoning, reasoning]
            : tracked.processReasoning,
          tools: [...tracked.tools, tool],
          parts,
        },
      }
    }
    case 'tool.approval_required': {
      const live = baseLive(touched, event.runId, now)
      const exists = live.tools.some((tool) => tool.id === event.call.id)
      if (exists) {
        return {
          ...touched,
          live: {
            ...live,
            tools: live.tools.map((tool) =>
              tool.id === event.call.id ? { ...tool, status: 'waiting' } : tool,
            ),
          },
        }
      }
      const tool = { ...createToolView(event.call, event.risk), status: 'waiting' as const }
      return {
        ...touched,
        live: {
          ...live,
          tools: [...live.tools, tool],
          parts: [...(live.parts ?? []), { kind: 'tool', key: tool.id, toolId: tool.id }],
        },
      }
    }
    case 'tool.approval_resolved': {
      const live = baseLive(touched, event.runId, now)
      return {
        ...touched,
        live: {
          ...live,
          tools: live.tools.map((tool) =>
            tool.id === event.callId
              ? {
                  ...tool,
                  status: event.approved ? 'running' : 'denied',
                  ...(event.reason ? { approvalReason: event.reason } : {}),
                }
              : tool,
          ),
        },
      }
    }
    case 'tool.result': {
      const live = baseLive(touched, event.runId, now)
      const existing = live.tools.find((tool) => tool.id === event.callId)
      const updated = {
        ...(existing ?? {
          id: event.callId,
          name: event.name,
          args: {},
          risk: event.result.risk ?? inferRisk(event.name),
          status: 'running' as const,
          at: new Date(now).toISOString(),
        }),
        status: event.result.ok ? ('ok' as const) : ('error' as const),
        result: event.result,
        durationMs: event.result.durationMs,
      }
      return {
        ...touched,
        live: {
          ...live,
          tools: existing
            ? live.tools.map((tool) => (tool.id === event.callId ? updated : tool))
            : [...live.tools, updated],
          ...(existing
            ? {}
            : {
                parts: [
                  ...(live.parts ?? []),
                  { kind: 'tool' as const, key: updated.id, toolId: updated.id },
                ],
              }),
        },
      }
    }
    case 'context.compacted': {
      const live = baseLive(touched, event.runId, now)
      return {
        ...touched,
        live: {
          ...live,
          compacted: t(
            '上下文已压缩：整理 {v1} 条旧工具输出，移除 {v2} 条早期消息（约 {v3} tokens）。',
            {
              v1: event.compactedResults,
              v2: event.droppedMessages,
              v3: event.estimatedTokens.toLocaleString(),
            },
          ),
        },
      }
    }
    case 'run.completed': {
      const live = touched.live
      return {
        ...touched,
        live: live ? { ...live, status: 'done' } : null,
        reload: true,
        error: '',
      }
    }
    case 'run.failed': {
      const live = touched.live
      return {
        ...touched,
        live: live ? { ...live, status: 'done', error: event.message } : null,
        reload: true,
        error: event.message,
      }
    }
    default:
      return touched
  }
}

/** 拉完整历史并清掉 live 之后的下一份状态。 */
export function settleRemoteLive(state: RemoteLiveState): RemoteLiveState {
  const ended = state.live && state.live.status === 'done'
  return {
    ...state,
    live: ended || state.reload ? null : state.live,
    reload: false,
  }
}

/**
 * 最近看过的远程会话基础数据（最近 8 条，LRU）。
 * 切回一条会话时先用缓存立刻画出内容，网络刷新在后台补上，不在空白页上等整包。
 * 缓存只在当前渲染进程里，不落盘：会话历史本身仍以被控端为准。
 */
const SESSION_CACHE_LIMIT = 8
const sessionCache = new Map<string, Session>()

function cacheKey(hostId: string, sessionId: string): string {
  return `${hostId}\u0000${sessionId}`
}

export function readCachedRemoteSession(hostId: string, sessionId: string): Session | null {
  const key = cacheKey(hostId, sessionId)
  const hit = sessionCache.get(key)
  if (!hit) return null
  sessionCache.delete(key)
  sessionCache.set(key, hit)
  return hit
}

export function writeCachedRemoteSession(
  hostId: string,
  sessionId: string,
  session: Session,
): void {
  const key = cacheKey(hostId, sessionId)
  sessionCache.delete(key)
  sessionCache.set(key, session)
  while (sessionCache.size > SESSION_CACHE_LIMIT) {
    const oldest = sessionCache.keys().next().value
    if (oldest === undefined) break
    sessionCache.delete(oldest)
  }
}

/** 测试用：清空缓存。 */
export function clearRemoteSessionCache(): void {
  sessionCache.clear()
}
