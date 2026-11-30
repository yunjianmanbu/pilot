/**
 * 「任务资源」抽屉的跨打开缓存。
 *
 * 抽屉是挂载 / 卸载的：关掉就把 state 一起丢掉，再打开等于从零拉一遍。而分类
 * 上的数量要在**打开那一刻**就显示出来，所以缓存必须活在组件外面。
 *
 * 失效按「会话版本」而不是时间：同一会话的 `updatedAt` 没变，快照就仍然可信，
 * 抽屉重开一次不发任何 IPC；变了说明这次会话又写了东西（新消息、新产出文件、
 * 新链接），整份作废重拉才对。用户在抽屉里点刷新、工具清单变化、账号绑定变化
 * 都直接清缓存，不猜。
 *
 * 账号库快照单独一份：它是全局的（不属于某个会话），而且 `list()` 要逐号探端口，
 * 比其余几类贵一个量级，所以给它一个 30 秒的时间窗——窗口内重开抽屉不再探。
 */

import type { BrowserAccountsSnapshot } from '../../shared/browser-accounts'
import type {
  DynamicToolInfo,
  KnowledgePair,
  SessionArtifact,
  SessionLink,
  ToolCatalogEntry,
} from '../../shared/types'

/** 一个会话的资源快照。缺字段表示这一类还没拉过（不是「没有」）。 */
export interface SessionResourceSnapshot {
  /** 这份快照对应的会话版本，和当前 `updatedAt` 不一致就整份作废。 */
  sessionUpdatedAt: string
  links?: SessionLink[]
  tools?: ToolCatalogEntry[]
  /** 动态工具清单按工作区读，和目录里的工具定义同步。 */
  dynamicTools?: DynamicToolInfo[]
  knowledge?: { pairs: KnowledgePair[]; total: number }
  artifacts?: SessionArtifact[]
}

/** 同时在内存里保留几个会话的快照。抽屉是单会话的，留几个只是为了让来回切换不重拉。 */
const MAX_SESSIONS = 8

const snapshots = new Map<string, SessionResourceSnapshot>()

/**
 * 读缓存。会话版本不一致时顺手把它删掉——那份数据已经不能用于任何判断，
 * 留着只会在下次读时再比较一遍。
 */
export function readSessionResources(
  sessionId: string | null | undefined,
  sessionUpdatedAt: string,
): SessionResourceSnapshot | null {
  if (!sessionId) return null
  const hit = snapshots.get(sessionId)
  if (!hit) return null
  if (hit.sessionUpdatedAt !== sessionUpdatedAt) {
    snapshots.delete(sessionId)
    return null
  }
  // 命中的条目挪到队尾：Map 保持插入序，超容量时淘汰的是最久没被用过的那份。
  snapshots.delete(sessionId)
  snapshots.set(sessionId, hit)
  return hit
}

/**
 * 写入一类结果。`patch` 只带这一次拉到的字段，其余保留——四个分类是并行拉的，
 * 谁先回来谁先写，不能互相覆盖。
 */
export function writeSessionResources(
  sessionId: string | null | undefined,
  sessionUpdatedAt: string,
  patch: Partial<Omit<SessionResourceSnapshot, 'sessionUpdatedAt'>>,
): void {
  if (!sessionId) return
  const base = snapshots.get(sessionId)
  const merged: SessionResourceSnapshot =
    base && base.sessionUpdatedAt === sessionUpdatedAt
      ? { ...base, ...patch }
      : { ...patch, sessionUpdatedAt }
  snapshots.delete(sessionId)
  snapshots.set(sessionId, merged)
  while (snapshots.size > MAX_SESSIONS) {
    const oldest = snapshots.keys().next()
    if (oldest.done) break
    snapshots.delete(oldest.value)
  }
}

/** 用户点「刷新」时清本会话（不传 id 则全清），下一次读取会重新拉。 */
export function clearSessionResources(sessionId?: string | null): void {
  if (sessionId) snapshots.delete(sessionId)
  else snapshots.clear()
}

/**
 * 只作废某几类，其余保留。用于「工具清单变了」这种只影响一类的广播：
 * 没必要连带把已经算好的链接、会话记录一起丢掉重拉。
 */
export function invalidateSessionResources(
  sessionId: string | null | undefined,
  keys: (keyof Omit<SessionResourceSnapshot, 'sessionUpdatedAt'>)[],
): void {
  if (!sessionId) return
  const hit = snapshots.get(sessionId)
  if (!hit) return
  for (const key of keys) delete hit[key]
}

/** 测试用：当前缓存了几个会话。 */
export function sessionResourceCacheSize(): number {
  return snapshots.size
}

/**
 * 账号库快照的时间窗。30 秒足够覆盖「关掉抽屉又想起来还有件事」这种来回，
 * 又短到账号在别处改了绑定时不会长期显示旧数字。
 */
export const ACCOUNTS_SNAPSHOT_TTL_MS = 30_000

let accountsSnapshot: { snapshot: BrowserAccountsSnapshot; at: number } | null = null

export function readAccountsSnapshot(
  now = Date.now(),
  maxAgeMs = ACCOUNTS_SNAPSHOT_TTL_MS,
): BrowserAccountsSnapshot | null {
  if (!accountsSnapshot) return null
  // 过期只影响「能不能信」——返回 null 让调用方重拉。旧值本身留着，
  // 抽屉打开那一刻靠 `peekAccountsSnapshot` 先顶上，不闪空白。
  if (now - accountsSnapshot.at > maxAgeMs) return null
  return accountsSnapshot.snapshot
}

export function writeAccountsSnapshot(
  snapshot: BrowserAccountsSnapshot,
  now = Date.now(),
): void {
  accountsSnapshot = { snapshot, at: now }
}

export function clearAccountsSnapshot(): void {
  accountsSnapshot = null
}

/**
 * 不看时间窗，直接给上一次拉到的账号快照。
 *
 * 分类计数要在打开抽屉那一刻就有：时间窗过期只说明「该重拉一次」，不代表旧值
 * 不能先顶上去。两者分开之后，重开抽屉永远先见到数字，后台再把新值换上。
 */
export function peekAccountsSnapshot(): BrowserAccountsSnapshot | null {
  return accountsSnapshot?.snapshot ?? null
}
