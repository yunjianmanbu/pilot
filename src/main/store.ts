import { app } from 'electron'
import { existsSync } from 'node:fs'
import {
  decryptSecret,
  encryptSecret,
  fileSecretBoxActive,
  resealLegacyPrefixedSecret,
  resealLegacySecret,
  secretStorageAvailable,
} from './local-secret'
import { mkdir, cp, readdir, realpath, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { normalizeModelTag } from '../shared/model-label'
import { evidenceCandidates } from './agent/evolution/evidence'
import { nextCronRun, replaceCronTime, requireCron } from '../shared/cron'
import type { BillingAccount } from './billing'
import { resolveLocale, AppLocale } from '../shared/i18n'
import type { ApiKeyState, ApprovalMode, BatchItem, BatchPlan, BatchPlanInput, ChangeComment, ChangeCommentSide, EvolutionCycle, EvolutionPolicy, EvolutionPolicyVersion, EvolutionState, JudgeProvider, JudgeProviderInput, MemoryCategory, MemoryEntry, ModelResource, ModelResourceInput, ModelSettingsView, MessageSearchFilter, MessageSearchHit, GlobalSynthesisReport, ProfileEvidence, ProfileExplanation, ProfileReview, ProfileStrategy, ProfileVersion, QualityCandidate, QualityState, QuickCommand, QuickCommandInput, ReviewReport, ReviewScope, RunFeedback, RunRecord, ScheduleKind, ScheduledTask, ScheduledTaskGroup, ScheduledTaskInput, Session, SessionKind, SessionSummary, SettingsUpdate, SettingsView, StoredMessage, TodoGroup, TodoItem, TodoPriority, WorkspaceDetail, WorkspaceSummary } from '../shared/types'
import { normalizeTodoPriority } from '../shared/todos'
import { appendBatchPlan, buildBatchPlan } from '../shared/batches'
import type { FavoriteFile, FavoriteFileInput } from '../shared/types'
import type { RemoteDispatchOutcome, Specialist, SpecialistDispatch, SpecialistDispatchInput, SpecialistInput } from '../shared/types'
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
import { MAX_RUNS_PER_WORKSPACE, RunsStorage, type RunsEvent } from './runs-store'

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
  sanitizeChangeComments,
  normalizeChangePath,
  CHANGE_COMMENT_LIMIT,
  CHANGE_COMMENT_LINE_LIMIT,
  CHANGE_COMMENT_TEXT_LIMIT,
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
  cleanWatchPath,
  sanitizeBenchmarkAdaptState,
  cleanTodoImages,
  cleanTodoReferences,
  TODO_MAX_IMAGES,
  TODO_MAX_REFERENCES,
  sanitizeSpecialist,
  sanitizeSpecialistDispatch,
  MAX_SPECIALIST_DISPATCHES,
  MAX_SPECIALISTS,
  MAX_SPECIALIST_DEPTH,
  sanitizeRemoteDispatch,
  validRemoteDispatchStatus,
  MAX_REMOTE_DISPATCHES,
} from './store-schema'
import type {
  BenchmarkAdaptState,
  PersistedRemoteDispatch,
  RemoteDispatchInput,
  RemoteDispatchStatus,
} from './store-schema'
import { MAX_FAVORITE_FILES } from './store-schema'

// 导出/导入包的接线。类型走 `import type`，避免把 jszip 拖进 store 的运行时依赖。
import { emptyWorkspaceSecrets } from '../shared/workspace-pack'
import type { WorkspacePackScope, WorkspaceSecrets } from '../shared/workspace-pack'
import type { WorkspacePackSnapshot } from './workspace-pack'
import { planSessionImport } from './workspace-pack-merge'
import type {
  WorkspacePackImportInput,
  WorkspacePackImportOutcome,
} from './workspace-pack-merge'

/** 与 `createSession` 里的裁剪阈值保持一致：一个工作区只留 200 个会话。 */
const MAX_IMPORTED_WORKSPACE_SESSIONS = 200

/**
 * 已回报的派单在本地保留多久（7 天）：过了就靠看板的「清理」入口删掉，
 * 未回报的交给用户自己决定（取消/重派/删除）。
 */
export const SPECIALIST_DISPATCH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

// 公开 API 仍在 store.ts 导出：调用方不需要知道内部怎么分层。
// 类型必须用 `export type`：打包器（rolldown）会按运行时导出解析，漏了就直接报
// MISSING_EXPORT，而 tsc 因为类型擦除发现不了。
export type { JudgeTarget } from './store-schema'
export {
  MAX_QUICK_COMMANDS,
  MAX_QUICK_COMMAND_CHARS,
  MAX_FAVORITE_FILES,
  MAX_PHONE_ROOTS,
  MAX_TEST_TARGETS,
  normalizeTestTarget,
  normalizeApprovalMode,
  sanitizeReviewScope,
  sanitizeReviewReport,
  MAX_MODEL_RESOURCES,
  MAX_EVALUATION_MODELS,
} from './store-schema'

/**
 * core 里不再写 runs：它们在 `runs/<hash>.jsonl` 里（见 `runs-store.ts`）。
 * 写 core 时剥掉这个字段，别的地方（内存里）仍然保留完整的数组。
 */
function withoutRuns(workspace: PersistedWorkspace): Omit<PersistedWorkspace, 'runs'> {
  const copy: Record<string, unknown> = { ...workspace }
  delete copy['runs']
  return copy as unknown as Omit<PersistedWorkspace, 'runs'>
}

/**
 * 工作区路径的比较键：Windows 存进来的可能是 `E:\\a` / `e:/a/`，
 * 同一个目录不能因为写法不同就当成两个。仅用于「是不是同一个目录」的判断。
 */
