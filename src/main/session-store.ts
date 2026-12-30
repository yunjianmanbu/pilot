import { appendFile, mkdir, readdir, readFile, rename, unlink } from 'node:fs/promises'
import { closeSync, createReadStream, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Session } from '../shared/types'
import { writeFileAtomic } from './atomic-write'
import { searchableText } from './search'

/**
 * On-disk layout (all under `<userData>`):
 *
 *   pilot-core.json              settings / workspaces / scheduled / active ids
 *   pilot-state.json             legacy single-file store, read-only fallback
 *   sessions/<id>.json           session metadata (no transcript)
 *   sessions/<id>.messages.jsonl append-only transcript, one message per line
 *   sessions/sessions.index.json summaries only, read at startup
 *   derived/search.index.json    rebuildable full-text cache (safe to delete)
 *
 * Splitting the store this way keeps a single edit from rewriting every other
 * session, which is what the old `pilot-state.json` did on all 37 save paths.
 * The transcript is append-only, so a long session no longer rewrites its whole
 * history on every message. Version-1 shards that still embed `messages` are
 * migrated on the first save; the JSONL file wins whenever both exist.
 */

export const SHARD_VERSION = 1
export const CORE_FILE = 'pilot-core.json'
export const LEGACY_FILE = 'pilot-state.json'
export const SESSIONS_DIR = 'sessions'
export const SESSION_INDEX_FILE = 'sessions.index.json'
export const DERIVED_DIR = 'derived'
export const SEARCH_INDEX_FILE = 'search.index.json'
const FILE_MODE = 0o600
const SHARD_EXT = '.json'
const MESSAGES_EXT = '.messages.jsonl'
/** 倒着读转写时每块的大小：真实会话里一页问答落在末端 3–10 MB，2 MB 一块够用又不至于白读。 */
const TAIL_READ_CHUNK_BYTES = 2 * 1024 * 1024

/** Everything a session list needs, minus the bulky transcript. */
export type SessionIndexEntry = Omit<Session, 'messages' | 'queue' | 'todos' | 'changeComments'>

export interface SessionIndexFile {
  version: number
  updatedAt: string
  sessions: SessionIndexEntry[]
}

export interface SearchRecord {
  id: string
  role: 'user' | 'assistant'
  createdAt: string
  text: string
}

export interface SearchIndexFile {
  version: number
  builtAt: string
  sessions: Record<string, { updatedAt: string; messages: SearchRecord[] }>
}

export interface SessionCounts {
  messageCount: number
  instructionCount?: number
  queueCount: number
  todoCount: number
}

export function emptySearchIndex(builtAt = ''): SearchIndexFile {
  return { version: SHARD_VERSION, builtAt, sessions: {} }
}

/**
 * Summary form of a session, with counts supplied by the caller.
 *
 * Fields are copied one by one on purpose: sessions are lazily hydrated, so a
 * spread (`{ ...session }`) would read the body getters and pull every
 * transcript back into memory just to write the index.
 */
export function indexEntryFor(session: Session, counts: SessionCounts): SessionIndexEntry {
  const entry: SessionIndexEntry = {
    id: session.id,
    title: session.title,
    workspacePath: session.workspacePath,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    running: session.running,
    paused: session.paused,
    canContinue: session.canContinue,
    messageCount: counts.messageCount,
    ...(counts.instructionCount !== undefined ? { instructionCount: counts.instructionCount } : {}),
    queueCount: counts.queueCount,
    todoCount: counts.todoCount,
    approvalMode: session.approvalMode,
    sessionModelId: session.sessionModelId,
    plan: session.plan,
    kind: session.kind,
    review: session.review,
    reviewReport: session.reviewReport,
  }
  if (session.pausedAt) entry.pausedAt = session.pausedAt
  if (session.pauseInstruction) entry.pauseInstruction = session.pauseInstruction
  // Kept in the index so the recovery bar can name the cause after a restart
  // without reading the run records of every workspace.
  if (session.lastRunStatus) entry.lastRunStatus = session.lastRunStatus
  if (session.lastRunError) entry.lastRunError = session.lastRunError
  if (session.lastRunSteps) entry.lastRunSteps = session.lastRunSteps
  // 侧栏的「待查看」标记只从索引读，不进索引就等于重启即丢。
  if (session.unreadAt) entry.unreadAt = session.unreadAt
  if (session.unreadAt && session.unreadFailed) entry.unreadFailed = true
  // 收藏同样只从索引读：列表页不加载分片，不进索引就只有打开过的会话才有星标。
  if (session.favorite) entry.favorite = true
  if (session.runInstruction) entry.runInstruction = session.runInstruction
  if (session.runStartedAt) entry.runStartedAt = session.runStartedAt
  // Carried in the index so a lazily loaded session knows what was already
  // compacted without reading its shard.
  if (session.summary) entry.summary = session.summary
  return entry
}

