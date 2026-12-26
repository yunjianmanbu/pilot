/**
 * Project-memory vocabulary shared by the main process and the renderer.
 *
 * Only pure data and pure functions live here: the category list, the prompt
 * budget constants and the wording-based category inference. Everything that
 * ranks or selects entries belongs to main/agent/memory.ts, which imports these.
 */

import type { MemoryEntry, Session } from './types'

/**
 * Ordered by how much a category is worth when the prompt budget is scarce;
 * the injection quota pass and the UI filter both follow this order.
 */
export const MEMORY_CATEGORIES = [
  'invariant',
  'verification',
  'negative',
  'fact',
  'environment',
  'preference',
  'decision',
] as const

export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number]

export function isMemoryCategory(value: unknown): value is MemoryCategory {
  return typeof value === 'string' && (MEMORY_CATEGORIES as readonly string[]).includes(value)
}

/** How many entries may enter one system prompt. */
export const MEMORY_INJECT_LIMIT = 25
/** How many entries a workspace keeps on disk (older ones are dropped). */
export const MEMORY_STORE_LIMIT = 120
/** Target length of a single entry: the whole block must stay a small prompt. */
export const MEMORY_ENTRY_MAX_CHARS = 240
/**
 * 注入进系统提示的记忆整行总字符预算（含分类前缀与年龄标记）。
 * 25 条 × 每条约 280 字符最坏可到 7,000 字符（约 1,700 token/步），
 * 这里按渲染后的长度截断，保留排名靠前的若干条。
 */
export const MEMORY_INJECT_CHARS = 2_000

const NEGATIVE =
  /(没有|不存在|找不到|不支持|不能用|无法|不要|别用|避免|不能|禁止|no such|does not exist|not supported|cannot|can't|don't use|never|missing)/i
const VERIFICATION =
  /(tsc|vitest|jest|playwright|npm (run|test)|pnpm|yarn|--noemit|typecheck|lint|测试|用例|验证|校验|必须跑|exit code|退出码|build)/i
const INVARIANT =
  /(必须.{0,8}(同步|一致|相同|保留)|否则|会导致|不变量|保持同步|必须与|must (stay|remain)|otherwise|in sync|breaking)/i
const ENVIRONMENT =
  /(windows|macos|linux|git bash|powershell|cmd\.exe|平台|userData|环境变量|端口|port|node_modules)/i
const DECISION = /(曾(尝试|用|经)|放弃|不再使用|改为|换成|回退|废弃|abandoned|instead of|reverted)/i

/**
 * Derives the category from the wording of the entry. Inference is a fallback:
 * an explicit category from the caller always wins.
 */
export function inferMemoryCategory(
  content: string,
  source: 'user' | 'agent' | 'reflection' = 'agent',
): MemoryCategory {
  if (DECISION.test(content)) return 'decision'
  if (INVARIANT.test(content)) return 'invariant'
  if (NEGATIVE.test(content)) return 'negative'
  if (VERIFICATION.test(content)) return 'verification'
  if (ENVIRONMENT.test(content)) return 'environment'
  if (source === 'user') return 'preference'
  return 'fact'
}

/** Category of an entry, inferring it for memories written before categories existed. */
export function memoryCategoryOf(entry: {
  content: string
  source: 'user' | 'agent' | 'reflection'
  category?: MemoryCategory
}): MemoryCategory {
  return entry.category ?? inferMemoryCategory(entry.content, entry.source)
}

/** 记忆的两层：`global` 跟着人走，`project` 跟着工作区走。 */
export type MemoryLayer = 'global' | 'project'

/** 内容比较用的键：压平空白 + 小写，让「同一条事实」只占一个位置。 */
export function memoryContentKey(content: string): string {
  return content.replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * 把两层记忆合并成一次注入用的列表。
 *
 * 顺序即优先级：项目层在前（更具体、更能约束「这个仓库不要那么干」），
 * 全局层在后；同一句内容只保留一份，**项目层胜出**——用户在工作区里覆盖
 * 全局偏好是刻意的行为，不能被全局版本顶掉。
 * 合并时打上 `scope`，提示词与界面都靠它标注来源。落库的条目本身不改。
 */
export function mergeMemoryLayers(
  project: readonly MemoryEntry[],
  global: readonly MemoryEntry[],
): MemoryEntry[] {
  const seen = new Set<string>()
  const rows: MemoryEntry[] = []
  const push = (entry: MemoryEntry, scope: MemoryLayer): void => {
    const key = memoryContentKey(entry.content)
    if (!key || seen.has(key)) return
    seen.add(key)
    rows.push({ ...entry, scope })
  }
  for (const entry of project) push(entry, 'project')
  for (const entry of global) push(entry, 'global')
  return rows
}

/** One entry of 「会话记忆」together with how it relates to this session. */
export interface SessionMemoryRow {
  entry: MemoryEntry
  /** The entry was placed into this session's system prompt at least once. */
  injected: boolean
  /** This session wrote the entry (via the remember tool). */
  written: boolean
}

/**
 * What one session remembers.
 *
 * Entries stay workspace-wide — only the session's own ids are stored — so this
 * filters the workspace store instead of keeping a second copy that could
 * diverge. Order: what the prompt carried first (newest run first), then what
 * the session wrote but never re-read, newest first.
 */
export function sessionMemories(
  memory: MemoryEntry[],
  session: Pick<Session, 'id' | 'memoryIds'> | null,
): SessionMemoryRow[] {
  if (!session) return []
  const byId = new Map(memory.map((entry) => [entry.id, entry]))
  const rows: SessionMemoryRow[] = []
  const seen = new Set<string>()
  for (const id of session.memoryIds ?? []) {
    const entry = byId.get(id)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    rows.push({ entry, injected: true, written: entry.sessionId === session.id })
  }
  const written = memory
    .filter((entry) => entry.sessionId === session.id && !seen.has(entry.id))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  for (const entry of written) {
    seen.add(entry.id)
    rows.push({ entry, injected: false, written: true })
  }
  return rows
}
