// 观察者的两条只读通道：简报快照，以及按简报回答问题。
//
// 桌面 IPC（`ipc/observer.ts`）与手机伴生（`companion/handlers/observer.ts`）共用这一份：
// 两边传入的只是「哪一套数据面」（store + 此刻还在等用户确认的调用），
// 取材料、选模型、报错文案都在这里，避免两条传输各写一遍后慢慢走散。
//
// 简报只读存储里的会话；问答只把简报和用户的问题发给模型，再把回答返回给面板，
// 并落一条观察记录（`session.observerRecords`）锚定到当时那一轮运行，供会话页
// 恢复对话。主会话的队列与消息一条都不动，记录也不喂给模型。
import type { Store } from './store'
import { DeepSeekClient } from './agent/model'
import {
  buildObserverBrief,
  buildObserverContext,
  latestRunId,
  observerPrompt,
  OBSERVER_SYSTEM_PROMPT,
  type ObserverContext,
} from './observer'
import type {
  ApprovalRequest,
  ObserverAnswer,
  ObserverBrief,
  ObserverRecord,
  ObserverScope,
  Session,
} from '../shared/types'

/** 观察者回答一次的上限：它只是旁注，不该比主任务一圈还久。 */
export const OBSERVER_TIMEOUT_MS = 60_000
export const MAX_QUESTION_CHARS = 500

/** brief 返回的简报：多了范围实际读到的数据量（`coverage`）。 */
export type ObserverBriefSnapshot = ObserverBrief

export interface ObserverDeps {
  store: Store
  /** 此刻还在等用户点确认的工具调用（跨会话），只读，用完即丢。 */
  pending: () => ApprovalRequest[]
}

/** 没传或传错范围时一律退回最新一轮任务，不报错。 */
export function normalizeObserverScope(raw: unknown): ObserverScope {
  return raw === 'session' || raw === 'workspace' ? raw : 'run'
}

/**
 * 解析观察者的锚点。
 *
 * 从会话打开时以那条会话为锚点；从工作区打开时 sessionId 为空，
 * 此时用这个工作区最近更新的会话当锚点（范围已经固定为整个工作区）。
 * 工作区里一条会话也没有时返回 null，由调用方给出提示。
 */
export function resolveObserverAnchor(
  store: Store,
  sessionId: unknown,
  rawWorkspacePath: unknown,
): { session: Session; path: string; byWorkspace: boolean } | null {
  if (typeof sessionId === 'string' && sessionId) {
    const session = store.session(sessionId)
    if (session) {
      return {
        session,
        path: session.parentWorkspacePath ?? session.workspacePath,
        byWorkspace: false,
      }
    }
  }
  const path = typeof rawWorkspacePath === 'string' ? rawWorkspacePath.trim() : ''
  if (!path) return null
  const newest = store.sessions(path)[0]
  if (!newest) return null
  const session = store.session(newest.id)
  return session ? { session, path, byWorkspace: true } : null
}

/** 按范围取问答材料；只有「整个工作区」才去读同工作区的其他会话。 */
function contextFor(
  store: Store,
  session: Session,
  scope: ObserverScope,
  path: string,
  pending: ApprovalRequest[],
): ObserverContext {
  if (scope !== 'workspace') {
    return buildObserverContext(session, scope, undefined, Date.now(), pending)
  }
  const sessions = store
    .sessions(path)
    .map((summary) => store.session(summary.id))
    .filter((one): one is Session => one !== null)
  return buildObserverContext(session, 'workspace', { path, sessions }, Date.now(), pending)
}

/** 工作区的显示名：取路径的最后一段。 */
function workspaceLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/**
 * 读一份简报快照。没有锚点（会话不存在且没给工作区，或工作区里还没有会话）时返回 null。
 */
export async function readObserverBrief(
  deps: ObserverDeps,
  input: { sessionId?: unknown; scope?: unknown; workspacePath?: unknown },
): Promise<ObserverBriefSnapshot | null> {
  const anchor = resolveObserverAnchor(deps.store, input.sessionId, input.workspacePath)
  if (!anchor) return null
  const pending = deps.pending()
  const context = contextFor(
    deps.store,
    anchor.session,
    normalizeObserverScope(input.scope),
    anchor.path,
    pending,
  )
  const brief = buildObserverBrief(anchor.session, Date.now(), pending)
  return {
    ...brief,
    // 从工作区打开时标题用「工作区 · 最近会话」，免得面板上只冒出一个会话名。
    title: anchor.byWorkspace
      ? `${workspaceLabel(anchor.path)} · ${brief.title || '最近会话'}`
      : brief.title,
    scope: context.scope,
    coverage: context.coverage,
  }
}

/** 就着简报回答一个问题；回答不进会话消息，只存一条观察记录。 */
export async function askObserver(
  deps: ObserverDeps,
  input: { sessionId?: unknown; question?: unknown; scope?: unknown; workspacePath?: unknown },
): Promise<ObserverAnswer> {
  const anchor = resolveObserverAnchor(deps.store, input.sessionId, input.workspacePath)
  if (!anchor) {
    throw new Error(
      typeof input.workspacePath === 'string' && input.workspacePath.trim()
        ? '这个工作区还没有会话，请先新建任务'
        : '会话不存在',
    )
  }
  const session = anchor.session
  const text =
    typeof input.question === 'string' ? input.question.trim().slice(0, MAX_QUESTION_CHARS) : ''
  if (!text) throw new Error('请输入要问的问题')
  // 观察者模型：模型页单独指定过就用它，没指定时跟随会话模型。
  const target = deps.store.observerModelTarget(session.id)
  if (!target) throw new Error('还没有可用的模型 API Key，请先在「模型」页配置')
  const scope = normalizeObserverScope(input.scope)
  const context = contextFor(deps.store, session, scope, anchor.path, deps.pending())
  const client = new DeepSeekClient({
    apiKey: target.apiKey,
    baseUrl: target.baseUrl,
    model: target.model,
    maxOutputTokens: 900,
    temperature: 0.2,
  })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), OBSERVER_TIMEOUT_MS)
  try {
    const response = await client.complete({
      messages: [
        { role: 'system', content: OBSERVER_SYSTEM_PROMPT },
        { role: 'user', content: observerPrompt(context.text, text) },
      ],
      tools: [],
      signal: controller.signal,
      temperature: 0.2,
    })
    const answer = response.content.trim()
    if (!answer) throw new Error('观察者没有返回内容，请再问一次')
    const askedAt = new Date().toISOString()
    // 锚定到提问时这一轮会话最新的一次运行：会话页在那一轮下方显示「观察记录」入口。
    const record = await deps.store.recordObserverQa(session.id, {
      question: text,
      answer,
      model: target.model,
      scope,
      askedAt,
      runId: latestRunId(session.messages) ?? '',
    })
    return { answer, model: target.model, askedAt, record }
  } finally {
    clearTimeout(timer)
  }
}
