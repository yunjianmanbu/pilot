import { app, safeStorage } from 'electron'
import { realpath, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { normalizeModelTag } from '../shared/model-label'
import { nextCronRun, replaceCronTime, requireCron } from '../shared/cron'
import type { BillingAccount } from './billing'
import { resolveLocale, AppLocale } from '../shared/i18n'
import type { ApprovalMode, EvolutionCycle, EvolutionPolicy, EvolutionPolicyVersion, EvolutionState, JudgeProvider, JudgeProviderInput, MemoryCategory, MemoryEntry, ModelResource, ModelResourceInput, ModelSettingsView, MessageSearchFilter, MessageSearchHit, ProfileEvidence, ProfileExplanation, ProfileReview, ProfileStrategy, ProfileVersion, QualityCandidate, QualityState, QuickCommand, QuickCommandInput, ReviewReport, ReviewScope, RunFeedback, RunRecord, ScheduleKind, ScheduledTask, ScheduledTaskGroup, ScheduledTaskInput, Session, SessionKind, SessionSummary, SettingsUpdate, SettingsView, StoredMessage, TodoGroup, TodoItem, TodoPriority, WorkspaceDetail, WorkspaceSummary } from '../shared/types'
import { normalizeTodoPriority } from '../shared/todos'
import { evolutionPolicyKey } from '../shared/evolution'
import { sanitizeCandidate, sanitizeQualityState } from '../shared/quality'
import {
  MAX_REFLECTION_REPORTS,
  type ReflectionFindingStatus,
  type ReflectionReport,
} from '../shared/reflect'
import { MAX_SELF_HEAL_RECORDS, type SelfHealRecord } from '../shared/self-heal'
import { pruneProfiles } from '../core/profile-archive'
import { BENCHMARK_SUITE_VERSION } from './agent/profile-benchmark-suite'
import { MEMORY_ENTRY_MAX_CHARS, MEMORY_STORE_LIMIT, inferMemoryCategory } from '../shared/memory'
import { shellInterpreterStatus } from './shell'
import { localizeMain, localizeSessionTitle } from './localize'
import { applySettingsUpdate } from './settings-update'
import { searchSessionMessages } from './search'
import { SHARD_VERSION, SessionStorage, emptySearchIndex, indexEntryFor, searchRecordsFor, searchRecordsForMessages, sessionFromSearchRecords, SearchIndexFile, SessionIndexEntry } from './session-store'

import {
  JudgeTarget,
  PersistedModelResource,
  PersistedSettings,
  PersistedRemoteHost,
  PersistedWorkspace,
  PersistedState,
  STATE_VERSION,
  MAX_QUICK_COMMANDS,
  MAX_QUICK_COMMAND_CHARS,
  MAX_PHONE_ROOTS,
  MAX_REMOTE_HOSTS,
  MAX_WORKSPACES,
  SECRET_PATTERN,
  WEAKEN_PATTERN,
  now,
  defaults,
  normalizeText,
  normalizeOptionalText,
  isWithin,
  clampNumber,
  SECRET_LIKE_COMMAND,
  sanitizeCommandList,
  sanitizeEvolutionPolicy,
  sanitizeEvolutionCycle,
  sanitizeReviewScope,
  sanitizeReviewReport,
  sanitizeSession,
  cleanTimeOfDay,
  cleanStartDate,
  nextDailyRun,
  parseLocalDateTime,
  MAX_JUDGE_PROVIDERS,
  MAX_MODEL_RESOURCES,
  MAX_EVALUATION_MODELS,
  validateJudgeProviders,
  validateModelResources,
  resourceId,
  normalizeProviderBaseUrl,
  normalizeRemoteHosts,
  sanitize,
  validApprovalMode,
  BODY_KEYS,
  CONTEXT_SUMMARY_MAX_CHARS,
  SEARCH_INDEX_MIN_INTERVAL_MS,
  MAX_SCHEDULED_RUNS,
  SessionBodyRef,
  sanitizeScheduledTask,
  sanitizeBenchmarkAdaptState,
} from './store-schema'
import type { BenchmarkAdaptState } from './store-schema'

// 导出/导入包的接线。类型走 `import type`，避免把 jszip 拖进 store 的运行时依赖。
import { emptyWorkspaceSecrets } from '../shared/workspace-pack'
import type { WorkspacePackScope, WorkspaceSecrets } from '../shared/workspace-pack'
import type { WorkspacePackSnapshot } from './workspace-pack'
import {
  planSessionImport,
  portableSettingsPatch,
  secretsForResource,
  stripPersistedSecrets,
} from './workspace-pack-merge'
import type {
  WorkspacePackImportInput,
  WorkspacePackImportOutcome,
} from './workspace-pack-merge'

/** 与 `createSession` 里的裁剪阈值保持一致：一个工作区只留 200 个会话。 */
const MAX_IMPORTED_WORKSPACE_SESSIONS = 200

// 公开 API 仍在 store.ts 导出：调用方不需要知道内部怎么分层。
// 类型必须用 `export type`：打包器（rolldown）会按运行时导出解析，漏了就直接报
// MISSING_EXPORT，而 tsc 因为类型擦除发现不了。
export type { JudgeTarget } from './store-schema'
export {
  MAX_QUICK_COMMANDS,
  MAX_QUICK_COMMAND_CHARS,
  MAX_PHONE_ROOTS,
  MAX_TEST_TARGETS,
  normalizeTestTarget,
  normalizeApprovalMode,
  sanitizeReviewScope,
  sanitizeReviewReport,
  MAX_MODEL_RESOURCES,
  MAX_EVALUATION_MODELS,
} from './store-schema'

export class Store {
  /**
   * Data directory holding this store's files. Defaults to the Electron
   * userData directory; guest (client-user) scopes pass their own root so a
   * remote user never sees the host's sessions, memory or settings.
   */
  private readonly root: string | null
  /**
   * 会话从库里消失时的旁路通知。
   *
   * 有几样东西是**会话资源**：检查点、定时任务、待办，都由 store 自己清；浏览器
   * 账号绑定存在另一份文件里（全局账号库），所以由装配方挂一个回调把它一起
   * 摘掉。删除会话、移除工作区、单工作区超过上限时的敦古裁剪都会走这里：
   * 漏了哪条路，账号页就会显示指向不存在会话的幽灵绑定。
   */
  private sessionsDropped: ((ids: string[]) => void) | null = null

  /** 由宿主在装配时挂上（账号库不在 core 里，store 不知道它的存在）。 */
  onSessionsDropped(handler: (ids: string[]) => void): void {
    this.sessionsDropped = handler
  }

  private notifySessionsDropped(ids: Iterable<string>): void {
    const list = Array.from(ids)
    if (list.length === 0 || !this.sessionsDropped) return
    try {
      this.sessionsDropped(list)
    } catch {
      // 旁路清理失败不能把删会话本身搞成失败。
    }
  }

  private state: PersistedState = defaults()
  private loaded = false
  private saving: Promise<void> = Promise.resolve()
  private dirty = false
  private storageRef: SessionStorage | null = null
  /** Which sessions already have their transcript in memory (and may be dirty). */
  private readonly bodies = new WeakMap<Session, SessionBodyRef>()
  /** Session ids known to have a shard on disk. */
  private readonly shards = new Set<string>()
  private searchIndex: SearchIndexFile = emptySearchIndex()
  private searchIndexDirty = false
  private searchIndexWrittenAt = 0
  private readonly running = new Set<string>()
  private readonly runInfo = new Map<
    string,
    { runId: string; instruction: string; startedAt: string }
  >()

  constructor(root?: string) {
    const value = (root ?? '').trim()
    this.root = value ? value : null
  }

  async load(): Promise<void> {
    if (this.loaded) return
    await this.readFromDisk()
    this.loaded = true
    this.sealPlaintextKeys()
    for (const workspace of this.state.workspaces) {
      for (const profile of workspace.profiles) {
        if (profile.status === 'active') {
          const activeCount = workspace.profiles.filter((item) => item.status === 'active').length
          if (activeCount > 1 && profile !== workspace.profiles.find((item) => item.status === 'active')) {
            profile.status = 'retired'
          }
        }
      }
    }
    // The global profile is a single active version too; repair a hand-edited
    // or crashed store that somehow contains more than one.
    const activeGlobalCount = this.state.globalProfiles.filter(
      (profile) => profile.status === 'active',
    ).length
    if (activeGlobalCount > 1) {
      const firstActive = this.state.globalProfiles.find((profile) => profile.status === 'active')
      for (const profile of this.state.globalProfiles) {
        if (profile.status === 'active' && profile !== firstActive) profile.status = 'retired'
      }
    }
    // Keep the live policy in sync with the active meta-evolution version.
    const activePolicyVersion = this.state.evolutionPolicyVersions.find(
      (version) => version.status === 'active',
    )
    if (activePolicyVersion) {
      this.state.evolutionPolicy = {
        ...activePolicyVersion.policy,
        ...(this.state.evolutionPolicy.updatedAt
          ? { updatedAt: this.state.evolutionPolicy.updatedAt }
          : {}),
      }
    }
    for (const version of this.state.evolutionPolicyVersions) {
      if (version.status === 'active' && version !== activePolicyVersion) version.status = 'retired'
    }
    if (
      !this.state.activeWorkspace ||
      !this.state.workspaces.some((workspace) => workspace.path === this.state.activeWorkspace)
    ) {
      this.state.activeWorkspace = this.state.workspaces[0]?.path ?? null
    }
    const activeSession = this.state.activeSession
      ? this.state.sessions.find((session) => session.id === this.state.activeSession)
      : null
    if (
      !activeSession ||
      (this.state.activeWorkspace && activeSession.workspacePath !== this.state.activeWorkspace)
    ) {
      this.state.activeSession =
        this.sessions(this.state.activeWorkspace ?? '')[0]?.id ?? null
    }
    await this.save()
  }

  private storage(): SessionStorage {
    if (!this.storageRef) this.storageRef = new SessionStorage(this.root ?? app.getPath('userData'))
    return this.storageRef
  }

  /** 数据目录（root 或 userData）：反思写证据全文、统计存储体积都要它。 */
  dataDir(): string {
    return this.root ?? app.getPath('userData')
  }

  /**
   * Re-seal a key that reached memory as plain text.
   *
   * `defaults()` seeds a fresh store from `PILOT_API_KEY` as base64 so a
   * headless deployment can boot without a settings page, and a machine without
   * an OS keychain persists the same shape. Sealing on load means no later
   * `save()` — whichever command triggered it — can write that plaintext: the
   * ciphertext is in memory before the first write of the process.
   *
   * Returns whether anything was re-sealed. The file itself is only rewritten
   * by the next ordinary save, so opening the app still does not touch the disk.
   */
  private sealPlaintextKeys(): boolean {
    if (!safeStorage.isEncryptionAvailable()) return false
    const settings = this.state.settings
    let changed = false
    if (settings.apiKeyCipher && settings.apiKeyPlain) {
      try {
        const key = Buffer.from(settings.apiKeyCipher, 'base64').toString('utf8')
        const holder = { keyCipher: null as string | null, keyPlain: false }
        this.setKeyOf(holder, key)
        settings.apiKeyCipher = holder.keyCipher
        settings.apiKeyPlain = holder.keyPlain
        changed = true
      } catch {
        // Unreadable mirror: leave it for the resource below, or for the user.
      }
    }
    let sealedResource = false
    for (const resource of settings.modelResources) {
      if (!resource.keyCipher || !resource.keyPlain) continue
      const key = this.keyOf(resource)
      if (!key) continue
      this.setKeyOf(resource, key)
      sealedResource = true
    }
    // The legacy mirror and the judge providers are derived from the resources.
    if (sealedResource) {
      this.syncLegacyModelFields()
      changed = true
    }
    return changed
  }

  /**
   * Startup reads the small core file plus the summary index; transcripts stay
   * on disk until something actually reads `session.messages`.
   */
  private async readFromDisk(): Promise<void> {
    const storage = this.storage()
    const [core, index, derived] = await Promise.all([
      storage.readCore(),
      storage.readIndex(),
      storage.readSearchIndex(),
    ])
    if (derived && derived.version === SHARD_VERSION) this.searchIndex = derived
    if (core) {
      const sessions: Session[] = []
      const known = new Set<string>()
      for (const raw of index && index.version === SHARD_VERSION ? index.sessions : []) {
        const entry = sanitizeSession(raw)
        if (!entry || known.has(entry.id)) continue
        this.backfillInstructionCount(entry)
        known.add(entry.id)
        sessions.push(this.lazySession(entry))
        this.shards.add(entry.id)
      }
      // A crash between the shard and the index write leaves shards the index
      // does not know about; recover them instead of silently losing sessions.
      for (const raw of await storage.readOrphanShards(known)) {
        const entry = sanitizeSession(raw)
        if (!entry || known.has(entry.id)) continue
        this.backfillInstructionCount(entry)
        known.add(entry.id)
        sessions.push(this.lazySession(entry))
        this.shards.add(entry.id)
      }
      this.applyRecord(core, sessions)
      return
    }
    const legacy = await storage.readLegacy()
    if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
      this.applyRecord(legacy as Record<string, unknown>)
      await this.migrateLegacy()
      return
    }
    this.state = defaults()
  }

  private applyRecord(record: Record<string, unknown>, sessions?: Session[]): void {
    const state = sanitize(record, sessions)
    const previousVersion = Number(record['version'])
    if ((Number.isFinite(previousVersion) ? previousVersion : 1) < STATE_VERSION) {
      // v2 switches Shell mode on by default. Flip the old default once;
      // users can still turn it off afterwards without being overridden.
      state.settings.shellMode = true
    }
    this.state = state
  }

  /** Wrap a summary entry so its transcript is read from the shard on demand. */
  private lazySession(entry: Session): Session {
    const ref: SessionBodyRef = { loaded: false }
    this.bodies.set(entry, ref)
    let body: Pick<Session, (typeof BODY_KEYS)[number]> | null = null
    const hydrate = (): Pick<Session, (typeof BODY_KEYS)[number]> => {
      if (body) return body
      body = { messages: [], queue: [], todos: [] }
      ref.loaded = true
      try {
        const parsed = sanitizeSession(this.storage().readSessionSync(entry.id))
        if (parsed) {
          body = {
            messages: parsed.messages,
            queue: parsed.queue,
            todos: parsed.todos,
            ...(parsed.memoryIds ? { memoryIds: parsed.memoryIds } : {}),
          }
          ref.messagesOnDisk = parsed.messages.length
          // Old shards kept the transcript inline; the next save migrates it.
          ref.legacyMessages = !this.storage().hasMessagesFile(entry.id)
        }
      } catch {
        // Missing or unreadable shard: keep the summary, start the body empty,
        // but leave the file alone on save so a transient read error is not
        // promoted into data loss.
        ref.broken = true
      }
      return body
    }
    for (const key of BODY_KEYS) {
      Object.defineProperty(entry, key, {
        enumerable: true,
        configurable: true,
        get: () => hydrate()[key],
        set: (value: Session[typeof key]) => {
          ;(hydrate() as unknown as Record<string, unknown>)[key] = value
        },
      })
    }
    return entry
  }

  /** Mark a session created in this process as having its body in memory. */
  private track(session: Session): Session {
    this.bodies.set(session, { loaded: true, messagesOnDisk: 0, legacyMessages: false })
    return session
  }

  /** One-shot migration from the legacy single file to the sharded layout. */
  private async migrateLegacy(): Promise<void> {
    for (const session of this.state.sessions) this.track(session)
    this.loaded = true
    await this.writeSnapshot()
    await this.storage().archiveLegacy()
  }

  /**
   * Counts for the sidebar. A session whose transcript was never read uses the
   * numbers recorded in the index, so listing sessions does not load shards.
   */
  private counts(session: Session): {
    messageCount: number
    instructionCount?: number
    queueCount: number
    todoCount: number
  } {
    const ref = this.bodies.get(session)
    if (!ref?.loaded || ref.broken) {
      return {
        messageCount: session.messageCount,
        // Unknown for summaries written before the field existed: omit it so
        // the phone can hide the value instead of rendering a false zero.
        ...(typeof session.instructionCount === 'number'
          ? { instructionCount: session.instructionCount }
          : {}),
        queueCount: session.queueCount,
        todoCount: session.todoCount,
      }
    }
    let instructionCount = 0
    for (const message of session.messages) {
      // Continuation markers are stored as user messages but are not things the
      // user typed; counting them would overstate the session's work.
      if (message.role === 'user' && !message.control) instructionCount += 1
    }
    return {
      messageCount: session.messages.length,
      instructionCount,
      queueCount: session.queue.length,
      todoCount: session.todos.filter((todo) => todo.status === 'pending').length,
    }
  }

  /**
   * Index files written before `instructionCount` existed have no value for it.
   * The derived search cache already holds every searchable user message (and
   * excludes continuation prompts), so backfill from it without reading any
   * transcript. Sessions missing from the cache stay unknown until loaded.
   */
  private backfillInstructionCount(entry: Session): void {
    if (typeof entry.instructionCount === 'number') return
    const cached = this.searchIndex.sessions[entry.id]
    if (!cached || !Array.isArray(cached.messages)) return
    entry.instructionCount = cached.messages.filter((message) => message.role === 'user').length
  }

  private indexEntry(session: Session): SessionIndexEntry {
    return indexEntryFor(session, this.counts(session))
  }

  /**
   * Persist transcript changes incrementally: appends touch only the new
   * messages, while edits, truncation and version-1 migration rewrite the
   * whole JSONL file once.
   */
  private async persistSessionMessages(
    storage: SessionStorage,
    session: Session,
    ref: SessionBodyRef,
  ): Promise<{ kind: 'append' | 'rewrite'; from: number } | null> {
    const count = session.messages.length
    const onDisk = ref.messagesOnDisk ?? 0
    if (ref.legacyMessages || ref.rewriteMessages || count < onDisk) {
      await storage.writeSessionMessages(session.id, session.messages)
      ref.messagesOnDisk = count
      ref.legacyMessages = false
      ref.rewriteMessages = false
      return { kind: 'rewrite', from: 0 }
    }
    if (count > onDisk) {
      await storage.appendSessionMessages(session.id, session.messages.slice(onDisk))
      ref.messagesOnDisk = count
      return { kind: 'append', from: onDisk }
    }
    return null
  }

  /** Flag an in-place history change so the next save rewrites the transcript. */
  private markMessagesRewrite(session: Session): void {
    const ref = this.bodies.get(session)
    if (ref) ref.rewriteMessages = true
  }

  /**
   * Persists the core file and the summary index on every save, but only the
   * shards whose transcript is in memory: an edit now costs one small write
   * instead of rewriting every session in the store.
   */
  private async writeSnapshot(): Promise<void> {
    const storage = this.storage()
    const live = new Set(this.state.sessions.map((session) => session.id))
    for (const session of this.state.sessions) {
      const ref = this.bodies.get(session)
      if (!ref?.loaded || ref.broken) continue
      const change = await this.persistSessionMessages(storage, session, ref)
      await storage.writeSessionShard(session)
      this.shards.add(session.id)
      if (change?.kind === 'append') {
        const existing = this.searchIndex.sessions[session.id]
        if (existing) {
          existing.messages.push(
            ...searchRecordsForMessages(session.messages.slice(change.from)),
          )
          existing.updatedAt = session.updatedAt
        } else {
          this.searchIndex.sessions[session.id] = {
            updatedAt: session.updatedAt,
            messages: searchRecordsFor(session),
          }
        }
        this.searchIndexDirty = true
      } else if (change?.kind === 'rewrite') {
        this.searchIndex.sessions[session.id] = {
          updatedAt: session.updatedAt,
          messages: searchRecordsFor(session),
        }
        this.searchIndexDirty = true
      }
    }
    for (const id of [...this.shards]) {
      if (live.has(id)) continue
      this.shards.delete(id)
      await storage.deleteSessionShard(id)
      delete this.searchIndex.sessions[id]
      this.searchIndexDirty = true
    }
    await storage.writeIndex({
      version: SHARD_VERSION,
      updatedAt: now(),
      sessions: this.state.sessions.map((session) => this.indexEntry(session)),
    })
    await storage.writeCore({
      version: STATE_VERSION,
      settings: this.state.settings,
      workspaces: this.state.workspaces,
      globalProfiles: this.state.globalProfiles,
      evolutionPolicy: this.state.evolutionPolicy,
      evolutionPolicyVersions: this.state.evolutionPolicyVersions,
      evolutionCycles: this.state.evolutionCycles,
      quality: this.state.quality,
      // 反思报告是「最近若干份快照」，不写进 core 就等于重启即丢；
      // reflectLastScheduledAt 同理，丢了会让定时触发每次启动都重跑一次。
      reflectionReports: this.state.reflectionReports,
      // 自愈记录同理：它是进化素材，重启后还要能在面板里复盘。
      selfHealRecords: this.state.selfHealRecords,
      // 题库自升级 spec 不写进 core 就等于重启即丢：下一次比较又会拿回旧题。
      benchmarkAdapt: this.state.benchmarkAdapt,
      reflectLastScheduledAt: this.state.reflectLastScheduledAt,
      scheduled: this.state.scheduled,
      quickCommands: this.state.quickCommands,
      activeWorkspace: this.state.activeWorkspace,
      activeSession: this.state.activeSession,
    })
    await this.writeSearchIndex()
  }

  /** The search cache is one big file, so defer its rewrite outside a burst of saves. */
  private async writeSearchIndex(force = false): Promise<void> {
    if (!this.searchIndexDirty) return
    if (!force && Date.now() - this.searchIndexWrittenAt < SEARCH_INDEX_MIN_INTERVAL_MS) return
    this.searchIndexDirty = false
    this.searchIndexWrittenAt = Date.now()
    this.searchIndex.builtAt = now()
    await this.storage().writeSearchIndex(this.searchIndex)
  }

  /** Flush everything pending; call before the app quits. */
  async flush(): Promise<void> {
    await this.saving
    await this.writeSearchIndex(true)
  }

  async save(): Promise<void> {
    if (!this.loaded) return
    this.dirty = true
    this.saving = this.saving
      .catch(() => undefined)
      .then(async () => {
        // Saves issued while a write is in flight collapse into that write (or
        // the next one), so a burst of edits becomes at most two disk writes.
        if (!this.dirty) return
        this.dirty = false
        try {
          await this.writeSnapshot()
        } catch (error) {
          this.dirty = true
          throw error
        }
      })
    await this.saving
  }

  private workspaceRecord(path: string): PersistedWorkspace | undefined {
    return this.state.workspaces.find((workspace) => workspace.path === path)
  }

  private keyOf(holder: { keyCipher: string | null; keyPlain: boolean }): string | null {
    if (!holder.keyCipher) return null
    try {
      const buffer = Buffer.from(holder.keyCipher, 'base64')
      return holder.keyPlain ? buffer.toString('utf8') : safeStorage.decryptString(buffer)
    } catch {
      return null
    }
  }

  private setKeyOf(holder: { keyCipher: string | null; keyPlain: boolean }, key: string | null): void {
    if (!key) {
      holder.keyCipher = null
      holder.keyPlain = false
      return
    }
    if (safeStorage.isEncryptionAvailable()) {
      holder.keyCipher = safeStorage.encryptString(key).toString('base64')
      holder.keyPlain = false
    } else {
      holder.keyCipher = Buffer.from(key, 'utf8').toString('base64')
      holder.keyPlain = true
    }
  }

  /**
   * The selected session resource. A task may pin its own model; otherwise the
   * global session model applies.
   */
  private sessionResource(sessionId?: string): PersistedModelResource | null {
    const settings = this.state.settings
    // 任务级模型最具体：同一个工作区里不同任务可以跑在不同端点上。
    if (sessionId) {
      const session = this.state.sessions.find((entry) => entry.id === sessionId)
      const pinned = session?.sessionModelId ? this.resourceById(session.sessionModelId) : null
      if (pinned) return pinned
    }
    return (
      settings.modelResources.find((resource) => resource.id === settings.sessionModelId) ??
      settings.modelResources[0] ??
      null
    )
  }

  /**
   * 给单个任务指定会话模型（空串清除，回到全局设置）。
   * 只影响下一次请求；任务运行中切换也不会改掉当前这一轮。
   */
  async setSessionModel(sessionId: string, modelId: string): Promise<SessionSummary> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const next = typeof modelId === 'string' ? modelId.trim() : ''
    if (next && !this.resourceById(next)) throw new Error('指定的模型不存在')
    session.sessionModelId = next
    session.updatedAt = now()
    await this.save()
    return this.summary(session)
  }

  private resourceById(id: string): PersistedModelResource | null {
    return this.state.settings.modelResources.find((resource) => resource.id === id) ?? null
  }

  getApiKey(): string | null {
    const resource = this.sessionResource()
    if (resource) return this.keyOf(resource)
    const { apiKeyCipher, apiKeyPlain } = this.state.settings
    if (!apiKeyCipher) return null
    try {
      const buffer = Buffer.from(apiKeyCipher, 'base64')
      if (apiKeyPlain) return buffer.toString('utf8')
      return safeStorage.decryptString(buffer)
    } catch {
      return null
    }
  }

  /** Update the session resource's key; the legacy mirror follows on save. */
  setApiKey(key: string | null): void {
    const resource = this.sessionResource()
    if (resource) {
      this.setKeyOf(resource, key)
      this.syncLegacyModelFields()
      return
    }
    if (!key) {
      this.state.settings.apiKeyCipher = null
      this.state.settings.apiKeyPlain = false
      return
    }
    const holder = { keyCipher: null as string | null, keyPlain: false }
    this.setKeyOf(holder, key)
    this.state.settings.apiKeyCipher = holder.keyCipher
    this.state.settings.apiKeyPlain = holder.keyPlain
  }

  /**
   * 从另一份 store 只继承「模型通道」：端点、模型名、凭据与角色选择。
   *
   * 客户机用户的 store 是全新的，若不继承就根本没有可用端点与密钥，一轮都跑不起来。
   * 继承的只是「怎么连模型」，不含会话、记忆、审批策略、可信命令——那些是各自的数据。
   * 客户机也拿不到 `models.update`（本机专属），所以继承了也改不了。
   */
  async inheritModelChannelFrom(source: Store): Promise<void> {
    const from = source.state.settings
    const to = this.state.settings
    to.modelResources = from.modelResources.map((resource) => ({ ...resource }))
    to.sessionModelId = from.sessionModelId
    to.evaluationModelIds = [...from.evaluationModelIds]
    to.reviewModelId = from.reviewModelId
    to.reflectModelId = from.reflectModelId
    to.reviewModel = from.reviewModel
    this.normalizeModelSelection()
    this.syncLegacyModelFields()
    await this.save()
  }

  /** Mirror the selected session/evaluation resources into legacy fields. */
  private syncLegacyModelFields(): void {
    const settings = this.state.settings
    const session = this.sessionResource()
    if (session) {
      settings.baseUrl = session.baseUrl
      settings.model = session.model
      // The classifier shares the session endpoint, so it must follow its model.
      settings.classifierModel = session.model
      settings.apiKeyCipher = session.keyCipher
      settings.apiKeyPlain = session.keyPlain
    }
    const evaluation = settings.evaluationModelIds
      .map((id) => this.resourceById(id))
      .filter((resource): resource is PersistedModelResource => Boolean(resource))
    settings.judgeProviders = evaluation.map((resource) => ({
      id: resource.id,
      label: resource.label,
      baseUrl: resource.baseUrl,
      model: resource.model,
      enabled: resource.enabled,
      keyCipher: resource.keyCipher,
      keyPlain: resource.keyPlain,
    }))
    // Keep the legacy mirror honest: clearing the selection must not let an
    // older build (or the next migration pass) resurrect the previous model.
    settings.reviewModel = settings.reviewModelId
      ? (this.resourceById(settings.reviewModelId)?.model ?? '')
      : ''
  }

  /** Public resource list with key hints only. */
  modelResources(): ModelResource[] {
    return this.state.settings.modelResources.map((resource) => {
      const key = this.keyOf(resource)
      return {
        id: resource.id,
        label: resource.label,
        baseUrl: resource.baseUrl,
        model: resource.model,
        tag: resource.tag,
        enabled: resource.enabled,
        hasKey: Boolean(key),
        keyHint: key ? `••••${key.slice(-4)}` : '',
      }
    })
  }

  /** Session, evaluation and review selections for renderer and phone. */
  modelSettingsView(): ModelSettingsView {
    return {
      resources: this.modelResources(),
      sessionModelId: this.state.settings.sessionModelId,
      evaluationModelIds: [...this.state.settings.evaluationModelIds],
      reviewModelId: this.state.settings.reviewModelId,
    }
  }

  private targetOf(resource: PersistedModelResource): JudgeTarget | null {
    const apiKey = this.keyOf(resource)
    if (!apiKey) return null
    return {
      id: resource.id,
      label: resource.label,
      baseUrl: resource.baseUrl,
      model: resource.model,
      apiKey,
    }
  }

  /** Resource used by ordinary sessions; null when it has no usable key. */
  sessionModelTarget(sessionId?: string): JudgeTarget | null {
    const resource = this.sessionResource(sessionId)
    return resource ? this.targetOf(resource) : null
  }

  /** Review-session resource; falls back to the session resource. */
  reviewModelTarget(): JudgeTarget | null {
    const review = this.state.settings.reviewModelId
      ? this.resourceById(this.state.settings.reviewModelId)
      : null
    return review ? this.targetOf(review) : this.sessionModelTarget()
  }

  /** Reflection resource; falls back to the session resource when unset. */
  reflectModelTarget(): JudgeTarget | null {
    const id = this.state.settings.reflectModelId
    const chosen = id ? this.resourceById(id) : null
    return chosen ? this.targetOf(chosen) : this.sessionModelTarget()
  }

  /** Evaluation resources with keys replaced by hints, safe for the renderer. */
  judgeProviders(): JudgeProvider[] {
    const resources = this.modelResources()
    return this.state.settings.evaluationModelIds
      .map((id) => resources.find((resource) => resource.id === id))
      .filter((resource): resource is ModelResource => Boolean(resource))
  }

  /** One model resource with its decrypted key, for testing or reviewing. */
  judgeTarget(id: string): JudgeTarget | null {
    const resource = this.resourceById(id)
    return resource ? this.targetOf(resource) : null
  }

  /**
   * Every configured model endpoint whose provider balance can be queried:
   * the execution model first, then saved reviewers (disabled ones included,
   * marked so the caller can grey them out).
   */
  billingAccounts(): BillingAccount[] {
    const settings = this.state.settings
    // Session resource first so the compact balance card stays on the model
    // that ordinary runs actually use.
    const ordered = [
      ...settings.modelResources.filter((resource) => resource.id === settings.sessionModelId),
      ...settings.modelResources.filter((resource) => resource.id !== settings.sessionModelId),
    ]
    return ordered.map((resource) => ({
      id: resource.id,
      label: resource.label || resource.model,
      role: resource.id === settings.sessionModelId ? ('primary' as const) : ('judge' as const),
      baseUrl: resource.baseUrl,
      model: resource.model,
      enabled: resource.enabled,
      apiKey: this.keyOf(resource) ?? '',
    }))
  }

  /** Enabled evaluation resources that can actually authenticate, in order. */
  judgeTargets(): JudgeTarget[] {
    return this.evaluationTargets()
  }

  evaluationTargets(): JudgeTarget[] {
    return this.state.settings.evaluationModelIds
      .map((id) => this.resourceById(id))
      .filter((resource): resource is PersistedModelResource =>
        Boolean(resource && resource.enabled),
      )
      .map((resource) => this.targetOf(resource))
      .filter((target): target is JudgeTarget => Boolean(target))
  }

  /**
   * Replace the resource list. Existing ids keep their stored key unless the
   * payload explicitly clears it; new ids start without one.
   */
  private applyModelResources(input: ModelResourceInput[]): void {
    const seen = new Set<string>()
    const next: PersistedModelResource[] = []
    for (const entry of input) {
      if (next.length >= MAX_MODEL_RESOURCES) break
      if (!entry || typeof entry !== 'object') continue
      const baseUrl = normalizeProviderBaseUrl(entry.baseUrl)
      const model = normalizeOptionalText(entry.model, 200)
      if (!baseUrl || !model) continue
      const existing = entry.id ? this.resourceById(entry.id) : undefined
      const resource: PersistedModelResource = existing
        ? { ...existing, baseUrl, model, enabled: entry.enabled !== false }
        : {
            id: resourceId(entry.id, seen),
            label: model,
            baseUrl,
            model,
            tag: normalizeModelTag(entry.tag),
            enabled: entry.enabled !== false,
            keyCipher: null,
            keyPlain: false,
          }
      // An empty name falls back to the model instead of resurrecting an old label.
      resource.label = normalizeOptionalText(entry.label, 40) || model
      // Tag is display-only and capped at four characters; over-long input is
      // truncated rather than rejected so a paste never loses the whole save.
      resource.tag = normalizeModelTag(entry.tag)
      // An empty string keeps the stored key; null clears it.
      if (entry.apiKey === null) this.setKeyOf(resource, null)
      else if (typeof entry.apiKey === 'string' && entry.apiKey.trim()) {
        this.setKeyOf(resource, entry.apiKey.trim())
      }
      if (seen.has(resource.id)) continue
      seen.add(resource.id)
      next.push(resource)
    }
    if (next.length === 0) throw new Error('至少保留一个模型资源。')
    this.state.settings.modelResources = next
    this.normalizeModelSelection()
  }

  /** Point session/evaluation/review roles at existing, enabled resources. */
  private normalizeModelSelection(): void {
    const settings = this.state.settings
    if (!this.resourceById(settings.sessionModelId) || !this.resourceById(settings.sessionModelId)!.enabled) {
      settings.sessionModelId =
        settings.modelResources.find((resource) => resource.enabled)?.id ??
        settings.modelResources[0]!.id
    }
    const evaluation: string[] = []
    for (const id of settings.evaluationModelIds) {
      if (evaluation.includes(id)) continue
      if (!this.resourceById(id)) continue
      evaluation.push(id)
      if (evaluation.length >= MAX_EVALUATION_MODELS) break
    }
    settings.evaluationModelIds = evaluation
    const review = settings.reviewModelId
      ? this.resourceById(settings.reviewModelId)
      : null
    if (settings.reviewModelId && (!review || !review.enabled)) {
      settings.reviewModelId = ''
    }
    this.syncLegacyModelFields()
  }

  /** Apply explicit role selections after validating every referenced id. */
  private applyModelSelection(input: SettingsUpdate): void {
    const settings = this.state.settings
    if (input.sessionModelId !== undefined) {
      const id = typeof input.sessionModelId === 'string' ? input.sessionModelId.trim() : ''
      const resource = this.resourceById(id)
      if (!resource) throw new Error('会话模型必须选择一个已配置的模型资源。')
      if (!resource.enabled) throw new Error('会话模型不能使用已停用的模型资源。')
      settings.sessionModelId = resource.id
    }
    if (input.evaluationModelIds !== undefined) {
      if (!Array.isArray(input.evaluationModelIds)) throw new Error('评估模型格式不正确。')
      const selected: string[] = []
      for (const raw of input.evaluationModelIds) {
        const id = typeof raw === 'string' ? raw.trim() : ''
        if (!id || selected.includes(id)) continue
        const resource = this.resourceById(id)
        if (!resource) throw new Error('评估模型必须来自已配置的模型资源。')
        selected.push(id)
        if (selected.length >= MAX_EVALUATION_MODELS) break
      }
      settings.evaluationModelIds = selected
    }
    if (input.reviewModelId !== undefined) {
      const id = typeof input.reviewModelId === 'string' ? input.reviewModelId.trim() : ''
      if (id) {
        const resource = this.resourceById(id)
        if (!resource) throw new Error('复盘模型必须选择一个已配置的模型资源。')
        if (!resource.enabled) throw new Error('复盘模型不能使用已停用的模型资源。')
      }
      settings.reviewModelId = id
    }
  }

  /** Legacy reviewer payload: upsert resources and select them as evaluators. */
  private applyJudgeProviders(input: JudgeProviderInput[]): void {
    if (!Array.isArray(input)) return
    const selected: string[] = []
    for (const entry of input) {
      if (selected.length >= MAX_JUDGE_PROVIDERS) break
      if (!entry || typeof entry !== 'object') continue
      const baseUrl = normalizeProviderBaseUrl(entry.baseUrl)
      const model = normalizeOptionalText(entry.model, 200)
      if (!baseUrl || !model) continue
      const existing = entry.id ? this.resourceById(entry.id) : undefined
      const resource: PersistedModelResource = existing
        ? { ...existing, baseUrl, model, enabled: entry.enabled !== false }
        : {
            id: resourceId(entry.id, new Set(this.state.settings.modelResources.map((item) => item.id))),
            label: model,
            baseUrl,
            model,
            tag: '',
            enabled: entry.enabled !== false,
            keyCipher: null,
            keyPlain: false,
          }
      // An empty name falls back to the model instead of resurrecting an old label.
      resource.label = normalizeOptionalText(entry.label, 40) || model
      if (entry.apiKey === null) this.setKeyOf(resource, null)
      else if (typeof entry.apiKey === 'string' && entry.apiKey.trim()) {
        this.setKeyOf(resource, entry.apiKey.trim())
      }
      if (existing) {
        const index = this.state.settings.modelResources.findIndex((item) => item.id === existing.id)
        if (index >= 0) this.state.settings.modelResources[index] = resource
      } else {
        this.state.settings.modelResources.push(resource)
      }
      if (!selected.includes(resource.id)) selected.push(resource.id)
    }
    // The old payload represented the full reviewer list.
    this.state.settings.evaluationModelIds = selected.slice(0, MAX_EVALUATION_MODELS)
    this.normalizeModelSelection()
  }

  /**
   * 测试环境验证码固定值。只用于用户自己的测试环境，随 run_tool 注入到
   * 通过 testTargets 白名单的调用，绝不写进工具代码或日志。
   */
  getTestCaptcha(): string | null {
    const { testCaptchaCipher, testCaptchaPlain } = this.state.settings
    if (!testCaptchaCipher) return null
    try {
      const buffer = Buffer.from(testCaptchaCipher, 'base64')
      if (testCaptchaPlain) return buffer.toString('utf8')
      return safeStorage.decryptString(buffer)
    } catch {
      return null
    }
  }

  setTestCaptcha(value: string | null): void {
    if (!value) {
      this.state.settings.testCaptchaCipher = null
      this.state.settings.testCaptchaPlain = false
      return
    }
    if (safeStorage.isEncryptionAvailable()) {
      this.state.settings.testCaptchaCipher = safeStorage.encryptString(value).toString('base64')
      this.state.settings.testCaptchaPlain = false
    } else {
      this.state.settings.testCaptchaCipher = Buffer.from(value, 'utf8').toString('base64')
      this.state.settings.testCaptchaPlain = true
    }
  }

  /** 反思邮件用的 SMTP 密码，与 API key 一样只以密文入盘。 */
  getSmtpPassword(): string | null {
    const { reflectSmtpPasswordCipher, reflectSmtpPasswordPlain } = this.state.settings
    if (!reflectSmtpPasswordCipher) return null
    try {
      const buffer = Buffer.from(reflectSmtpPasswordCipher, 'base64')
      if (reflectSmtpPasswordPlain) return buffer.toString('utf8')
      return safeStorage.decryptString(buffer)
    } catch {
      return null
    }
  }

  setSmtpPassword(value: string | null): void {
    if (!value) {
      this.state.settings.reflectSmtpPasswordCipher = null
      this.state.settings.reflectSmtpPasswordPlain = false
      return
    }
    if (safeStorage.isEncryptionAvailable()) {
      this.state.settings.reflectSmtpPasswordCipher = safeStorage
        .encryptString(value)
        .toString('base64')
      this.state.settings.reflectSmtpPasswordPlain = false
    } else {
      this.state.settings.reflectSmtpPasswordCipher = Buffer.from(value, 'utf8').toString('base64')
      this.state.settings.reflectSmtpPasswordPlain = true
    }
  }

  settingsView(): SettingsView {
    const key = this.getApiKey()
    return {
      baseUrl: this.state.settings.baseUrl,
      model: this.state.settings.model,
      maxSteps: this.state.settings.maxSteps,
      maxTokens: this.state.settings.maxTokens,
      maxContextTokens: this.state.settings.maxContextTokens,
      maxOutputTokens: this.state.settings.maxOutputTokens,
      temperature: this.state.settings.temperature,
      autoReflect: this.state.settings.autoReflect,
      autoEvolve: this.state.settings.autoEvolve,
      autoContinue: this.state.settings.autoContinue,
      autoContinueLimit: this.state.settings.autoContinueLimit,
      screenshotFeedback: this.state.settings.screenshotFeedback,
      requireExplicitBind: this.state.settings.requireExplicitBind,
      scheduledSkipMissed: this.state.settings.scheduledSkipMissed,
      testTargets: [...this.state.settings.testTargets],
      testCaptchaMode: this.state.settings.testCaptchaMode,
      hasTestCaptcha: Boolean(this.getTestCaptcha()),
      approvalTimeoutSec: this.state.settings.approvalTimeoutSec,
      shellMode: this.state.settings.shellMode,
      shellInterpreter: this.state.settings.shellInterpreter,
      shellInterpreterDetail: localizeMain(
        shellInterpreterStatus(this.state.settings.shellInterpreter).detail,
        this.uiLocale(),
      ),
      defaultApprovalMode: this.state.settings.defaultApprovalMode,
      permissionRules: {
        allow: [...this.state.settings.permissionRules.allow],
        ask: [...this.state.settings.permissionRules.ask],
        deny: [...this.state.settings.permissionRules.deny],
      },
      trustedCommands: [...this.state.settings.trustedCommands],
      classifierModel: this.state.settings.classifierModel,
      reviewModel: this.state.settings.reviewModel,
      sandboxMode: this.state.settings.sandboxMode,
      sandboxNetwork: this.state.settings.sandboxNetwork,
      sandboxAutoAllow: this.state.settings.sandboxAutoAllow,
      allowUnattendedBuild: this.state.settings.allowUnattendedBuild,
      fullAutonomy: this.state.settings.fullAutonomy,
      learningMode: this.state.settings.learningMode,
      learningHosts: [...this.state.settings.learningHosts],
      learningShellIsolation: this.state.settings.learningShellIsolation,
      serverMode: this.state.settings.serverMode,
      serverPort: this.state.settings.serverPort,
      selfSourceMode: this.state.settings.selfSourceMode,
      selfSourceGitUrl: this.state.settings.selfSourceGitUrl,
      selfSourceGitRef: this.state.settings.selfSourceGitRef,
      selfSourceGitPath: this.state.settings.selfSourceGitPath,
      selfSourceCustomPath: this.state.settings.selfSourceCustomPath,
      qualityGate: this.state.settings.qualityGate,
      qualityPublishTarget: this.state.settings.qualityPublishTarget,
      qualityTuneEvery: this.state.settings.qualityTuneEvery,
      checkpointRetention: this.state.settings.checkpointRetention,
      checkpointMaxBytes: this.state.settings.checkpointMaxBytes,
      checkpointShell: this.state.settings.checkpointShell,
      checkpointIgnore: [...this.state.settings.checkpointIgnore],
      checkpointScope: this.state.settings.checkpointScope,
      notifyDesktop: this.state.settings.notifyDesktop,
      openAtLogin: this.state.settings.openAtLogin,
      reflectEnabled: this.state.settings.reflectEnabled,
      reflectModelId: this.state.settings.reflectModelId,
      reflectTriggers: { ...this.state.settings.reflectTriggers },
      reflectScheduleMode: this.state.settings.reflectScheduleMode,
      reflectIntervalMinutes: this.state.settings.reflectIntervalMinutes,
      reflectDailyTime: this.state.settings.reflectDailyTime,
      reflectTopics: [...this.state.settings.reflectTopics],
      reflectLastRunAt: this.state.settings.reflectLastRunAt,
      reflectLastVersion: this.state.settings.reflectLastVersion,
      reflectEmailEnabled: this.state.settings.reflectEmailEnabled,
      notifyEmailEnabled: this.state.settings.notifyEmailEnabled,
      notifyEmailEvents: [...this.state.settings.notifyEmailEvents],
      reflectEmailTo: this.state.settings.reflectEmailTo,
      reflectSmtpHost: this.state.settings.reflectSmtpHost,
      reflectSmtpPort: this.state.settings.reflectSmtpPort,
      reflectSmtpSecurity: this.state.settings.reflectSmtpSecurity,
      hasSmtpPassword: Boolean(this.getSmtpPassword()),
      hooksEnabled: this.state.settings.hooksEnabled,
      mcpEnabled: this.state.settings.mcpEnabled,
      relayUrl: this.state.settings.relayUrl,
      globalInstructionsPath: join(this.root ?? app.getPath('userData'), 'PILOT.md'),
      theme: this.state.settings.theme,
      fontSize: this.state.settings.fontSize,
      locale: this.state.settings.locale,
      systemLocale: app.getLocale(),
      hasKey: Boolean(key),
      keyHint: key ? `••••${key.slice(-4)}` : '',
      modelResources: this.modelResources(),
      sessionModelId: this.state.settings.sessionModelId,
      evaluationModelIds: [...this.state.settings.evaluationModelIds],
      reviewModelId: this.state.settings.reviewModelId,
      judgeProviders: this.judgeProviders(),
    }
  }

  settings(): PersistedSettings {
    return { ...this.state.settings }
  }

  /** Effective UI language for main-process messages, resolved against the OS. */
  uiLocale(): AppLocale {
    return resolveLocale(this.state.settings.locale, app.getLocale())
  }

  async updateSettings(input: SettingsUpdate): Promise<SettingsView> {
    // Model resources and reviewer endpoints are validated before anything is
    // mutated: a bad entry must not leave half of the settings applied.
    if (input.judgeProviders !== undefined) validateJudgeProviders(input.judgeProviders)
    if (input.modelResources !== undefined) validateModelResources(input.modelResources)
    if (input.modelResources !== undefined) this.applyModelResources(input.modelResources)
    if (input.judgeProviders !== undefined) this.applyJudgeProviders(input.judgeProviders)
    if (input.baseUrl !== undefined || input.model !== undefined) {
      const session = this.sessionResource()
      if (session) {
        if (input.baseUrl !== undefined) {
          session.baseUrl = normalizeText(input.baseUrl, session.baseUrl, 500)
        }
        if (input.model !== undefined) {
          session.model = normalizeText(input.model, session.model, 200)
        }
      }
    }
    applySettingsUpdate(this.state.settings, input, {
      setTestCaptcha: (value) => this.setTestCaptcha(value),
      setApiKey: (value) => this.setApiKey(value),
      setSmtpPassword: (value) => this.setSmtpPassword(value),
    })
    if (
      input.sessionModelId !== undefined ||
      input.evaluationModelIds !== undefined ||
      input.reviewModelId !== undefined
    ) {
      this.applyModelSelection(input)
    }
    this.normalizeModelSelection()
    await this.save()
    return this.settingsView()
  }

  /**
   * Remember one exact command line for future approval prompts. Returns false
   * when the value is invalid or already present, so callers can skip a write.
   */
  async addTrustedCommand(command: string): Promise<boolean> {
    const [value] = sanitizeCommandList([command])
    if (!value) return false
    // Never persist something that looks like a credential. The user can still
    // allow that one call; it just will not be remembered in the settings file.
    if (SECRET_LIKE_COMMAND.test(value)) return false
    const list = this.state.settings.trustedCommands
    if (list.includes(value)) return false
    list.push(value)
    if (list.length > 100) list.splice(0, list.length - 100)
    await this.save()
    return true
  }

  activeWorkspace(): string | null {
    return this.state.activeWorkspace
  }

  activeSession(): string | null {
    return this.state.activeSession
  }

  setActiveWorkspace(path: string | null): void {
    this.state.activeWorkspace = path
  }

  setActiveSession(id: string | null): void {
    this.state.activeSession = id
  }

  workspaces(): WorkspaceSummary[] {
    return this.state.workspaces
      .map((workspace) => ({
        path: workspace.path,
        name: workspace.name,
        addedAt: workspace.addedAt,
        lastOpenedAt: workspace.lastOpenedAt,
        sessionCount: this.state.sessions.filter(
          (session) => session.workspacePath === workspace.path,
        ).length,
        hasMemory: workspace.memory.length > 0,
      }))
      .sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt))
  }

  /**
   * 手机端可以新建工作区的授权根目录。只保存目录本身，手机端每次请求
   * 都由电脑端重新 realpath 校验，不信任手机传来的路径。
   */
  phoneRoots(): string[] {
    return [...this.state.settings.phoneRoots]
  }

  async addPhoneRoot(pathInput: string): Promise<string[]> {
    const info = await stat(pathInput)
    if (!info.isDirectory()) throw new Error('选择的路径不是文件夹')
    const path = await realpath(resolve(pathInput))
    const roots = this.state.settings.phoneRoots
    if (roots.includes(path) || roots.some((root) => isWithin(root, path))) {
      // 已经覆盖（相同目录或更外层的授权），不重复添加。
      return this.phoneRoots()
    }
    // 新授权目录更外层时，内层的旧授权是多余的。
    const next = roots.filter((root) => !isWithin(path, root))
    if (next.length >= MAX_PHONE_ROOTS) {
      throw new Error(`最多授权 ${MAX_PHONE_ROOTS} 个目录`)
    }
    next.push(path)
    this.state.settings.phoneRoots = next
    await this.save()
    return this.phoneRoots()
  }

  async removePhoneRoot(pathInput: string): Promise<string[]> {
    const target = resolve(pathInput)
    this.state.settings.phoneRoots = this.state.settings.phoneRoots.filter(
      (root) => root !== target && root !== pathInput,
    )
    await this.save()
    return this.phoneRoots()
  }

  /**
   * A 端（只当界面的电脑）已配对的远程执行机。
   *
   * 凭据（配对令牌 + 两把方向密钥）写入前已由 remote-service 用 `seal()` 加密，
   * 所以这里拿到的是密文字符串，不能直接当连接参数用。
   */
  remoteHosts(): PersistedRemoteHost[] {
    return this.state.settings.remoteHosts.map((host) => ({ ...host }))
  }

  async addRemoteHost(input: PersistedRemoteHost): Promise<PersistedRemoteHost[]> {
    // 同一台执行机重新配对时旧记录要被替掉：令牌已经变了，留着只会连出一堆
    // `auth_failed`。这里用 deviceId 去重，而不是只看记录 id。
    const kept = this.state.settings.remoteHosts.filter(
      (entry) => entry.id !== input.id && entry.deviceId !== input.deviceId,
    )
    const next = normalizeRemoteHosts([...kept, { ...input, addedAt: input.addedAt || now() }])
    if (!next.some((entry) => entry.id === input.id)) {
      throw new Error('远程主机信息不完整，无法保存')
    }
    if (next.length > MAX_REMOTE_HOSTS) {
      throw new Error(`最多保存 ${MAX_REMOTE_HOSTS} 台远程电脑`)
    }
    this.state.settings.remoteHosts = next
    await this.save()
    return this.remoteHosts()
  }

  async removeRemoteHost(id: string): Promise<PersistedRemoteHost[]> {
    this.state.settings.remoteHosts = this.state.settings.remoteHosts.filter(
      (entry) => entry.id !== id,
    )
    await this.save()
    return this.remoteHosts()
  }

  async addWorkspace(
    pathInput: string,
    options: { activate?: boolean } = {},
  ): Promise<WorkspaceSummary> {
    const info = await stat(pathInput)
    if (!info.isDirectory()) throw new Error('Selected path is not a directory')
    const path = await realpath(resolve(pathInput))
    const existing = this.workspaceRecord(path)
    if (existing) {
      existing.lastOpenedAt = now()
    } else {
      if (this.state.workspaces.length >= MAX_WORKSPACES) {
        throw new Error(`工作区数量已达上限（${MAX_WORKSPACES}）`)
      }
      this.state.workspaces.push({
        path,
        name: basename(path) || path,
        addedAt: now(),
        lastOpenedAt: now(),
        memory: [],
        profiles: [],
        runs: [],
      })
    }
    // 手机端创建的工作区不抢电脑端当前打开的目录。
    if (options.activate !== false) this.state.activeWorkspace = path
    await this.save()
    return this.workspaces().find((workspace) => workspace.path === path)!
  }

  async removeWorkspace(path: string): Promise<void> {
    this.state.workspaces = this.state.workspaces.filter((workspace) => workspace.path !== path)
    const removedIds = new Set(
      this.state.sessions
        .filter((session) => session.workspacePath === path)
        .map((session) => session.id),
    )
    this.state.sessions = this.state.sessions.filter((session) => session.workspacePath !== path)
    this.state.scheduled = this.state.scheduled.filter((task) => !removedIds.has(task.sessionId))
    if (this.state.activeWorkspace === path) {
      this.state.activeWorkspace = this.state.workspaces[0]?.path ?? null
    }
    await this.save()
    this.notifySessionsDropped(removedIds)
  }

  /**
   * Search rows for one session. The derived search index is preferred, so a
   * query never pulls transcripts off disk; a missing or stale entry (first run
   * after the cache was deleted, or a session edited without a save yet) is
   * rebuilt from the shard once and cached for the next query.
   */
  private searchView(session: Session): Session {
    const cached = this.searchIndex.sessions[session.id]
    if (cached && cached.updatedAt === session.updatedAt) {
      return sessionFromSearchRecords(session, cached.messages)
    }
    const records = searchRecordsFor(session)
    this.searchIndex.sessions[session.id] = { updatedAt: session.updatedAt, messages: records }
    this.searchIndexDirty = true
    return sessionFromSearchRecords(session, records)
  }

  /** Full-text search across every workspace, newest sessions first. */
  searchSessions(
    query: string,
    limit = 40,
    filter: MessageSearchFilter = {},
  ): MessageSearchHit[] {
    if (!query.trim()) return []
    const candidates = filter.sessionId
      ? this.state.sessions.filter((session) => session.id === filter.sessionId)
      : this.state.sessions
    return searchSessionMessages(candidates.map((session) => this.searchView(session)), query, limit, filter)
  }

  sessions(workspacePath: string): SessionSummary[] {
    return this.state.sessions
      .filter((session) => session.workspacePath === workspacePath)
      .map((session) => this.summary(session))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  private latestRun(sessionId: string): RunRecord | null {
    let latest: RunRecord | null = null
    for (const workspace of this.state.workspaces) {
      for (const run of workspace.runs) {
        if (run.sessionId !== sessionId) continue
        if (!latest || run.startedAt > latest.startedAt) latest = run
      }
    }
    return latest
  }

  private latestRunStatus(sessionId: string): RunRecord['status'] | null {
    return this.latestRun(sessionId)?.status ?? null
  }

  private summary(session: Session): SessionSummary {
    const running = this.running.has(session.id)
    const info = this.runInfo.get(session.id)
    const lastRun = this.latestRun(session.id)
    const lastStatus = lastRun?.status ?? null
    const canContinue =
      !running &&
      (session.paused ||
        lastStatus === 'failed' ||
        lastStatus === 'interrupted' ||
        lastStatus === 'max_steps')
    return {
      id: session.id,
      title: localizeSessionTitle(session.title, this.uiLocale()),
      workspacePath: session.workspacePath,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      running,
      paused: session.paused,
      ...(session.pausedAt ? { pausedAt: session.pausedAt } : {}),
      ...(session.pauseInstruction ? { pauseInstruction: session.pauseInstruction } : {}),
      canContinue,
      // Only while the user can act on it: the recovery bar turns this into a
      // concrete cause, and a stale error next to a completed run would be
      // misleading. 300 chars is enough for the provider's own wording.
      ...(canContinue && lastStatus ? { lastRunStatus: lastStatus } : {}),
      ...(canContinue && lastRun?.error ? { lastRunError: lastRun.error.slice(0, 300) } : {}),
      ...(canContinue && lastRun && lastRun.steps > 0 ? { lastRunSteps: lastRun.steps } : {}),
      ...this.counts(session),
      ...(info && info.instruction
        ? { runInstruction: info.instruction.slice(0, 180), runStartedAt: info.startedAt }
        : {}),
      approvalMode: session.approvalMode,
      sessionModelId: session.sessionModelId,
      plan: session.plan,
      kind: session.kind,
      review: session.review,
      reviewReport: session.reviewReport,
    }
  }

  session(id: string): Session | null {
    const session = this.state.sessions.find((entry) => entry.id === id)
    if (!session) return null
    return {
      ...this.summary(session),
      messages: session.messages,
      queue: session.queue,
      todos: session.todos,
      plan: session.plan,
      ...(session.memoryIds?.length ? { memoryIds: [...session.memoryIds] } : {}),
      ...(session.summary ? { summary: session.summary } : {}),
    }
  }

  /**
   * Remember the model-written compaction summary of the last run.
   *
   * Without this the summary died with the run: the next run rebuilt the same
   * compact view from raw history, so a long session paid for a summarizer call
   * on every turn and lost whatever the model had already distilled.
   */
  async setContextSummary(sessionId: string, summary: string | null): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const clean = typeof summary === 'string' ? summary.trim() : ''
    if (!clean) {
      if (!session.summary) return
      session.summary = undefined
    } else if (clean === session.summary) {
      return
    } else {
      session.summary = clean.slice(0, CONTEXT_SUMMARY_MAX_CHARS)
    }
    session.updatedAt = now()
    await this.save()
  }

  /** The stored compaction summary, read without hydrating the transcript. */
  contextSummary(sessionId: string): string | null {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    return session?.summary ?? null
  }

  setRunning(id: string, running: boolean): void {
    if (running) this.running.add(id)
    else this.running.delete(id)
  }

  isRunning(id: string): boolean {
    return this.running.has(id)
  }

  /** True while any session is executing; used to keep heavy upkeep off the
   * critical path of a run. */
  anyRunning(): boolean {
    return this.running.size > 0
  }

  setRunInfo(
    id: string,
    info: { runId: string; instruction: string; startedAt: string } | null,
  ): void {
    if (info) this.runInfo.set(id, info)
    else this.runInfo.delete(id)
  }

  /**
   * 正在跑的会话与它们的运行信息：诊断面板用它回答「到底谁在占用主进程」。
   * 只读快照，不触发任何落盘。
   */
  activeRuns(): Array<{
    sessionId: string
    runId: string
    instruction: string
    startedAt: string
    sessionTitle: string
  }> {
    const out: Array<{
      sessionId: string
      runId: string
      instruction: string
      startedAt: string
      sessionTitle: string
    }> = []
    for (const sessionId of this.running) {
      const info = this.runInfo.get(sessionId)
      if (!info) continue
      const session = this.session(sessionId)
      out.push({
        sessionId,
        runId: info.runId,
        instruction: info.instruction,
        startedAt: info.startedAt,
        sessionTitle: session?.title ?? '',
      })
    }
    return out
  }

  async createSession(
    workspacePath: string,
    options: { kind?: SessionKind; review?: ReviewScope; title?: string } = {},
  ): Promise<Session> {
    if (!this.workspaceRecord(workspacePath)) throw new Error('Workspace is not open')
    const review = options.kind === 'review' ? sanitizeReviewScope(options.review) : null
    if (options.kind === 'review' && !review) {
      throw new Error('A review session needs at least one allowed root')
    }
    const kind: SessionKind = review ? 'review' : 'coding'
    const session: Session = {
      id: randomUUID(),
      title: (options.title ?? '').trim().slice(0, 120) || (kind === 'review' ? '复盘评估' : '新任务'),
      workspacePath,
      createdAt: now(),
      updatedAt: now(),
      running: false,
      paused: false,
      canContinue: false,
      messageCount: 0,
      queueCount: 0,
      todoCount: 0,
      // A review session is read-only; the execution mode only affects its
      // read tools, so start in read-only-auto to avoid approval noise.
      approvalMode: kind === 'review' ? 'manual' : this.state.settings.defaultApprovalMode,
      // 空串表示跟随全局会话模型；具体模型在任务会话里选择。
      sessionModelId: '',
      kind,
      review,
      reviewReport: null,
      messages: [],
      queue: [],
      todos: [],
      plan: null,
    }
    this.state.sessions.push(this.track(session))
    this.state.activeSession = session.id
    const workspaceSessions = this.state.sessions
      .filter((entry) => entry.workspacePath === workspacePath)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    if (workspaceSessions.length > 200) {
      const removable = workspaceSessions
        .filter((entry) => !this.running.has(entry.id))
        .slice(0, workspaceSessions.length - 200)
      const removeIds = new Set(removable.map((entry) => entry.id))
      this.state.sessions = this.state.sessions.filter((entry) => !removeIds.has(entry.id))
      this.state.scheduled = this.state.scheduled.filter(
        (task) => !removeIds.has(task.sessionId),
      )
      this.notifySessionsDropped(removeIds)
    }
    await this.save()
    return this.session(session.id)!
  }

  async updateSession(
    id: string,
    input: { title?: string; approvalMode?: ApprovalMode },
  ): Promise<SessionSummary> {
    const session = this.state.sessions.find((entry) => entry.id === id)
    if (!session) throw new Error('Session not found')
    if (input.title !== undefined) {
      session.title = input.title.trim().slice(0, 120) || '新任务'
    }
    if (input.approvalMode !== undefined) {
      session.approvalMode =
        session.kind === 'review'
          ? 'manual'
          : validApprovalMode(input.approvalMode) ?? session.approvalMode
    }
    session.updatedAt = now()
    await this.save()
    return this.summary(session)
  }

  async deleteSession(id: string): Promise<void> {
    this.state.sessions = this.state.sessions.filter((session) => session.id !== id)
    this.state.scheduled = this.state.scheduled.filter((task) => task.sessionId !== id)
    if (this.state.activeSession === id) {
      this.state.activeSession = this.sessions(this.state.activeWorkspace ?? '')[0]?.id ?? null
    }
    await this.save()
    this.notifySessionsDropped([id])
  }

  async addMessage(sessionId: string, message: StoredMessage): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    session.messages.push(message)
    session.updatedAt = now()
    if (
      message.role === 'user' &&
      (session.title === 'New chat' || session.title === '新任务')
    ) {
      session.title = message.content.trim().replace(/\s+/g, ' ').slice(0, 60) || '新任务'
    }
    await this.save()
  }

  async addMessages(sessionId: string, messages: StoredMessage[]): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    session.messages.push(...messages)
    session.updatedAt = now()
    await this.save()
  }

  /**
   * Rewrite one user message and drop everything after it. This is the edit
   * and regenerate primitive: the caller supplies the new run id so the
   * rewritten message belongs to the run that is about to start.
   */
  async rewriteUserMessage(
    sessionId: string,
    messageId: string,
    content: string,
    runId: string,
  ): Promise<StoredMessage> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const index = session.messages.findIndex((message) => message.id === messageId)
    if (index < 0) throw new Error('Message not found')
    const message = session.messages[index]!
    if (message.role !== 'user') throw new Error('Only user messages can be edited')
    if (message.control) throw new Error('Continuation markers cannot be edited')
    const text = content.trim()
    if (!text) throw new Error('Message is empty')
    message.content = text.slice(0, 32_000)
    message.runId = runId
    session.messages = session.messages.slice(0, index + 1)
    this.markMessagesRewrite(session)
    session.updatedAt = now()
    await this.save()
    return message
  }

  /**
   * Delete one user instruction together with every message generated after it.
   * The transcript is a timeline: a reply only makes sense under the instruction
   * it answered, so keeping later turns would leave orphaned output that can
   * never be replayed. Returns how many messages were dropped, the instruction
   * itself included.
   */
  async deleteInstruction(sessionId: string, messageId: string): Promise<number> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const index = session.messages.findIndex((message) => message.id === messageId)
    if (index < 0) throw new Error('Message not found')
    const message = session.messages[index]!
    if (message.role !== 'user') throw new Error('Only user messages can be deleted')
    if (message.control) throw new Error('Continuation markers cannot be deleted')
    const removed = session.messages.length - index
    session.messages = session.messages.slice(0, index)
    this.markMessagesRewrite(session)
    session.updatedAt = now()
    await this.save()
    return removed
  }

  /** Rewind the transcript to a checkpoint boundary. */
  async truncateMessages(sessionId: string, keep: number): Promise<number> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const limit = Math.max(0, Math.min(session.messages.length, Math.round(keep)))
    const removed = session.messages.length - limit
    if (removed > 0) {
      session.messages = session.messages.slice(0, limit)
      this.markMessagesRewrite(session)
      session.updatedAt = now()
      await this.save()
    }
    return removed
  }

  async setQueue(sessionId: string, queue: Session['queue']): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    session.queue = queue
    session.updatedAt = now()
    await this.save()
  }

  async setPlan(sessionId: string, plan: Session['plan']): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    session.plan = plan
    session.updatedAt = now()
    await this.save()
  }

  async setReviewReport(sessionId: string, report: ReviewReport): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    if (session.kind !== 'review') throw new Error('Only review sessions can record a report')
    const clean = sanitizeReviewReport(report)
    if (!clean) throw new Error('The review report is empty')
    session.reviewReport = clean
    session.updatedAt = now()
    await this.save()
  }

  async setPaused(sessionId: string, instruction: string | null): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) return
    if (instruction === null) {
      if (!session.paused) return
      session.paused = false
      delete session.pausedAt
      delete session.pauseInstruction
    } else {
      session.paused = true
      session.pausedAt = now()
      session.pauseInstruction = instruction.replace(/\s+/g, ' ').trim().slice(0, 4_000)
    }
    session.updatedAt = now()
    await this.save()
  }

  todos(sessionId: string): TodoItem[] {
    return this.state.sessions.find((entry) => entry.id === sessionId)?.todos ?? []
  }

  /**
   * 所有会话的待办，按「有未发送待办 → 会话最近更新」排序。
   * 左侧面板用它一次取全量，避免逐会话去问。
   */
  allTodos(): TodoGroup[] {
    return this.state.sessions
      .filter((session) => session.todos.length > 0)
      .map((session) => ({
        sessionId: session.id,
        sessionTitle: session.title,
        workspacePath: session.workspacePath,
        sessionUpdatedAt: session.updatedAt,
        todos: session.todos,
      }))
      .sort((a, b) => b.sessionUpdatedAt.localeCompare(a.sessionUpdatedAt))
  }

  todo(sessionId: string, todoId: string): TodoItem | null {
    return this.todos(sessionId).find((todo) => todo.id === todoId) ?? null
  }

  async addTodo(
    sessionId: string,
    text: string,
    source: TodoItem['source'] = 'user',
    clientId?: string,
    priority: TodoPriority = 'normal',
  ): Promise<TodoItem> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const cleaned = text.replace(/\s+/g, ' ').trim().slice(0, 4_000)
    if (!cleaned) throw new Error('待办内容不能为空')
    const dedupeId = clientId?.trim().slice(0, 120)
    if (dedupeId) {
      const existing = session.todos.find((todo) => todo.clientId === dedupeId)
      if (existing) return existing
    }
    const todo: TodoItem = {
      id: randomUUID(),
      sessionId,
      text: cleaned,
      status: 'pending',
      priority: normalizeTodoPriority(priority),
      source,
      ...(dedupeId ? { clientId: dedupeId } : {}),
      createdAt: now(),
    }
    session.todos.unshift(todo)
    session.todos = session.todos.slice(0, 200)
    session.updatedAt = now()
    await this.save()
    return todo
  }

  async updateTodo(
    sessionId: string,
    todoId: string,
    text: string,
    priority?: TodoPriority,
  ): Promise<TodoItem> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    const todo = session?.todos.find((entry) => entry.id === todoId)
    if (!session || !todo) throw new Error('待办不存在')
    if (todo.status === 'sent') throw new Error('已发送的待办不能编辑')
    const cleaned = text.replace(/\s+/g, ' ').trim().slice(0, 4_000)
    if (!cleaned) throw new Error('待办内容不能为空')
    todo.text = cleaned
    if (priority) todo.priority = normalizeTodoPriority(priority)
    session.updatedAt = now()
    await this.save()
    return todo
  }

  /** 只改优先级：不动内容，也不会因文字校验失败而拒绝。 */
  async setTodoPriority(
    sessionId: string,
    todoId: string,
    priority: TodoPriority,
  ): Promise<TodoItem> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    const todo = session?.todos.find((entry) => entry.id === todoId)
    if (!session || !todo) throw new Error('待办不存在')
    todo.priority = normalizeTodoPriority(priority)
    session.updatedAt = now()
    await this.save()
    return todo
  }

  async removeTodo(sessionId: string, todoId: string): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) return
    session.todos = session.todos.filter((todo) => todo.id !== todoId)
    session.updatedAt = now()
    await this.save()
  }

  async clearSentTodos(sessionId: string): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) return
    session.todos = session.todos.filter((todo) => todo.status !== 'sent')
    session.updatedAt = now()
    await this.save()
  }

  /** Turn a pending todo into a scheduled task. The todo is removed only after
   * the schedule was written, so a validation error never loses the todo. */
  async convertTodoToSchedule(
    sessionId: string,
    todoId: string,
    input: ScheduledTaskInput,
  ): Promise<ScheduledTask> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    const todo = session?.todos.find((entry) => entry.id === todoId)
    if (!session || !todo) throw new Error('待办不存在')
    if (todo.status === 'sent') throw new Error('已发送的待办不能再转为定时任务')
    const task = await this.addScheduledTask(sessionId, {
      ...input,
      content: input.content?.trim() || todo.text,
    })
    await this.removeTodo(sessionId, todoId)
    return task
  }

  /** Move a scheduled task back to the todo list as a pending item. */
  async convertScheduledTaskToTodo(sessionId: string, taskId: string): Promise<TodoItem> {
    const task = this.scheduledTask(taskId)
    if (!task || task.sessionId !== sessionId) throw new Error('定时任务不存在')
    const todo = await this.addTodo(sessionId, task.content, 'user')
    await this.removeScheduledTask(sessionId, taskId)
    return todo
  }

  async markTodoSent(
    sessionId: string,
    todoId: string,
    runId?: string,
  ): Promise<TodoItem | null> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    const todo = session?.todos.find((entry) => entry.id === todoId)
    if (!session || !todo) return null
    todo.status = 'sent'
    todo.sentAt = now()
    if (runId) todo.sentRunId = runId
    session.updatedAt = now()
    await this.save()
    return todo
  }

  async forkSession(sessionId: string): Promise<Session> {
    const source = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!source) throw new Error('Session not found')
    const titleBase = source.title.replace(/\s*·\s*副本\s*$/, '').trim() || '新任务'
    const fork: Session = {
      ...source,
      id: randomUUID(),
      title: `${titleBase} · 副本`.slice(0, 120),
      createdAt: now(),
      updatedAt: now(),
      running: false,
      paused: false,
      canContinue: false,
      messageCount: source.messages.length,
      queueCount: 0,
      todoCount: 0,
      approvalMode: source.approvalMode,
      messages: source.messages.map((message) => ({ ...message, id: randomUUID() })),
      queue: [],
      todos: [],
      plan: source.plan ? { ...source.plan, items: source.plan.items.map((item) => ({ ...item })) } : null,
    }
    delete fork.pausedAt
    delete fork.pauseInstruction
    delete fork.runInstruction
    delete fork.runStartedAt
    this.state.sessions.push(this.track(fork))
    this.state.activeSession = fork.id
    await this.save()
    return this.session(fork.id)!
  }

  /** null until the user saves their own list for the first time. */
  quickCommands(): QuickCommand[] | null {
    return this.state.quickCommands?.map((command) => ({ ...command })) ?? null
  }

  async saveQuickCommands(items: QuickCommandInput[]): Promise<QuickCommand[]> {
    const contents = new Set<string>()
    const ids = new Set<string>()
    const next: QuickCommand[] = []
    for (const item of Array.isArray(items) ? items : []) {
      const content =
        typeof item?.content === 'string'
          ? item.content.trim().slice(0, MAX_QUICK_COMMAND_CHARS)
          : ''
      if (!content || contents.has(content)) continue
      contents.add(content)
      const provided = typeof item?.id === 'string' ? item.id.trim().slice(0, 80) : ''
      const id = provided && !ids.has(provided) ? provided : randomUUID()
      ids.add(id)
      next.push({ id, content })
      if (next.length >= MAX_QUICK_COMMANDS) break
    }
    this.state.quickCommands = next
    await this.save()
    return next.map((command) => ({ ...command }))
  }

  /**
   * 基准题库的自升级状态。返回拷贝：调用方拿到的列表再被改写，不能影响内存里
   * 的状态，否则「磁盘上是什么」与「内存里是什么」会对不上。
   */
  benchmarkAdapt(): BenchmarkAdaptState {
    return {
      version: this.state.benchmarkAdapt.version,
      specs: this.state.benchmarkAdapt.specs.map((spec) => ({
        ...spec,
        frozenFiles: [...spec.frozenFiles],
      })),
    }
  }

  /** 写入派生题库计划。落盘后重启仍能从同一份 spec 重建同一套题。 */
  async saveBenchmarkAdapt(next: BenchmarkAdaptState): Promise<BenchmarkAdaptState> {
    this.state.benchmarkAdapt = sanitizeBenchmarkAdaptState(next)
    await this.save()
    return this.benchmarkAdapt()
  }

  scheduledTasks(sessionId: string): ScheduledTask[] {
    return this.state.scheduled
      .filter((task) => task.sessionId === sessionId)
      .map((task) => ({ ...task }))
      .sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt))
  }

  /** Every scheduled task across sessions; the panel sorts and groups them. */
  allScheduledTasks(): ScheduledTask[] {
    return this.state.scheduled
      .map((task) => ({ ...task }))
      .sort((left, right) => left.nextRunAt.localeCompare(right.nextRunAt))
  }

  /** The same list grouped by session, for the cross-session overview panel. */
  allScheduledTaskGroups(): ScheduledTaskGroup[] {
    const groups = new Map<string, ScheduledTaskGroup>()
    for (const task of this.allScheduledTasks()) {
      const session = this.state.sessions.find((entry) => entry.id === task.sessionId)
      if (!session) continue
      const group = groups.get(session.id) ?? {
        sessionId: session.id,
        sessionTitle: session.title,
        workspacePath: session.workspacePath,
        sessionUpdatedAt: session.updatedAt,
        tasks: [],
      }
      group.tasks.push(task)
      groups.set(session.id, group)
    }
    return [...groups.values()].sort((a, b) => {
      const left = a.tasks[0]?.nextRunAt ?? ''
      const right = b.tasks[0]?.nextRunAt ?? ''
      return left.localeCompare(right)
    })
  }

  private scheduledTask(taskId: string): ScheduledTask | undefined {
    return this.state.scheduled.find((task) => task.id === taskId)
  }

  private scheduleNext(
    kind: ScheduleKind,
    input: {
      intervalMinutes?: number
      timeOfDay?: string
      startDate?: string
      delayMinutes?: number
      runAt?: string
      cron?: string
    },
    from = new Date(),
  ): {
    nextRunAt: string
    cron?: string
    intervalMinutes?: number
    timeOfDay?: string
    startDate?: string
  } {
    // cron 是新任务的标准形态：表达式是唯一真相，每次触发后按它重算下一次。
    if (kind === 'cron') {
      const cron = requireCron(input.cron)
      const next = nextCronRun(cron, from)
      if (!next) throw new Error(`这个 cron 表达式在 5 年内不会触发：${cron}`)
      return { cron, nextRunAt: next.toISOString() }
    }
    if (kind === 'daily') {
      const timeOfDay = cleanTimeOfDay(input.timeOfDay)
      if (!timeOfDay) throw new Error('请选择每天执行的时间')
      const startDate = cleanStartDate(input.startDate)
      if (input.startDate !== undefined && input.startDate !== '' && !startDate) {
        throw new Error('起始日期要像 2026-11-25')
      }
      return {
        timeOfDay,
        ...(startDate ? { startDate } : {}),
        nextRunAt: nextDailyRun(timeOfDay, from, startDate ?? undefined),
      }
    }
    const minutes =
      kind === 'interval'
        ? Math.round(clampNumber(input.intervalMinutes, 60, 1, 10_080))
        : Math.round(clampNumber(input.delayMinutes, 10, 1, 10_080))
    // 一次性任务可以给绝对时间（「改到明天 9 点」），它比 delayMinutes 优先：
    // 模型算「从现在起多少分钟」时容易在跨日、跨时区上错，直接给时间点最稳。
    if (kind === 'once' && typeof input.runAt === 'string' && input.runAt.trim()) {
      const at = parseLocalDateTime(input.runAt)
      if (!at) throw new Error('执行时间要像 2026-12-01 09:00')
      if (at.getTime() <= from.getTime()) throw new Error('一次性任务的执行时间要晚于现在')
      return { nextRunAt: at.toISOString() }
    }
    return {
      nextRunAt: new Date(from.getTime() + minutes * 60_000).toISOString(),
      ...(kind === 'interval' ? { intervalMinutes: minutes } : {}),
    }
  }

  async addScheduledTask(
    sessionId: string,
    input: ScheduledTaskInput,
  ): Promise<ScheduledTask> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const content = input.content.replace(/\s+/g, ' ').trim().slice(0, 4_000)
    if (!content) throw new Error('定时任务内容不能为空')
    const kind: ScheduleKind =
      input.kind === 'interval' || input.kind === 'daily' || input.kind === 'cron'
        ? input.kind
        : 'once'
    const schedule = this.scheduleNext(kind, input)
    const task: ScheduledTask = {
      id: randomUUID(),
      sessionId,
      content,
      kind,
      ...(schedule.cron ? { cron: schedule.cron } : {}),
      ...(schedule.intervalMinutes !== undefined
        ? { intervalMinutes: schedule.intervalMinutes }
        : {}),
      ...(schedule.timeOfDay ? { timeOfDay: schedule.timeOfDay } : {}),
      ...(schedule.startDate ? { startDate: schedule.startDate } : {}),
      nextRunAt: schedule.nextRunAt,
      enabled: true,
      createdAt: now(),
    }
    this.state.scheduled = [task, ...this.state.scheduled].slice(0, 500)
    session.updatedAt = now()
    await this.save()
    return { ...task }
  }

  async updateScheduledTask(
    sessionId: string,
    taskId: string,
    input: Partial<ScheduledTaskInput> & { enabled?: boolean },
  ): Promise<ScheduledTask> {
    const task = this.scheduledTask(taskId)
    if (!task || task.sessionId !== sessionId) throw new Error('定时任务不存在')
    if (input.content !== undefined) {
      const content = input.content.replace(/\s+/g, ' ').trim().slice(0, 4_000)
      if (!content) throw new Error('定时任务内容不能为空')
      task.content = content
    }
    const nextKind: ScheduleKind =
      input.kind === 'interval' || input.kind === 'daily' || input.kind === 'cron'
        ? input.kind
        : input.kind === 'once'
          ? 'once'
          : // 给「具体几点执行」就是一次性任务，kind 靠推断而不是要求调用方同时传。
            typeof input.runAt === 'string' && input.runAt.trim()
            ? 'once'
            : // 只给表达式不给 kind：意图就是换成这个 cron 节奏，攒成旧 kind 会被静默忽略。
              typeof input.cron === 'string' && input.cron.trim()
              ? 'cron'
              : task.kind
    // 「把工作日 9 点改成 10 点」通常只给 timeOfDay、不给完整表达式：
    // 这时改的是分/时两段，日/月/周必须留着，否则会从「工作日」变成「每天」。
    let cronArg = input.cron !== undefined ? input.cron : task.cron
    if (nextKind === 'cron' && input.cron === undefined && input.timeOfDay !== undefined) {
      const tod = cleanTimeOfDay(input.timeOfDay)
      if (!tod) throw new Error('时间要像 09:30')
      const base = task.cron ?? (task.timeOfDay ? `${task.timeOfDay.slice(3)} ${task.timeOfDay.slice(0, 2)} * * *` : '0 9 * * *')
      cronArg = replaceCronTime(base, tod)
    }
    const scheduleChanged =
      input.kind !== undefined ||
      input.cron !== undefined ||
      input.delayMinutes !== undefined ||
      input.runAt !== undefined ||
      input.intervalMinutes !== undefined ||
      input.timeOfDay !== undefined ||
      input.startDate !== undefined
    if (scheduleChanged) {
      // 改动时间时要按目标 kind 重新算；没给的字段从现有任务里继承，否则
      // 「只把起始日期往后挪一天」会因为缺 timeOfDay 被当成非法输入。
      const schedule = this.scheduleNext(nextKind, {
        ...(cronArg !== undefined ? { cron: cronArg } : {}),
        ...(input.delayMinutes !== undefined ? { delayMinutes: input.delayMinutes } : {}),
        ...(input.runAt !== undefined ? { runAt: input.runAt } : {}),
        ...(input.intervalMinutes !== undefined ? { intervalMinutes: input.intervalMinutes } : {}),
        ...(input.timeOfDay !== undefined
          ? { timeOfDay: input.timeOfDay }
          : task.timeOfDay !== undefined
            ? { timeOfDay: task.timeOfDay }
            : {}),
        ...(input.startDate !== undefined
          ? { startDate: input.startDate }
          : task.startDate !== undefined
            ? { startDate: task.startDate }
            : {}),
      })
      task.kind = nextKind
      task.nextRunAt = schedule.nextRunAt
      delete task.cron
      delete task.intervalMinutes
      delete task.timeOfDay
      delete task.startDate
      if (schedule.cron) task.cron = schedule.cron
      if (schedule.intervalMinutes !== undefined) task.intervalMinutes = schedule.intervalMinutes
      if (schedule.timeOfDay) task.timeOfDay = schedule.timeOfDay
      if (schedule.startDate) task.startDate = schedule.startDate
      // 一次性任务跑完自动停用：这时改时间几乎只有一个意思——再跑一次。
      // 没显式传 enabled 就重新武装，否则用户会看到「时间改了但不会触发」。
      // 周期任务的暂停是显式动作，改时间不替用户打开。
      if (nextKind === 'once' && input.enabled === undefined) task.enabled = true
    }
    if (input.enabled !== undefined) {
      if (input.enabled && !task.enabled) {
        if (task.kind === 'once') {
          if (Date.parse(task.nextRunAt) <= Date.now()) {
            task.nextRunAt = new Date(Date.now() + 10 * 60_000).toISOString()
          }
        } else {
          const schedule = this.scheduleNext(task.kind, task)
          task.nextRunAt = schedule.nextRunAt
        }
      }
      task.enabled = input.enabled
    }
    await this.save()
    return { ...task }
  }

  async removeScheduledTask(sessionId: string, taskId: string): Promise<void> {
    this.state.scheduled = this.state.scheduled.filter(
      (task) => !(task.id === taskId && task.sessionId === sessionId),
    )
    await this.save()
  }

  dueScheduledTasks(at = Date.now()): ScheduledTask[] {
    return this.state.scheduled
      .filter(
        (task) => task.enabled && Date.parse(task.nextRunAt) <= at,
      )
      .map((task) => ({ ...task }))
  }

  async completeScheduledRun(
    taskId: string,
    status: 'queued' | 'failed',
    error?: string,
  ): Promise<ScheduledTask | null> {
    const task = this.scheduledTask(taskId)
    if (!task) return null
    const at = now()
    task.lastRunAt = at
    task.lastStatus = status
    if (error) task.lastError = error.slice(0, 1_000)
    else delete task.lastError
    // 历史只追加结论：面板靠它区分「偶发一次失败」和「每次都挂」。
    task.runs = [
      { at, status, ...(error ? { detail: error.slice(0, 400) } : {}) },
      ...(task.runs ?? []),
    ].slice(0, MAX_SCHEDULED_RUNS)
    if (task.kind === 'once') {
      task.enabled = false
    } else {
      const schedule = this.scheduleNext(task.kind, task)
      task.nextRunAt = schedule.nextRunAt
      if (schedule.cron) task.cron = schedule.cron
      if (schedule.intervalMinutes !== undefined) task.intervalMinutes = schedule.intervalMinutes
      if (schedule.timeOfDay) task.timeOfDay = schedule.timeOfDay
      if (schedule.startDate) task.startDate = schedule.startDate
    }
    await this.save()
    return { ...task }
  }

  /**
   * 记一次「错过就跳过」。
   *
   * 和 completeScheduledRun 的区别在语义：那次调度从未发生（没排队、不算失败），
   * 所以历史里记 skipped，面板上不能算进「连续失败」；一次性任务同样就此停用。
   */
  async skipScheduledRun(taskId: string, reason: string): Promise<ScheduledTask | null> {
    const task = this.scheduledTask(taskId)
    if (!task) return null
    const at = now()
    task.lastStatus = 'skipped'
    delete task.lastError
    task.runs = [
      { at, status: 'skipped' as const, ...(reason ? { detail: reason.slice(0, 400) } : {}) },
      ...(task.runs ?? []),
    ].slice(0, MAX_SCHEDULED_RUNS)
    if (task.kind === 'once') {
      task.enabled = false
    } else {
      const schedule = this.scheduleNext(task.kind, task)
      task.nextRunAt = schedule.nextRunAt
      if (schedule.cron) task.cron = schedule.cron
      if (schedule.intervalMinutes !== undefined) task.intervalMinutes = schedule.intervalMinutes
      if (schedule.timeOfDay) task.timeOfDay = schedule.timeOfDay
      if (schedule.startDate) task.startDate = schedule.startDate
    }
    await this.save()
    return { ...task }
  }

  workspacePathForSession(sessionId: string): string {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    return session.workspacePath
  }

  /** 上一次排定触发被处理的时间；定时判定用它避免重复。 */
  reflectLastScheduledAt(): string | null {
    return this.state.reflectLastScheduledAt
  }

  /** 最近的反思报告，新的在前。 */
  reflectionReports(): ReflectionReport[] {
    return [...this.state.reflectionReports]
  }

  /**
   * 落库一份反思报告。报告是快照，同一 id 再次写入视为更新，避免重试时出现两份。
   * 同时也记下这次反思的时间，定时/触发判定都以它为锚点。
   */
  async addReflectionReport(report: ReflectionReport): Promise<void> {
    const rest = this.state.reflectionReports.filter((entry) => entry.id !== report.id)
    this.state.reflectionReports = [report, ...rest].slice(0, MAX_REFLECTION_REPORTS)
    if (report.createdAt) this.state.settings.reflectLastRunAt = report.createdAt
    // 版本锚点：`version` 模式靠它判断版本有没有换过，不写回去就会每轮 tick 都触发。
    if (report.version) this.state.settings.reflectLastVersion = report.version
    await this.save()
  }

  async clearReflectionReports(): Promise<void> {
    this.state.reflectionReports = []
    await this.save()
  }

  /**
   * 标记一条反思结论的处理状态。
   *
   * 这是「修过的代码不要再被反思重提」的唯一依据：状态写回报告后，下一轮证据里的
   * 历史清单会带上 done/dismissed，提示词据此要求模型别再提。只改报告，不碰代码。
   */
  async setReflectionFindingStatus(
    reportId: string,
    findingId: string,
    status: ReflectionFindingStatus,
  ): Promise<ReflectionReport | null> {
    const report = this.state.reflectionReports.find((entry) => entry.id === reportId)
    if (!report) return null
    const finding = report.findings.find((entry) => entry.id === findingId)
    if (!finding) return null
    // open 用「删字段」表示，避免旧数据里每条都多一个与默认值同义的字段。
    if (status === 'open') delete finding.status
    else finding.status = status
    await this.save()
    return report
  }

  /** 记录「到点已处理」，让下一轮 tick 不会重复触发同一次排定。 */
  async noteReflectionScheduled(at: string): Promise<void> {
    this.state.reflectLastScheduledAt = at
    await this.save()
  }

  async addMemory(
    workspacePath: string,
    content: string,
    source: MemoryEntry['source'],
    runId?: string,
    category?: MemoryCategory,
    sessionId?: string,
  ): Promise<MemoryEntry> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    const cleaned = content.replace(/\s+/g, ' ').trim().slice(0, MEMORY_ENTRY_MAX_CHARS)
    if (!cleaned) throw new Error('Memory entry is empty')
    if (SECRET_PATTERN.test(cleaned)) throw new Error('Memory entry appears to contain a secret')
    const existing = workspace.memory.find(
      (entry) => entry.content.toLowerCase() === cleaned.toLowerCase(),
    )
    // Re-deriving an insight we already hold is the strongest usefulness signal:
    // count it instead of dropping it, so ranking can prefer what keeps paying off.
    if (existing) {
      existing.reinforced = (existing.reinforced ?? 0) + 1
      existing.lastUsedAt = now()
      if (!existing.category) existing.category = category ?? inferMemoryCategory(cleaned, source)
      if (!existing.sessionId && sessionId) existing.sessionId = sessionId
      await this.save()
      return existing
    }
    const entry: MemoryEntry = {
      id: randomUUID(),
      content: cleaned,
      source,
      category: category ?? inferMemoryCategory(cleaned, source),
      createdAt: now(),
      reinforced: 0,
      injected: 0,
      lastUsedAt: now(),
      ...(runId ? { runId } : {}),
      ...(sessionId ? { sessionId } : {}),
    }
    workspace.memory.unshift(entry)
    workspace.memory = workspace.memory.slice(0, MEMORY_STORE_LIMIT)
    await this.save()
    return entry
  }

  /**
   * Records that these entries were placed into a system prompt.
   *
   * With a `sessionId` the ids are also stamped on the session, which is what
   * lets 「会话资源 → 会话记忆」answer "what did THIS task remember" — the
   * workspace store itself stays the single copy of the entries.
   */
  async noteMemoryInjected(
    workspacePath: string,
    memoryIds: string[],
    sessionId?: string,
  ): Promise<void> {
    if (memoryIds.length === 0) return
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) return
    const wanted = new Set(memoryIds)
    const stamp = now()
    let changed = false
    for (const entry of workspace.memory) {
      if (!wanted.has(entry.id)) continue
      entry.injected = (entry.injected ?? 0) + 1
      entry.lastUsedAt = stamp
      changed = true
    }
    if (sessionId) {
      const session = this.state.sessions.find((entry) => entry.id === sessionId)
      if (session) {
        // Newest first, and an id only appears once no matter how many runs use it.
        const merged = [...memoryIds.filter((id) => !session.memoryIds?.includes(id))]
        const seen = new Set(merged)
        const kept = (session.memoryIds ?? []).filter((id) => !seen.has(id))
        const next = [...merged, ...kept].slice(0, 200)
        if (next.join('\n') !== (session.memoryIds ?? []).join('\n')) {
          session.memoryIds = next
          session.updatedAt = stamp
          changed = true
        }
      }
    }
    if (changed) await this.save()
  }

  async deleteMemory(workspacePath: string, memoryId: string): Promise<void> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    workspace.memory = workspace.memory.filter((entry) => entry.id !== memoryId)
    await this.save()
  }

  memory(workspacePath: string): MemoryEntry[] {
    return this.workspaceRecord(workspacePath)?.memory ?? []
  }

  workspaceDetail(path: string): WorkspaceDetail {
    const workspace = this.workspaceRecord(path)
    if (!workspace) throw new Error('Workspace not found')
    return {
      workspace: this.workspaces().find((entry) => entry.path === path)!,
      memory: [...workspace.memory],
      profiles: [...workspace.profiles].sort((a, b) => b.version - a.version),
      activeProfile: workspace.profiles.find((profile) => profile.status === 'active') ?? null,
      globalProfiles: this.globalProfiles(),
      activeGlobalProfile: this.activeGlobalProfile(),
      runs: [...workspace.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
      evolution: this.evolutionState(path),
      quality: this.qualityState(path),
    }
  }

  // ---------------------------------------------------------------------------
  // 工作区导出包：快照与导入
  // ---------------------------------------------------------------------------

  /**
   * 导出用的内容快照。
   *
   * 密钥在这里是**明文**：safeStorage 只在写入本机时才加密，跨机器没有可用的
   * 解密钥。调用方只应把它写进包，不要落日志。
   */
  workspacePackSnapshot(workspacePath: string, scope: WorkspacePackScope): WorkspacePackSnapshot {
    const record = this.workspaceRecord(workspacePath)
    const sessions = this.state.sessions
      .filter((session) => session.workspacePath === workspacePath)
      .map((session) => {
        // 读一次 body 才会触发 shard 懒加载；不读的话 messages 是空数组，
        // 导出的会话就只剩标题。
        return {
          ...session,
          messages: [...session.messages],
          queue: [...session.queue],
          todos: [...session.todos],
        } as Session
      })
    const ids = new Set(sessions.map((session) => session.id))
    const scheduled = scope.sessions
      ? this.state.scheduled
          .filter((task) => ids.has(task.sessionId))
          .map((task) => ({ ...task }))
      : []
    const settings = scope.settings
      ? {
          settings: stripPersistedSecrets(this.state.settings),
          quickCommands: this.quickCommands() ?? [],
          reflectionReports: this.reflectionReports(),
        }
      : null
    return {
      workspace: {
        memory: [...(record?.memory ?? [])],
        profiles: [...(record?.profiles ?? [])],
        runs: [...(record?.runs ?? [])],
      },
      sessions,
      scheduled,
      settings,
      secrets: scope.secrets ? this.workspaceSecrets() : null,
    }
  }

  /** 解出本机全部密钥，供导出包使用。返回值里是明文，调用方不得打印。 */
  private workspaceSecrets(): WorkspaceSecrets {
    const secrets = emptyWorkspaceSecrets()
    for (const resource of this.state.settings.modelResources) {
      const key = this.keyOf(resource)
      if (key) secrets.modelResources[resource.id] = key
    }
    for (const provider of this.state.settings.judgeProviders) {
      const key = this.keyOf(provider)
      if (key) secrets.judgeProviders[provider.id] = key
    }
    secrets.testCaptcha = this.getTestCaptcha()
    secrets.smtpPassword = this.getSmtpPassword()
    secrets.apiKey = this.getApiKey()
    return secrets
  }

  /**
   * 把包内容合并进本机。
   *
   * 顺序是有意的：先应用可移植设置（含 SMTP 授权码与测试验证码），再合并模型资源
   * 并挂上密钥，最后落会话、定时任务与工作区记录。任何一步失败都不会留下半个包：
   * 会话与任务在最后一次性 `save()`。
   */
  async applyWorkspacePack(input: WorkspacePackImportInput): Promise<WorkspacePackImportOutcome> {
    const warnings: string[] = []
    const path = input.workspacePath
    const scope = input.manifest.scope
    const core = input.core
    const workspaceCore = (
      core['workspace'] && typeof core['workspace'] === 'object' ? core['workspace'] : {}
    ) as Record<string, unknown>
    const stamp = new Date().toISOString()

    // ---- 1. 工作区记录（已存在就合并，不覆盖本机记忆） ----
    let record = this.workspaceRecord(path)
    if (!record) {
      record = {
        path,
        name: input.workspaceName || input.manifest.workspace.name || path,
        addedAt: stamp,
        lastOpenedAt: stamp,
        memory: [],
        profiles: [],
        runs: [],
      }
      this.state.workspaces.push(record)
    }
    const mergeList = <T extends { id: string }>(current: T[], incoming: unknown): T[] => {
      if (!Array.isArray(incoming)) return current
      const seen = new Set(current.map((entry) => entry.id))
      const merged = [...current]
      for (const entry of incoming as T[]) {
        if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') continue
        if (seen.has(entry.id)) continue
        seen.add(entry.id)
        merged.push(entry)
      }
      return merged
    }
    record.memory = mergeList(record.memory, workspaceCore['memory'])
    record.profiles = mergeList(record.profiles, workspaceCore['profiles'])
    record.runs = mergeList(record.runs, workspaceCore['runs'])

    // ---- 2. 设置与密钥 ----
    let settingsApplied = false
    let secretsApplied = 0
    const rawSettings = core['settings']
    if (scope.settings && rawSettings && typeof rawSettings === 'object') {
      const patch = portableSettingsPatch(rawSettings)
      // 包里没有邮箱地址时不要清掉本机已经配好的那个。
      if (!patch.reflectEmailTo) delete patch.reflectEmailTo
      if (input.secrets?.testCaptcha) patch.testCaptcha = input.secrets.testCaptcha
      if (input.secrets?.smtpPassword) patch.reflectSmtpPassword = input.secrets.smtpPassword
      await this.updateSettings(patch)
      settingsApplied = true
      if (input.secrets?.testCaptcha) secretsApplied += 1
      if (input.secrets?.smtpPassword) secretsApplied += 1
      secretsApplied += await this.mergePackModelResources(rawSettings, input.secrets)
      secretsApplied += await this.mergePackQuickCommands(core['quickCommands'])
      secretsApplied += await this.mergePackReflectionReports(core['reflectionReports'])
      // 旧版只有单密钥：只有在没有任何模型资源时才补上，避免覆盖当前资源的 key。
      if (input.secrets?.apiKey && !this.sessionResource()) {
        this.setApiKey(input.secrets.apiKey)
        secretsApplied += 1
      }
    }

    // ---- 3. 会话 ----
    const plan = planSessionImport({
      payloads: input.sessions,
      fromPath: input.manifest.workspace.path,
      toPath: path,
      taken: new Set(this.state.sessions.map((session) => session.id)),
    })
    for (const session of plan.sessions) this.state.sessions.push(this.track(session))
    if (plan.skipped.length) warnings.push(`跳过了 ${plan.skipped.length} 个无法解析的会话`)

    // ---- 4. 定时任务（sessionId 跟着重映射，过期的一次性任务丢弃） ----
    let scheduledApplied = 0
    const rawScheduled = Array.isArray(core['scheduled']) ? core['scheduled'] : []
    const importedIds = new Set(plan.sessions.map((session) => session.id))
    for (const raw of rawScheduled) {
      if (!raw || typeof raw !== 'object') continue
      const entry = raw as Record<string, unknown>
      const sessionId = typeof entry['sessionId'] === 'string'
        ? (plan.idMap[entry['sessionId']] ?? entry['sessionId'])
        : ''
      if (!sessionId || !importedIds.has(sessionId)) continue
      const task = sanitizeScheduledTask({ ...entry, sessionId })
      if (!task) continue
      if (task.kind === 'once' && task.nextRunAt <= new Date().toISOString()) {
        warnings.push('跳过了一个已经过期的一次性定时任务')
        continue
      }
      const id = this.state.scheduled.some((existing) => existing.id === task.id)
        ? randomUUID()
        : task.id
      this.state.scheduled.push({ ...task, id })
      scheduledApplied += 1
    }
    if (this.state.scheduled.length > MAX_SCHEDULED_RUNS) {
      this.state.scheduled = this.state.scheduled.slice(-MAX_SCHEDULED_RUNS)
    }
    // 同 createSession 的上限：一个工作区的会话不能无限增长。
    const owned = this.state.sessions.filter((session) => session.workspacePath === path)
    if (owned.length > MAX_IMPORTED_WORKSPACE_SESSIONS) {
      const overflow = owned
        .filter((session) => !this.isRunning(session.id))
        .slice(0, owned.length - MAX_IMPORTED_WORKSPACE_SESSIONS)
      const drop = new Set(overflow.map((session) => session.id))
      this.state.sessions = this.state.sessions.filter((session) => !drop.has(session.id))
      this.state.scheduled = this.state.scheduled.filter((task) => !drop.has(task.sessionId))
    }

    this.state.activeWorkspace = path
    this.state.activeSession = plan.sessions[0]?.id ?? this.state.activeSession
    await this.save()

    return {
      sessions: plan.sessions.length,
      scheduled: scheduledApplied,
      files: 0,
      checkpoints: 0,
      secretsApplied,
      settingsApplied,
      warnings,
    }
  }

  /**
   * 合并包里的模型资源并挂上密钥。
   *
   * `applyModelResources` 是整体替换语义，所以入参必须是「本机现有 + 包里的」，
   * 少一个就会把本机资源删掉。返回写回的密钥条数。
   */
  private async mergePackModelResources(raw: unknown, secrets: WorkspaceSecrets | null): Promise<number> {
    const record = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const incoming = Array.isArray(record['modelResources'])
      ? (record['modelResources'] as Array<Record<string, unknown>>)
      : []
    if (!incoming.length) return 0
    const inputs: ModelResourceInput[] = this.modelResources().map((resource) => ({
      id: resource.id,
      label: resource.label,
      baseUrl: resource.baseUrl,
      model: resource.model,
      tag: resource.tag,
      enabled: resource.enabled,
    }))
    const taken = new Set(inputs.map((entry) => entry.id!))
    let applied = 0
    for (const entry of incoming) {
      const baseUrl = typeof entry['baseUrl'] === 'string' ? entry['baseUrl'] : ''
      const model = typeof entry['model'] === 'string' ? entry['model'] : ''
      if (!baseUrl || !model) continue
      const sourceId = typeof entry['id'] === 'string' ? entry['id'] : ''
      const id = sourceId && !taken.has(sourceId) ? sourceId : randomUUID()
      taken.add(id)
      const key = secretsForResource(sourceId, secrets)
      inputs.push({
        id,
        label: typeof entry['label'] === 'string' && entry['label'].trim() ? entry['label'] : model,
        baseUrl,
        model,
        tag: typeof entry['tag'] === 'string' ? entry['tag'] : '',
        enabled: entry['enabled'] !== false,
        ...(key ? { apiKey: key } : {}),
      })
      if (key) applied += 1
    }
    await this.updateSettings({ modelResources: inputs })
    // 角色选择：包里指向的资源都已存在时才照搬，否则交给 normalizeModelSelection 兜底。
    const ids = new Set(this.state.settings.modelResources.map((resource) => resource.id))
    const selection: SettingsUpdate = {}
    const sessionModelId = typeof record['sessionModelId'] === 'string' ? record['sessionModelId'] : ''
    if (sessionModelId && ids.has(sessionModelId)) selection.sessionModelId = sessionModelId
    const reviewModelId = typeof record['reviewModelId'] === 'string' ? record['reviewModelId'] : ''
    if (reviewModelId && ids.has(reviewModelId)) selection.reviewModelId = reviewModelId
    const evaluation = Array.isArray(record['evaluationModelIds'])
      ? (record['evaluationModelIds'] as unknown[]).filter(
          (id): id is string => typeof id === 'string' && ids.has(id),
        )
      : []
    if (evaluation.length) selection.evaluationModelIds = evaluation
    if (Object.keys(selection).length) await this.updateSettings(selection)
    return applied
  }

  /** 快速指令：包里带了自己的列表才替换，空数组也算「用户清空了」。 */
  private async mergePackQuickCommands(raw: unknown): Promise<number> {
    if (!Array.isArray(raw)) return 0
    await this.saveQuickCommands(
      raw
        .filter((item): item is QuickCommandInput => Boolean(item) && typeof item === 'object')
        .map((item) => ({ content: String((item as { content?: unknown }).content ?? '') })),
    )
    return 0
  }

  /** 自愈记录，新的在前。 */
  selfHealRecords(): SelfHealRecord[] {
    return [...this.state.selfHealRecords]
  }

  /**
   * 落一条自愈记录。同一 id 再次写入视为更新（修复会话结束时改状态），
   * 所以先按 id 去重再插到最前面：记录是账本，状态变化不该产生两份。
   */
  async addSelfHealRecord(record: SelfHealRecord): Promise<SelfHealRecord[]> {
    const rest = this.state.selfHealRecords.filter((entry) => entry.id !== record.id)
    this.state.selfHealRecords = [record, ...rest].slice(0, MAX_SELF_HEAL_RECORDS)
    await this.writeSnapshot()
    return this.selfHealRecords()
  }

  /** 只改状态相关的字段，避免调用方漏带计划/诊断。 */
  async updateSelfHealRecord(
    id: string,
    patch: Partial<Pick<SelfHealRecord, 'status' | 'healSessionId' | 'attempts' | 'finishedAt' | 'outcome' | 'diagnose' | 'plan' | 'files'>>,
  ): Promise<SelfHealRecord | null> {
    const index = this.state.selfHealRecords.findIndex((entry) => entry.id === id)
    if (index < 0) return null
    const next: SelfHealRecord = { ...this.state.selfHealRecords[index]!, ...patch }
    this.state.selfHealRecords = this.state.selfHealRecords.map((entry, at) =>
      at === index ? next : entry,
    )
    await this.writeSnapshot()
    return next
  }

  async clearSelfHealRecords(): Promise<void> {
    this.state.selfHealRecords = []
    await this.writeSnapshot()
  }

  /** 反思报告是快照日志：按 id 去重后追加，不覆盖本机更早的报告。 */
  private async mergePackReflectionReports(raw: unknown): Promise<number> {
    if (!Array.isArray(raw) || !raw.length) return 0
    const existing = new Set(this.state.reflectionReports.map((report) => report.id))
    const incoming = (raw as ReflectionReport[]).filter(
      (report) => report && typeof report.id === 'string' && !existing.has(report.id),
    )
    if (!incoming.length) return 0
    this.state.reflectionReports = [...incoming, ...this.state.reflectionReports].slice(
      0,
      MAX_REFLECTION_REPORTS,
    )
    return 0
  }

  /**
   * 质量闸门的状态。候选版本记在工作区维度（每个项目自己的质量基线），
   * 所以这里按路径过滤，而不是像进化周期那样全量返回。
   */
  qualityState(path: string): QualityState {
    const all = this.state.quality
    return {
      metricSet: all.metricSet,
      baseline: all.baseline,
      candidates: all.candidates.filter((candidate) => candidate.workspacePath === path),
    }
  }

  /** 替换指标集并把版本号推进一步（调优与人工重置都走这里）。 */
  async setQualityMetricSet(metricSet: QualityState['metricSet']): Promise<void> {
    this.state.quality.metricSet = metricSet
    await this.save()
  }

  async setQualityBaseline(score: QualityState['baseline']): Promise<void> {
    this.state.quality.baseline = score
    await this.save()
  }

  /** 新候选排在最前，总数封顶避免状态文件无限膨胀。 */
  async addQualityCandidate(candidate: QualityCandidate): Promise<QualityCandidate> {
    const cleaned = sanitizeQualityState({
      metricSet: this.state.quality.metricSet,
      candidates: [candidate, ...this.state.quality.candidates],
    }).candidates.find((entry) => entry.id === candidate.id)
    if (!cleaned) throw new Error('Invalid quality candidate')
    this.state.quality.candidates = [
      cleaned,
      ...this.state.quality.candidates.filter((entry) => entry.id !== cleaned.id),
    ].slice(0, 40)
    await this.save()
    return cleaned
  }

  async updateQualityCandidate(
    id: string,
    patch: Partial<QualityCandidate>,
  ): Promise<QualityCandidate> {
    const current = this.state.quality.candidates.find((entry) => entry.id === id)
    if (!current) throw new Error('质量候选不存在')
    const next: QualityCandidate = {
      ...current,
      ...patch,
      id: current.id,
      workspacePath: current.workspacePath,
      createdAt: current.createdAt,
    }
    const cleaned =
      sanitizeCandidate(next) ?? (() => {
        throw new Error('Invalid quality candidate')
      })()
    this.state.quality.candidates = this.state.quality.candidates.map((entry) =>
      entry.id === id ? cleaned : entry,
    )
    await this.save()
    return cleaned
  }

  /** 版本号按工作区独立递增，铃声里显示「第 N 个候选」。 */
  nextQualityVersion(workspacePath: string): number {
    const versions = this.state.quality.candidates
      .filter((candidate) => candidate.workspacePath === workspacePath)
      .map((candidate) => candidate.version)
    return versions.length === 0 ? 1 : Math.max(...versions) + 1
  }

  evolutionState(workspacePath: string): EvolutionState {
    return {
      policy: { ...this.state.evolutionPolicy },
      policyVersions: this.state.evolutionPolicyVersions.map((version) => ({ ...version })),
      // The full history goes out; the panel decides what to show first.
      cycles: this.state.evolutionCycles
        .filter((cycle) => cycle.workspacePath === workspacePath)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
      // The suite revision in force: the shipped one until adaptation adds a
      // revision, then that one. A verdict measured against the older revision
      // must be shown as stale, otherwise pressing the suite changes nothing the
      // user can see.
      benchmarkSuiteVersion: Math.max(BENCHMARK_SUITE_VERSION, this.state.benchmarkAdapt.version),
    }
  }

  evolutionPolicy(): EvolutionPolicy {
    return { ...this.state.evolutionPolicy }
  }

  activeProfile(workspacePath: string): ProfileVersion | null {
    return this.workspaceRecord(workspacePath)?.profiles.find((profile) => profile.status === 'active') ?? null
  }

  globalProfiles(): ProfileVersion[] {
    return [...this.state.globalProfiles].sort((a, b) => b.version - a.version)
  }

  globalProfile(profileId: string): ProfileVersion | undefined {
    return this.state.globalProfiles.find((profile) => profile.id === profileId)
  }

  activeGlobalProfile(): ProfileVersion | null {
    return this.state.globalProfiles.find((profile) => profile.status === 'active') ?? null
  }

  runs(workspacePath: string): RunRecord[] {
    return this.workspaceRecord(workspacePath)?.runs ?? []
  }

  run(workspacePath: string, runId: string): RunRecord | undefined {
    return this.workspaceRecord(workspacePath)?.runs.find((run) => run.id === runId)
  }

  async startRun(workspacePath: string, run: RunRecord): Promise<void> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    workspace.runs.unshift(run)
    workspace.runs = workspace.runs.slice(0, 200)
    await this.save()
  }

  async finishRun(workspacePath: string, runId: string, patch: Partial<RunRecord>): Promise<void> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) return
    const run = workspace.runs.find((entry) => entry.id === runId)
    if (!run) return
    Object.assign(run, patch)
    await this.save()
  }

  async setFeedback(
    workspacePath: string,
    runId: string,
    feedback: RunFeedback,
  ): Promise<RunRecord | null> {
    const run = this.workspaceRecord(workspacePath)?.runs.find((entry) => entry.id === runId)
    if (!run) return null
    run.feedback = feedback
    await this.save()
    return run
  }

  evidence(workspacePath: string, limit = 30): ProfileEvidence {
    const runs = this.runs(workspacePath).slice(0, limit)
    const failures = runs.filter(
      (run) => run.status === 'failed' || run.status === 'interrupted' || run.status === 'max_steps',
    ).length
    const positive = runs.filter((run) => run.feedback?.rating === 'up').length
    const negative = runs.filter((run) => run.feedback?.rating === 'down').length
    const verified = runs.filter(
      (run) => (run.filesChanged ?? 0) > 0 && run.checked === true,
    ).length
    return {
      runs: runs.length,
      failures,
      avgSteps: runs.length
        ? Math.round((runs.reduce((total, run) => total + run.steps, 0) / runs.length) * 10) / 10
        : 0,
      avgTokens: runs.length
        ? Math.round(runs.reduce((total, run) => total + run.totalTokens, 0) / runs.length)
        : 0,
      positive,
      negative,
      verified,
    }
  }

  async createProfileDraft(
    workspacePath: string,
    input: {
      promptAddendum: string
      rationale: string
      source: ProfileVersion['source']
      strategy?: ProfileStrategy
      evidence?: ProfileEvidence
      explanation?: ProfileExplanation
      /**
       * Variant this draft mutates. The loop samples it from the measured
       * archive, so it is not always the version currently in force.
       */
      basedOnVersion?: number
    },
  ): Promise<ProfileVersion> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    const addendum = input.promptAddendum.replace(/\r\n/g, '\n').trim()
    if (!addendum) throw new Error('The proposed operating rules are empty')
    if (addendum.length > 4_000) throw new Error('The proposed operating rules exceed 4000 characters')
    if (SECRET_PATTERN.test(addendum) || SECRET_PATTERN.test(input.rationale)) {
      throw new Error('The proposal appears to contain a credential; drafts cannot store secrets')
    }
    if (WEAKEN_PATTERN.test(addendum)) {
      throw new Error('The proposal appears to weaken safety or approval rules; it was rejected')
    }
    // A new draft should refine existing rules, not silently replace them.
    const active = workspace.profiles.find((profile) => profile.status === 'active')
    if (active && active.promptAddendum.trim() === addendum) {
      throw new Error('The proposal is identical to the active profile')
    }
    const version = Math.max(0, ...workspace.profiles.map((profile) => profile.version)) + 1
    // An explicit parent wins so a draft branched from an older archive variant
    // records the lineage it actually came from; otherwise fall back to the
    // incumbent exactly as before.
    const requestedParent =
      typeof input.basedOnVersion === 'number' &&
      workspace.profiles.some((profile) => profile.version === input.basedOnVersion)
        ? input.basedOnVersion
        : null
    const basedOnVersion =
      requestedParent ?? (active && active.version < version ? active.version : null)
    const profile: ProfileVersion = {
      id: randomUUID(),
      version,
      status: 'draft',
      promptAddendum: addendum,
      scope: 'workspace',
      strategy: {
        ...(typeof input.strategy?.maxSteps === 'number'
          ? { maxSteps: clampNumber(input.strategy.maxSteps, 200, 20, 500) }
          : {}),
        ...(typeof input.strategy?.temperature === 'number'
          ? { temperature: clampNumber(input.strategy.temperature, 0.2, 0, 1) }
          : {}),
      },
      rationale: input.rationale.trim().slice(0, 4_000),
      source: input.source,
      evidence: input.evidence ?? this.evidence(workspacePath),
      ...(input.explanation ? { explanation: input.explanation } : {}),
      ...(basedOnVersion !== null ? { basedOnVersion } : {}),
      createdAt: now(),
    }
    workspace.profiles.unshift(profile)
    // Keep measured winners and undecided drafts alive; drop the oldest variants
    // that never proved anything rather than the oldest ancestors of everything.
    workspace.profiles = pruneProfiles(workspace.profiles)
    await this.save()
    return profile
  }

  /** Attach or refresh the plain-language explanation of a workspace draft. */
  async setProfileExplanation(
    workspacePath: string,
    profileId: string,
    explanation: ProfileExplanation,
  ): Promise<ProfileVersion> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    const profile = workspace.profiles.find((entry) => entry.id === profileId)
    if (!profile) throw new Error('Profile not found')
    profile.explanation = explanation
    await this.save()
    return profile
  }

  async setProfileReview(
    workspacePath: string,
    profileId: string,
    review: ProfileReview,
  ): Promise<ProfileVersion> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    const profile = workspace.profiles.find((entry) => entry.id === profileId)
    if (!profile) throw new Error('Profile not found')
    profile.review = review
    await this.save()
    return profile
  }

  async activateProfile(
    workspacePath: string,
    profileId: string,
    options: { auto?: boolean } = {},
  ): Promise<ProfileVersion> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    const profile = workspace.profiles.find((entry) => entry.id === profileId)
    if (!profile) throw new Error('Profile not found')
    if (profile.status === 'active') return profile
    for (const entry of workspace.profiles) {
      if (entry.status === 'active') {
        entry.status = 'retired'
        entry.retiredAt = now()
      }
    }
    profile.status = 'active'
    profile.activatedAt = now()
    profile.retiredAt = undefined
    profile.autoActivated = options.auto === true
    await this.save()
    return profile
  }

  async rollbackProfile(workspacePath: string): Promise<ProfileVersion | null> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    const active = workspace.profiles.find((profile) => profile.status === 'active')
    const previous = workspace.profiles
      .filter((profile) => profile.status === 'retired' && profile.activatedAt)
      .sort((a, b) => (b.activatedAt ?? '').localeCompare(a.activatedAt ?? ''))[0]
    if (!previous) return null
    if (active) {
      active.status = 'retired'
      active.retiredAt = now()
      active.activatedAt = undefined
    }
    previous.status = 'active'
    previous.activatedAt = now()
    previous.retiredAt = undefined
    await this.save()
    return previous
  }

  /** Retire the active profile without falling back to an older version. */
  async deactivateProfile(workspacePath: string): Promise<ProfileVersion | null> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    const active = workspace.profiles.find((profile) => profile.status === 'active')
    if (!active) return null
    active.status = 'retired'
    active.retiredAt = now()
    active.activatedAt = undefined
    active.autoActivated = false
    await this.save()
    return active
  }

  async deleteProfile(workspacePath: string, profileId: string): Promise<void> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    const profile = workspace.profiles.find((entry) => entry.id === profileId)
    if (!profile) return
    if (profile.status === 'active') throw new Error('Deactivate the profile before deleting it')
    workspace.profiles = workspace.profiles.filter((entry) => entry.id !== profileId)
    await this.save()
  }

  async createGlobalProfileDraft(input: {
    promptAddendum: string
    rationale: string
    source: ProfileVersion['source']
    strategy?: ProfileStrategy
    evidence?: ProfileEvidence
    explanation?: ProfileExplanation
  }): Promise<ProfileVersion> {
    const addendum = input.promptAddendum.replace(/\r\n/g, '\n').trim()
    if (!addendum) throw new Error('The proposed operating rules are empty')
    if (addendum.length > 4_000) throw new Error('The proposed operating rules exceed 4000 characters')
    if (SECRET_PATTERN.test(addendum) || SECRET_PATTERN.test(input.rationale)) {
      throw new Error('The proposal appears to contain a credential; drafts cannot store secrets')
    }
    if (WEAKEN_PATTERN.test(addendum)) {
      throw new Error('The proposal appears to weaken safety or approval rules; it was rejected')
    }
    const active = this.activeGlobalProfile()
    if (active && active.promptAddendum.trim() === addendum) {
      throw new Error('The proposal is identical to the active global profile')
    }
    const version =
      Math.max(0, ...this.state.globalProfiles.map((profile) => profile.version)) + 1
    const profile: ProfileVersion = {
      id: randomUUID(),
      version,
      status: 'draft',
      promptAddendum: addendum,
      scope: 'global',
      strategy: {
        ...(typeof input.strategy?.maxSteps === 'number'
          ? { maxSteps: clampNumber(input.strategy.maxSteps, 200, 20, 500) }
          : {}),
        ...(typeof input.strategy?.temperature === 'number'
          ? { temperature: clampNumber(input.strategy.temperature, 0.2, 0, 1) }
          : {}),
      },
      rationale: input.rationale.trim().slice(0, 4_000),
      source: input.source,
      evidence: input.evidence ?? {
        runs: 0,
        failures: 0,
        avgSteps: 0,
        avgTokens: 0,
        positive: 0,
        negative: 0,
      },
      ...(input.explanation ? { explanation: input.explanation } : {}),
      ...(active && active.version < version ? { basedOnVersion: active.version } : {}),
      createdAt: now(),
    }
    this.state.globalProfiles.unshift(profile)
    this.state.globalProfiles = this.state.globalProfiles.slice(0, 40)
    await this.save()
    return profile
  }

  async setGlobalProfileExplanation(
    profileId: string,
    explanation: ProfileExplanation,
  ): Promise<ProfileVersion> {
    const profile = this.globalProfile(profileId)
    if (!profile) throw new Error('Global profile not found')
    profile.explanation = explanation
    await this.save()
    return profile
  }

  async setGlobalProfileReview(profileId: string, review: ProfileReview): Promise<ProfileVersion> {
    const profile = this.globalProfile(profileId)
    if (!profile) throw new Error('Global profile not found')
    profile.review = review
    await this.save()
    return profile
  }

  async activateGlobalProfile(profileId: string): Promise<ProfileVersion> {
    const profile = this.globalProfile(profileId)
    if (!profile) throw new Error('Global profile not found')
    if (profile.status === 'active') return profile
    for (const entry of this.state.globalProfiles) {
      if (entry.status === 'active') {
        entry.status = 'retired'
        entry.retiredAt = now()
      }
    }
    profile.status = 'active'
    profile.activatedAt = now()
    profile.retiredAt = undefined
    await this.save()
    return profile
  }

  async rollbackGlobalProfile(): Promise<ProfileVersion | null> {
    const active = this.activeGlobalProfile()
    const previous = this.state.globalProfiles
      .filter((profile) => profile.status === 'retired' && profile.activatedAt)
      .sort((a, b) => (b.activatedAt ?? '').localeCompare(a.activatedAt ?? ''))[0]
    if (!previous) return null
    if (active) {
      active.status = 'retired'
      active.retiredAt = now()
      active.activatedAt = undefined
    }
    previous.status = 'active'
    previous.activatedAt = now()
    previous.retiredAt = undefined
    await this.save()
    return previous
  }

  async deleteGlobalProfile(profileId: string): Promise<void> {
    const profile = this.globalProfile(profileId)
    if (!profile) return
    if (profile.status === 'active') throw new Error('Deactivate the global profile before deleting it')
    this.state.globalProfiles = this.state.globalProfiles.filter((entry) => entry.id !== profileId)
    await this.save()
  }

  /**
   * Store a meta-evolution proposal. Every field is clamped, so the proposal
   * can change cadence and strictness but cannot disable the review gate.
   */
  async createEvolutionPolicyDraft(input: {
    policy: EvolutionPolicy
    rationale: string
    evidence?: ProfileEvidence
  }): Promise<EvolutionPolicyVersion> {
    const policy = sanitizeEvolutionPolicy(input.policy, this.state.evolutionPolicy)
    const rationale = input.rationale.replace(/\r\n/g, '\n').trim().slice(0, 4_000)
    if (!rationale) throw new Error('The evolution-policy proposal needs a rationale')
    if (SECRET_PATTERN.test(rationale)) {
      throw new Error('The proposal appears to contain a credential; drafts cannot store secrets')
    }
    if (evolutionPolicyKey(policy) === evolutionPolicyKey(this.state.evolutionPolicy)) {
      throw new Error('The proposed evolution policy is identical to the active policy')
    }
    const version =
      Math.max(0, ...this.state.evolutionPolicyVersions.map((entry) => entry.version)) + 1
    const draft: EvolutionPolicyVersion = {
      id: randomUUID(),
      version,
      status: 'draft',
      policy,
      rationale,
      evidence: input.evidence ?? this.aggregateEvidenceForPolicy(),
      createdAt: now(),
    }
    this.state.evolutionPolicyVersions.unshift(draft)
    // No automatic trimming: a version disappears only when the user clears it.
    await this.save()
    return draft
  }

  async setEvolutionPolicyReview(
    id: string,
    review: ProfileReview,
  ): Promise<EvolutionPolicyVersion> {
    const draft = this.state.evolutionPolicyVersions.find((entry) => entry.id === id)
    if (!draft) throw new Error('Evolution policy version not found')
    draft.review = review
    await this.save()
    return draft
  }

  async activateEvolutionPolicy(id: string): Promise<EvolutionPolicyVersion> {
    const version = this.state.evolutionPolicyVersions.find((entry) => entry.id === id)
    if (!version) throw new Error('Evolution policy version not found')
    if (version.status === 'active') return version
    for (const entry of this.state.evolutionPolicyVersions) {
      if (entry.status === 'active') {
        entry.status = 'retired'
        entry.retiredAt = now()
      }
    }
    version.status = 'active'
    version.activatedAt = now()
    version.retiredAt = undefined
    this.state.evolutionPolicy = { ...version.policy, updatedAt: now() }
    await this.save()
    return version
  }

  async rollbackEvolutionPolicy(): Promise<EvolutionPolicyVersion | null> {
    const active = this.state.evolutionPolicyVersions.find((entry) => entry.status === 'active')
    const previous = this.state.evolutionPolicyVersions
      .filter((entry) => entry.status === 'retired' && entry.activatedAt)
      .sort((a, b) => (b.activatedAt ?? '').localeCompare(a.activatedAt ?? ''))[0]
    if (!previous) return null
    if (active) {
      active.status = 'retired'
      active.retiredAt = now()
    }
    previous.status = 'active'
    previous.activatedAt = now()
    previous.retiredAt = undefined
    this.state.evolutionPolicy = { ...previous.policy, updatedAt: now() }
    await this.save()
    return previous
  }

  async addEvolutionCycle(cycle: EvolutionCycle): Promise<EvolutionCycle> {
    const stored = sanitizeEvolutionCycle(cycle)
    if (!stored) throw new Error('Invalid evolution cycle')
    this.state.evolutionCycles.unshift(stored)
    // Kept until the user clears the history; see clearEvolutionHistory().
    await this.save()
    return stored
  }

  /**
   * The only path that removes evolution records. Cycles all go, retired policy
   * versions all go, and the version currently in force stays: dropping it would
   * silently fall back to built-in defaults, which is not what "clear history"
   * asks for.
   */
  async clearEvolutionHistory(): Promise<void> {
    this.state.evolutionCycles = []
    this.state.evolutionPolicyVersions = this.state.evolutionPolicyVersions.filter(
      (version) => version.status === 'active',
    )
    await this.save()
  }

  /** Aggregate evidence used when a meta proposal does not carry its own. */
  private aggregateEvidenceForPolicy(): ProfileEvidence {
    let runs = 0
    let failures = 0
    let steps = 0
    let tokens = 0
    let positive = 0
    let negative = 0
    let verified = 0
    for (const workspace of this.state.workspaces) {
      const evidence = this.evidence(workspace.path)
      runs += evidence.runs
      failures += evidence.failures
      steps += evidence.avgSteps * evidence.runs
      tokens += evidence.avgTokens * evidence.runs
      positive += evidence.positive
      negative += evidence.negative
      verified += evidence.verified ?? 0
    }
    return {
      runs,
      failures,
      avgSteps: runs ? Math.round((steps / runs) * 10) / 10 : 0,
      avgTokens: runs ? Math.round(tokens / runs) : 0,
      positive,
      negative,
      verified,
    }
  }
}