/** Searchable rows of a message list. Mirrors what `searchSessionMessages` reads. */
export function searchRecordsForMessages(messages: Session['messages']): SearchRecord[] {
  const out: SearchRecord[] = []
  for (const message of messages) {
    const text = searchableText(message)
    if (!text) continue
    out.push({
      id: message.id,
      role: message.role === 'user' ? 'user' : 'assistant',
      createdAt: message.createdAt,
      text,
    })
  }
  return out
}

/** Searchable rows of one loaded session. */
export function searchRecordsFor(session: Session): SearchRecord[] {
  return searchRecordsForMessages(session.messages)
}

/**
 * Rebuild a session-shaped object from derived search rows. Explicit field copy
 * again, so searching a not-yet-loaded session never hydrates its shard.
 */
export function sessionFromSearchRecords(session: Session, records: SearchRecord[]): Session {
  return {
    id: session.id,
    title: session.title,
    workspacePath: session.workspacePath,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    running: session.running,
    paused: session.paused,
    pausedAt: session.pausedAt,
    pauseInstruction: session.pauseInstruction,
    canContinue: session.canContinue,
    ...(session.lastRunStatus ? { lastRunStatus: session.lastRunStatus } : {}),
    ...(session.lastRunError ? { lastRunError: session.lastRunError } : {}),
    ...(session.lastRunSteps ? { lastRunSteps: session.lastRunSteps } : {}),
    ...(session.unreadAt ? { unreadAt: session.unreadAt } : {}),
    ...(session.unreadAt && session.unreadFailed ? { unreadFailed: true } : {}),
    messageCount: records.length,
    instructionCount: records.filter((record) => record.role === 'user').length,
    queueCount: session.queueCount,
    todoCount: session.todoCount,
    runInstruction: session.runInstruction,
    runStartedAt: session.runStartedAt,
    approvalMode: session.approvalMode,
    sessionModelId: session.sessionModelId,
    plan: session.plan,
    kind: session.kind,
    review: session.review,
    reviewReport: session.reviewReport,
    ...(session.summary ? { summary: session.summary } : {}),
    queue: [],
    todos: [],
    messages: records.map((record) => ({
      id: record.id,
      role: record.role,
      content: record.text,
      createdAt: record.createdAt,
    })),
  }
}

/** Session ids double as file names, so keep them filesystem-safe. */
export function shardFileName(id: string): string {
  return `${id.replace(/[^A-Za-z0-9_-]/g, '_')}${SHARD_EXT}`
}

/** Append-only transcript file that sits next to the metadata shard. */
export function messagesFileName(id: string): string {
  return `${shardFileName(id).slice(0, -SHARD_EXT.length)}${MESSAGES_EXT}`
}

export class SessionStorage {
  /** Last serialized bytes per file; see writeJson/writeSessionShard. */
  private readonly lastBodies = new Map<string, string>()

  constructor(private readonly root: string) {}

  get corePath(): string {
    return join(this.root, CORE_FILE)
  }

  get legacyPath(): string {
    return join(this.root, LEGACY_FILE)
  }

  get sessionsDir(): string {
    return join(this.root, SESSIONS_DIR)
  }

  get indexPath(): string {
    return join(this.sessionsDir, SESSION_INDEX_FILE)
  }

  get searchIndexPath(): string {
    return join(this.root, DERIVED_DIR, SEARCH_INDEX_FILE)
  }

  sessionPath(id: string): string {
    return join(this.sessionsDir, shardFileName(id))
  }

  messagesPath(id: string): string {
    return join(this.sessionsDir, messagesFileName(id))
  }

  /** Whether the append-only transcript exists (new layout or finished migration). */
  hasMessagesFile(id: string): boolean {
    return existsSync(this.messagesPath(id))
  }

