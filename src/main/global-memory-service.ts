/**
 * 全局记忆：跟着「人」走、不跟工作区走的那一层长期记忆。
 *
 * 为什么单独一个文件（`~/.pilot/memory.json`，见 `pilot-home.ts`）而不是塞进主 store：
 * - 项目记忆存在 store 的 `workspace.memory`，换工作区就换了另一份；用户明确要求
 *   「换个项目还得重新交代一遍」这件事要消失，所以这一层必须跨工作区；
 * - 它每一轮都可能被追加（remember 工具），走 store 的整体 save 会牵连会话与索引；
 * - 手改坏了最多是这一层不生效，不会让会话起不来。
 *
 * 写盘沿用账号注册表 / 用户画像那套「排队 → 读 → 改 → 写（临时文件 + rename）」：
 * Windows 上并发写同一个临时文件实测会 rename ENOENT，并发「读—改—写」也会互相覆盖，
 * 所以所有修改都经过 `mutate` 这一个入口。
 *
 * 取舍：同一句内容在项目层与全局层各存一份时，注入阶段由
 * `shared/memory.ts` 的 `mergeMemoryLayers` 去重，项目层胜出（项目层更具体）。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { MemoryCategory, MemoryEntry } from '../shared/types'
import { MEMORY_ENTRY_MAX_CHARS, MEMORY_STORE_LIMIT, inferMemoryCategory } from '../shared/memory'
import { SECRET_PATTERN } from './store-schema'

const STORE_FILE = 'memory.json'

/** 磁盘格式：带版本号，将来加字段时能按版本迁移而不是靠猜。 */
interface GlobalMemoryFile {
  version: 1
  entries: MemoryEntry[]
}

interface Mutation<T> {
  result: T
  changed: boolean
}

const emptyFile = (): GlobalMemoryFile => ({ version: 1, entries: [] })

const cleanContent = (content: string): string =>
  content.replace(/\s+/g, ' ').trim().slice(0, MEMORY_ENTRY_MAX_CHARS)

const isMemoryEntry = (value: unknown): value is MemoryEntry => {
  if (!value || typeof value !== 'object') return false
  const entry = value as Partial<MemoryEntry>
  return (
    typeof entry.id === 'string' &&
    typeof entry.content === 'string' &&
    (entry.source === 'user' || entry.source === 'agent' || entry.source === 'reflection') &&
    typeof entry.createdAt === 'string'
  )
}

/** 读侧清洗：手改的条目缺少计数字段也要能读，非法条目直接丢掉。 */
function normalizeFile(value: unknown): GlobalMemoryFile {
  const source = (value ?? {}) as Partial<GlobalMemoryFile>
  const entries = Array.isArray(source.entries) ? source.entries.filter(isMemoryEntry) : []
  return {
    version: 1,
    entries: entries.slice(0, MEMORY_STORE_LIMIT).map((entry) => ({
      id: entry.id,
      content: entry.content,
      source: entry.source,
      ...(entry.category ? { category: entry.category } : {}),
      createdAt: entry.createdAt,
      reinforced: Number.isFinite(entry.reinforced) ? Number(entry.reinforced) : 0,
      injected: Number.isFinite(entry.injected) ? Number(entry.injected) : 0,
      lastUsedAt: typeof entry.lastUsedAt === 'string' ? entry.lastUsedAt : entry.createdAt,
      ...(entry.runId ? { runId: entry.runId } : {}),
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    })),
  }
}

export class GlobalMemoryStore {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly userDataDir: string) {}

  get filePath(): string {
    return join(this.userDataDir, STORE_FILE)
  }

  private async read(): Promise<GlobalMemoryFile> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      return normalizeFile(JSON.parse(raw) as unknown)
    } catch {
      // 首次启动、文件被删、内容损坏：都按空处理。全局记忆不是启动前提。
      return emptyFile()
    }
  }

  /** 临时文件 + rename：中途崩溃不会留下半截 JSON。调用方已在 mutate 队列里。 */
  private async writeNow(state: GlobalMemoryFile): Promise<void> {
    await mkdir(this.userDataDir, { recursive: true })
    const path = this.filePath
    const temp = `${path}.${process.pid}.tmp`
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temp, path)
  }

  private mutate<T>(fn: (state: GlobalMemoryFile) => Mutation<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const state = await this.read()
      const { result, changed } = fn(state)
      if (changed) await this.writeNow(state)
      return result
    })
    // 一次失败不能卡住后面所有写入。
    this.queue = run.catch(() => undefined)
    return run
  }

  /** 全部全局记忆，最新的在前。返回拷贝，调用方改不动落盘状态。 */
  async list(): Promise<MemoryEntry[]> {
    const state = await this.read()
    return [...state.entries].sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt),
    )
  }

  /**
   * 写一条。与项目记忆同样的规则：压平空白、截断、拒绝密钥形状的串，
   * 同内容视为「又推导了一次」而不是新增一条。
   */
  async add(
    content: string,
    source: MemoryEntry['source'] = 'user',
    options: { runId?: string; sessionId?: string; category?: MemoryCategory } = {},
  ): Promise<MemoryEntry> {
    const cleaned = cleanContent(content)
    if (!cleaned) throw new Error('Memory entry is empty')
    if (SECRET_PATTERN.test(cleaned)) throw new Error('Memory entry appears to contain a secret')
    return this.mutate((state) => {
      const stamp = new Date().toISOString()
      const existing = state.entries.find(
        (entry) => entry.content.toLowerCase() === cleaned.toLowerCase(),
      )
      if (existing) {
        existing.reinforced = (existing.reinforced ?? 0) + 1
        existing.lastUsedAt = stamp
        if (!existing.category) {
          existing.category = options.category ?? inferMemoryCategory(cleaned, source)
        }
        return { result: { ...existing }, changed: true }
      }
      const entry: MemoryEntry = {
        id: randomUUID(),
        content: cleaned,
        source,
        category: options.category ?? inferMemoryCategory(cleaned, source),
        createdAt: stamp,
        reinforced: 0,
        injected: 0,
        lastUsedAt: stamp,
        ...(options.runId ? { runId: options.runId } : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      }
      state.entries.unshift(entry)
      state.entries = state.entries.slice(0, MEMORY_STORE_LIMIT)
      return { result: { ...entry }, changed: true }
    })
  }

  async remove(memoryId: string): Promise<void> {
    await this.mutate((state) => {
      const before = state.entries.length
      state.entries = state.entries.filter((entry) => entry.id !== memoryId)
      return { result: undefined, changed: state.entries.length !== before }
    })
  }

  /** 记录「这些条目进了本轮系统提示」，排名靠后的条目因此能慢慢沉下去。 */
  async noteInjected(memoryIds: string[]): Promise<void> {
    if (memoryIds.length === 0) return
    const wanted = new Set(memoryIds)
    await this.mutate((state) => {
      const stamp = new Date().toISOString()
      let changed = false
      for (const entry of state.entries) {
        if (!wanted.has(entry.id)) continue
        entry.injected = (entry.injected ?? 0) + 1
        entry.lastUsedAt = stamp
        changed = true
      }
      return { result: undefined, changed }
    })
  }
}

/**
 * 按 userData 目录复用同一个实例：runner 每轮都会要全局记忆，重复 new 没有意义，
 * 而按目录缓存也让测试可以各用各的临时目录。
 */
const stores = new Map<string, GlobalMemoryStore>()

export function globalMemoryService(userDataDir: string): GlobalMemoryStore {
  const key = userDataDir || ''
  const existing = stores.get(key)
  if (existing) return existing
  const created = new GlobalMemoryStore(key)
  stores.set(key, created)
  return created
}
