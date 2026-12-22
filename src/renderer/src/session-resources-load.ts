/// <reference lib="dom" />
/**
 * 「任务资源」抽屉各分类的载入器：命中缓存直接返回，未命中才发一次 IPC 并写回缓存。
 *
 * 单独一个模块，是因为「打开抽屉就有数字」有两类调用方：
 *
 * 1. 抽屉自己（切会话、点刷新、工具清单变化）；
 * 2. App 的预热——会话切好之后在空闲时把五类先拉进缓存，这样**第一次**打开抽屉
 *    也不是先空着再逐个补齐。两处各写一遍的话，预热已经在飞的那一刻打开抽屉会
 *    再发一次同样的请求，等于为了快反而更慢。
 *
 * 缓存版本语义见 `session-resources-cache`：同一会话、同一 `updatedAt` 才复用；
 * 用户在抽屉里点刷新、工具清单变化时调 `invalidateResourceLoads()`，让在飞的旧
 * 结果不再写回缓存。
 */

import type { BrowserAccountsSnapshot } from '../../shared/browser-accounts'
import type {
  DynamicToolInfo,
  KnowledgePair,
  SessionArtifact,
  SessionLink,
  ToolCatalogEntry,
} from '../../shared/types'
import {
  readAccountsSnapshot,
  readSessionResources,
  writeAccountsSnapshot,
  writeSessionResources,
  type SessionResourceSnapshot,
} from './session-resources-cache'

/**
 * 会话记录一次取多少条。计数用返回的 `total`，不用 `pairs.length`。
 * 默认只取最近这么多轮，更早的轮次由列表顶部的「再加载 N 轮」继续取。
 */
export const RESOURCE_PAIR_LIMIT = 60

/** 主进程 knowledgePairsFor 的硬上限（search.ts 里 `Math.min(500, …)`），单次最多取这么多轮。 */
export const RESOURCE_PAIR_MAX = 500

/**
 * 「记录」列表的翻页判断：还有多少轮没加载、下一次该请求多少条。
 *
 * `nextLimit` 为 null 表示不用再请求：要么已经全部加载（hidden = 0），
 * 要么已经到主进程上限（loaded >= RESOURCE_PAIR_MAX），再请求也拿不到更早的轮次。
 */
export function nextKnowledgeLimit(
  loaded: number,
  total: number,
): { hidden: number; nextLimit: number | null } {
  const loadedCount = Math.max(0, Math.round(loaded))
  const hidden = Math.max(0, Math.round(total) - loadedCount)
  if (hidden === 0) return { hidden: 0, nextLimit: null }
  const nextLimit = Math.min(RESOURCE_PAIR_MAX, loadedCount + RESOURCE_PAIR_LIMIT)
  return { hidden, nextLimit: nextLimit > loadedCount ? nextLimit : null }
}

export interface SessionResourceContext {
  sessionId: string
  /** 缓存版本。运行中的会话传空串，避免每条消息刷新 `updatedAt` 触发全量重拉。 */
  resourceVersion: string
  /** 动态工具清单按工作区读；没有工作区时这一项为空数组。 */
  workspacePath: string | null
}

/** 每一类资源的值，键名与 `SessionResourceSnapshot` 的字段一一对应。 */
export interface SessionResourceValues {
  links: SessionLink[]
  tools: ToolCatalogEntry[]
  dynamicTools: DynamicToolInfo[]
  knowledge: { pairs: KnowledgePair[]; total: number }
  artifacts: SessionArtifact[]
}

export type SessionResourceKind = keyof SessionResourceValues

/** 只声明这里用到的五个方法；类型对齐由返回值注释保证（写错会被 TS 捕获）。 */
interface PilotResourceApi {
  sessionLinks(sessionId: string): Promise<SessionLink[]>
  toolsCatalog(sessionId: string): Promise<ToolCatalogEntry[]>
  listTools(workspacePath: string): Promise<DynamicToolInfo[]>
  knowledgePairs(
    sessionId: string,
    query: string,
    limit: number,
  ): Promise<{ pairs: KnowledgePair[]; total: number }>
  getSessionArtifacts(sessionId: string): Promise<SessionArtifact[]>
  browserAccounts: { list(): Promise<BrowserAccountsSnapshot> }
}

function pilotApi(): PilotResourceApi {
  return (window as unknown as { pilot: PilotResourceApi }).pilot
}

const KINDS: SessionResourceKind[] = ['links', 'tools', 'dynamicTools', 'knowledge', 'artifacts']