  /**
   * Synchronous transcript read: callers are sync accessors that must not go
   * async. A partially written tail line is ignored rather than failing the
   * whole session.
   */
  readMessagesSync(id: string): unknown[] | null {
    let text: string
    try {
      text = readFileSync(this.messagesPath(id), 'utf8')
    } catch {
      return null
    }
    const out: unknown[] = []
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        out.push(JSON.parse(trimmed))
      } catch {
        // A crash can leave the last line incomplete; earlier messages stay valid.
      }
    }
    return out
  }

  /**
   * 只读元数据分片（不含转写）。手机端翻页只要摘要、队列与待办，
   * 写进 `readSessionSync` 会把整个 .messages.jsonl 一并解析，为了 25 条问答读上百 MB。
   */
  readShardSync(id: string): unknown {
    return JSON.parse(readFileSync(this.sessionPath(id), 'utf8'))
  }

  /**
   * 从转写文件尾部倒着分块读，读够就停。
   *
   * `parse` 把一行原始记录变成调用方要的形状（清洗），`wants` 说什么时候算够。
   * 块的边界一律落在换行处：除文件尾（崩溃可能留半行，与 `readMessagesSync` 一样
   * 丢掉）外，每一行都完整，多字节字符也不会被切成两半。
   * 返回 null 表示转写文件不存在/打不开。
   */
  readMessagesTailSync<T>(
    id: string,
    parse: (raw: unknown) => T | null,
    wants: (messages: T[]) => boolean,
    chunkBytes = TAIL_READ_CHUNK_BYTES,
  ): { messages: T[]; atStart: boolean } | null {
    let fd: number
    try {
      fd = openSync(this.messagesPath(id), 'r')
    } catch {
      return null
    }
    try {
      const size = fstatSync(fd).size
      // `end` 永远落在行首（或文件尾）：初次是文件尾，之后是每块首个换行之后的位置。
      let end = size
      let bytes = chunkBytes
      let messages: T[] = []
      while (end > 0) {
        const start = Math.max(0, end - bytes)
        const buffer = Buffer.allocUnsafe(end - start)
        const read = readSync(fd, buffer, 0, buffer.length, start)
        if (read <= 0) break
        let cut = 0
        if (start > 0) {
          const newline = buffer.subarray(0, read).indexOf(0x0a)
          // 一块里连一个换行都没有：单行比块还长，把这一块再放大。
          if (newline < 0) {
            bytes *= 2
            continue
          }
          cut = newline + 1
        }
        const added: T[] = []
        for (const line of buffer.subarray(cut, read).toString('utf8').split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          let raw: unknown
          try {
            raw = JSON.parse(trimmed)
          } catch {
            // 崩溃留下的半行：前面已经读到的消息依然有效。
            continue
          }
          const parsed = parse(raw)
          if (parsed !== null) added.push(parsed)
        }
        if (added.length) messages = added.concat(messages)
        const previousEnd = end
        end = start + cut
        // 换行恰好落在块尾：这一块里没有多出完整的行，扩大一块再读，
        // 不然 end 不变，下一轮读回同一段。
        if (end === previousEnd) {
          bytes *= 2
          continue
        }
        if (wants(messages)) return { messages, atStart: end === 0 }
      }
      return { messages, atStart: true }
    } finally {
      closeSync(fd)
    }
  }

  /**
   * 异步逐行读转写文件，`visit` 返回 false 就停。
   *
   * 同步的 `readMessagesSync` 会把整份转写一次读进内存再逐行 parse：247 MB 的会话
   * 实测读盘 1.4 s + parse 0.55 s，期间 Electron 主进程整个卡住，界面上「点一下搜索
   * 命中」就像卡死。这里按块异步读、每行交给调用方决定留不留，主进程的事件循环始终
   * 能喘气，内存也只留调用方要的那几条。
   *
   * 返回 'missing'（没有转写文件）、'stopped'（visit 叫停）、'done'（读到文件尾）。
   */
  async streamMessages(
    id: string,
    visit: (raw: unknown) => boolean | void,
  ): Promise<'missing' | 'stopped' | 'done'> {
    if (!existsSync(this.messagesPath(id))) return 'missing'
    const lines = createInterface({
      input: createReadStream(this.messagesPath(id), {
        encoding: 'utf8',
        highWaterMark: 1024 * 1024,
      }),
      crlfDelay: Infinity,
    })
    let stopped = false
    try {
      for await (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let raw: unknown
        try {
          raw = JSON.parse(trimmed)
        } catch {
          // 崩溃留下的半行：前面已经读到的消息依然有效。
          continue
        }
        if (visit(raw) === false) {
          stopped = true
          break
        }
      }
    } finally {
      lines.close()
    }
    return stopped ? 'stopped' : 'done'
  }

  /**
   * Synchronous shard read. The metadata shard and the append-only transcript
   * are merged here; older shards that still embed `messages` are returned
   * as-is until the next save migrates them.
   */
  readSessionSync(id: string): unknown {
    const shard = JSON.parse(readFileSync(this.sessionPath(id), 'utf8')) as Record<string, unknown>
    const messages = this.readMessagesSync(id)
    return messages ? { ...shard, messages } : shard
  }

  async readJson<T>(path: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as T
    } catch {
      return null
    }
  }

  async writeJson(path: string, value: unknown): Promise<void> {
    const body = JSON.stringify(value)
    // A save touches several files; most of them did not change since the last
    // one. Comparing the serialized bytes turns those into a string compare
    // instead of a temp file plus rename (which dominates on Windows).
    if (this.lastBodies.get(path) === body) return
    await mkdir(dirname(path), { recursive: true })
    // Compact JSON: indentation can double the bytes on disk without helping
    // any reader (the UI parses it; humans rarely open these files).
    // 唯一临时名 + rename 退避重试：Windows 上外部进程短暂占用不再让保存硬失败。
    await writeFileAtomic(path, body, { mode: FILE_MODE })
    this.lastBodies.set(path, body)
  }

  readCore(): Promise<Record<string, unknown> | null> {
    return this.readJson<Record<string, unknown>>(this.corePath)
  }

  writeCore(record: Record<string, unknown>): Promise<void> {
    return this.writeJson(this.corePath, record)
  }

  readIndex(): Promise<SessionIndexFile | null> {
    return this.readJson<SessionIndexFile>(this.indexPath)
  }

  writeIndex(file: SessionIndexFile): Promise<void> {
    return this.writeJson(this.indexPath, file)
  }

  readSearchIndex(): Promise<SearchIndexFile | null> {
    return this.readJson<SearchIndexFile>(this.searchIndexPath)
  }

  writeSearchIndex(file: SearchIndexFile): Promise<void> {
    return this.writeJson(this.searchIndexPath, file)
  }

  readLegacy(): Promise<unknown> {
    return this.readJson<unknown>(this.legacyPath)
  }

  /** Keep the old single file around as `.bak` so a bad migration stays recoverable. */
  async archiveLegacy(): Promise<void> {
    try {
      await rename(this.legacyPath, `${this.legacyPath}.bak`)
    } catch {
      // Nothing to archive (first run) or the file is locked; both are fine.
    }
  }

  /**
   * Write the small metadata shard. The transcript is deliberately excluded:
   * it lives in the append-only JSONL file and is never rewritten wholesale
   * unless an edit or truncation changes history.
   *
   * A save touches every session loaded in memory, but in practice only one
   * changed. The serialized bytes of the previous write are kept so unchanged
   * shards cost a string compare instead of a temp file plus rename.
   */
  writeSessionShard(session: Session): Promise<void> {
    const meta: Record<string, unknown> = { ...session }
    delete meta.messages
    return this.writeJson(this.sessionPath(session.id), meta)
  }

  /** Replace the whole transcript atomically (edit, truncation, migration). */
  async writeSessionMessages(id: string, messages: Session['messages']): Promise<void> {
    const path = this.messagesPath(id)
    await mkdir(dirname(path), { recursive: true })
    const body = messages.length > 0 ? `${messages.map((item) => JSON.stringify(item)).join('\n')}\n` : ''
    await writeFileAtomic(path, body, { mode: FILE_MODE })
  }

  /** Append new messages without touching the existing transcript. */
  async appendSessionMessages(id: string, messages: Session['messages']): Promise<void> {
    if (messages.length === 0) return
    const path = this.messagesPath(id)
    await mkdir(dirname(path), { recursive: true })
    const body = `${messages.map((item) => JSON.stringify(item)).join('\n')}\n`
    await appendFile(path, body, { encoding: 'utf8', mode: FILE_MODE })
  }

  async deleteSessionShard(id: string): Promise<void> {
    // Deleting a file invalidates the write cache: a later save may produce the
    // same bytes and must recreate the file instead of being skipped.
    this.lastBodies.delete(this.sessionPath(id))
    await Promise.all([
      unlink(this.sessionPath(id)).catch(() => undefined),
      unlink(this.messagesPath(id)).catch(() => undefined),
    ])
  }

  /** Shard files on disk, so a crash between shard and index writes cannot lose a session. */
  async listShardNames(): Promise<string[]> {
    try {
      const names = await readdir(this.sessionsDir)
      return names.filter((name) => name.endsWith(SHARD_EXT) && name !== SESSION_INDEX_FILE)
    } catch {
      return []
    }
  }

  /** Bodies of shards the index does not know about yet (crash-orphaned sessions). */
  async readOrphanShards(known: Set<string>): Promise<unknown[]> {
    const names = await this.listShardNames()
    const knownNames = new Set([...known].map((id) => shardFileName(id)))
    const out: unknown[] = []
    for (const name of names) {
      if (knownNames.has(name)) continue
      const parsed = await this.readJson<Record<string, unknown>>(join(this.sessionsDir, name))
      if (!parsed) continue
      const id =
        typeof parsed['id'] === 'string' ? parsed['id'] : name.slice(0, -SHARD_EXT.length)
      const messages = this.readMessagesSync(id)
      out.push(messages ? { ...parsed, messages } : parsed)
    }
    return out
  }
}