function workspacePathKey(path: string): string {
  return path.trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 当前 app 版本，用来给运行记录盖章（`RunRecord.appVersion`）。
 * 测试里的 electron `app` 桩可能没有 `getVersion`，取不到就返回空串（不写字段）。
 */
function processAppVersion(): string {
  try {
    const version = app.getVersion()
    return typeof version === 'string' ? version.trim() : ''
  } catch {
    return ''
  }
}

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
   * 账号绑定存在另一份文件里（全局账号库），会话启动的长驻进程由 runner 持有，
   * 两者都不在 core 里，所以各挂一个回调把它们一起摘掉。删除会话、移除工作区、
   * 单工作区超过上限时的敦古裁剪都会走这里：漏了哪条路，账号页就会显示指向
   * 不存在会话的幽灵绑定，进程条里也会挂着再也关不掉的进程。
   *
   * 多个宿主（账号库、进程管理器）各订一份，所以这里是列表不是单槽。
   */
  private readonly sessionsDropped: Array<(ids: string[]) => void> = []

  /** 由宿主在装配时挂上（账号库与进程不在 core 里，store 不知道它们的存不存在）。 */
  onSessionsDropped(handler: (ids: string[]) => void): void {
    this.sessionsDropped.push(handler)
  }

  private notifySessionsDropped(ids: Iterable<string>): void {
    const list = Array.from(ids)
    if (list.length === 0) return
    for (const handler of this.sessionsDropped) {
      try {
        handler(list)
      } catch {
        // 旁路清理失败不能把删会话本身搞成失败，也不能拦住下一个订阅者。
      }
    }
  }

  private state: PersistedState = defaults()
  /**
   * 跟着「人」走的目录（`~/.pilot`）。与 `root` 分开：会话、回退点、缓存属于
   * 这台机器与这个安装，留在 userData；全局指令这种「换机也带走」的放这里。
   * 未设置时退回 `root`，行为与迁移前一致。
   */
  private userHome: string | null = null
  private loaded = false
  /**
   * 运行记录外置（见 `runs-store.ts`）。
   *
   * `runsLoaded` 里的工作区表示「`runs/<hash>.jsonl` 已经是真相」，只有这些
   * 才会在写 core 时把 runs 剥掉。迁移失败的工作区留在外面，runs 继续随 core
   * 落盘——宁可 core 胖，也不能把记录丢了。
   */
  private runsStoreRef: RunsStorage | null = null
  private readonly runsLoaded = new Set<string>()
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

  /** 宿主启动时告知 `~/.pilot` 的位置（拿不到就不调，所有读取退回旧位置）。 */
  useUserHome(dir: string): void {
    const value = (dir ?? '').trim()
    this.userHome = value ? value : null
  }

  async load(): Promise<void> {
    if (this.loaded) return
    await this.readFromDisk()
    this.loaded = true
    this.sealPlaintextKeys()
    // macOS 从系统钥匙串切到本机文件密钥：加载时把旧的、能解开的密文重封一次
    // （迁移必须排在 sealPlaintextKeys 之后，先加密明文，再换掉钥匙串密文）。
    this.resealLegacySecrets()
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
    // 自升级的候选树是临时目录：脚本收尾时整目录已被删掉，登记再留着就白占工作区
    // 名额（上限 200），列表里还留一条点不开的条目。放在当前工作区修正之前，
    // 指向已删候选树的当前工作区才会落回剩下那一个。
    await this.pruneVanishedEvolveWorktrees()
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
    // 旧版本把 runs 和设置写在同一个 core 里：启动时一次性搬出去，随后的
    // `save()` 才会把 core 写瘦（剥 runs 只对已搬到文件的工作区生效）。
    await this.prepareRuns()
    await this.save()
  }

  private storage(): SessionStorage {
    if (!this.storageRef) this.storageRef = new SessionStorage(this.root ?? app.getPath('userData'))
    return this.storageRef
  }

  private runsStorage(): RunsStorage {
    if (!this.runsStoreRef) {
      this.runsStoreRef = new RunsStorage(this.root ?? app.getPath('userData'))
    }
    return this.runsStoreRef
  }

  /**
   * 首次把 core 里的 runs 迁到 `runs/<hash>.jsonl`。
   *
   * 只负责迁移，不往内存里填：真正的内容由 `ensureRuns()` 在第一次访问时读回
   * （懒加载，启动时不必解析所有工作区的文件）。写文件失败就保持原样，下一次
   * 启动再试——宁 core 胖，也不能把记录丢了。
   */
  private async prepareRuns(): Promise<void> {
    const storage = this.runsStorage()
    for (const workspace of this.state.workspaces) {
      if (workspace.runs.length === 0 || storage.existsSync(workspace.path)) continue
      try {
        await storage.writeAll(workspace.path, workspace.runs)
      } catch {
        // 迁移失败：文件仍然不存在，`writeSnapshot()` 继续把 runs 写进 core。
      }
    }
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
    if (!secretStorageAvailable()) return false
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
   * 把旧版用系统钥匙串（`electron.safeStorage`）封的密文改用本机文件密钥重封。
   *
   * macOS 上钥匙串条目按「哪个程序签的名」授权，每次升级换签名后读它都要重新
   * 授权；文件密钥只在数据目录里，升级不触发任何弹窗。能解开的旧密文就地重封，
   * 随后 `load()` 末尾的 `save()` 落盘；解不开的（钥匙串条目已丢、授权被拒）保持
   * 原样，仍由 `keyStateOf` 如实报「配过但本机解不开」。
   */
  private resealLegacySecrets(): boolean {
    if (!fileSecretBoxActive()) return false
    const settings = this.state.settings
    let changed = false
    const reseal = (cipher: string | null, plain: boolean): string | null => {
      if (!cipher || plain) return null
      const next = resealLegacySecret(cipher)
      if (!next || next === cipher) return null
      changed = true
      return next
    }
    const apiKey = reseal(settings.apiKeyCipher, settings.apiKeyPlain)
    if (apiKey) settings.apiKeyCipher = apiKey
    for (const resource of settings.modelResources) {
      const next = reseal(resource.keyCipher, resource.keyPlain)
      if (next) resource.keyCipher = next
    }
    for (const provider of settings.judgeProviders) {
      const next = reseal(provider.keyCipher, provider.keyPlain)
      if (next) provider.keyCipher = next
    }
    const captcha = reseal(settings.testCaptchaCipher, settings.testCaptchaPlain)
    if (captcha) settings.testCaptchaCipher = captcha
    const smtp = reseal(settings.reflectSmtpPasswordCipher, settings.reflectSmtpPasswordPlain)
    if (smtp) settings.reflectSmtpPasswordCipher = smtp
    for (const host of settings.remoteHosts) {
      const token = resealLegacyPrefixedSecret(host.tokenSealed)
      if (token) host.tokenSealed = token
      const keys = resealLegacyPrefixedSecret(host.keysSealed)
      if (keys) host.keysSealed = keys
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
      const from = Number.isFinite(previousVersion) ? previousVersion : 1
      // v2 switches Shell mode on by default, v3 turns the login item on.
      // Both flip the old default exactly once; users can still turn them off
      // afterwards without being overridden on the next launch.
      if (from < 2) state.settings.shellMode = true
      if (from < 3) state.settings.openAtLogin = true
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
      body = { messages: [], queue: [], todos: [], changeComments: [] }
      ref.loaded = true
      try {
        const parsed = sanitizeSession(this.storage().readSessionSync(entry.id))
        if (parsed) {
          body = {
            messages: parsed.messages,
            queue: parsed.queue,
            todos: parsed.todos,
            // 分批计划是分片正文键：漏在这里就等于「只写不读」，重启后
            // 界面上的「第 3/8 批」会退回「还没有分批计划」，自动推进也接不上。
            ...(parsed.batches ? { batches: parsed.batches } : {}),
            ...(parsed.changeComments ? { changeComments: parsed.changeComments } : {}),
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
      // runs 已在独立文件里：core 只写一份轻量副本，不再让每次保存都重写
      // 那几 MB 的 usageSteps。判断按**磁盘上有没有文件**而不是「内存里读过」：
      // 懒加载可能还没碰过某个工作区，但它的文件早就是真相了。
      workspaces: this.state.workspaces.map((workspace) =>
        this.runsStorage().existsSync(workspace.path) ? withoutRuns(workspace) : workspace,
      ),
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
      // 专员的职责记录是用户数据：不写进 core 就等于重启后目标、阶段、证据全丢，
      // 「围绕目标开展工作」变成每次对话都把目标重新问一遍。
      specialists: this.state.specialists,
      // 派单记录同样是用户数据：漏写这一行的话，专题板在重启后就空了，
      // 用户以为派出去的任务「消失了」（读侧 sanitizeSpecialistDispatches 只决定
      // 磁盘上有什么能读回来，写侧不写就永远是空的）。
      specialistDispatches: this.state.specialistDispatches,
      // 远程派单台账是控制端的用户数据：不写进 core 就等于重启后看不到派过什么。
      remoteDispatches: this.state.remoteDispatches,
      quickCommands: this.state.quickCommands,
      // 收藏的文件同样是用户数据：writeCore 收 Record<string, unknown>，
      // 漏一个键不报错，只是重启后收藏页变空。
      favoriteFiles: this.state.favoriteFiles.slice(0, MAX_FAVORITE_FILES),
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

  /**
   * 记忆的归属记录。
   *
   * 任务目录（「每个任务一个文件夹」产生的子目录）不是项目：它的记忆要写在父工作区上，
   * 否则每个任务都从头学一遍，用户换了一个任务就发现助手忘了他的偏好。
   */
  private memoryRecord(path: string): PersistedWorkspace | undefined {
    const record = this.workspaceRecord(path)
    if (!record) return undefined
    if (record.parentPath) return this.workspaceRecord(record.parentPath) ?? record
    return record
  }

  /**
   * 工作区记住的会话模型（新建任务用）。
   *
   * 用户在一个工作区里选过模型后，同工作区的下一个任务应当沿用它，而不是每建一个
   * 任务都退回系统默认。记忆只写在主工作区记录上（任务目录不单独记），资源被删除
   * 或禁用时当作没记住，回退到全局设置。
   */
  private workspaceDefaultModelId(parentPath: string): string {
    const remembered = this.memoryRecord(parentPath)?.sessionModelId ?? ''
    if (!remembered) return ''
    const resource = this.resourceById(remembered)
    return resource && resource.enabled ? remembered : ''
  }

  /** 一个主工作区连同它下面的全部任务目录。 */
  private workspacePathsOf(path: string): Set<string> {
    const paths = new Set([path])
    for (const workspace of this.state.workspaces) {
      if (workspace.parentPath === path) paths.add(workspace.path)
    }
    return paths
  }

  private keyOf(holder: { keyCipher: string | null; keyPlain: boolean }): string | null {
    if (!holder.keyCipher) return null
    try {
      const buffer = Buffer.from(holder.keyCipher, 'base64')
      return holder.keyPlain ? buffer.toString('utf8') : decryptSecret(buffer)
    } catch {
      return null
    }
  }

  /**
   * 密文在盘上却解不开时 `keyOf` 只能静默返回 null，界面就退化成「没配置密钥」。
   * 换机器、重装、系统凭据被重置都会命中，这里把「没配过」与「配过但本机解不开」
   * 分开，让设置页能说清为什么要重填。
   */
  private keyStateOf(holder: { keyCipher: string | null; keyPlain: boolean }): ApiKeyState {
    if (!holder.keyCipher) return 'none'
    return this.keyOf(holder) ? 'ok' : 'unreadable'
  }

  /** 当前会话所用资源的密钥状态；与 `getApiKey()` 同一来源。 */
  keyState(): ApiKeyState {
    const resource = this.sessionResource()
    if (resource) return this.keyStateOf(resource)
    const { apiKeyCipher, apiKeyPlain } = this.state.settings
    return this.keyStateOf({ keyCipher: apiKeyCipher, keyPlain: apiKeyPlain })
  }

  private setKeyOf(holder: { keyCipher: string | null; keyPlain: boolean }, key: string | null): void {
    if (!key) {
      holder.keyCipher = null
      holder.keyPlain = false
      return
    }
    if (secretStorageAvailable()) {
      holder.keyCipher = encryptSecret(key).toString('base64')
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
   * 选择同时记到该任务所属的主工作区：同工作区的下一个任务沿用它，
   * 不然每建一个任务都要重选一次模型。
   */
  async setSessionModel(sessionId: string, modelId: string): Promise<SessionSummary> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const next = typeof modelId === 'string' ? modelId.trim() : ''
    if (next && !this.resourceById(next)) throw new Error('指定的模型不存在')
    session.sessionModelId = next
    session.updatedAt = now()
    // 复盘会话是只读的且不参与工作区的日常编码，不把它的选择写成工作区默认，
    // 否则用户在复盘里换一次模型，下一个编码任务会莫名其妙地被带着走。
    const owner = session.kind === 'coding' ? this.memoryRecord(session.workspacePath) : undefined
    if (owner) {
      if (next) owner.sessionModelId = next
      else delete owner.sessionModelId
    }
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
      return decryptSecret(buffer)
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
        // 只报「有密文但读不出」，没配过的行不必多说一句。
        ...(key || !resource.keyCipher ? {} : { keyUnreadable: true }),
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
      return decryptSecret(buffer)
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
    if (secretStorageAvailable()) {
      this.state.settings.testCaptchaCipher = encryptSecret(value).toString('base64')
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
      return decryptSecret(buffer)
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
    if (secretStorageAvailable()) {
      this.state.settings.reflectSmtpPasswordCipher = encryptSecret(value).toString('base64')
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
      reasoningEffort: this.state.settings.reasoningEffort,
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
      allowFileWrites: this.state.settings.allowFileWrites,
      trustedCommands: [...this.state.settings.trustedCommands],
      classifierModel: this.state.settings.classifierModel,
      reviewModel: this.state.settings.reviewModel,
      sandboxMode: this.state.settings.sandboxMode,
      sandboxNetwork: this.state.settings.sandboxNetwork,
      sandboxAutoAllow: this.state.settings.sandboxAutoAllow,
      allowUnattendedBuild: this.state.settings.allowUnattendedBuild,
      fullAutonomy: this.state.settings.fullAutonomy,
      verificationWindow: this.state.settings.verificationWindow,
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
      checkpointEnabled: this.state.settings.checkpointEnabled,
      checkpointGranularity: this.state.settings.checkpointGranularity,
      checkpointIntervalMinutes: this.state.settings.checkpointIntervalMinutes,
      checkpointIgnore: [...this.state.settings.checkpointIgnore],
      checkpointScope: this.state.settings.checkpointScope,
      notifyDesktop: this.state.settings.notifyDesktop,
      openAtLogin: this.state.settings.openAtLogin,
      reapSessionProcesses: this.state.settings.reapSessionProcesses,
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
      globalInstructionsPath: join(
        this.userHome ?? this.root ?? app.getPath('userData'),
        'PILOT.md',
      ),
      theme: this.state.settings.theme,
      uiMode: this.state.settings.uiMode,
      fontSize: this.state.settings.fontSize,
      locale: this.state.settings.locale,
      systemLocale: app.getLocale(),
      hasKey: Boolean(key),
      keyState: this.keyState(),
      keyHint: key ? `••••${key.slice(-4)}` : '',
      modelResources: this.modelResources(),
      sessionModelId: this.state.settings.sessionModelId,
      evaluationModelIds: [...this.state.settings.evaluationModelIds],
      reviewModelId: this.state.settings.reviewModelId,
      judgeProviders: this.judgeProviders(),
      defaultWorkspacePath: this.state.settings.defaultWorkspacePath,
      taskFolderMode: this.state.settings.taskFolderMode,
    }
  }

  settings(): PersistedSettings {
    return { ...this.state.settings }
  }

  /** Effective UI language for main-process messages, resolved against the OS. */
  uiLocale(): AppLocale {
    return resolveLocale(this.state.settings.locale, app.getLocale())
  }

  /**
   * True when the user pinned the app language in Settings instead of letting it
   * follow the OS. A pinned value is an explicit instruction, so the answer
   * language follows it; in auto mode the answer follows the request language.
   */
  localePinned(): boolean {
    const setting = this.state.settings.locale
    return setting === 'zh-CN' || setting === 'en'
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
      .map((workspace) => {
        const paths = this.workspacePathsOf(workspace.path)
        return {
          path: workspace.path,
          name: workspace.name,
          addedAt: workspace.addedAt,
          lastOpenedAt: workspace.lastOpenedAt,
          sessionCount: this.state.sessions.filter((session) => paths.has(session.workspacePath))
            .length,
          hasMemory: workspace.memory.length > 0,
          ...(workspace.parentPath ? { parentPath: workspace.parentPath } : {}),
        }
      })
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
    // 重新配对同一台机器会换掉凭据，但用户给它起的名字要留下来。
    const previous = this.state.settings.remoteHosts.find(
      (entry) => entry.id === input.id || entry.deviceId === input.deviceId,
    )
    const alias = input.alias ?? previous?.alias
    const next = normalizeRemoteHosts([
      ...kept,
      { ...input, ...(alias ? { alias } : {}), addedAt: input.addedAt || now() },
    ])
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

  /** 写入某台远程主机的反控开关（由 remote-service 在对端确认后调用）。 */
  async setRemoteHostReverse(id: string, enabled: boolean): Promise<PersistedRemoteHost[]> {
    let changed = false
    this.state.settings.remoteHosts = this.state.settings.remoteHosts.map((entry) => {
      if (entry.id !== id) return entry
      if ((entry.reverse === true) === enabled) return entry
      changed = true
      return enabled ? { ...entry, reverse: true } : { ...entry, reverse: false }
    })
    if (changed) await this.save()
    return this.remoteHosts()
  }

  /**
   * 给远程主机改名（只改本机显示名，不影响对端）。传空字符串表示恢复显示
   * 对端自报的设备名。控制字符去掉后按 60 字符截断，与读侧白名单同一口径。
   */
  async renameRemoteHost(id: string, name: string): Promise<PersistedRemoteHost[]> {
    const clean = String(name ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 60)
    let found = false
    let changed = false
    this.state.settings.remoteHosts = this.state.settings.remoteHosts.map((entry) => {
      if (entry.id !== id) return entry
      found = true
      if ((entry.alias ?? '') === clean) return entry
      changed = true
      if (!clean) {
        const next = { ...entry }
        delete next.alias
        return next
      }
      return { ...entry, alias: clean }
    })
    if (!found) throw new Error('这台远程电脑不在列表里，可能已经被移除')
    if (changed) await this.save()
    return this.remoteHosts()
  }

  /**
   * 记下远程主机的局域网直连地址（接入码里的 `l` 或握手时对端自报的 `welcome.lan`）。
   * 传空字符串表示清掉。写盘后重启仍保留：读侧白名单在 `normalizeRemoteHosts`。
   */
  async setRemoteHostLanHint(id: string, lanHint: string): Promise<PersistedRemoteHost[]> {
    const clean = String(lanHint ?? '').trim().slice(0, 200)
    let found = false
    let changed = false
    this.state.settings.remoteHosts = this.state.settings.remoteHosts.map((entry) => {
      if (entry.id !== id) return entry
      found = true
      if ((entry.lanHint ?? '') === clean) return entry
      changed = true
      if (!clean) {
        const next = { ...entry }
        delete next.lanHint
        return next
      }
      return { ...entry, lanHint: clean }
    })
    if (!found) throw new Error('这台远程电脑不在列表里，可能已经被移除')
    if (changed) await this.save()
    return this.remoteHosts()
  }

  /** 派给远程 Pilot 的任务台账，新的在前。传 hostId 只看一台主机的。 */
  remoteDispatches(hostId?: string): PersistedRemoteDispatch[] {
    const key = (hostId ?? '').trim()
    return this.state.remoteDispatches
      .filter((entry) => !key || entry.hostId === key)
      .map((entry) => ({ ...entry }))
  }

  /**
   * 记一次远程派单：同一台主机的同一条会话只留一条记录。
   *
   * 复用同一条会话继续派活是最常见的情形，重复记会让台账出现一串「同一会话」
   * 的旧行，也让「上次派给哪条会话」的判断变得不确定。命中旧记录就原地更新
   * （给了的字段覆盖、没给的保留），时间推进到这一次，并挪到最前。
   */
  async recordRemoteDispatch(input: RemoteDispatchInput): Promise<PersistedRemoteDispatch> {
    const at = new Date().toISOString()
    const hostId = typeof input.hostId === 'string' ? input.hostId.trim() : ''
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    const existing =
      hostId && sessionId
        ? this.state.remoteDispatches.find(
            (entry) => entry.hostId === hostId && entry.sessionId === sessionId,
          )
        : undefined
    const clean = sanitizeRemoteDispatch({
      ...(existing ?? {}),
      ...(input.hostName !== undefined ? { hostName: input.hostName } : {}),
      ...(input.workspacePath !== undefined ? { workspacePath: input.workspacePath } : {}),
      ...(input.content !== undefined ? { content: input.content } : {}),
      hostId,
      sessionId,
      id: existing?.id || randomUUID(),
      status: input.status ?? existing?.status ?? 'sent',
      createdAt: at,
      updatedAt: at,
    })
    if (!clean) throw new Error('派单记录不完整：缺少远程主机或会话')
    const rest = this.state.remoteDispatches.filter((entry) => entry.id !== clean.id)
    this.state.remoteDispatches = [clean, ...rest].slice(0, MAX_REMOTE_DISPATCHES)
    await this.save()
    return { ...clean }
  }

  /** 更新一条台账的状态并推进 updatedAt；记录已不在时返回 false。 */
  async updateRemoteDispatchStatus(id: string, status: RemoteDispatchStatus): Promise<boolean> {
    const index = this.state.remoteDispatches.findIndex((entry) => entry.id === id)
    if (index < 0) return false
    const current = this.state.remoteDispatches[index]
    if (!current) return false
    const next: PersistedRemoteDispatch = {
      ...current,
      status: validRemoteDispatchStatus(status),
      updatedAt: new Date().toISOString(),
    }
    this.state.remoteDispatches = this.state.remoteDispatches.map((entry, at) =>
      at === index ? next : entry,
    )
    await this.save()
    return true
  }

  /** 清空台账；传 hostId 只清那台主机的记录。没有可清的记录时不写盘。 */
  async clearRemoteDispatches(hostId?: string): Promise<void> {
    const key = (hostId ?? '').trim()
    const next = key
      ? this.state.remoteDispatches.filter((entry) => entry.hostId !== key)
      : []
    if (next.length === this.state.remoteDispatches.length) return
    this.state.remoteDispatches = next
    await this.save()
  }

  async addWorkspace(
    pathInput: string,
    options: { activate?: boolean; name?: string } = {},
  ): Promise<WorkspaceSummary> {
    const info = await stat(pathInput)
    if (!info.isDirectory()) throw new Error('Selected path is not a directory')
    const path = await realpath(resolve(pathInput))
    // 应用目录的 basename 只是 id（`ledger`），调用方能用应用名（「储值台账」）时优先用它。
    const displayName = String(options.name ?? '').trim()
    const existing = this.workspaceRecord(path)
    if (existing) {
      existing.lastOpenedAt = now()
      if (displayName) existing.name = displayName
    } else {
      if (this.state.workspaces.filter((entry) => !entry.parentPath).length >= MAX_WORKSPACES) {
        throw new Error(`工作区数量已达上限（${MAX_WORKSPACES}）`)
      }
      this.state.workspaces.push({
        path,
        name: displayName || basename(path) || path,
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

  /**
   * 默认工作区：点「新建任务」不必先选文件夹的那个位置。
   *
   * 设置里为空时返回 null——启动时 `ensureDefaultWorkspace()` 已经保证
   * 这个字段会被填成系统默认目录，所以运行期读到的永远是确定的路径。
   */
  defaultWorkspacePath(): string | null {
    const configured = this.state.settings.defaultWorkspacePath.trim()
    if (!configured) return null
    const record = this.workspaceRecord(configured)
    if (!record || record.parentPath) return null
    return record.path
  }

  /**
   * 专员工位的根目录：`<文档>/Pilot/specialists`，与系统默认工作区同一棵树。
   *
   * 没有主仓库的专员（无归属的全能员工）在这里各占一个 `spec-<id>` 目录。
   * 以前这类专员借用「当前活动工作区」，于是所有专员和用户的项目共用一个目录：
   * 一个专员的半成品会出现在别人的工作区里，侧栏也会把它们混成同一个项目。
   *
   * 拿不到文档目录（非 Electron 环境、文档目录只读）时退回默认工作区下的
   * `specialists`；两者都没有返回空串，调用方给出「先填主仓库」的可读错误。
   */
  specialistDeskRoot(): string {
    try {
      const documents = String(app.getPath('documents') || '').trim()
      if (documents) return join(documents, 'Pilot', 'specialists')
    } catch {
      // 没有真的 Electron（单测）：退到默认工作区。
    }
    const fallback = this.defaultWorkspacePath()
    return fallback ? join(fallback, 'specialists') : ''
  }

  /**
   * 准备一个系统默认工作区。
   *
   * 默认工作区是 Pilot 自己的目录（调用方给成「文档 / Pilot」），不是用户在
   * 侧栏里添加的任何一个项目：那些目录各自属于某件事，拿最早添加的那个当默认，
   * 等于替用户决定「下次开工还写这个项目」，而这个决定只取决于他当初先添加了谁。
   *
   * 只有用户在设置里指定过的位置（`defaultWorkspacePinned`）才照用；其余情况
   * （新装机、字段为空、老版本自动挑出来的值）一律落到 Pilot 目录，目录不存在
   * 就建出来。目录建不出来（文档目录只读等）返回 null，调用方照常启动。
   */
  async ensureDefaultWorkspace(rootDir: string): Promise<string | null> {
    const settings = this.state.settings
    const configured = settings.defaultWorkspacePath.trim()
    if (configured && settings.defaultWorkspacePinned) {
      const record = this.workspaceRecord(configured)
      if (record && !record.parentPath) {
        // 登记过也要看磁盘：目录可能在两次启动之间被删掉。
        const info = await stat(record.path).catch(() => null)
        if (info?.isDirectory()) return record.path
      }
      const info = await stat(configured).catch(() => null)
      if (!record && info?.isDirectory()) {
        await this.addWorkspace(configured, { activate: !this.state.activeWorkspace })
        return configured
      }
      // 用户指定的目录已不在（换了机器、手动删了）：清掉记录，退回 Pilot 目录，
      // 不能让一个失效路径把每次启动都变成报错。清完立即落盘，否则后面任何一个
      // 提前 return 都会把这个失效值留到下次启动。
      settings.defaultWorkspacePath = ''
      settings.defaultWorkspacePinned = false
      await this.save()
    }
    if (!rootDir) return null
    // 用户亲手删掉了上一次系统准备的目录：不重建，把落点交回「当前工作区」。
    // 他重新在设置里指定默认位置时，这个标记会被清掉。
    if (settings.autoWorkspaceDeclined) return null
    try {
      await mkdir(rootDir, { recursive: true })
    } catch {
      return null
    }
    const path = await realpath(resolve(rootDir)).catch(() => resolve(rootDir))
    const existing = this.workspaceRecord(path)
    if (existing) {
      // 已经登记过（重启、或用户手动加过同一个目录）：只把设置指回它，不重复添加。
      settings.defaultWorkspacePath = existing.path
      settings.defaultWorkspacePinned = false
      await this.save()
      return existing.path
    }
    try {
      // 先写设置：`addWorkspace()` 内部的 save() 会把这份设置一起落盘。
      settings.defaultWorkspacePath = path
      settings.defaultWorkspacePinned = false
      await this.addWorkspace(path, { activate: !this.state.activeWorkspace })
      return path
    } catch {
      // 工作区数量到上限、或目录在这一瞬间消失：不能留下一份指向未登记目录的
      // 设置，否则设置页会显示一个点「新建任务」就报「工作区没打开」的路径。
      settings.defaultWorkspacePath = ''
      settings.defaultWorkspacePinned = false
      return null
    }
  }

  /**
   * 启动时把「当前打开的工作区」对齐到默认工作区。
   *
   * 用户对「默认工作区」的理解是「每次开应用都从这里开始」，而 store 记住的
   * `activeWorkspace` 是他上次浏览到的目录。两者不一致时，界面一开就停在别处，
   * 于是他点「新建任务」看到的落点和设置页承诺的不一样——渲染层在设置还没到手
   * 的那一刻会退回「当前工作区」，正好就是那个别处。启动时统一对齐一次，
   * 界面看到的当前工作区与新建任务的落点从此是同一个地方。
   *
   * **只有用户自己指定过的**默认工作区才拿来做这件事（`defaultWorkspacePinned`）。
   * 系统准备的 «文档 / Pilot» 只是一个空落点，开机就把人从正在做的项目里拉走
   * 更烦，而且它首次创建时已经由 `addWorkspace()` 设成了当前工作区。
   *
   * 只在默认工作区真的可用时动手：设置里没有、或它已经不登记/是任务子目录时
   * 返回 null，把当前工作区留在原处，免得把用户推进一个不存在的目录。
   */
  async alignStartupWorkspace(): Promise<string | null> {
    if (!this.state.settings.defaultWorkspacePinned) return null
    const preferred = this.defaultWorkspacePath()
    if (!preferred) return null
    if (this.state.activeWorkspace === preferred) return preferred
    this.state.activeWorkspace = preferred
    // 和 load() 同一条规则：当前会话不属于这个工作区就换成本工作区第一个会话，
    // 否则侧栏高亮一个分组、主区显示的却是另一个分组的会话。
    const activeSession = this.state.activeSession
      ? this.state.sessions.find((session) => session.id === this.state.activeSession)
      : null
    if (!activeSession || activeSession.workspacePath !== preferred) {
      this.state.activeSession = this.sessions(preferred)[0]?.id ?? null
    }
    await this.save()
    return preferred
  }

  /**
   * 换默认工作区位置：先复制、再校验、最后才切设置。
   *
   * 用复制而不是移动：中途失败时旧目录仍然完整可用，用户不会两头落空；
   * 旧目录留在磁盘上，只是不再登记，免得侧栏里多出一个同名重复条目。
   */
  async migrateDefaultWorkspace(targetInput: string): Promise<string> {
    const source = this.defaultWorkspacePath()
    if (!source) throw new Error('还没有默认工作区可以迁移')
    const target = resolve(targetInput)
    const sourceReal = await realpath(source).catch(() => source)
    if (sourceReal === target) throw new Error('新旧目录相同，无需迁移')
    // 运行中的任务带着旧目录的 cwd 与回退点，搬完会读到一半旧一半新的文件。
    // 判据必须用 `this.running`：会话分片里的 running 只是上次落盘的快照，
    // 真正“正在执行”只记在内存集合里，读分片会永远放过正在跑的任务。
    if (this.anyRunning()) {
      throw new Error('有任务正在运行，等它结束后再迁移')
    }
    const info = await stat(target).catch(() => null)
    if (info && !info.isDirectory()) throw new Error('目标位置不是文件夹')
    if (info) {
      const entries = await readdir(target).catch(() => [] as string[])
      // 已存在且非空：两批同名文件混在一起分不清归属，先让用户换个空目录。
      if (entries.length > 0) throw new Error('目标文件夹不是空的，请选一个空目录')
    }
    await mkdir(target, { recursive: true })
    const before = await countTree(sourceReal)
    await cp(sourceReal, target, {
      recursive: true,
      force: true,
      preserveTimestamps: true,
    })
    const after = await countTree(target)
    if (before !== after) {
      throw new Error(`复制不完整（源 ${before} 个文件，新目录 ${after} 个），设置未改动`)
    }
    const targetReal = await realpath(target).catch(() => target)
    // 旧记录带着记忆、画像与运行统计，换位置时要跟着走；它的任务目录也一并换。
    const moved = this.state.workspaces.filter(
      (workspace) =>
        workspace.path === source ||
        workspace.path.startsWith(`${source}\\`) ||
        workspace.path.startsWith(`${source}/`),
    )
    const remap = new Map<string, string>()
    for (const record of moved) remap.set(record.path, targetReal + record.path.slice(source.length))
    this.state.workspaces = this.state.workspaces.filter((workspace) => !remap.has(workspace.path))
    for (const record of moved) {
      const nextPath = remap.get(record.path)!
      this.state.workspaces.push({
        ...record,
        path: nextPath,
        ...(record.parentPath ? { parentPath: remap.get(record.parentPath) ?? record.parentPath } : {}),
      })
    }
    for (const session of this.state.sessions) {
      const nextPath = remap.get(session.workspacePath)
      if (nextPath) session.workspacePath = nextPath
    }
    if (this.state.activeWorkspace) {
      this.state.activeWorkspace = remap.get(this.state.activeWorkspace) ?? this.state.activeWorkspace
    }
    this.state.settings.defaultWorkspacePath = targetReal
    this.state.settings.defaultWorkspacePinned = true
    this.state.activeWorkspace = targetReal
    await this.save()
    return targetReal
  }

  /**
   * 「每个任务一个文件夹」：在主工作区下建一个真实目录，并把它登记成带
   * `parentPath` 的子工作区。会话的 `workspacePath` 直接指向这个目录，
   * 于是沙箱、回退点、写账本、变更审阅都天然按任务目录工作，引擎里
   * 一行都不用改。
   */
  private async taskDirectoryFor(parentPath: string, title?: string): Promise<string> {
    if (!this.state.settings.taskFolderMode) return parentPath
    const parent = this.workspaceRecord(parentPath)
    // 任务目录里的任务不再往下套一层子目录。
    if (!parent || parent.parentPath) return parentPath
    const label = taskFolderLabel(title)
    const folder = label
      ? `TASK-${taskFolderStamp(new Date())}-${label}`
      : `TASK-${taskFolderStamp(new Date())}`
    const target = join(parentPath, folder)
    try {
      await mkdir(target, { recursive: true })
    } catch {
      // 建不出来就退回主工作区：一个目录失败不应该让用户创不了任务。
      return parentPath
    }
    const path = await realpath(target).catch(() => target)
    if (!this.workspaceRecord(path)) {
      this.state.workspaces.push({
        path,
        name: folder,
        addedAt: now(),
        lastOpenedAt: now(),
        memory: [],
        profiles: [],
        runs: [],
        parentPath,
      })
    }
    return path
  }

  /**
   * 摘掉「目录已经被删掉的自升级候选树」的工作区登记。
   *
   * 候选树（`<仓库>/tmp/evolve/worktrees/<名>`）要先 `addWorkspace()` 才能在里面
   * 开会话，而它的目录由 evolve-loop 在收尾（clean / cancel / revert）时整棵删掉。
   * 目录没了登记还在，就会一直占工作区名额并在列表里留一条点不开的空条目；
   * 这是本项目自己的临时产物，不该让用户去手工删。
   *
   * 判据两重，缺一不可：路径落在 `tmp/evolve/worktrees` 下，且目录确实不存在。
   * 用户自己的项目工作区哪怕暂时拔了盘（移动硬盘、网络盘）也不动它。
   */
  async pruneVanishedEvolveWorktrees(): Promise<string[]> {
    const gone = this.state.workspaces
      .filter((workspace) => isEvolveCandidateTree(workspace.path) && !existsSync(workspace.path))
      .map((workspace) => workspace.path)
    if (gone.length === 0) return []
    for (const path of gone) {
      // 复用删除工作区的完整语义：runs 文件、会话分片、定时任务、当前指针一起收掉。
      // 拒绝（例如它被设成了默认工作区）只跳过这一个，不能让清理把启动搞挂。
      await this.removeWorkspace(path).catch(() => undefined)
    }
    return gone
  }

  /** 只改工作区的显示名：不动路径，也不碰磁盘。 */
  async renameWorkspace(pathInput: string, nameInput: string): Promise<WorkspaceSummary> {
    const name = String(nameInput ?? '').trim().slice(0, 120)
    if (!name) throw new Error('工作区名称不能为空')
    const key = workspacePathKey(pathInput)
    const record = this.state.workspaces.find(
      (workspace) => workspace.path === pathInput || workspacePathKey(workspace.path) === key,
    )
    if (!record) throw new Error(`没有这个工作区：${pathInput}`)
    record.name = name
    await this.save()
    return this.workspaces().find((workspace) => workspace.path === record.path)!
  }

  /**
   * 改工作区的注册路径。
   *
   * 只改 Pilot 里的登记指向，不搬磁盘文件：新目录必须已经存在。会话、任务目录、
   * 当前工作区与默认工作区的指针，连同外置的运行记录（runs/<哈希>.jsonl）一起换，
   * 否则重启后会出现「会话指向一个不存在的工作区」或「运行记录丢了」。
   */
  async updateWorkspacePath(pathInput: string, targetInput: string): Promise<WorkspaceSummary> {
    const key = workspacePathKey(pathInput)
    const record = this.state.workspaces.find(
      (workspace) => workspace.path === pathInput || workspacePathKey(workspace.path) === key,
    )
    if (!record) throw new Error(`没有这个工作区：${pathInput}`)
    const source = record.path
    if (record.parentPath) {
      throw new Error('任务目录不能单独改路径：请改它所属的主工作区，任务目录会跟着一起换。')
    }
    if (this.anyRunning()) throw new Error('有任务正在运行，等它结束后再改工作区路径')
    if (!targetInput.trim()) throw new Error('新路径不能为空')
    const info = await stat(resolve(targetInput)).catch(() => null)
    if (!info || !info.isDirectory()) {
      throw new Error('新路径必须是一个已经存在的文件夹（这里只改登记指向，不搬磁盘文件）')
    }
    const target = await realpath(resolve(targetInput))
    if (target === source) throw new Error('新旧路径相同，无需修改')
    if (this.state.workspaces.some((workspace) => workspace.path === target)) {
      throw new Error(`新路径已经是另一个工作区：${target}`)
    }
    // 主工作区连同「每个任务一个文件夹」产生的任务目录一起换。
    const moved = this.state.workspaces.filter(
      (workspace) => workspace.path === source || workspace.parentPath === source,
    )
    const remap = new Map<string, string>()
    const trimmedTarget = target.replace(/[\\/]+$/, '')
    for (const workspace of moved) {
      remap.set(workspace.path, trimmedTarget + workspace.path.slice(source.length))
    }
    for (const [from, to] of remap) {
      const loaded = this.runsLoaded.has(from)
      this.runsLoaded.delete(from)
      if (loaded || this.runsStorage().existsSync(from)) {
        await this.runsStorage().move(from, to)
        this.runsLoaded.add(to)
      }
    }
    this.state.workspaces = this.state.workspaces.map((workspace) => {
      const next = remap.get(workspace.path)
      if (!next) return workspace
      return {
        ...workspace,
        path: next,
        ...(workspace.parentPath
          ? { parentPath: remap.get(workspace.parentPath) ?? workspace.parentPath }
          : {}),
      }
    })
    for (const session of this.state.sessions) {
      const next = remap.get(session.workspacePath)
      if (next) session.workspacePath = next
    }
    const active = this.state.activeWorkspace
    if (active && remap.has(active)) this.state.activeWorkspace = remap.get(active)!
    const defaultKey = workspacePathKey(this.state.settings.defaultWorkspacePath)
    if (defaultKey) {
      for (const [from, to] of remap) {
        if (workspacePathKey(from) === defaultKey) {
          this.state.settings.defaultWorkspacePath = to
          break
        }
      }
    }
    // 专员面板里勾选的主仓库/成员仓库/范围清单也指向这个工作区，一起换。
    for (const specialist of this.state.specialists) {
      if (remap.has(specialist.primaryRoot)) specialist.primaryRoot = remap.get(specialist.primaryRoot)!
      if (specialist.memberRoots?.length) {
        specialist.memberRoots = specialist.memberRoots.map((entry) => remap.get(entry) ?? entry)
      }
      if (specialist.workspacePaths?.length) {
        specialist.workspacePaths = specialist.workspacePaths.map((entry) => remap.get(entry) ?? entry)
      }
    }
    await this.save()
    return this.workspaces().find((workspace) => workspace.path === target)!
  }

  async removeWorkspace(path: string): Promise<void> {
    // 默认工作区不能移除。它是「新建任务」与每次启动的落点：删掉之后用户下次
    // 开工只会落回 Pilot 自己的目录，而他并没有要求换地方。要换位置就去设置 →
    // 工作区里改「默认工作区位置」，那条路径不会动磁盘上的任何文件。
    //
    // 判定放在最前面，任何入口（工作区弹窗、侧栏右键、手机端）都过这里：
    // 只在界面上把按钮藏起来，换一台旧手机端照样能把默认工作区删掉。
    const configuredDefault = workspacePathKey(this.state.settings.defaultWorkspacePath)
    if (configuredDefault && configuredDefault === workspacePathKey(path)) {
      throw new Error(
        "默认工作区不能移除。请先在设置 → 工作区里把「默认工作区位置」换成别的工作区，再移除这一个。",
      )
    }
    // 移除一个主工作区时，它下面的任务目录一并移除：它们是这次实现的内部产物，
    // 不是用户自己添加的工作区，留着就会变成一串没人认领的条目。
    const removedPaths = this.workspacePathsOf(path)
    // 运行记录不在 core 里，删工作区要顺手清掉它的文件，否则 `runs/` 只会
    // 越积越多（没有反向索引，找孤儿文件成本高，这里顺手删最省事）。
    for (const removed of removedPaths) {
      this.runsLoaded.delete(removed)
      await this.runsStorage().remove(removed)
    }
    this.state.workspaces = this.state.workspaces.filter(
      (workspace) => !removedPaths.has(workspace.path),
    )
    const removedIds = new Set(
      this.state.sessions
        .filter((session) => removedPaths.has(session.workspacePath))
        .map((session) => session.id),
    )
    this.state.sessions = this.state.sessions.filter(
      (session) => !removedPaths.has(session.workspacePath),
    )
    this.state.scheduled = this.state.scheduled.filter((task) => !removedIds.has(task.sessionId))
    // 默认值指向刚被移除的目录时要跟着换：文件夹还在磁盘上，下次启动
    // `ensureDefaultWorkspace()` 看见它存在就会重新登记，用户的感受是「删了又自己回来」。
    // 留空并发开「用户指定」标记：启动流程回到 Pilot 目录，不接管剩下的某个项目。
    //
    // 正常入口已经在上面直接拒绝了「默认工作区」，这里兜住的是历史数据：老版本
    // 存下来的默认值可能指向某个任务目录，或一份路径写法与登记路径不一致。
    const defaultKey = workspacePathKey(this.state.settings.defaultWorkspacePath)
    if (
      defaultKey &&
      [...removedPaths].some((removed) => workspacePathKey(removed) === defaultKey)
    ) {
      this.state.settings.defaultWorkspacePath = ''
      this.state.settings.defaultWorkspacePinned = false
      // 用户亲手删的，下次启动不要再造一个回来（“删了又自己回来”会让人以为没删）。
      this.state.settings.autoWorkspaceDeclined = true
    }
    if (removedPaths.has(this.state.activeWorkspace ?? '')) {
      this.state.activeWorkspace = this.state.workspaces[0]?.path ?? null
    }
    // 当前会话属于被移除的那一组时，落到剩下工作区的第一条。留在已删除的 id 上
    // 主区只会显示空白，而且这个 id 会随 save() 一直写回磁盘。
    if (
      this.state.activeSession &&
      !this.state.sessions.some((session) => session.id === this.state.activeSession)
    ) {
      this.state.activeSession = this.sessions(this.state.activeWorkspace ?? '')[0]?.id ?? null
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
    // 任务目录的会话也属于主工作区：否则开了「每个任务一个文件夹」之后，
    // 新建的任务在自己的工作区里看不到，看上去就像没建成功。
    const paths = this.workspacePathsOf(workspacePath)
    return this.state.sessions
      .filter((session) => paths.has(session.workspacePath))
      .map((session) => this.summary(session))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  /**
   * 收藏的会话，跨工作区，最近更新在前。
   *
   * 不按工作区过滤：收藏的意义就是「不管现在打开哪个项目都能回去」，
   * 任务资源里的「会话收藏」与侧栏星标读的都是这一份。收藏态本身存在
   * 会话记录上（`favorite: true`），被删掉的会话自然不在这里。
   */
  favoriteSessions(): SessionSummary[] {
    return this.state.sessions
      .filter((session) => session.favorite === true)
      .map((session) => this.summary(session))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  /**
   * 会话最近一次运行记录。只查会话所属工作区（含任务目录的父级），而不是遍历
   * 全部工作区：运行记录改成懒加载后，遍历意味着给每条会话行都要读一遍所有
   * 工作区的 JSONL。
   */
  private latestRun(session: Session): RunRecord | null {
    let latest: RunRecord | null = null
    for (const path of this.workspacePathsOf(session.workspacePath)) {
      const workspace = this.workspaceRecord(path)
      if (!workspace) continue
      this.ensureRuns(workspace)
      for (const run of workspace.runs) {
        if (run.sessionId !== session.id) continue
        if (!latest || run.startedAt > latest.startedAt) latest = run
      }
    }
    return latest
  }

  private summary(session: Session): SessionSummary {
    const running = this.running.has(session.id)
    const info = this.runInfo.get(session.id)
    const lastRun = this.latestRun(session)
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
      ...(this.workspaceRecord(session.workspacePath)?.parentPath
        ? { parentWorkspacePath: this.workspaceRecord(session.workspacePath)!.parentPath! }
        : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      running,
      paused: session.paused,
      ...(session.pausedAt ? { pausedAt: session.pausedAt } : {}),
      ...(session.pauseInstruction ? { pauseInstruction: session.pauseInstruction } : {}),
      canContinue,
      ...(session.unreadAt ? { unreadAt: session.unreadAt } : {}),
      ...(session.unreadAt && session.unreadFailed ? { unreadFailed: true } : {}),
      // 收藏态存在会话记录上，这里必须透出来：侧栏星标与「任务资源 → 会话收藏」
      // 都只读 SessionSummary，漏了这一行界面上就是永远没收藏。
      ...(session.favorite ? { favorite: true } : {}),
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
      // 收藏是用户手动标的书签：只透传 true，未收藏时不下发字段。
      ...(session.favorite ? { favorite: true } : {}),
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
      batches: session.batches ?? null,
      plan: session.plan,
      // 行级评论是分片正文键之一：这里不带上，`session()` 的调用方重启后
      // 就看不到评论（`changeComments()` 是另一条读路径，只有面板在用）。
      changeComments: [...(session.changeComments ?? [])],
      ...(session.memoryIds?.length ? { memoryIds: [...session.memoryIds] } : {}),
      ...(session.summary ? { summary: session.summary } : {}),
      // 这两项只挂在 `Session` 上、不在 `SessionSummary` 里，所以 `summary()` 展开
      // 不会带上它们。`ensureSpecialistDesk` 靠 `desk` 判断「这条会话是我们建的
      // 工位、可以迁到专属目录」，漏了它老工作台就永远留在用户的活动工作区里。
      ...(session.specialistId ? { specialistId: session.specialistId } : {}),
      ...(session.desk ? { desk: true } : {}),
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
    const before = this.running.size
    if (running) this.running.add(id)
    else this.running.delete(id)
    // 同一个会话重复置 true 不算变化。更新的面板与手机靠这个回调刷新
    // 「空闲时重启」的可用性，否则会一直显示点击那一刻的忙数。
    if (this.running.size !== before) this.onRunningChange?.(this.running.size)
  }

  /**
   * 正在执行的任务数发生变化时的通知（宿主接给更新器）。
   * 不存盘、不参与快照：它只是内存里的当前忙闲。
   */
  onRunningChange?: (running: number) => void

  isRunning(id: string): boolean {
    return this.running.has(id)
  }

  /**
   * 一轮跑完但用户还没看过：侧栏留一枚「已完成待查看」/「失败待查看」。
   *
   * 与手机端 `unreadSessions` 同一个语义，只存在会话分片里（不发系统通知、
   * 不弹框）。同一会话连续跑完只保留最近一次，所以时间戳直接覆盖。
   */
  async markSessionUnread(sessionId: string, failed: boolean): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) return
    session.unreadAt = now()
    if (failed) session.unreadFailed = true
    else delete session.unreadFailed
    await this.save()
  }

  /** 用户打开了这个会话：清掉待查看标记（已经是空的就不写盘）。 */
  async clearSessionUnread(sessionId: string): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) return
    if (!session.unreadAt && !session.unreadFailed) return
    delete session.unreadAt
    delete session.unreadFailed
    await this.save()
  }

  /** True while any session is executing; used to keep heavy upkeep off the
   * critical path of a run. */
  anyRunning(): boolean {
    return this.running.size > 0
  }

  /** 正在执行的会话数。更新器用它判断能否「空闲重启」，也用于界面显示。 */
  runningCount(): number {
    return this.running.size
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
    options: { kind?: SessionKind; review?: ReviewScope; title?: string; desk?: boolean } = {},
  ): Promise<Session> {
    // 没给路径就落到默认工作区：顶栏「新建任务」在刚装好的机器上不该先弹一个
    // 选文件夹的框，普通用户并不知道「工作区」是什么。仍然没得落才报错。
    const parentPath = workspacePath.trim() || this.defaultWorkspacePath() || ''
    if (!this.workspaceRecord(parentPath)) throw new Error('Workspace is not open')
    const review = options.kind === 'review' ? sanitizeReviewScope(options.review) : null
    if (options.kind === 'review' && !review) {
      throw new Error('A review session needs at least one allowed root')
    }
    const kind: SessionKind = review ? 'review' : 'coding'
    // 「每个任务一个文件夹」：任务目录真建在磁盘上并登记成父工作区的子目录，
    // 会话的 workspacePath 直接指向它，于是沙箱、回退点、写账本、变更审阅都
    // 天然按这个目录工作，不需要改引擎。复盘会话是只读的，不单独开目录。
    // 专员工作台（`desk`）直接落在可写根上：它是这个岗位长期干活的地方，
    // 不是一次性任务，套一层 TASK-* 会把沙箱与回退点都关进子目录里。
    const sessionPath =
      kind === 'coding' && !options.desk
        ? await this.taskDirectoryFor(parentPath, options.title)
        : parentPath
    const session: Session = {
      id: randomUUID(),
      title: (options.title ?? '').trim().slice(0, 120) || (kind === 'review' ? '复盘评估' : '新任务'),
      workspacePath: sessionPath,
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
      // 空串表示跟随全局会话模型；有值时是工作区记住的上一次选择（见
      // workspaceDefaultModelId）。复盘会话是只读的，一样跟随全局。
      sessionModelId: kind === 'coding' ? this.workspaceDefaultModelId(parentPath) : '',
      kind,
      review,
      reviewReport: null,
      // 工作台会话要留个记号：专员没有主仓库时，未打开过工作台的老版本会把它建在
      // 「当前活动工作区」里；靠这个标记才能把它迁到专属工位，而不误伤用户自己
      // 认领给专员的那条项目会话。
      ...(options.desk ? { desk: true } : {}),
      messages: [],
      queue: [],
      todos: [],
      plan: null,
    }
    this.state.sessions.push(this.track(session))
    this.state.activeSession = session.id
    const workspaceSessions = this.state.sessions
      .filter((entry) => entry.workspacePath === sessionPath)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    if (workspaceSessions.length > 200) {
      const removable = workspaceSessions
        // 已被专员认领的会话是那个岗位的工作台，删掉记录里就会指向一条不存在的
        // 会话（专员从此没法开工），所以自动清理只动普通任务会话。
        .filter((entry) => !this.running.has(entry.id) && !entry.specialistId)
        .slice(0, workspaceSessions.length - 200)
      const removeIds = new Set(removable.map((entry) => entry.id))
      this.state.sessions = this.state.sessions.filter((entry) => !removeIds.has(entry.id))
      this.state.scheduled = this.state.scheduled.filter(
        (task) => !removeIds.has(task.sessionId),
      )
      this.notifySessionsDropped(removeIds)
    }
    await this.save()
    // 任务目录会话要把主工作区一并交给调用方：渲染层拿它做侧栏分组、刷新列表、
    // 切工作区，缺了这层就会把 TASK-* 当成一个新项目。
    return this.withParentWorkspace(this.session(session.id)!)
  }

  async updateSession(
    id: string,
    input: { title?: string; approvalMode?: ApprovalMode; favorite?: boolean },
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
    if (input.favorite !== undefined) {
      // 收藏只是书签：取消时删掉字段，旧数据的形态保持「没有就是没收藏」。
      if (input.favorite) session.favorite = true
      else delete session.favorite
    }
    session.updatedAt = now()
    await this.save()
    return this.summary(session)
  }

  /**
   * 把一条会话换到另一个工作区。
   *
   * 只有一个真实用途：专员的工作台会话从「借用的共享目录」迁到自己的专属工位。
   * 会话的消息、待办、分回执点都按会话 id 存，不跟着目录走，所以换工作区不丢历史；
   * 换掉的是「这条会话能读写哪个目录」，也就是沙箱边界。
   */
  async moveSessionToWorkspace(sessionId: string, workspacePath: string): Promise<Session> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    if (!this.workspaceRecord(workspacePath)) throw new Error('Workspace is not open')
    if (session.workspacePath !== workspacePath) {
      session.workspacePath = workspacePath
      session.updatedAt = now()
      await this.save()
    }
    return this.withParentWorkspace({ ...session })
  }

  async deleteSession(id: string): Promise<void> {
    this.state.sessions = this.state.sessions.filter((session) => session.id !== id)
    this.state.scheduled = this.state.scheduled.filter((task) => task.sessionId !== id)
    // 会话没了，专员就失去了执行者：保留记录（目标还在），但把引用清空，
    // 否则下次唤醒会往一条不存在的会话里塞消息。
    this.state.specialists = this.state.specialists.map((specialist) =>
      specialist.sessionId === id ? { ...specialist, sessionId: '' } : specialist,
    )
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

  /**
   * 把分批计划的终态快照挂到一条已经落盘的结果消息上。
   *
   * 分批跨多个 run：这一轮结束时只结算了自己那一批，整份计划「哪批失败、还剩
   * 几批」要等批次结算之后才知道，所以不能像 plan 那样随消息一次写完。链停住
   * 之后补写一次，最后一批的结果下面就带着整份快照。
   */
  async attachBatchesToMessage(
    sessionId: string,
    messageId: string,
    batches: BatchPlan,
  ): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    const message = session?.messages.find((entry) => entry.id === messageId)
    // 幂等：同一条结果被两次收尾（正常结束 + 异常路径）命中时不重复写。
    if (!session || !message || message.batches) return
    // 拷一份终态：内存里的 session.batches 还会被「开始下一批」继续改写，
    // 挂上的是这一刻的快照，不应该跟着后来那批再变。
    message.batches = JSON.parse(JSON.stringify(batches)) as BatchPlan
    session.updatedAt = now()
    // 消息体在只追加的 transcript 里，改已有那一行属于原地编辑：不标脏的话
    // writeSnapshot 只追加新消息，快照会留在内存里，重启即丢。
    this.markMessagesRewrite(session)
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

  /**
   * 一条行级评论。
   *
   * 写入端在这里再校验一次：渲染层算错一个路径（绝对路径、`..`）或提交空正文，
   * 都不应该变成一个重启后还在的脏数据。锚点（path/line/side/occurrence）原样
   * 保留，重新定位交给 `src/shared/change-comments.ts`。
   */
  async addChangeComment(
    sessionId: string,
    input: {
      path: string
      line: string
      side: ChangeCommentSide
      occurrence: number
      text: string
    },
  ): Promise<ChangeComment> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const path = normalizeChangePath(input.path)
    if (!path) throw new Error('只能在当前工作区内的文件上留评论')
    const text = input.text.trim().slice(0, CHANGE_COMMENT_TEXT_LIMIT)
    if (!text) throw new Error('评论内容不能为空')
    const side: ChangeCommentSide =
      input.side === 'add' || input.side === 'del' ? input.side : 'ctx'
    const comment: ChangeComment = {
      id: randomUUID(),
      path,
      line: (input.line ?? '').split('\r\n').join('\n').slice(0, CHANGE_COMMENT_LINE_LIMIT),
      side,
      occurrence:
        typeof input.occurrence === 'number' && Number.isFinite(input.occurrence)
          ? Math.min(999, Math.max(0, Math.trunc(input.occurrence)))
          : 0,
      text,
      createdAt: now(),
    }
    // 最近的在前，与待办面板一致；超出上限丢最早的，免得分片无限长大。
    session.changeComments = [comment, ...(session.changeComments ?? [])].slice(0, CHANGE_COMMENT_LIMIT)
    session.updatedAt = now()
    await this.save()
    return comment
  }

  /** 删一条评论；找不到就当作已删（重试、双击都安全）。 */
  async removeChangeComment(sessionId: string, commentId: string): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const next = (session.changeComments ?? []).filter((comment) => comment.id !== commentId)
    if (next.length === (session.changeComments ?? []).length) return
    session.changeComments = next
    session.updatedAt = now()
    await this.save()
  }

  /** 清空一个会话的全部评论（撤销整份审阅意见时用）。 */
  async clearChangeComments(sessionId: string): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    if (!(session.changeComments ?? []).length) return
    session.changeComments = []
    session.updatedAt = now()
    await this.save()
  }

  /** 本会话已有的行级评论，最近的在前。 */
  changeComments(sessionId: string): ChangeComment[] {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    return session.changeComments ?? []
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

  batches(sessionId: string): BatchPlan | null {
    return this.state.sessions.find((entry) => entry.id === sessionId)?.batches ?? null
  }

  /**
   * 整份替换分批计划。旧进度一律作废，新计划从第一批重新开始，
   * 所以它是「重排」而不是「编辑」：换掉一批内容要重跑整条链。
   */
  async setBatches(sessionId: string, input: BatchPlanInput): Promise<BatchPlan | null> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const items = Array.isArray(input.items) ? input.items : []
    const plan = buildBatchPlan(
      input,
      items.map(() => randomUUID()),
      randomUUID(),
      now(),
    )
    session.batches = plan
    session.updatedAt = now()
    await this.save()
    return plan
  }

  /**
   * 只追加批次：已有批次的 id、序号、状态与进度全部保留，新条目接在末尾。
   * 计划一次写不完（参数在输出上限处被截断）时，模型分几次提交靠它保住前几次。
   */
  async appendBatches(sessionId: string, input: BatchPlanInput): Promise<BatchPlan | null> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const count = Math.max(0, Array.isArray(input.items) ? input.items.length : 0)
    const plan = appendBatchPlan(
      session.batches ?? null,
      input,
      Array.from({ length: count }, () => randomUUID()),
      randomUUID(),
      now(),
    )
    if (!plan) return null
    session.batches = plan
    session.updatedAt = now()
    await this.save()
    return plan
  }

  /** 写回结算后的整份计划：控制器一次落盘，不逐条改出中间态。 */
  async replaceBatches(sessionId: string, plan: BatchPlan | null): Promise<BatchPlan | null> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    session.batches = plan
    session.updatedAt = now()
    await this.save()
    return plan
  }

  /**
   * 改单条批次的状态字段。
   *
   * `id` / `index` / `content` 不允许从这里改：它们决定「这一批是什么」与
   * 「批次之间怎么对应」，改了会让已经跑过的进度对不上号。
   */
  async updateBatch(
    sessionId: string,
    batchId: string,
    patch: Partial<Pick<BatchItem, 'status' | 'runId' | 'startedAt' | 'finishedAt' | 'note'>>,
  ): Promise<BatchPlan | null> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) throw new Error('Session not found')
    const plan = session.batches
    const item = plan?.items.find((entry) => entry.id === batchId)
    if (!plan || !item) return null
    if (patch.status !== undefined) item.status = patch.status
    if (patch.runId !== undefined) item.runId = patch.runId
    if (patch.startedAt !== undefined) item.startedAt = patch.startedAt
    if (patch.finishedAt !== undefined) item.finishedAt = patch.finishedAt
    if (patch.note !== undefined) item.note = patch.note
    session.updatedAt = now()
    await this.save()
    return plan
  }

  /** 只改计划级开关（自动推进、待起飞）。 */
  async patchBatchPlan(
    sessionId: string,
    patch: { autoAdvance?: boolean; startOnSettle?: boolean },
  ): Promise<BatchPlan | null> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    const plan = session?.batches
    if (!session || !plan) return null
    if (patch.autoAdvance !== undefined) plan.autoAdvance = patch.autoAdvance
    if (patch.startOnSettle !== undefined) {
      // 起飞一次就清掉，否则同一份计划会在每一轮结束时都被推一次。
      if (patch.startOnSettle) plan.startOnSettle = true
      else delete plan.startOnSettle
    }
    session.updatedAt = now()
    await this.save()
    return plan
  }

  async clearBatches(sessionId: string): Promise<void> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    if (!session) return
    session.batches = null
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
    attachments: { images?: unknown; references?: unknown } = {},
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
    // 转过来的排队项带着图片：不写进去，用户按「转待办」那一刻图就没了。
    const images = cleanTodoImages(attachments.images)
    const references = cleanTodoReferences(attachments.references)
    // 归属随会话落盘：记在专员常驻会话里的待办就是它的活，工作台按这个标记
    // 认领；普通工作区会话里的待办没有标记，工作台不会把它们捞过来。
    const ownerId = this.specialistOfSession(sessionId)
    const todo: TodoItem = {
      id: randomUUID(),
      sessionId,
      text: cleaned,
      status: 'pending',
      priority: normalizeTodoPriority(priority),
      source,
      ...(ownerId ? { specialistId: ownerId } : {}),
      ...(dedupeId ? { clientId: dedupeId } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(references.length > 0 ? { references } : {}),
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
    attachments?: { images?: unknown; references?: unknown },
  ): Promise<TodoItem> {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    const todo = session?.todos.find((entry) => entry.id === todoId)
    if (!session || !todo) throw new Error('待办不存在')
    if (todo.status === 'sent') throw new Error('已发送的待办不能编辑')
    const cleaned = text.replace(/\s+/g, ' ').trim().slice(0, 4_000)
    if (!cleaned) throw new Error('待办内容不能为空')
    todo.text = cleaned
    if (priority) todo.priority = normalizeTodoPriority(priority)
    // 只有调用方明确给了 attachments 才动附件；界面上的纯文本改名不该清掉图片。
    if (attachments) {
      const images = cleanTodoImages(attachments.images)
      const references = cleanTodoReferences(attachments.references)
      if (images.length > 0) todo.images = images
      else delete todo.images
      if (references.length > 0) todo.references = references
      else delete todo.references
    }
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
    // 副本与源会话在同一个目录（可能是任务目录），同样要把主工作区带回去。
    return this.withParentWorkspace(this.session(fork.id)!)
  }

  /**
   * 给返回给调用方的 Session 附上主工作区。
   *
   * 任务目录会话的 `workspacePath` 是 TASK-* 子目录，渲染层还需要知道它属于哪个
   * 主工作区（侧栏分组、刷新列表、切工作区都靠这个）。只加在返回值上，
   * 不写进会话分片，保证落盘格式不变。
   */
  private withParentWorkspace(session: Session): Session {
    const parentPath = this.workspaceRecord(session.workspacePath)?.parentPath
    return parentPath ? { ...session, parentWorkspacePath: parentPath } : session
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
   * 收藏的文件：最近收藏的在前面。返回拷贝——调用方排序或改写它，不能反过来
   * 改动内存里的状态，否则「磁盘上是什么」与「界面看到的是什么」会对不上。
   */
  favoriteFiles(): FavoriteFile[] {
    return [...(this.state.favoriteFiles ?? [])]
      .map((entry) => ({ ...entry }))
      .sort((a, b) => (a.addedAt < b.addedAt ? 1 : a.addedAt > b.addedAt ? -1 : 0))
  }

  /**
   * 新增一条收藏。同一「工作区 + 相对路径」重复收藏只刷新时间并置顶，不产生
   * 第二条：同一文件被收藏两次在界面上只是两行一模一样的名字。
   */
  async addFavoriteFile(input: FavoriteFileInput): Promise<FavoriteFile[]> {
    const workspace = typeof input?.workspace === 'string' ? input.workspace.trim() : ''
    const path = typeof input?.path === 'string' ? input.path.trim() : ''
    if (!workspace || !path) return this.favoriteFiles()
    const provided = typeof input?.name === 'string' ? input.name.trim() : ''
    const entry: FavoriteFile = {
      id: randomUUID(),
      workspace,
      path,
      name: (provided || basename(path) || path).slice(0, 260),
      addedAt: new Date().toISOString(),
    }
    const rest = (this.state.favoriteFiles ?? []).filter(
      (item) => !(item.workspace === workspace && item.path === path),
    )
    this.state.favoriteFiles = [entry, ...rest].slice(0, MAX_FAVORITE_FILES)
    await this.save()
    return this.favoriteFiles()
  }

  /** 取消收藏；id 不存在时是幂等空操作（多端同时点取消不该报错）。 */
  async removeFavoriteFile(id: string): Promise<FavoriteFile[]> {
    const rest = (this.state.favoriteFiles ?? []).filter((entry) => entry.id !== id)
    this.state.favoriteFiles = rest
    await this.save()
    return this.favoriteFiles()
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

  /**
   * 专员的职责记录。「专员 = 一个常驻会话 + 一份职责记录」：记录不存消息，只存
   * 负责什么、怎么算完成、当前阶段与最近证据，所以这里返回拷贝，调用方改本地
   * 对象不会静默改到磁盘状态。
   */
  specialists(): Specialist[] {
    return this.state.specialists.map((specialist) => ({
      ...specialist,
      memberRoots: [...specialist.memberRoots],
      goals: specialist.goals.map((goal) => ({ ...goal })),
      evidence: specialist.evidence.map((entry) => ({ ...entry })),
      capabilities: [...specialist.capabilities],
      ...(specialist.keywords ? { keywords: [...specialist.keywords] } : {}),
    }))
  }

  /**
   * 专员派出去的任务，新的在前。传 specialistId 只看一个人的。
   *
   * 这里只返回静态记录：跑没跑完由调用方拿 sessionId 去问会话本身。
   */
  specialistDispatches(specialistId?: string): SpecialistDispatch[] {
    const key = (specialistId ?? '').trim()
    return this.state.specialistDispatches
      .filter((entry) => !key || entry.specialistId === key)
      .map((entry) => ({ ...entry }))
  }

  /** 记一条已经发出去的派单，返回该专员的最新派单列表。 */
  async recordSpecialistDispatch(input: SpecialistDispatchInput): Promise<SpecialistDispatch[]> {
    const dispatch = sanitizeSpecialistDispatch({
      ...input,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    })
    if (!dispatch) throw new Error('派单记录不完整：缺少专员或会话')
    this.state.specialistDispatches = [dispatch, ...this.state.specialistDispatches].slice(
      0,
      MAX_SPECIALIST_DISPATCHES,
    )
    await this.save()
    return this.specialistDispatches(dispatch.specialistId)
  }

  async removeSpecialistDispatch(id: string): Promise<void> {
    this.state.specialistDispatches = this.state.specialistDispatches.filter(
      (entry) => entry.id !== id,
    )
    await this.save()
  }

  async clearSpecialistDispatches(specialistId: string): Promise<void> {
    this.state.specialistDispatches = this.state.specialistDispatches.filter(
      (entry) => entry.specialistId !== specialistId,
    )
    await this.save()
  }

  /**
   * 把一条排队中的派单标记成「已经投出去了」：写上真正的落点会话。
   *
   * 排队与投递拆成两步，是因为槽位不足时根本不该去选工作区/开会话——那会在
   * 磁盘上留下一条没有任务语境的空会话。所以先记 `pending`，等腾出槽位再补上
   * 落点。`createdAt` 一并改成投递时刻：看板按它排序才看得出「刚派出去」。
   */
  async deliverSpecialistDispatch(
    id: string,
    patch: { sessionId: string; workspacePath: string; targetName: string },
  ): Promise<void> {
    const index = this.state.specialistDispatches.findIndex((entry) => entry.id === id)
    if (index < 0) return
    const current = this.state.specialistDispatches[index]
    if (!current) return
    const next: SpecialistDispatch = {
      ...current,
      sessionId: patch.sessionId,
      workspacePath: patch.workspacePath,
      targetName: patch.targetName,
      createdAt: new Date().toISOString(),
    }
    delete next.pending
    this.state.specialistDispatches[index] = next
    await this.save()
  }

  /**
   * 给派单打上「结果已回报给专员」的时间戳。
   *
   * 只做幂等标记，不发消息：发什么、发给谁由 runner 的派单监控决定。
   * 返回 false 表示记录已经不在了（看板里被删），调用方不用再发。
   */
  async markSpecialistDispatchReported(id: string, at = new Date().toISOString()): Promise<boolean> {
    const index = this.state.specialistDispatches.findIndex((entry) => entry.id === id)
    if (index < 0) return false
    const current = this.state.specialistDispatches[index]
    if (!current) return false
    this.state.specialistDispatches[index] = { ...current, reportedAt: at }
    await this.save()
    return true
  }

  /**
   * 远程派单结算：写下结论（remoteOutcome / remoteSettledAt）并标为已回报（reportedAt）。
   *
   * 三件事一起写：只写结论不标回报，下一轮轮询还会再查再投；只标回报不写结论，
   * 看板就永远停在「远程执行」。记录已经不在了（看板里被删）时返回 false。
   */
  async settleSpecialistDispatchRemote(
    id: string,
    outcome: RemoteDispatchOutcome,
    at = new Date().toISOString(),
  ): Promise<boolean> {
    const index = this.state.specialistDispatches.findIndex((entry) => entry.id === id)
    if (index < 0) return false
    const current = this.state.specialistDispatches[index]
    if (!current) return false
    this.state.specialistDispatches[index] = {
      ...current,
      remoteOutcome: outcome,
      remoteSettledAt: at,
      reportedAt: current.reportedAt || at,
    }
    await this.save()
    return true
  }

  /**
   * 取消一条派单：记录上打 `reportedAt`，看板不再把它当「未回报」。
   *
   * 停掉落点会话的 run 是调用方（runner / IPC）的事：store 只碰记录。
   * 记录已不存在时返回 false，不抛错。
   */
  async cancelSpecialistDispatch(id: string): Promise<boolean> {
    return this.markSpecialistDispatchReported(id)
  }

  /**
   * 按原内容与专员重新登记一条派单，投到新选定的落点会话。
   *
   * 原记录保留不动（那是历史），新的一条不带 `reportedAt` / `remoteOutcome` /
   * `pending`：它是全新发出的一单，等结果回来再结算。
   */
  async redispatchSpecialistDispatch(
    id: string,
    target: { sessionId: string; workspacePath: string; targetName: string },
  ): Promise<SpecialistDispatch[]> {
    const source = this.state.specialistDispatches.find((entry) => entry.id === id)
    if (!source) throw new Error('派单记录不存在，可能已被清理')
    const dispatch = sanitizeSpecialistDispatch({
      specialistId: source.specialistId,
      sessionId: target.sessionId,
      workspacePath: target.workspacePath,
      hostId: '',
      targetName: target.targetName || source.targetName,
      content: source.content,
      source: source.source,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    })
    if (!dispatch) throw new Error('派单记录不完整：缺少专员或会话')
    this.state.specialistDispatches = [dispatch, ...this.state.specialistDispatches].slice(
      0,
      MAX_SPECIALIST_DISPATCHES,
    )
    await this.save()
    return this.specialistDispatches(source.specialistId)
  }

  /**
   * 清理遗留派单：本地落点会话已经不存在的（看板一直显示 missing），或已回报
   * 超过 7 天的。排队中的不删（它还没选落点），远程派单也不算会话丢失
   * （落点在对方机器上，本机查不到不代表没了）。
   *
   * 返回删掉的条数；没有可删的不写盘。
   */
  async cleanupSpecialistDispatches(
    specialistId?: string,
    now: number = Date.now(),
  ): Promise<number> {
    const key = (specialistId ?? '').trim()
    const shouldDrop = (entry: SpecialistDispatch): boolean => {
      if (key && entry.specialistId !== key) return false
      if (entry.pending === true) return false
      if (!entry.hostId && !this.session(entry.sessionId)) return true
      if (entry.reportedAt) {
        const at = Date.parse(entry.reportedAt)
        if (Number.isFinite(at) && now - at > SPECIALIST_DISPATCH_RETENTION_MS) return true
      }
      return false
    }
    const next = this.state.specialistDispatches.filter((entry) => !shouldDrop(entry))
    const removed = this.state.specialistDispatches.length - next.length
    if (removed === 0) return 0
    this.state.specialistDispatches = next
    await this.save()
    return removed
  }

  /** 某个专员派生出来的直接下属；提示词与 list 用它展示组织关系。 */
  specialistChildren(parentId: string): Specialist[] {
    return this.specialists().filter((specialist) => specialist.parentId === parentId)
  }

  /**
   * 派生层级：顶层专员为 0，它派生的是 1，依此类推。沿 parentId 上溯，遇到环
   * （旧存档/手改文件）就在已见集合处停下，不报错也不死循环。
   */
  specialistDepth(id: string): number {
    const seen = new Set<string>([id])
    let depth = 0
    let current = this.state.specialists.find((entry) => entry.id === id)
    while (current?.parentId && !seen.has(current.parentId) && depth < MAX_SPECIALIST_DEPTH + 5) {
      seen.add(current.parentId)
      current = this.state.specialists.find((entry) => entry.id === current?.parentId)
      if (!current) break
      depth += 1
    }
    return depth
  }

  specialist(id: string): Specialist | undefined {
    return this.specialists().find((specialist) => specialist.id === id)
  }

  /** 会话绑定的专员（提示词注入用）；没绑定返回 undefined。 */
  specialistForSession(sessionId: string): Specialist | undefined {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    const id = session?.specialistId
    return id ? this.specialist(id) : undefined
  }

  /**
   * 新建或更新一条专员记录。`id` 不存在就新建；存在就按传入字段合并，
   * 没传的字段保持原值（模型只改阶段时不该把目标清空）。
   */
  async saveSpecialist(input: SpecialistInput): Promise<Specialist> {
    const existing = input.id ? this.state.specialists.find((entry) => entry.id === input.id) : undefined
    if (!existing && this.state.specialists.length >= MAX_SPECIALISTS) {
      throw new Error(`最多 ${MAX_SPECIALISTS} 个专员`)
    }
    const merged = sanitizeSpecialist({
      ...(existing ?? {}),
      ...input,
      id: existing?.id ?? input.id ?? `sp-${randomUUID()}`,
      updatedAt: now(),
    })
    if (!merged) throw new Error('专员的名称必填（主仓库可留空，留空即无归属的全能员工）')
    this.state.specialists = existing
      ? this.state.specialists.map((entry) => (entry.id === merged.id ? merged : entry))
      : [merged, ...this.state.specialists]
    await this.save()
    return { ...merged }
  }

  async removeSpecialist(id: string): Promise<void> {
    this.state.specialists = this.state.specialists.filter((entry) => entry.id !== id)
    // 会话上的引用一并清掉，否则提示词还会去找一条不存在的专员。
    for (const session of this.state.sessions) {
      if (session.specialistId === id) delete session.specialistId
    }
    // 派单历史同样跟着走：看板按 specialistId 查，留着就是一批永远点不开的孤儿。
    this.state.specialistDispatches = this.state.specialistDispatches.filter(
      (entry) => entry.specialistId !== id,
    )
    await this.save()
  }

  /**
   * 把专员挂到一条会话上（一个专员一个工作台，一个工作台只服务一个专员）。
   * 传空串解绑。双向写：专员记 sessionId，会话记 specialistId，两边之一丢了
   * 都还能从另一边恢复。
   */
  async bindSpecialist(specialistId: string, sessionId: string): Promise<Specialist> {
    const specialist = this.state.specialists.find((entry) => entry.id === specialistId)
    if (!specialist) throw new Error('专员不存在')
    if (sessionId && !this.state.sessions.some((entry) => entry.id === sessionId)) {
      throw new Error('会话不存在')
    }
    // 这条会话原本服务的另一个专员先解绑，避免两人共用一条会话记录。
    for (const other of this.state.specialists) {
      if (other.id !== specialistId && other.sessionId === sessionId && sessionId) {
        other.sessionId = ''
      }
    }
    for (const session of this.state.sessions) {
      if (session.id === sessionId) {
        if (sessionId) session.specialistId = specialistId
        else delete session.specialistId
      }
    }
    specialist.sessionId = sessionId
    specialist.updatedAt = now()
    await this.save()
    return { ...specialist }
  }

  /**
   * 这条会话是不是某个专员的常驻会话。专员的待办与定时任务按它落归属：
   * 普通工作区会话（含派单开的执行会话）一律没有主人，工作台也不会显示它们的项。
   * 要求专员当前就坐在这条会话上，换过工作台的旧会话不跟着认领。
   */
  private specialistOfSession(sessionId: string): string | undefined {
    const session = this.state.sessions.find((entry) => entry.id === sessionId)
    const id = session?.specialistId
    if (!id) return undefined
    return this.state.specialists.find((entry) => entry.id === id && entry.sessionId === sessionId)
      ?.id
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
    // watch 没有「下一次」：它由文件监听器触发。面板要排序就得有个时间，
    // 给一个远未来哨兵值（又不是 Infinity，JSON 存不住），且 dueScheduledTasks
    // 显式排除 watch，两者合起来才不会误触发。
    if (kind === 'watch') {
      return { nextRunAt: new Date(from.getTime() + 366 * 24 * 3_600_000).toISOString() }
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

  /**
   * 派单落点：给了专员就改到它的常驻会话执行，没给就留在调用方会话。
   *
   * 专员不存在 / 还没绑会话 / 绑的会话已被删都直接报错。静默回退到当前
   * 会话会让用户以为任务已经派下去，明天到点才发现是另一个会话在干。
   */
  private resolveScheduleTarget(
    sessionId: string,
    specialistRef?: string,
  ): { sessionId: string; specialistId?: string } {
    const ref = typeof specialistRef === 'string' ? specialistRef.trim() : ''
    if (!ref) return { sessionId }
    const specialist = this.state.specialists.find(
      (entry) => entry.id === ref || entry.name === ref,
    )
    if (!specialist) throw new Error(`专员不存在：${ref}`)
    if (!specialist.sessionId) {
      throw new Error(`专员「${specialist.name}」还没有常驻会话，先给它建一个再派任务`)
    }
    if (!this.state.sessions.some((entry) => entry.id === specialist.sessionId)) {
      throw new Error(`专员「${specialist.name}」的会话已不存在，重新绑定后再派任务`)
    }
    return { sessionId: specialist.sessionId, specialistId: specialist.id }
  }

  async addScheduledTask(
    sessionId: string,
    input: ScheduledTaskInput,
  ): Promise<ScheduledTask> {
    const target = this.resolveScheduleTarget(sessionId, input.specialistId)
    const session = this.state.sessions.find((entry) => entry.id === target.sessionId)
    if (!session) throw new Error('Session not found')
    const content = input.content.replace(/\s+/g, ' ').trim().slice(0, 4_000)
    if (!content) throw new Error('定时任务内容不能为空')
    const kind: ScheduleKind =
      input.kind === 'interval' ||
      input.kind === 'daily' ||
      input.kind === 'cron' ||
      input.kind === 'watch'
        ? input.kind
        : 'once'
    const watchPath = kind === 'watch' ? cleanWatchPath(input.watchPath) : null
    if (kind === 'watch' && !watchPath) {
      throw new Error('文件变化触发需要填一个工作区内的相对路径，例如 src/index.ts 或 src')
    }
    const schedule = this.scheduleNext(kind, input)
    // 派给某专员时用那个专员；在专员自己的会话里建的，也算它的活。
    const ownerId = target.specialistId ?? this.specialistOfSession(target.sessionId)
    const task: ScheduledTask = {
      id: randomUUID(),
      sessionId: target.sessionId,
      ...(ownerId ? { specialistId: ownerId } : {}),
      content,
      kind,
      ...(schedule.cron ? { cron: schedule.cron } : {}),
      ...(schedule.intervalMinutes !== undefined
        ? { intervalMinutes: schedule.intervalMinutes }
        : {}),
      ...(schedule.timeOfDay ? { timeOfDay: schedule.timeOfDay } : {}),
      ...(schedule.startDate ? { startDate: schedule.startDate } : {}),
      ...(watchPath ? { watchPath } : {}),
      ...(kind === 'watch'
        ? { watchDebounceMs: Math.round(clampNumber(input.watchDebounceMs, 2_000, 300, 600_000)) }
        : {}),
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
    const stored = this.scheduledTask(taskId)
    if (!stored || stored.sessionId !== sessionId) throw new Error('定时任务不存在')
    // 在副本上改，全部校验通过后再写回 state：中途 throw（如非法 cron、越界 watchPath）
    // 时不能让内存里的任务停在「kind 改了、字段删了」的半成品状态。
    const task: ScheduledTask = { ...stored }
    if (input.content !== undefined) {
      const content = input.content.replace(/\s+/g, ' ').trim().slice(0, 4_000)
      if (!content) throw new Error('定时任务内容不能为空')
      task.content = content
    }
    // 改派：给了专员就换到它的会话，传空串就收回「当前会话自己干」。
    if (input.specialistId !== undefined) {
      const target = this.resolveScheduleTarget(sessionId, input.specialistId)
      task.sessionId = target.sessionId
      // 收回派单后若落点本身就是专员的常驻会话，它仍然是那个专员的活。
      const ownerId = target.specialistId ?? this.specialistOfSession(target.sessionId)
      if (ownerId) task.specialistId = ownerId
      else delete task.specialistId
    }
    const nextKind: ScheduleKind =
      input.kind === 'interval' ||
      input.kind === 'daily' ||
      input.kind === 'cron' ||
      input.kind === 'watch'
        ? input.kind
        : input.kind === 'once'
          ? 'once'
          : // 只给监听路径：意图就是从定时改成文件变化触发。
            typeof input.watchPath === 'string' && input.watchPath.trim()
            ? 'watch'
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
      input.startDate !== undefined ||
      input.watchPath !== undefined ||
      input.watchDebounceMs !== undefined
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
      // watch 字段要在删除前先取旧值，否则「只改去抖时长」会因为缺路径而被拒。
      const previousWatchPath = task.watchPath
      const previousWatchDebounce = task.watchDebounceMs
      delete task.cron
      delete task.intervalMinutes
      delete task.timeOfDay
      delete task.startDate
      delete task.watchPath
      delete task.watchDebounceMs
      if (nextKind === 'watch') {
        const watchPath = cleanWatchPath(
          input.watchPath !== undefined ? input.watchPath : previousWatchPath,
        )
        if (!watchPath) throw new Error('文件变化触发需要填一个工作区内的相对路径')
        task.watchPath = watchPath
        task.watchDebounceMs = Math.round(
          clampNumber(
            input.watchDebounceMs !== undefined ? input.watchDebounceMs : previousWatchDebounce,
            2_000,
            300,
            600_000,
          ),
        )
      }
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
    const index = this.state.scheduled.findIndex((entry) => entry.id === task.id)
    if (index >= 0) this.state.scheduled[index] = task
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
        // watch 任务由文件监听器触发，没有「到期」概念：混进来会在一年后的某次
        // tick 上被当成到期任务跑一次，用户看到的是莫名其妙的重复执行。
        (task) => task.enabled && task.kind !== 'watch' && Date.parse(task.nextRunAt) <= at,
      )
      .map((task) => ({ ...task }))
  }

  /** 当前启用的、按文件变化触发的任务；调度器用它重建监听。 */
  watchScheduledTasks(): ScheduledTask[] {
    return this.state.scheduled
      .filter((task) => task.enabled && task.kind === 'watch' && Boolean(task.watchPath))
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
    const workspace = this.memoryRecord(workspacePath)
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
    const workspace = this.memoryRecord(workspacePath)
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
    const workspace = this.memoryRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    workspace.memory = workspace.memory.filter((entry) => entry.id !== memoryId)
    await this.save()
  }

  memory(workspacePath: string): MemoryEntry[] {
    return this.memoryRecord(workspacePath)?.memory ?? []
  }

  workspaceDetail(path: string): WorkspaceDetail {
    const workspace = this.workspaceRecord(path)
    if (!workspace) throw new Error('Workspace not found')
    this.ensureRuns(workspace)
    return {
      workspace: this.workspaces().find((entry) => entry.path === path)!,
      memory: [...(this.memoryRecord(path)?.memory ?? [])],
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
    // 运行记录是懒加载的：不先读一遍，导出的包里 runs 会是空的。
    if (record) this.ensureRuns(record)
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
    // 设置 / 快速指令 / 反思报告属于本机系统参数，不随工作区导出。
    const settings = null
    return {
      workspace: {
        memory: [...(record?.memory ?? [])],
        profiles: [...(record?.profiles ?? [])],
        runs: [...(record?.runs ?? [])],
      },
      sessions,
      scheduled,
      settings,
      // 密钥属于本机系统参数，不随工作区导出。
      secrets: null,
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
   * 把包里的工作区内容合并进本机。
   *
   * 只落工作区记录（记忆/画像/运行记录）、会话、会话自带的定时任务与工作区文件。
   * 设置、密钥、快速指令、反思报告属于本机系统参数：导出不写进包，旧包里即使
   * 带着也一律忽略——导入别人的工作区不能改掉本机的模型、中继、步数上限等配置。
   * 任何一步失败都不会留下半个包：会话与任务在最后一次性 `save()`。
   */
  async applyWorkspacePack(input: WorkspacePackImportInput): Promise<WorkspacePackImportOutcome> {
    const warnings: string[] = []
    const path = input.workspacePath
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
    this.ensureRuns(record)
    record.memory = mergeList(record.memory, workspaceCore['memory'])
    record.profiles = mergeList(record.profiles, workspaceCore['profiles'])
    const mergedRuns = mergeList(record.runs, workspaceCore['runs'])
    if (mergedRuns.length !== record.runs.length) {
      record.runs = mergedRuns
      // 导入的记录也必须落进独立文件，否则下一次写 core 剥 runs 时会把它们丢掉。
      await this.runsStorage().writeAll(path, record.runs)
      this.runsLoaded.add(path)
    }

    // ---- 2. 系统参数：设置、密钥、快速指令、反思报告一律不从包导入 ----
    // 这些属于本机系统参数，旧包里即使带着也整体忽略，只提醒一句。
    const settingsApplied = false
    const secretsApplied = 0
    const legacy = (core['settings'] && typeof core['settings'] === 'object' ? core['settings'] : {}) as Record<string, unknown>
    const legacyModels = Array.isArray(legacy['modelResources'])
      ? (legacy['modelResources'] as unknown[]).length
      : 0
    if (legacyModels > 0) {
      warnings.push(
        `导出包里的 ${legacyModels} 个模型资源属于本机配置，导入时已忽略，未改动本机的模型资源。`,
      )
    }
    if (
      core['settings'] !== undefined ||
      core['quickCommands'] !== undefined ||
      core['reflectionReports'] !== undefined ||
      input.secrets
    ) {
      warnings.push('导出包里的系统设置、密钥、快速指令或反思报告属于本机系统参数，导入时已忽略。')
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
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) return []
    this.ensureRuns(workspace)
    return workspace.runs
  }

  run(workspacePath: string, runId: string): RunRecord | undefined {
    return this.runs(workspacePath).find((run) => run.id === runId)
  }

  /**
   * 首次访问某个工作区的运行记录时从 JSONL 读入内存，之后走缓存。
   *
   * 文件不存在时保留内存里的内容（迁移前的旧 core），并且**不能**标记成
   * 「以文件为准」：否则 `writeSnapshot()` 会把唯一的副本剥掉。
   */
  private ensureRuns(workspace: PersistedWorkspace): void {
    if (this.runsLoaded.has(workspace.path)) return
    const loaded = this.runsStorage().readSync(workspace.path)
    if (!loaded) {
      if (workspace.runs.length === 0) this.runsLoaded.add(workspace.path)
      return
    }
    this.runsLoaded.add(workspace.path)
    workspace.runs = loaded
  }

  async startRun(workspacePath: string, run: RunRecord): Promise<void> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) throw new Error('Workspace not found')
    // 先读回已有记录：否则 `appendRun` 会把一个未加载的空列表写进文件，
    // 把该工作区之前的运行记录整批抹掉。
    this.ensureRuns(workspace)
    // 记下写下这条记录的 app 版本：周报与进化信号据此把「当前版本的失败」和
    // 「旧版本残留的报错」分开，改掉的旧文案才不会一直排在新文案前面。
    const appVersion = run.appVersion ?? processAppVersion()
    const record: RunRecord = appVersion ? { ...run, appVersion } : run
    await this.appendRun(workspace, { t: 'run', run: record })
    workspace.runs.unshift(record)
    workspace.runs = workspace.runs.slice(0, MAX_RUNS_PER_WORKSPACE)
    this.maybeCompactRuns(workspace)
  }

  async finishRun(workspacePath: string, runId: string, patch: Partial<RunRecord>): Promise<void> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) return
    this.ensureRuns(workspace)
    const run = workspace.runs.find((entry) => entry.id === runId)
    if (!run) return
    await this.appendRun(workspace, { t: 'patch', id: runId, patch })
    Object.assign(run, patch)
    this.maybeCompactRuns(workspace)
  }

  async setFeedback(
    workspacePath: string,
    runId: string,
    feedback: RunFeedback,
  ): Promise<RunRecord | null> {
    const workspace = this.workspaceRecord(workspacePath)
    if (!workspace) return null
    this.ensureRuns(workspace)
    const run = workspace.runs.find((entry) => entry.id === runId)
    if (!run) return null
    await this.appendRun(workspace, { t: 'patch', id: runId, patch: { feedback } })
    run.feedback = feedback
    this.maybeCompactRuns(workspace)
    return run
  }

  /**
   * 追加一条运行记录事件。这里**不再 `save()`**：core 里已经没有 runs，
   * 一次 append 就是全部落盘成本；旧路径要重写整份 core（实测 7 MB）。
   */
  private async appendRun(workspace: PersistedWorkspace, event: RunsEvent): Promise<void> {
    const storage = this.runsStorage()
    if (!this.runsLoaded.has(workspace.path)) {
      // 第一次写之前先把内存里的历史（可能来自老 core）整体写成文件，否则
      // 新记录会成为文件里的唯一一条，旧记录只留在 core 里等着被剥掉。
      await storage.writeAll(workspace.path, workspace.runs)
      this.runsLoaded.add(workspace.path)
    }
    await storage.append(workspace.path, event)
    storage.noteAppend(workspace.path)
  }

  /** 内存更新完之后再判断压缩，否则会把刚追加的那条丢掉。 */
  private maybeCompactRuns(workspace: PersistedWorkspace): void {
    const storage = this.runsStorage()
    if (!storage.shouldCompact(workspace.path)) return
    // 后台压缩：原文件始终完整可读，失败只是这次没瘦身。
    void storage.writeAll(workspace.path, [...workspace.runs]).catch(() => undefined)
  }

  evidence(workspacePath: string, limit = 30): ProfileEvidence {
    // Pure, bounded aggregation: this cannot run tools or select a strategy.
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
      candidates: evidenceCandidates(runs),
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
    /** 多工作区提炼的完整报告；只由 synthesizeGlobal 传入。 */
    report?: GlobalSynthesisReport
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
      ...(input.report ? { report: input.report } : {}),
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

/**
 * 自升级循环的候选项目录：`<仓库>/tmp/evolve/worktrees/<名>`。
 * 判据与 `pilot/scripts/evolve-loop.mjs` 的 `worktreeRoot` 同源，只按路径识别，
 * 不去猜项目结构——用户的项目里就算有个同名的 `tmp` 目录也不会被当成候选树，
 * 除非路径真的是 `tmp/evolve/worktrees/…`。
 */
export function isEvolveCandidateTree(path: string): boolean {
  const normalized = String(path ?? '').replace(/\\/g, '/').toLowerCase()
  return normalized.includes('/tmp/evolve/worktrees/')
}

/** 递归数文件个数：符号链接算一个（`cp` 默认也不跟随它）。 */
async function countTree(root: string): Promise<number> {
  let total = 0
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.isDirectory()) total += await countTree(join(root, entry.name))
    else total += 1
  }
  return total
}

/** 任务目录的时间戳：精确到秒，同一分钟内连续新建也不会撞名。 */
function taskFolderStamp(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
}

/** 任务标题进目录名：只留文件系统安全字符；默认标题「新任务」不占目录名。 */
function taskFolderLabel(title?: string): string {
  const raw = (title ?? '').trim()
  if (!raw || raw === '新任务') return ''
  return raw
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 24)
}