const inflight = new Map<string, Promise<unknown>>()
/** 账号库这一次探测；与抽屉共用，避免预热和首开各探一遍端口。 */
let accountsInflight: Promise<BrowserAccountsSnapshot> | null = null
/** 作废了几代请求：作废后，在飞的旧结果既不写缓存也不复用。 */
let loadEpoch = 0

/** 缓存的这套结果已经被用户或广播判定为旧的：丢掉在飞的请求。 */
export function invalidateResourceLoads(): void {
  loadEpoch += 1
  inflight.clear()
  accountsInflight = null
}

async function requestResource(
  kind: SessionResourceKind,
  ctx: SessionResourceContext,
): Promise<unknown> {
  switch (kind) {
    case 'links':
      return pilotApi().sessionLinks(ctx.sessionId)
    case 'tools':
      return pilotApi().toolsCatalog(ctx.sessionId)
    case 'dynamicTools':
      return ctx.workspacePath ? pilotApi().listTools(ctx.workspacePath) : []
    case 'knowledge': {
      const result = await pilotApi().knowledgePairs(ctx.sessionId, '', RESOURCE_PAIR_LIMIT)
      return { pairs: result.pairs, total: result.total }
    }
    case 'artifacts':
      return pilotApi().getSessionArtifacts(ctx.sessionId)
  }
}

/**
 * 取一类资源。缓存命中同步返回（`Promise.resolve`，不会先空一拍），
 * 未命中的同类同版本请求共用同一个 Promise，谁先要都只发一次。
 */
export function loadSessionResource<K extends SessionResourceKind>(
  kind: K,
  ctx: SessionResourceContext,
): Promise<SessionResourceValues[K]> {
  const cached = readSessionResources(ctx.sessionId, ctx.resourceVersion)
  const hit = cached?.[kind] as SessionResourceValues[K] | undefined
  if (hit !== undefined) return Promise.resolve(hit)

  const key = `${loadEpoch}|${ctx.sessionId}|${ctx.resourceVersion}|${kind}`
  const pending = inflight.get(key) as Promise<SessionResourceValues[K]> | undefined
  if (pending) return pending

  const epoch = loadEpoch
  const request = requestResource(kind, ctx).then(
    (value) => {
      inflight.delete(key)
      if (epoch !== loadEpoch) return value as SessionResourceValues[K]
      writeSessionResources(ctx.sessionId, ctx.resourceVersion, {
        [kind]: value,
      } as Partial<Omit<SessionResourceSnapshot, 'sessionUpdatedAt'>>)
      return value as SessionResourceValues[K]
    },
    (reason: unknown) => {
      inflight.delete(key)
      throw reason
    },
  )
  inflight.set(key, request)
  return request
}

/**
 * 后台把五类资源各拉一遍填进缓存，抽屉打开那一刻就是现成数字。
 *
 * 失败一律不打扰用户：这正是抽屉还没打开的时候，等真的打开，面板会照常报错。
 * 账号库不在这里——它要逐号探端口，比其余五类贵一个量级，靠它自己的 30 秒
 * 快照窗口摊掉（见 `SessionAccountsResource`）。
 */
export function prefetchSessionResources(ctx: SessionResourceContext): void {
  for (const kind of KINDS) {
    loadSessionResource(kind, ctx).catch(() => undefined)
  }
}

/**
 * 账号库快照：时间窗内直接返回，未命中才真的发一次 `list()`。
 *
 * 这是六类里唯一「贵」的一类（逐号探端口），所以既是 App 预热的目标，也是抽屉
 * 打开时要的那一份。两边共用同一个在飞 Promise：预热还没回来时打开抽屉，不会再探
 * 一遍端口，只是等同一个结果。
 */
export function loadAccountsSnapshot(): Promise<BrowserAccountsSnapshot> {
  const cached = readAccountsSnapshot()
  if (cached) return Promise.resolve(cached)
  if (accountsInflight) return accountsInflight

  const epoch = loadEpoch
  const request = pilotApi()
    .browserAccounts.list()
    .then(
      (snapshot) => {
        if (accountsInflight === request) accountsInflight = null
        if (epoch === loadEpoch) writeAccountsSnapshot(snapshot)
        return snapshot
      },
      (reason: unknown) => {
        if (accountsInflight === request) accountsInflight = null
        throw reason
      },
    )
  accountsInflight = request
  return request
}

/** 后台探一次账号库并写进快照，抽屉首开就有数字。失败静默，真打开时面板自己报错。 */
export function prefetchAccountsSnapshot(): void {
  loadAccountsSnapshot().catch(() => undefined)
}

/** 测试用：当前有几类请求在飞。 */
export function resourceLoadsInFlight(): number {
  return inflight.size + (accountsInflight ? 1 : 0)
}
