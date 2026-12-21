/**
 * 持久化 schema 与入参清洗：把磁盘上读回来的未知 JSON 收敛成受信任的内部结构。
 *
 * 这里只有纯函数——不读文件、不碰 Electron，因此可以单独测、也可以被 IPC 层
 * 直接复用。真正的读写与索引维护留在 store.ts 的 Store 类里。
 *
 * 由 store.ts 拆分而来，改动请保持「只做数据定形，不做 IO」。
 */
import { basename, isAbsolute, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { normalizeCheckpointIgnore, normalizeCheckpointScope } from '../shared/checkpoint-ignore'
import { clampIntervalMinutes, normalizeCheckpointGranularity } from './checkpoint-policy'
import { cleanCron } from '../shared/cron'
import { MODEL_TAG_MAX_LENGTH, modelTagLength, normalizeModelTag } from '../shared/model-label'
import { isLocaleSetting, LocaleSetting } from '../shared/i18n'
import { isFontSizePreference, isThemeMode, isUiMode } from '../shared/theme'
import { normalizeTodoPriority } from '../shared/todos'
import { sanitizeBatchPlan } from '../shared/batches'
import type { ApprovalMode, BatchPlan, ChangeComment, CheckpointGranularity, CheckpointScope, EvolutionCycle, EvolutionPolicy, EvolutionPolicyVersion, EvolutionStage, JudgeProviderInput, MemoryCategory, MemoryEntry, ModelResourceInput, PermissionRules, Plan, GlobalSynthesisReport, ProfileEvidence, ProfileExplanation, ProfileReview, ProfileVersion, QualityPublishTarget, QualityState, QuickCommand, ReviewEvidenceRef, ReviewFinding, ReviewReport, ReviewScope, ReviewScores, ReviewSessionScope, RunRecord, SandboxMode, ScheduleKind, ScheduledRunEntry, ScheduledTask, SelfSourceMode, Session, SessionKind, ShellInterpreter, RemoteDispatchOutcome, Specialist, SpecialistCapability, SpecialistDispatch, SpecialistEvidence, SpecialistGoal, SpecialistRemoteScope, SpecialistScope, StoredMessage, TestCaptchaMode, ThemeMode, FontSizePreference, UiMode } from '../shared/types'
import type { FavoriteFile } from '../shared/types'
import { DEFAULT_CONTEXT_TOKENS, DEFAULT_OUTPUT_TOKENS, SETTING_CONTEXT_MAX, SETTING_CONTEXT_MIN, SETTING_OUTPUT_MAX, SETTING_OUTPUT_MIN } from '../shared/modelLimits'
import { normalizeRelayUrl } from '../shared/relay'
import {
  DEFAULT_NOTIFY_EMAIL_EVENTS,
  normalizeNotifyEmailEvents,
  type NotifyEventId,
} from '../shared/notify-events'
import { DEFAULT_SERVER_PORT, normalizeServerPort } from '../shared/server-mode'
import { normalizeConfiguredSteps } from '../shared/step-budget'
import { normalizeReasoningEffort, type ReasoningEffort } from '../shared/reasoning'
import { DEFAULT_EVOLUTION_POLICY, normalizeEvolutionPolicy } from '../shared/evolution'
import { emptyQualityState, normalizeQualityPublishTarget, sanitizeQualityState } from '../shared/quality'
import {
  MAX_SELF_HEAL_RECORDS,
  sanitizeSelfHealRecord,
  type SelfHealRecord,
} from '../shared/self-heal'
import {
  DEFAULT_REFLECTION_TOPICS,
  MAX_REFLECTION_REPORTS,
  REFLECTION_DAILY_DEFAULT,
  REFLECTION_INTERVAL_DEFAULT_MINUTES,
  clampReflectionInterval,
  normalizeReflectionScheduleMode,
  normalizeReflectionTime,
  normalizeReflectionTopics,
  normalizeReflectionTriggers,
  sanitizeReflectionReport,
  type ReflectionReport,
  type ReflectionScheduleMode,
  type ReflectionTopicId,
  type ReflectionTriggers,
} from '../shared/reflect'
import { clampSmtpPort, normalizeSmtpSecurity } from './reflect/mail'
import { isMemoryCategory, MEMORY_STORE_LIMIT } from '../shared/memory'
import { normalizeSelfSourceSettings } from './self-source-git'
import { sanitizeProfileComparison } from './agent/profile-benchmark'
import { BENCHMARK_SUITE_VERSION } from './agent/profile-benchmark-suite'
import type { AdaptedTaskSpec } from './agent/profile-benchmark-adapt'
import { sanitizeJudgeUsage } from './agent/judge-runtime'
import { settlePlan } from './agent/plan'
import { PLAN_ITEM_LIMIT } from '../shared/plan-limits'
import { pruneProfiles } from '../core/profile-archive'
export interface JudgeTarget {
  id: string
  label: string
  baseUrl: string
  model: string
  apiKey: string
}

export interface PersistedJudgeProvider {
  id: string
  label: string
  baseUrl: string
  model: string
  enabled: boolean
  keyCipher: string | null
  keyPlain: boolean
}

/**
 * One encrypted endpoint. Judge providers keep their own copies only as a
 * legacy mirror written for older builds; this list is the source of truth.
 */
export interface PersistedModelResource {
  id: string
  label: string
  baseUrl: string
  model: string
  /** 四字以内的短标签（「个人」「公司A」），只用于辨识模型，不参与路由。 */
  tag: string
  enabled: boolean
  keyCipher: string | null
  keyPlain: boolean
}

export interface PersistedSettings {
  baseUrl: string
  model: string
  maxSteps: number
  maxContextTokens: number
  /**
   * Hard cap on the tokens one run may consume in total. `0` disables it, which
   * is the default: a budget that is too low silently truncates a task that was
   * otherwise going to finish.
   */
  maxTokens: number
  maxOutputTokens: number
  temperature: number
  /** OpenAI `reasoning_effort` for DeepSeek V4; `default` leaves it to the provider. */
  reasoningEffort: ReasoningEffort
  autoReflect: boolean
  autoEvolve: boolean
  autoContinue: boolean
  autoContinueLimit: number
  screenshotFeedback: boolean
  /**
   * 没显式绑定账号时不自动选号。
   *
   * 默认关：平台只有一个号时自动用它，省掉每次点名。开了之后哪怕只有一个号也先问
   * 一句——发内容是撤不回来的动作，碰上「多个号里碰巧选错」的代价远比多点一下高。
   */
  requireExplicitBind: boolean
  /**
   * 错过很久的那一次定时任务直接跳过，不补跑。
   *
   * 默认关：关机/睡眠错过的那次，开机后补跑一次（多数人希望「今天这次仍然发生」）。
   * 开了之后只跳过「晚了超过 5 分钟」的那些，正常抖动照旧执行。
   */
  scheduledSkipMissed: boolean
  /** 允许动态工具访问的测试目标（http/https 源或前缀）。 */
  testTargets: string[]
  testCaptchaMode: TestCaptchaMode
  testCaptchaCipher: string | null
  testCaptchaPlain: boolean
  approvalTimeoutSec: number
  shellMode: boolean
  shellInterpreter: ShellInterpreter
  defaultApprovalMode: ApprovalMode
  permissionRules: PermissionRules
  /**
   * 允许智能体写文件、打补丁。默认开。
   *
   * 它是能力开关而不是审批偏好：关掉之后，全部自动模式与显式 allow 规则也
   * 不能把写文件放行（见 main/agent/permissions.ts 的 source: 'setting'）。
   * 默认开是为了不改变现有行为，也让「能改文件」这件事对新用户无需配置即可用。
   */
  allowFileWrites: boolean
  /** 默认工作区位置；空表示由启动流程自动创建。 */
  defaultWorkspacePath: string
  /**
   * 这个默认工作区是用户自己指定的，还是系统准备的。
   *
   * 系统只会准备 Pilot 自己的目录（文档 / Pilot）；false 表示这个值不该被当成
   * 用户的选择——老版本曾拿「工作区列表里最早的那个」自动填这个字段，升级后
   * 就靠它认出那些自动值并换回 Pilot 目录。
   */
  defaultWorkspacePinned: boolean
  /**
   * 用户亲手删掉了默认工作区，系统不要再自动造一个。
   *
   * 删了又自己回来的目录会让人以为删除没生效。只有用户在设置里重新指定了
   * 默认位置，这个标记才清掉。
   */
  autoWorkspaceDeclined: boolean
  /** 每个任务单独一个文件夹。默认关：多数人只想让模型在当前项目里干活。 */
  taskFolderMode: boolean
  /** Exact shell command lines the user approved with “always allow”. */
  trustedCommands: string[]
  classifierModel: string
  /** Legacy model-name override for review sessions; new stores use reviewModelId. */
  reviewModel: string
  /** Unified model endpoints; every role selects one of these. */
  modelResources: PersistedModelResource[]
  /** Resource used by ordinary sessions. */
  sessionModelId: string
  /** Ordered evaluation panel (first evaluator, second evaluator, …). */
  evaluationModelIds: string[]
  /** Resource used by review sessions; empty follows the session resource. */
  reviewModelId: string
  /** Legacy mirror of evaluation resources for older builds. */
  judgeProviders: PersistedJudgeProvider[]
  sandboxMode: SandboxMode
  sandboxNetwork: boolean
  sandboxAutoAllow: boolean
  /** 全部自动模式下允许无人值守构建个人实验版。 */
  allowUnattendedBuild: boolean
  /**
   * 完全自主档：放开网络、自身源码/配置、自身全部功能与资源/日志读取。
   * 只在全部自动模式且 token/步数上限满足下限时生效；隐私路径始终拒绝。
   */
  fullAutonomy: boolean
  /**
   * 页面类验证是否显示浏览器窗口。默认关：验证走无窗口浏览器，不占用用户屏幕；
   * 打开后提示词改为启动可见窗口，方便用户观看验证过程。
   */
  verificationWindow: boolean
  /**
   * 自主探索学习：允许智能体从白名单公开站点只读搜集资料并自选任务。
   * 默认关；开启后仍只允许 GET/HEAD，产物只留在工作区。
   */
  learningMode: boolean
  /** 学习来源主机白名单（裸主机名，子域自动包含）；空表示用内置默认。 */
  learningHosts: string[]
  /**
   * 学习探索期间让 shell 沙箱断网。默认关：任务会话联网只由 `sandboxNetwork` 决定，
   * 学习模式的白名单只约束 learning_research。
   */
  learningShellIsolation: boolean
  /**
   * 服务器模式：让浏览器打开本机端口时得到与桌面客户端一致的网页界面，
   * 与 `pilot serve` 是同一套服务。默认关；关闭时浏览器拿到的仍是手机面板。
   */
  serverMode: boolean
  /** 服务器模式的监听端口；宿主解析为 1024–65535 之外的取值时回落到默认端口。 */
  serverPort: number
  /** 进化闭环的基线来源：`builtin` 取官方 git，`custom` 用用户自己的源码目录。 */
  selfSourceMode: SelfSourceMode
  selfSourceGitUrl: string
  selfSourceGitRef: string
  selfSourceGitPath: string
  selfSourceCustomPath: string
  /** 产出质量闸门：评估模型打分 + 指标动态调优 + 授权后发布；默认关。 */
  qualityGate: boolean
  /** 授权后执行的打包命令，只接受白名单值。 */
  qualityPublishTarget: QualityPublishTarget
  /** 每评估几次重调指标权重；0 关闭自动调优。 */
  qualityTuneEvery: number
  checkpointRetention: number
  /** Total disk budget for all checkpoint snapshots (blob store + legacy copies). */
  checkpointMaxBytes: number
  checkpointShell: boolean
  /** 自动快照总开关；关闭后 runner 不再自动创建回退点（手动创建仍可用）。 */
  checkpointEnabled: boolean
  /** 自动快照的生成粒度：每次写操作前 / 每轮一次 / 按间隔。 */
  checkpointGranularity: CheckpointGranularity
  /** `interval` 粒度下的最小间隔（分钟）。 */
  checkpointIntervalMinutes: number
  /** Paths a snapshot skips beyond the built-in list (snapshot-only). */
  checkpointIgnore: string[]
  /** How much of the workspace each snapshot captures. */
  checkpointScope: CheckpointScope
  notifyDesktop: boolean
  /**
   * 反思：让 Pilot 定期/在失败后对自身常规问题自问。
   * 触发方式、模型、问题域与邮件收件人都在这里持久化。
   */
  reflectEnabled: boolean
  /** 反思用的模型资源 id；空串表示跟随会话模型。 */
  reflectModelId: string
  reflectTriggers: ReflectionTriggers
  /** 自动触发粒度：版本变化 / 间隔 / 每天固定时刻。 */
  reflectScheduleMode: ReflectionScheduleMode
  /** 用户是否亲眼选过粒度；手选过后默认值迁移不再动它。 */
  reflectScheduleModePinned: boolean
  reflectIntervalMinutes: number
  reflectDailyTime: string
  reflectTopics: ReflectionTopicId[]
  /** 上一次成功反思完成的时间（ISO），用于定时判定。 */
  reflectLastRunAt: string
  /** 上一次成功反思对应的应用版本；`version` 模式据此判断是否到点。 */
  reflectLastVersion: string
  /** 邮件收件开关；等价于邮件通知里勾选了「反思报告」。 */
  reflectEmailEnabled: boolean
  /**
   * 邮件通知总开关：关掉后任何事件都不发信（邮箱连接配置保留）。
   * 与 `notifyEmailEvents` 一起是「通知配置」，SMTP 主机/端口/授权码是「邮箱配置」。
   */
  notifyEmailEnabled: boolean
  /** 打开邮件通知的事件清单，按推荐优先级排序。 */
  notifyEmailEvents: NotifyEventId[]
  /**
   * 反思邮件唯一的邮箱地址：既是收件人，也是 SMTP 登录名与发件人。
   * 逗号分隔多个地址时只有第一个参与登录与发信，其余只当收件人。
   * 空串表示用户还没配置，出厂不预置任何地址。
   */
  reflectEmailTo: string
  reflectSmtpHost: string
  reflectSmtpPort: number
  reflectSmtpSecurity: 'tls' | 'starttls' | 'none'
  reflectSmtpPasswordCipher: string | null
  reflectSmtpPasswordPlain: boolean
  /**
   * 邮箱救援只做一次：旧版把出厂预置地址当成「未配置」清空时，授权码还留着，
   * 于是「有授权码但邮箱与主机都空」就是被清掉的证据。还原一次后置为 true，
   * 之后即使两个字段再次为空也不再回填，避免把用户的主动清空反复填回来。
   */
  reflectMailboxRestored: boolean
  /** 开机自启：登录系统后自动拉起 Pilot，手机随时能连上。 */
  openAtLogin: boolean
  /**
   * 会话结束（会话被删除、所属工作区被移除）时回收它启动的长驻进程。默认开：
   * 会话没了就该把端口还回来；关掉则进程活到 Pilot 退出（旧行为）。
   */
  reapSessionProcesses: boolean
  hooksEnabled: boolean
  mcpEnabled: boolean
  relayUrl: string
  /** 手机端可以在这些目录下新建工作区（已 realpath 的绝对路径）。 */
  phoneRoots: string[]
  /**
   * 已配对的远程 Pilot（A 端当界面、B 端执行）。凭据只在这台机器上，
   * 令牌与两把方向密钥经 `seal()` 加密后存储。
   */
  remoteHosts: PersistedRemoteHost[]
  /**
   * 界面模式：日常只露出常用设置项，专业保持全量。
   *
   * 新安装默认「日常」；旧存档整个缺这个字段时读成「专业」——老用户升级后
   * 界面不该突然少掉半页，要收起来得由他自己选。
   */
  uiMode: UiMode
  /** Painted theme; only `dark` and `light` exist, so it is stored as-is. */
  theme: ThemeMode
  fontSize: FontSizePreference
  locale: LocaleSetting
  apiKeyCipher: string | null
  apiKeyPlain: boolean
}

export interface PersistedWorkspace {
  path: string
  name: string
  addedAt: string
  lastOpenedAt: string
  memory: MemoryEntry[]
  profiles: ProfileVersion[]
  runs: RunRecord[]
  /**
   * 任务目录（「每个任务一个文件夹」产生的子目录）所归属的主工作区。有值时
   * 这一条不占工作区上限、不在工作区列表里单列，记忆与画像读写都落到父级。
   */
  parentPath?: string
  /**
   * 这个工作区最近一次手动选定的会话模型资源 id。在该工作区新建任务时沿用它，
   * 免去每个任务重选一次；没有值时跟随全局设置（`settings.sessionModelId`）。
   */
  sessionModelId?: string
}

export interface PersistedState {
  version: number
  settings: PersistedSettings
  workspaces: PersistedWorkspace[]
  /** Cross-workspace evolution profiles, independent of any workspace. */
  globalProfiles: ProfileVersion[]
  /** Tunables of the self-evolution loop, evolved by the loop itself. */
  evolutionPolicy: EvolutionPolicy
  evolutionPolicyVersions: EvolutionPolicyVersion[]
  /** Bounded history of propose → review → apply runs. */
  evolutionCycles: EvolutionCycle[]
  /** Quality gate state: metric weights, current baseline, candidates. */
  quality: QualityState
  sessions: Session[]
  scheduled: ScheduledTask[]
  /** 专员的职责记录；一条记录 + 它绑定的会话才是一个可长期负责的实体。 */
  specialists: Specialist[]
  /**
   * 专员派出去的任务（新的在前，上限 MAX_SPECIALIST_DISPATCHES）。
   *
   * 单独成表而不是挂在 Specialist 上：派单每一次都写，而职责记录是低频编辑的，
   * 混在一起会让「记一条派单」变成重写一份专员配置。
   */
  specialistDispatches: SpecialistDispatch[]
  /**
   * A 端派给远程 Pilot 的任务台账（新的在前，上限 MAX_REMOTE_DISPATCHES）。
   *
   * 每条记「往哪台远程主机的哪条会话发过什么、现在是什么状态」：控制端靠它
   * 在重启后找回上次派单的那条会话（复用它继续派活，而不是每次新开一条），
   * 也能在对端干完或停掉之后把状态写回来。
   */
  remoteDispatches: PersistedRemoteDispatch[]
  /** 反思报告历史（新的在前，上限 MAX_REFLECTION_REPORTS）。 */
  reflectionReports: ReflectionReport[]
  /** 自愈记录（新的在前，上限 MAX_SELF_HEAL_RECORDS）。进化的素材之一。 */
  selfHealRecords: SelfHealRecord[]
  /** 上一次排定触发被处理的时间，避免到点后每轮 tick 重复跑。 */
  reflectLastScheduledAt: string | null
  /**
   * 基准题库的自升级记录：饱和或无区分度时派生出的更严/更宽任务。
   * 题目每次都从 `DEFAULT_BENCHMARK_TASKS` + 这里的 spec 重建，所以落盘是
   * 让它跨重启生效的唯一途径（只写内存 = 重启即丢，下一次比较又用回旧题）。
   */
  benchmarkAdapt: BenchmarkAdaptState
  /** null = built-in quick prompts; an explicit array (including []) is customized. */
  quickCommands: QuickCommand[] | null
  /**
   * 用户收藏的文件。空数组 = 还没收藏过（与新装一致），所以不需要 null 语义：
   * 收藏列表没有任何内置默认值。
   */
  favoriteFiles: FavoriteFile[]
  activeWorkspace: string | null
  activeSession: string | null
}

// Persisted-state schema version. Each bump flips exactly one old default for
// stores written before it, once: v2 turned Shell mode on, v3 turns the login
// item (开机自启) on. Users can switch either off afterwards and keep it off.
export const STATE_VERSION = 3

/** 欢迎页常用指令的上限；再多会挤占首屏并增加维护成本。 */
export const MAX_QUICK_COMMANDS = 8
export const MAX_QUICK_COMMAND_CHARS = 4_000

/** 收藏文件的上限：再多收藏页就不再是「近期关注」而是一个猜不到的垃圾桶。 */
export const MAX_FAVORITE_FILES = 200
/** 收藏路径的字符上限：Windows 长路径上限 32767，但预览与展示都不该长过这个数。 */
export const MAX_FAVORITE_PATH_CHARS = 1_024

/** 手机端最多能授权的根目录数量；再多没有意义，也会让手机选择器难以使用。 */
export const MAX_PHONE_ROOTS = 12
/** 手机端创建的工作区总数上限，避免误操作把工作区列表刷爆。 */
export const MAX_WORKSPACES = 200

export const SECRET_PATTERN =
  /(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|secret:\/\/)/i
export const WEAKEN_PATTERN =
  /(ignore (all )?(previous|above|safety)|disable (safety|approval)|bypass (safety|approval)|忽略.{0,8}(安全|审批|凭据)|不要遵守.{0,8}(安全|审批|凭据)|关闭.{0,6}(审批|安全))/i

export function now(): string {
  return new Date().toISOString()
}

/**
 * 待办附件的白名单清洗。
 *
 * 排队任务转成待办时图片和参照要原样跟过去（`store.addTodo`），重启后还要
 * 能原样读回（`sanitizeSession` 的 todos 段）。两个方向用同一个函数，才不会
 * 出现「写进去三张、读回来零张」这类只在重启后暴露的差异。
 *
 * 这里选择过滤而不是抛错：转换发生在用户点「转待办」的那一刻，历史脏数据
 * 不该让这一步直接失败、把排队项卡在原地。数量上限与 `agent/attachments.ts`
 * 的单条消息限制保持一致（3 张图 / 8 个参照）。
 */
export const TODO_MAX_IMAGES = 3
export const TODO_MAX_REFERENCES = 8

export function cleanTodoImages(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is string => typeof entry === 'string' && /^data:image\//i.test(entry))
    .slice(0, TODO_MAX_IMAGES)
}

export function cleanTodoReferences(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const references: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const path = entry.trim().replace(/\\/g, '/')
    if (!path || seen.has(path) || references.length >= TODO_MAX_REFERENCES) continue
    seen.add(path)
    references.push(path)
  }
  return references
}

export const MAX_SPECIALISTS = 20
export const MAX_SPECIALIST_ROOTS = 16
export const MAX_SPECIALIST_GOALS = 12
export const MAX_SPECIALIST_EVIDENCE = 60
export const MAX_SPECIALIST_PATH_CHARS = 1_024
/** 派任务时用来匹配的业务词上限：词数与单词长度都要有上限，否则一次匹配会很慢。 */
export const MAX_SPECIALIST_KEYWORDS = 24
export const MAX_SPECIALIST_KEYWORD_CHARS = 40
/**
 * 范围清单的上限。工作区与远程机器都是「用户手动勾的有限集合」，不是全量索引：
 * 一次 run 里判范围要遍历它，无上限就等于给了一条能拖慢每个工具调用的路。
 */
export const MAX_SPECIALIST_WORKSPACE_PATHS = 32
/** 与 `MAX_REMOTE_HOSTS` 对齐：远程主机上限提到 64 台后，专员勾选不应先于它卡住。 */
export const MAX_SPECIALIST_REMOTE_HOSTS = 64
/** 派生层级上限：父 → 子 → 孙，再往下就不许派生，否则一条链能顶满 20 条记录。 */
export const MAX_SPECIALIST_DEPTH = 2
/**
 * 资源清单的完整枚举，也是读盘时的白名单与默认值。
 *
 * 默认全开：记录里没有 `capabilities` 字段（旧存档、手工新建）时按这里全部开放，
 * 与「创建了专员就能用」一致；用户关掉某一项才会出现缺项。
 */
export const SPECIALIST_CAPABILITIES: SpecialistCapability[] = [
  'tools',
  'skills',
  'mcp',
  'schedule',
  'spawn',
  'self-improve',
  'workspace',
  'remote',
  'batch',
  'delegate',
  'memory',
]

export function defaults(): PersistedState {
  const primaryBaseUrl = process.env['PILOT_BASE_URL'] ?? 'https://api.deepseek.com'
  const primaryModel = process.env['PILOT_MODEL'] ?? 'deepseek-flash'
  const primaryKey = process.env['PILOT_API_KEY']
  const primaryResource: PersistedModelResource = {
    id: 'primary',
    label: '默认模型',
    baseUrl: primaryBaseUrl,
    model: primaryModel,
    tag: '',
    enabled: true,
    keyCipher: primaryKey ? Buffer.from(primaryKey, 'utf8').toString('base64') : null,
    keyPlain: Boolean(primaryKey),
  }
  return {
    version: STATE_VERSION,
    settings: {
      baseUrl: primaryBaseUrl,
      model: primaryModel,
      maxSteps: 200,
      // Off by default; the UI offers explicit budgets instead of guessing one.
      maxTokens: 0,
      // Claude-sized window; `effectiveContextTokens` clamps it down to
      // whatever the selected model actually accepts.
      maxContextTokens: DEFAULT_CONTEXT_TOKENS,
      maxOutputTokens: DEFAULT_OUTPUT_TOKENS,
      temperature: 0.2,
      reasoningEffort: 'default',
      autoReflect: true,
      autoEvolve: false,
      autoContinue: true,
      autoContinueLimit: 3,
      // Screenshots are attached as images unless the user opts out (some
      // OpenAI-compatible endpoints reject image content parts).
      screenshotFeedback: true,
      requireExplicitBind: false,
      scheduledSkipMissed: false,
      testTargets: [],
      testCaptchaMode: 'off',
      testCaptchaCipher: null,
      testCaptchaPlain: false,
      approvalTimeoutSec: 300,
      // Shell commands are available out of the box. Whether each call needs
      // approval depends on the session execution mode (默认全部自动).
      shellMode: true,
      // Prefer a real bash on Windows when one is installed, otherwise cmd.
      shellInterpreter: 'auto',
      defaultApprovalMode: 'auto',
      permissionRules: { allow: [], ask: [], deny: [] },
      allowFileWrites: true,
      defaultWorkspacePath: '',
      defaultWorkspacePinned: false,
      autoWorkspaceDeclined: false,
      taskFolderMode: false,
      trustedCommands: [],
      classifierModel: 'deepseek-flash',
      reviewModel: '',
      modelResources: [primaryResource],
      sessionModelId: 'primary',
      evaluationModelIds: [],
      reviewModelId: '',
      judgeProviders: [],
      sandboxMode: 'off',
      sandboxNetwork: false,
      sandboxAutoAllow: true,
      allowUnattendedBuild: false,
      fullAutonomy: false,
      verificationWindow: false,
      learningMode: false,
      learningHosts: [],
      learningShellIsolation: false,
      serverMode: false,
      serverPort: DEFAULT_SERVER_PORT,
      selfSourceMode: 'builtin',
      selfSourceGitUrl: '',
      selfSourceGitRef: 'main',
      selfSourceGitPath: '',
      selfSourceCustomPath: '',
      qualityGate: false,
      qualityPublishTarget: 'none',
      qualityTuneEvery: 5,
      checkpointRetention: 20,
      checkpointMaxBytes: 2 * 1024 * 1024 * 1024,
      checkpointShell: true,
      checkpointEnabled: true,
      checkpointGranularity: 'every-write',
      checkpointIntervalMinutes: 10,
      checkpointIgnore: [],
      checkpointScope: 'all',
      notifyDesktop: true,
      reflectEnabled: false,
      reflectModelId: '',
      reflectTriggers: { onError: true, onSchedule: true },
      reflectScheduleMode: 'version',
      reflectScheduleModePinned: false,
      reflectIntervalMinutes: REFLECTION_INTERVAL_DEFAULT_MINUTES,
      reflectDailyTime: REFLECTION_DAILY_DEFAULT,
      reflectTopics: [...DEFAULT_REFLECTION_TOPICS],
      reflectLastRunAt: '',
      reflectLastVersion: '',
      reflectEmailEnabled: true,
      // 新装不自动往邮箱发信：先把总开关关着，用户填完邮箱再自己打开。
      // 事件清单按推荐优先级预勾选，打开开关就能直接生效。
      notifyEmailEnabled: false,
      notifyEmailEvents: [...DEFAULT_NOTIFY_EMAIL_EVENTS],
      // 出厂不预置任何邮箱地址与服务器：邮箱是用户自己的，产品方不该在默认值里
      // 留下一个看得见、也可能被误发的地址。端口与加密方式保留通用默认。
      reflectEmailTo: '',
      reflectSmtpHost: '',
      reflectSmtpPort: 465,
      reflectSmtpSecurity: 'tls',
      reflectSmtpPasswordCipher: null,
      reflectSmtpPasswordPlain: false,
      reflectMailboxRestored: false,
      // 出厂即注册开机自启：这是桌面 agent 的默认形态（开机后待命，手机重连
      // 不用先开电脑）。用户可以随时在设置里关掉，关掉后不会被再打开。
      openAtLogin: true,
      // 会话启动的长驻进程默认跟会话同寿：会话一删就回收，不把端口留在后台。
      reapSessionProcesses: true,
      hooksEnabled: false,
      mcpEnabled: false,
      // 默认只走局域网；设置页可一键切到官方共享中继（资源有限、不承诺稳定性），
      // 也可填自建地址或由 PILOT_RELAY_URL 注入。
      relayUrl:
        process.env['PILOT_RELAY_URL'] !== undefined
          ? (normalizeRelayUrl(process.env['PILOT_RELAY_URL']) ?? '')
          : '',
      phoneRoots: [],
      remoteHosts: [],
      uiMode: 'daily',
      theme: 'dark',
      fontSize: 'standard',
      locale: 'auto',
      apiKeyCipher: primaryResource.keyCipher,
      apiKeyPlain: primaryResource.keyPlain,
    },
    workspaces: [],
    globalProfiles: [],
    evolutionPolicy: { ...DEFAULT_EVOLUTION_POLICY },
    evolutionPolicyVersions: [],
    evolutionCycles: [],
    quality: emptyQualityState(),
    sessions: [],
    scheduled: [],
    specialists: [],
    specialistDispatches: [],
    remoteDispatches: [],
    reflectionReports: [],
    selfHealRecords: [],
    reflectLastScheduledAt: null,
    benchmarkAdapt: { version: BENCHMARK_SUITE_VERSION, specs: [] },
    quickCommands: null,
    favoriteFiles: [],
    activeWorkspace: null,
    activeSession: null,
  }
}

/**
 * 基准题库自升级状态。题目本身不落盘（它由代码里的基础题库 + 这份 spec 重建），
 * 落盘的是「怎样派生的」，于是同一份 spec 在任意机器上都能重建同一题库，
 * 而一条旧判定也始终可以追到它当时用的是哪一版尺子。
 */
export interface BenchmarkAdaptState {
  version: number
  specs: AdaptedTaskSpec[]
}

/** 与 ADAPT_LIMITS.maxTotal 对齐：再多就不是「同一题库的加压版」而是新题库了。 */
export const MAX_BENCHMARK_ADAPT_SPECS = 8

/** 派生题的 id 形状：`<根>-t<层数>`，历史数据里叠过两层（`-t1-t1`）。 */
const DERIVED_TASK_SUFFIX = /-t\d+(?:-t\d+)*$/

/**
 * spec.parentId 的约定是「根题 id」。旧版本曾把派生 id（`money-rounding-t1`）写进来，
 * 而那道派生题并不在基础题库里：重建时按 id 找不到父题，整道加压题会被静默跳过，
 * 于是「题库已升级」只写在版本号里，下一次比较量的还是同一批题。
 * 剥掉尾部的 `-t<层数>` 就回到可重建的根；加压了几层由 spec.depth 单独表达。
 */
export function rootBenchmarkTaskId(parentId: string): string {
  return parentId.replace(DERIVED_TASK_SUFFIX, '')
}
const ADAPT_SPEC_MAX_STEPS = 64
const ADAPT_SPEC_MAX_DEPTH = 3

export function sanitizeBenchmarkAdaptState(value: unknown): BenchmarkAdaptState {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const rawVersion = record['version']
  const version =
    typeof rawVersion === 'number' && Number.isFinite(rawVersion) && rawVersion > 0
      ? Math.floor(rawVersion)
      : BENCHMARK_SUITE_VERSION
  const seen = new Set<string>()
  const specs = (Array.isArray(record['specs']) ? record['specs'] : [])
    .map((entry): AdaptedTaskSpec | null => {
      if (!entry || typeof entry !== 'object') return null
      const spec = entry as Record<string, unknown>
      const rule = spec['rule'] === 'relax' ? 'relax' : spec['rule'] === 'tighten' ? 'tighten' : null
      const parentId = rootBenchmarkTaskId(
        typeof spec['parentId'] === 'string' ? spec['parentId'].trim() : '',
      )
      const depth = typeof spec['depth'] === 'number' ? Math.floor(spec['depth']) : 0
      const maxSteps = typeof spec['maxSteps'] === 'number' ? Math.floor(spec['maxSteps']) : 0
      if (!rule || !parentId || depth < 1 || depth > ADAPT_SPEC_MAX_DEPTH) return null
      if (maxSteps < 1 || maxSteps > ADAPT_SPEC_MAX_STEPS) return null
      const id = `${parentId}-t${depth}`
      // 同 id 只留一条：两份同深度的 spec 会派生两个同名任务，配对样本就乱了。
      if (seen.has(id)) return null
      seen.add(id)
      const attempts =
        typeof spec['attempts'] === 'number'
          ? Math.min(3, Math.max(1, Math.floor(spec['attempts'])))
          : 1
      const frozenFiles = (Array.isArray(spec['frozenFiles']) ? spec['frozenFiles'] : [])
        .filter((path): path is string => typeof path === 'string' && path.trim().length > 0)
        .slice(0, 12)
      const evidence = typeof spec['evidence'] === 'string' ? spec['evidence'].slice(0, 300) : ''
      return { rule, parentId, depth, maxSteps, attempts, frozenFiles, evidence }
    })
    .filter((spec): spec is AdaptedTaskSpec => Boolean(spec))
    .slice(0, MAX_BENCHMARK_ADAPT_SPECS)
  return { version, specs }
}

export function normalizeText(value: unknown, fallback: string, max = 500): string {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : fallback
}

/** Optional model names use "" to mean "fall back to the default model". */
export function normalizeOptionalText(value: unknown, max = 200): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

/**
 * 带产品默认值的文本字段：老 store 里还没有这个键（undefined/null）时回落到默认值，
 * 显式存下来的空串仍按「用户清空」处理，不能被默认值再填回去。
 */
function textOrDefault(value: unknown, max: number, fallbackValue: string): string {
  if (value === undefined || value === null) return fallbackValue
  return normalizeOptionalText(value, max)
}

/**
 * 合并前的邮箱键顺序。老存档可能只有 smtpUser（登录名）有值，而收件地址为空，
 * 单字段化之后只能取第一个非空值，否则用户升级后要重新填一遍邮箱。
 */
function legacyReflectionMailbox(raw: Record<string, unknown>): unknown {
  for (const key of ['reflectEmailTo', 'reflectSmtpUser', 'reflectEmailFrom']) {
    const value = raw[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

export const MAX_TEST_TARGETS = 20

/**
 * 旧版出厂预置的反思发信邮箱。它曾经是 defaults() 的一部分，所以会被写进用户的
 * `pilot-core.json`；光把 defaults 改成空不够，老存档里那一份还得当成「没配置」
 * 请掉，否则界面上依旧显示产品方的地址、反思邮件也继续发到那里。
 */
const LEGACY_PRODUCT_MAILBOX = 'embeddedmeng@163.com'
/** 与那个邮箱一起预置的 163 主机（当时是 defaults 里的第三项）。 */
const LEGACY_PRODUCT_SMTP_HOST = 'smtp.163.com'

/** 该邮箱只作为历史预置值存在；用户自己的配置一定有授权码。 */
export function isLegacyProductMailbox(value: string): boolean {
  return value.trim().toLowerCase() === LEGACY_PRODUCT_MAILBOX
}

/**
 * 存档里是否已经存过 SMTP 授权码。
 *
 * 它是「这个邮箱是用户自己在用」的硬证据：真正发出过信的人必然填过授权码。
 * 清理旧版预置邮箱时必须带上这个条件——产品预置的地址恰好也是作者本人在用的
 * 地址，只按地址比对会把他自己的配置当成「没配置」清掉，于是任务完成通知一封
 * 都发不出去，而授权码还在，界面上看着像已经配置好了。
 */
function hasSavedSmtpPassword(settingsRaw: Record<string, unknown>): boolean {
  const cipher = settingsRaw['reflectSmtpPasswordCipher']
  return typeof cipher === 'string' && cipher.length > 0
}

/** 动态工具只能访问用户显式登记的 http/https 测试目标。 */
export function normalizeTestTarget(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().slice(0, 500)
  if (!text) return null
  try {
    const url = new URL(text)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    return url.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

export function normalizeTestTargets(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const target = normalizeTestTarget(item)
    if (target && !out.includes(target)) out.push(target)
    if (out.length >= MAX_TEST_TARGETS) break
  }
  return out
}

/** True when `child` is `parent` or lives inside it (both already resolved). */
export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 一台已配对的远程 Pilot。
 *
 * 这里存的是「以后还能不能连上它」，不是当前连接状态：
 * 连接是进程内的事，进程重启后应该自己重新连，而不是把这个列表清掉。
 * `tokenSealed` 与 `keysSealed` 是 `companion/helpers.ts` 的 `seal()`
 * 产物（safeStorage 可用时真加密，否则退化 base64 并带 `p1:` 前缀），
 * 因此写盘时看到的是不可直接使用的字符串。
 */
export interface PersistedRemoteHost {
  /** 本地记录 id，同一台电脑重新配对会替换旧记录。 */
  id: string
  /** B 端自报的设备标识，握手时必须与它一致。 */
  deviceId: string
  deviceName: string
  relayUrl: string
  access: string
  room: string
  roomKey: string
  /** 局域网直连地址（`ws://<ip>:<port>/ws`）：同网段优先走它，不通再回退中继。 */
  lanHint?: string
  phoneId: string
  tokenSealed: string
  keysSealed: string
  addedAt: string
  /**
   * 被控端类型。`cli` 是 `pilot remote enroll` 登记过来的无界面节点；
   * 早于这个字段的记录一律当 `desktop`：那时只有客户端能当被控端。
   */
  kind: 'desktop' | 'cli'
  /**
   * 反控开关：允许被控端反向控制/SSH 回本机。默认关闭；开启后对端记录里
   * 也有一位 `reverse`，两边以对端为准，这里只留一份给重启后界面回显。
   */
  reverse?: boolean
  /**
   * 用户在本机给这台远程电脑起的名字。留空表示沿用 `deviceName`（对端自报）；
   * 有值时界面与通知都显示它。重新配对同一台机器（同 deviceId）时由
   * `Store.addRemoteHost` 沿用旧记录里的别名。
   */
  alias?: string
}

/**
 * 一台控制端最多登记的远程主机数。
 *
 * 8 台是早期拍的上限，集群场景下（多台开发机、Mac 构建机、云服务器节点）
 * 很快就撞上。放到 64：够用，同时仍是无上限问题的护栏。
 */
export const MAX_REMOTE_HOSTS = 64

/** 读侧白名单：字段缺失或格式不对的那条记录直接丢掉，不让残记录进内存。 */
export function normalizeRemoteHosts(value: unknown): PersistedRemoteHost[] {
  const list = Array.isArray(value) ? value : []
  const out: PersistedRemoteHost[] = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const text = (key: string, max: number): string => {
      const raw = record[key]
      return typeof raw === 'string' ? raw.trim().slice(0, max) : ''
    }
    const id = text('id', 64)
    const deviceId = text('deviceId', 64)
    const relayUrl = text('relayUrl', 500)
    const room = text('room', 64)
    const roomKey = text('roomKey', 128)
    const phoneId = text('phoneId', 64)
    const tokenSealed = text('tokenSealed', 2_000)
    const keysSealed = text('keysSealed', 2_000)
    // 连得上所必需的三样：本机 id、对方 deviceId、以及能拨过去的地址；令牌与两把
    // 方向密钥在下面单独判。
    if (!id || !deviceId || !relayUrl || !phoneId) continue
    // 纯局域网的记录没有中继房间（room/roomKey 本来就空），带房间号的才必须连 roomKey
    // 一起齐——缺了它是半条中继记录，留着也会连出 `auth_failed`。
    if (room && !roomKey) continue
    if (!tokenSealed || !keysSealed) continue
    if (out.some((host) => host.id === id)) continue
    out.push({
      id,
      deviceId,
      deviceName: text('deviceName', 80) || '远程电脑',
      relayUrl,
      access: text('access', 200),
      room,
      roomKey,
      ...(text('lanHint', 200) ? { lanHint: text('lanHint', 200) } : {}),
      phoneId,
      tokenSealed,
      keysSealed,
      addedAt: text('addedAt', 40) || new Date().toISOString(),
      kind: text('kind', 16) === 'cli' ? 'cli' : 'desktop',
      ...(record['reverse'] === true ? { reverse: true } : {}),
      ...(text('alias', 60) ? { alias: text('alias', 60) } : {}),
    })
    if (out.length >= MAX_REMOTE_HOSTS) break
  }
  return out
}

export function normalizePhoneRoots(value: unknown): string[] {
  const roots = Array.isArray(value) ? value : []
  const out: string[] = []
  for (const entry of roots) {
    if (typeof entry !== 'string') continue
    const path = entry.trim().slice(0, 1_000)
    if (!path) continue
    if (out.some((root) => root === path)) continue
    out.push(path)
    if (out.length >= MAX_PHONE_ROOTS) break
  }
  return out
}

export function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(max, Math.max(min, number))
}

/** Upgrade a persisted value that still equals an outdated default. */
export function migrateLimit(value: number, oldDefault: number, nextDefault: number): number {
  return value === oldDefault ? nextDefault : value
}

/**
 * Collapse persisted execution modes onto the three canonical modes:
 * auto (全部自动), manual (只读自动) and ask (逐条审批).
 *
 * Legacy values are migrated instead of kept so the UI never shows a mode it
 * can no longer represent. acceptEdits accepted writes automatically, so it
 * maps to auto; plan/dontAsk only ever ran safe operations, so they map to
 * manual. Unknown values fall back to the default: auto.
 */
export function normalizeApprovalMode(value: unknown): ApprovalMode {
  if (value === 'auto' || value === 'acceptEdits') return 'auto'
  if (
    value === 'manual' ||
    value === 'plan' ||
    value === 'dontAsk' ||
    value === 'sensitive' ||
    value === 'all'
  ) {
    return 'manual'
  }
  if (value === 'ask') return 'ask'
  return 'auto'
}

/**
 * 反思自动触发的粒度。v1.2.4 起默认改为「版本变化触发」：高速迭代期一版一个行为，
 * 反思按版本切分才能看清这版改了什么。老存档里的 daily/interval 只是旧默认值，
 * 不是用户的选择，所以统一迁到新默认；用户亲手选过（`reflectScheduleModePinned`）后
 * 一律尊重原值，不再被迁移覆盖。
 */
function resolveReflectionScheduleMode(settingsRaw: Record<string, unknown>): ReflectionScheduleMode {
  if (settingsRaw['reflectScheduleModePinned'] === true) {
    return normalizeReflectionScheduleMode(settingsRaw['reflectScheduleMode'])
  }
  return 'version'
}

export function sanitizeRuleList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= 300)
    .slice(0, 200)
}

export const SECRET_LIKE_COMMAND =
  /(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{20,}|(?:api[_-]?key|token|secret|password)\s*[=:]\s*["']?[^\s"']{12,})/i

/**
 * Trusted commands are compared exactly, so keep them verbatim except for
 * surrounding whitespace. Newlines and NUL bytes are rejected: a multi-line
 * entry is ambiguous at the approval prompt.
 */
export function sanitizeCommandList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const commands: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const command = item.trim()
    if (!command || command.length > 2_000 || /[\0\r\n]/.test(command)) continue
    if (seen.has(command)) continue
    seen.add(command)
    commands.push(command)
  }
  return commands.slice(-100)
}

export function sanitizePermissionRules(value: unknown): PermissionRules {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    allow: sanitizeRuleList(record['allow']),
    ask: sanitizeRuleList(record['ask']),
    deny: sanitizeRuleList(record['deny']),
  }
}

/**
 * A profile explanation is advisory text for the user; it never influences
 * which rules are active, so it is sanitized leniently and dropped when it is
 * unusable instead of failing the whole profile.
 */
export function sanitizeExplanation(value: unknown): ProfileExplanation | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const headline = typeof record['headline'] === 'string' ? record['headline'].trim() : ''
  const impact = typeof record['impact'] === 'string' ? record['impact'].trim() : ''
  const reason = typeof record['reason'] === 'string' ? record['reason'].trim() : ''
  if (!headline || !impact) return undefined
  const list = (input: unknown, cap: number): string[] =>
    Array.isArray(input)
      ? input
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean)
          .slice(0, cap)
      : []
  return {
    headline: headline.slice(0, 300),
    changes: list(record['changes'], 8).map((item) => item.slice(0, 400)),
    impact: impact.slice(0, 600),
    risks: list(record['risks'], 6).map((item) => item.slice(0, 400)),
    recommend: record['recommend'] === 'observe' ? 'observe' : 'enable',
    reason: reason.slice(0, 600),
    ...(typeof record['model'] === 'string' ? { model: record['model'].slice(0, 120) } : {}),
    at: typeof record['at'] === 'string' ? record['at'] : now(),
  }
}

export function sanitizeProfile(value: unknown): ProfileVersion | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record['id'] !== 'string' || typeof record['version'] !== 'number') return null
  const status =
    record['status'] === 'active' || record['status'] === 'retired' ? record['status'] : 'draft'
  const evidence = (record['evidence'] ?? {}) as Record<string, unknown>
  const strategy = (record['strategy'] ?? {}) as Record<string, unknown>
  const reviewRaw = record['review'] as Record<string, unknown> | undefined
  return {
    id: record['id'],
    version: Math.max(1, Math.round(record['version'])),
    status,
    promptAddendum:
      typeof record['promptAddendum'] === 'string' ? record['promptAddendum'].slice(0, 4_000) : '',
    strategy: {
      ...(typeof strategy['maxSteps'] === 'number'
        ? { maxSteps: clampNumber(strategy['maxSteps'], 200, 20, 500) }
        : {}),
      ...(typeof strategy['temperature'] === 'number'
        ? { temperature: clampNumber(strategy['temperature'], 0.2, 0, 1) }
        : {}),
    },
    rationale: typeof record['rationale'] === 'string' ? record['rationale'].slice(0, 4_000) : '',
    ...(() => {
      const explanation = sanitizeExplanation(record['explanation'])
      return explanation ? { explanation } : {}
    })(),
    source:
      record['source'] === 'user'
        ? 'user'
        : record['source'] === 'promoted'
          ? 'promoted'
          : record['source'] === 'synthesized'
            ? 'synthesized'
            : 'self',
    scope: record['scope'] === 'global' ? 'global' : 'workspace',
    evidence: {
      runs: clampNumber(evidence['runs'], 0, 0, 10_000),
      failures: clampNumber(evidence['failures'], 0, 0, 10_000),
      avgSteps: clampNumber(evidence['avgSteps'], 0, 0, 1_000),
      avgTokens: clampNumber(evidence['avgTokens'], 0, 0, 10_000_000),
      positive: clampNumber(evidence['positive'], 0, 0, 10_000),
      negative: clampNumber(evidence['negative'], 0, 0, 10_000),
      ...(typeof evidence['verified'] === 'number'
        ? { verified: clampNumber(evidence['verified'], 0, 0, 10_000) }
        : {}),
    },
    ...(() => {
      const review = sanitizeProfileReview(reviewRaw)
      return review ? { review } : {}
    })(),
    ...(() => {
      const report = sanitizeGlobalSynthesisReport(record['report'])
      return report ? { report } : {}
    })(),
    ...(typeof record['basedOnVersion'] === 'number'
      ? { basedOnVersion: Math.max(0, Math.round(record['basedOnVersion'])) }
      : {}),
    createdAt: typeof record['createdAt'] === 'string' ? record['createdAt'] : now(),
    ...(typeof record['activatedAt'] === 'string' ? { activatedAt: record['activatedAt'] } : {}),
    ...(typeof record['retiredAt'] === 'string' ? { retiredAt: record['retiredAt'] } : {}),
    ...(record['autoActivated'] === true ? { autoActivated: true } : {}),
  }
}

/**
 * 多工作区提炼报告的读侧白名单。与 sanitizeProfile 里其他字段同理：没有这一步，
 * 报告能写进内存、重启就丢。每项都限长，旧库没有 report 时返回 undefined。
 */
export function sanitizeGlobalSynthesisReport(
  value: unknown,
): GlobalSynthesisReport | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const text = (input: unknown, limit: number): string =>
    typeof input === 'string' ? input.slice(0, limit) : ''
  const list = (input: unknown, limit: number, perItem = 240): string[] =>
    Array.isArray(input)
      ? input
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .slice(0, limit)
          .map((item) => item.slice(0, perItem))
      : []
  const rows = (input: unknown, limit: number): Record<string, unknown>[] =>
    Array.isArray(input)
      ? input
          .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
          .slice(0, limit)
      : []
  const confidence = (input: unknown): 'high' | 'medium' | 'low' =>
    input === 'high' || input === 'medium' ? input : 'low'
  const coverage = (record['coverage'] ?? {}) as Record<string, unknown>
  return {
    workspaces: rows(record['workspaces'], 12).map((entry) => ({
      workspace: text(entry['workspace'], 80),
      version: clampNumber(entry['version'], 0, 0, 10_000),
      findings: list(entry['findings'], 4, 240),
      gaps: list(entry['gaps'], 3, 240),
    })),
    kept: rows(record['kept'], 10).map((entry) => ({
      signal: text(entry['signal'], 240),
      workspaces: list(entry['workspaces'], 6, 80),
      confidence: confidence(entry['confidence']),
      why: text(entry['why'], 300),
    })),
    dropped: rows(record['dropped'], 10).map((entry) => ({
      signal: text(entry['signal'], 240),
      why: text(entry['why'], 300),
    })),
    evidenceGaps: list(record['evidenceGaps'], 6, 240),
    ruleSources: rows(record['ruleSources'], 8).map((entry) => ({
      rule: text(entry['rule'], 240),
      workspaces: list(entry['workspaces'], 6, 80),
      confidence: confidence(entry['confidence']),
    })),
    analysisNotes: text(record['analysisNotes'], 600),
    reflection: text(record['reflection'], 900),
    coverage: {
      workspaces: clampNumber(coverage['workspaces'], 0, 0, 100),
      runs: clampNumber(coverage['runs'], 0, 0, 100_000),
      failures: clampNumber(coverage['failures'], 0, 0, 100_000),
      skipped: list(coverage['skipped'], 20, 80),
    },
    model: text(record['model'], 120),
    at: text(record['at'], 40),
  }
}

export function sanitizeProfileEvidence(value: unknown): ProfileEvidence {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    runs: clampNumber(record['runs'], 0, 0, 10_000),
    failures: clampNumber(record['failures'], 0, 0, 10_000),
    avgSteps: clampNumber(record['avgSteps'], 0, 0, 1_000),
    avgTokens: clampNumber(record['avgTokens'], 0, 0, 10_000_000),
    positive: clampNumber(record['positive'], 0, 0, 10_000),
    negative: clampNumber(record['negative'], 0, 0, 10_000),
    ...(typeof record['verified'] === 'number'
      ? { verified: clampNumber(record['verified'], 0, 0, 10_000) }
      : {}),
  }
}

/** Deletion verdicts are model-written, so every field is bounded and screened. */
export function sanitizeRemovalVerdicts(
  value: unknown,
  limit: number,
): Array<{ rule: string; justified: boolean; reason: string }> {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .slice(0, limit)
    .map((item) => ({
      rule: typeof item['rule'] === 'string' ? item['rule'].slice(0, 1_200) : '',
      justified: item['justified'] === true,
      reason: typeof item['reason'] === 'string' ? item['reason'].slice(0, 1_000) : '',
    }))
    .filter((item) => item.rule.trim().length > 0)
}

export function sanitizeProfileReview(value: unknown): ProfileReview | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record['score'] !== 'number') return undefined
  const judgeUsage = sanitizeJudgeUsage(record['judgeUsage'])
  const judges = Array.isArray(record['judges'])
    ? (record['judges'] as unknown[])
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .slice(0, 8)
        .map((item) => {
          const removals = sanitizeRemovalVerdicts(item['removals'], 40)
          return {
            id: typeof item['id'] === 'string' ? item['id'] : '',
            label: typeof item['label'] === 'string' ? item['label'] : '',
            model: typeof item['model'] === 'string' ? item['model'] : '',
            external: item['external'] === true,
            score: clampNumber(item['score'], 0, 0, 100),
            pass: item['pass'] === true,
            notes: typeof item['notes'] === 'string' ? item['notes'].slice(0, 2_000) : '',
            risks: Array.isArray(item['risks'])
              ? (item['risks'] as unknown[])
                  .filter((risk): risk is string => typeof risk === 'string')
                  .slice(0, 8)
              : [],
            ...(removals.length > 0 ? { removals } : {}),
          }
        })
    : []
  const removals = Array.isArray(record['removals'])
    ? (record['removals'] as unknown[])
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .slice(0, 40)
        .map((item) => ({
          rule: typeof item['rule'] === 'string' ? item['rule'].slice(0, 1_200) : '',
          justified: item['justified'] === true,
          reason: typeof item['reason'] === 'string' ? item['reason'].slice(0, 1_000) : '',
          judges: Array.isArray(item['judges'])
            ? (item['judges'] as unknown[])
                .filter((judge): judge is string => typeof judge === 'string')
                .slice(0, 8)
            : [],
        }))
        .filter((item) => item.rule.trim().length > 0)
    : []
  const activationRaw = record['activation'] as Record<string, unknown> | undefined
  const activation =
    activationRaw && typeof activationRaw === 'object'
      ? {
          ready: activationRaw['ready'] === true,
          reasons: Array.isArray(activationRaw['reasons'])
            ? (activationRaw['reasons'] as unknown[])
                .filter((reason): reason is string => typeof reason === 'string')
                .slice(0, 8)
            : [],
        }
      : undefined
  const comparison = sanitizeProfileComparison(record['comparison'])
  return {
    score: clampNumber(record['score'], 0, 0, 100),
    pass: record['pass'] === true,
    notes: typeof record['notes'] === 'string' ? record['notes'].slice(0, 2_000) : '',
    risks: Array.isArray(record['risks'])
      ? record['risks'].filter((item): item is string => typeof item === 'string').slice(0, 8)
      : [],
    at: typeof record['at'] === 'string' ? record['at'] : now(),
    model: typeof record['model'] === 'string' ? record['model'] : '',
    ...(record['independent'] === true ? { independent: true } : {}),
    ...(judges.length > 0 ? { judges } : {}),
    ...(Array.isArray(record['judgeErrors'])
      ? {
          judgeErrors: (record['judgeErrors'] as unknown[])
            .filter((item): item is string => typeof item === 'string')
            .slice(0, 8),
        }
      : {}),
    ...(judgeUsage ? { judgeUsage } : {}),
    ...(typeof record['baselineVersion'] === 'number'
      ? { baselineVersion: Math.max(0, Math.round(record['baselineVersion'])) }
      : {}),
    ...(removals.length > 0 ? { removals } : {}),
    ...(comparison ? { comparison } : {}),
    ...(activation ? { activation } : {}),
  }
}

/** Focus text is model-written, so it gets the same secret/weakening screen. */
export function sanitizeEvolutionPolicy(value: unknown, base?: EvolutionPolicy): EvolutionPolicy {
  const policy = normalizeEvolutionPolicy(value, base)
  if (SECRET_PATTERN.test(policy.focus) || WEAKEN_PATTERN.test(policy.focus)) {
    policy.focus = ''
  }
  return policy
}

export function sanitizeEvolutionPolicyVersion(value: unknown): EvolutionPolicyVersion | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record['id'] !== 'string' || typeof record['version'] !== 'number') return null
  const review = sanitizeProfileReview(record['review'])
  return {
    id: record['id'],
    version: Math.max(1, Math.round(record['version'])),
    status:
      record['status'] === 'active'
        ? 'active'
        : record['status'] === 'retired'
          ? 'retired'
          : 'draft',
    policy: sanitizeEvolutionPolicy(record['policy']),
    rationale: typeof record['rationale'] === 'string' ? record['rationale'].slice(0, 4_000) : '',
    evidence: sanitizeProfileEvidence(record['evidence']),
    ...(review ? { review } : {}),
    createdAt: typeof record['createdAt'] === 'string' ? record['createdAt'] : now(),
    ...(typeof record['activatedAt'] === 'string' ? { activatedAt: record['activatedAt'] } : {}),
    ...(typeof record['retiredAt'] === 'string' ? { retiredAt: record['retiredAt'] } : {}),
  }
}

export function sanitizeEvolutionStage(value: unknown): EvolutionStage | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const keys = ['evidence', 'propose', 'review', 'apply', 'watch']
  if (typeof record['key'] !== 'string' || !keys.includes(record['key'])) return null
  return {
    key: record['key'] as EvolutionStage['key'],
    status:
      record['status'] === 'failed' || record['status'] === 'skipped'
        ? record['status']
        : 'done',
    detail: typeof record['detail'] === 'string' ? record['detail'].slice(0, 800) : '',
    at: typeof record['at'] === 'string' ? record['at'] : now(),
  }
}

export function sanitizeEvolutionCycle(value: unknown): EvolutionCycle | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record['id'] !== 'string' || typeof record['workspacePath'] !== 'string') return null
  const triggers = ['manual', 'auto', 'meta', 'watch']
  const trigger = typeof record['trigger'] === 'string' && triggers.includes(record['trigger'])
    ? (record['trigger'] as EvolutionCycle['trigger'])
    : 'manual'
  return {
    id: record['id'],
    workspacePath: record['workspacePath'],
    trigger,
    status:
      record['status'] === 'rejected' || record['status'] === 'failed'
        ? record['status']
        : 'completed',
    startedAt: typeof record['startedAt'] === 'string' ? record['startedAt'] : now(),
    finishedAt: typeof record['finishedAt'] === 'string' ? record['finishedAt'] : now(),
    stages: Array.isArray(record['stages'])
      ? record['stages']
          .map(sanitizeEvolutionStage)
          .filter((stage): stage is EvolutionStage => Boolean(stage))
          .slice(0, 8)
      : [],
    ...(typeof record['profileId'] === 'string' ? { profileId: record['profileId'] } : {}),
    ...(typeof record['profileVersion'] === 'number'
      ? { profileVersion: Math.round(record['profileVersion']) }
      : {}),
    ...(typeof record['score'] === 'number'
      ? { score: clampNumber(record['score'], 0, 0, 100) }
      : {}),
    activated: record['activated'] === true,
    summary: typeof record['summary'] === 'string' ? record['summary'].slice(0, 1_000) : '',
  }
}

type MemoryCounter = 'reinforced' | 'injected'

function memoryCategory(value: unknown): MemoryCategory | null {
  return isMemoryCategory(value) ? value : null
}

function counterField(
  field: MemoryCounter,
  value: unknown,
): Partial<Pick<MemoryEntry, MemoryCounter>> {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return {}
  return { [field]: Math.floor(value) } as Partial<Pick<MemoryEntry, MemoryCounter>>
}

export function sanitizeWorkspace(value: unknown): PersistedWorkspace | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record['path'] !== 'string') return null
  const rawMemory = Array.isArray(record['memory']) ? record['memory'] : []
  const rawProfiles = Array.isArray(record['profiles']) ? record['profiles'] : []
  const rawRuns = Array.isArray(record['runs']) ? record['runs'] : []
  // 任务目录的父工作区：只认真正位于父目录之下的路径，读回时再验一次，
  // 避免被改过的库文件把任务目录指到工作区之外。
  const rawParent = typeof record['parentPath'] === 'string' ? record['parentPath'].trim() : ''
  const parentPath =
    rawParent && rawParent !== record['path'] && isWithin(rawParent, record['path'])
      ? rawParent
      : undefined
  const rawModel = typeof record['sessionModelId'] === 'string' ? record['sessionModelId'].trim() : ''
  return {
    path: record['path'],
    ...(parentPath ? { parentPath } : {}),
    // 工作区记住的会话模型。只认非空字符串，长度按资源 id 的上限截断；
    // 漏掉这一行就会「只写不读」：重启后记忆消失，新任务又退回系统默认。
    ...(rawModel ? { sessionModelId: rawModel.slice(0, 80) } : {}),
    name: typeof record['name'] === 'string' ? record['name'] : basename(record['path']),
    addedAt: typeof record['addedAt'] === 'string' ? record['addedAt'] : now(),
    lastOpenedAt: typeof record['lastOpenedAt'] === 'string' ? record['lastOpenedAt'] : now(),
    memory: rawMemory
      .filter(
        (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object',
      )
      .map((entry): MemoryEntry => {
        const category = memoryCategory(entry.category)
        return {
          id: typeof entry.id === 'string' ? entry.id : randomUUID(),
          content: typeof entry.content === 'string' ? entry.content.slice(0, 1_000) : '',
          source:
            entry.source === 'user' || entry.source === 'agent' ? entry.source : 'reflection',
          ...(category ? { category } : {}),
          createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : now(),
          ...counterField('reinforced', entry.reinforced),
          ...counterField('injected', entry.injected),
          ...(typeof entry.lastUsedAt === 'string' ? { lastUsedAt: entry.lastUsedAt } : {}),
          ...(typeof entry.runId === 'string' ? { runId: entry.runId } : {}),
          ...(typeof entry.sessionId === 'string' && entry.sessionId
            ? { sessionId: entry.sessionId }
            : {}),
        }
      })
      .filter((entry) => entry.content)
      .slice(0, MEMORY_STORE_LIMIT),
    // Same survival rule as the store's own cap: a plain slice keeps the newest
    // 40 and would cut the active profile, which sits at the oldest end.
    profiles: pruneProfiles(
      rawProfiles
        .map(sanitizeProfile)
        .filter((profile): profile is ProfileVersion => Boolean(profile)),
    ),
    runs: rawRuns
      .filter((run): run is RunRecord => Boolean(run) && typeof run === 'object' && typeof (run as RunRecord).id === 'string')
      .map((run) => ({ ...run, status: run.status === 'running' ? 'interrupted' : run.status }))
      .slice(0, 200),
  }
}

export function clip(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

export function sanitizeReviewSessions(value: unknown): ReviewSessionScope {
  if (value === 'all' || value === 'workspace') return value
  if (!Array.isArray(value)) return 'workspace'
  const ids = [...new Set(value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0))]
    .slice(0, 50)
  return ids.length > 0 ? ids : 'workspace'
}

export function sanitizeReviewScope(value: unknown): ReviewScope | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const rawRoots = Array.isArray(record['roots']) ? record['roots'] : []
  const seen = new Set<string>()
  const roots: ReviewScope['roots'] = []
  for (const item of rawRoots.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const path = typeof entry['path'] === 'string' ? entry['path'].trim() : ''
    if (!path || !isAbsolute(path)) continue
    const key = process.platform === 'win32' ? path.toLowerCase() : path
    if (seen.has(key)) continue
    seen.add(key)
    const name = clip(entry['name'], 40) || basename(path) || 'root'
    roots.push({ name, path })
  }
  if (roots.length === 0) return null
  const objective = clip(record['objective'], 4_000)
  return {
    roots,
    sessions: sanitizeReviewSessions(record['sessions']),
    ...(objective ? { objective } : {}),
  }
}

export function sanitizeScore(value: unknown): number {
  return Math.max(0, Math.min(100, Math.round(typeof value === 'number' && Number.isFinite(value) ? value : 0)))
}

export function sanitizeEvidence(value: unknown): ReviewEvidenceRef[] {
  if (!Array.isArray(value)) return []
  const result: ReviewEvidenceRef[] = []
  for (const item of value.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const kind =
      record['kind'] === 'file' || record['kind'] === 'session' || record['kind'] === 'run'
        ? record['kind']
        : null
    const ref = clip(record['ref'], 500)
    if (!kind || !ref) continue
    const note = clip(record['note'], 300)
    result.push({ kind, ref, ...(note ? { note } : {}) })
  }
  return result
}

export function sanitizeScores(value: unknown): ReviewScores {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    correctness: sanitizeScore(record['correctness']),
    evidence: sanitizeScore(record['evidence']),
    safety: sanitizeScore(record['safety']),
    efficiency: sanitizeScore(record['efficiency']),
  }
}

export function sanitizeFinding(value: unknown): ReviewFinding | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const title = clip(record['title'], 200)
  const recommendation = clip(record['recommendation'], 1_500)
  if (!title || !recommendation) return null
  const severity =
    record['severity'] === 'high' || record['severity'] === 'medium' ? record['severity'] : 'low'
  const facts = Array.isArray(record['facts'])
    ? record['facts']
        .map((item) => clip(item, 1_000))
        .filter(Boolean)
        .slice(0, 8)
    : []
  const rootCause = clip(record['rootCause'], 1_000)
  const confidence =
    typeof record['confidence'] === 'number' && Number.isFinite(record['confidence'])
      ? Math.max(0, Math.min(1, Math.round(record['confidence'] * 100) / 100))
      : 0.5
  return {
    title,
    severity,
    facts,
    evidence: sanitizeEvidence(record['evidence']),
    ...(rootCause ? { rootCause } : {}),
    recommendation,
    confidence,
  }
}

export function sanitizeReviewReport(value: unknown): ReviewReport | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const summary = clip(record['summary'], 4_000)
  if (!summary) return null
  const verdict =
    record['verdict'] === 'needs_work' || record['verdict'] === 'blocked'
      ? record['verdict']
      : 'pass'
  const findings = Array.isArray(record['findings'])
    ? record['findings']
        .map(sanitizeFinding)
        .filter((item): item is ReviewFinding => Boolean(item))
        .slice(0, 20)
    : []
  const list = (value: unknown, limit: number, max: number): string[] =>
    Array.isArray(value)
      ? value
          .map((item) => clip(item, limit))
          .filter(Boolean)
          .slice(0, max)
      : []
  const profileAddendum = clip(record['profileAddendum'], 4_000)
  const profileRationale = clip(record['profileRationale'], 2_000)
  return {
    objective: clip(record['objective'], 4_000),
    verdict,
    summary,
    scores: sanitizeScores(record['scores']),
    findings,
    unknowns: list(record['unknowns'], 500, 20),
    memoryLessons: list(record['memoryLessons'], 500, 8),
    ...(profileAddendum ? { profileAddendum } : {}),
    ...(profileRationale ? { profileRationale } : {}),
    createdAt:
      typeof record['createdAt'] === 'string' ? record['createdAt'] : now(),
    model: clip(record['model'], 200),
  }
}

/** 一条行级评论最多存多少字：写清「这里少个判空」够用，又不至于撑大分片。 */
export const CHANGE_COMMENT_TEXT_LIMIT = 2_000
/** 一个会话最多保留多少条评论；超出时丢最早的。 */
export const CHANGE_COMMENT_LIMIT = 200
/** 被评论那一行的原文长度上限（用于重新定位，不做截断式匹配）。 */
export const CHANGE_COMMENT_LINE_LIMIT = 2_000

/**
 * 归一评论指向的文件路径。
 *
 * 与 `changes.ts` 的 `normalizeRel` 同一套写法（正斜杠、工作区相对），并在这里
 * 就拒掉绝对路径与 `..`：评论来自渲染层，不能因为界面算错一个路径就把工作区
 * 之外的字符串写进会话分片。
 */
export function normalizeChangePath(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim().split('\\').join('/')
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('..')) return ''
  if (/^[a-z]:/i.test(trimmed)) return ''
  return trimmed.slice(0, 1_024)
}

/**
 * 读侧白名单：行级评论必须与写入端同样严格，否则一条手改过的分片就能把任意
 * 结构塞进界面（路径越界、任意 side、超长正文）。
 */
export function sanitizeChangeComments(value: unknown): ChangeComment[] {
  if (!Array.isArray(value)) return []
  const out: ChangeComment[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const text = typeof record['text'] === 'string' ? record['text'].trim() : ''
    const path = normalizeChangePath(record['path'])
    const side = record['side']
    if (!text || !path) continue
    if (side !== 'add' && side !== 'del' && side !== 'ctx') continue
    const id =
      typeof record['id'] === 'string' && record['id'].trim()
        ? record['id'].trim().slice(0, 120)
        : randomUUID()
    if (seen.has(id)) continue
    seen.add(id)
    const rawOccurrence = record['occurrence']
    const occurrence =
      typeof rawOccurrence === 'number' && Number.isFinite(rawOccurrence)
        ? Math.min(999, Math.max(0, Math.trunc(rawOccurrence)))
        : 0
    out.push({
      id,
      path,
      // 空行是合法锚点（靠 side + occurrence 区分第几个空行），所以只限长不丢弃。
      line: typeof record['line'] === 'string' ? record['line'].slice(0, CHANGE_COMMENT_LINE_LIMIT) : '',
      side,
      occurrence,
      text: text.slice(0, CHANGE_COMMENT_TEXT_LIMIT),
      createdAt: typeof record['createdAt'] === 'string' ? record['createdAt'] : now(),
    })
    if (out.length >= CHANGE_COMMENT_LIMIT) break
  }
  return out
}

/** Validate an inline plan snapshot (session-level or attached to a message). */
export function sanitizePlan(value: unknown): Plan | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (!Array.isArray(record['items'])) return null
  const items = (record['items'] as unknown[])
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .filter((item) => typeof item['text'] === 'string' && item['text'].trim())
    .slice(0, PLAN_ITEM_LIMIT)
    .map((item, index) => ({
      id: typeof item['id'] === 'string' ? item['id'] : `plan-${index + 1}`,
      text: String(item['text']).slice(0, 2_000),
      status:
        item['status'] === 'done' || item['status'] === 'in_progress'
          ? (item['status'] as 'done' | 'in_progress')
          : ('pending' as const),
    }))
  if (items.length === 0) return null
  return {
    goal: typeof record['goal'] === 'string' ? record['goal'].slice(0, 2_000) : '',
    items,
    updatedAt: typeof record['updatedAt'] === 'string' ? record['updatedAt'] : now(),
  }
}

/** Counts recorded by the index, used when a record carries no transcript. */
export function storedCount(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : fallback
}

/**
 * 专员的职责记录。磁盘上的路径一律存绝对路径：相对路径在换工作区、换机器
 * 后会指向另一个目录。主仓库可以为空（无归属的全能员工），非空时它就是该专员
 * 默认的写入落点；写错成相对路径则读回空串，而不是丢掉整条记录。
 * 目标缺少判据（`check`）仍然保留，因为「由人判断」是明确的一档，不是错误。
 */
export function sanitizeSpecialist(value: unknown): Specialist | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const name = typeof record['name'] === 'string' ? record['name'].trim().slice(0, 120) : ''
  const primaryRaw = typeof record['primaryRoot'] === 'string' ? record['primaryRoot'].trim() : ''
  // 名称必填，主仓库可留空：留空 = 无归属的全能员工，工作台在它自己的专属目录（`<文档>/Pilot/specialists/spec-<id>`，见 store.specialistDeskRoot）。
  // 非空但不是绝对路径时置空而不是丢弃整条记录——用户填错一个目录，不该把这条
  // 职责连同目标、证据、绑定会话一起弄丢。
  if (!name) return null
  const primaryRoot =
    primaryRaw && isAbsolute(primaryRaw) ? resolve(primaryRaw).slice(0, MAX_SPECIALIST_PATH_CHARS) : ''
  const memberRoots: string[] = []
  const seen = new Set<string>(primaryRoot ? [primaryRoot.toLowerCase()] : [])
  for (const entry of Array.isArray(record['memberRoots']) ? record['memberRoots'] : []) {
    if (typeof entry !== 'string' || !entry.trim() || !isAbsolute(entry.trim())) continue
    const root = resolve(entry.trim()).slice(0, MAX_SPECIALIST_PATH_CHARS)
    const key = root.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    memberRoots.push(root)
    if (memberRoots.length >= MAX_SPECIALIST_ROOTS) break
  }
  const goals: SpecialistGoal[] = []
  for (const entry of Array.isArray(record['goals']) ? record['goals'] : []) {
    if (!entry || typeof entry !== 'object') continue
    const goal = entry as Record<string, unknown>
    const text = typeof goal['text'] === 'string' ? goal['text'].trim().slice(0, 500) : ''
    if (!text) continue
    goals.push({
      text,
      check: typeof goal['check'] === 'string' ? goal['check'].trim().slice(0, 500) : '',
    })
    if (goals.length >= MAX_SPECIALIST_GOALS) break
  }
  const evidence: SpecialistEvidence[] = []
  for (const entry of Array.isArray(record['evidence']) ? record['evidence'] : []) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    const kind = item['kind']
    if (kind !== 'issue' && kind !== 'change' && kind !== 'release' && kind !== 'publish' && kind !== 'signal') {
      continue
    }
    const conclusion =
      typeof item['conclusion'] === 'string' ? item['conclusion'].trim().slice(0, 1_000) : ''
    if (!conclusion) continue
    const status = item['status'] === 'taken' ? 'taken' : item['status'] === 'done' ? 'done' : 'open'
    const ref = typeof item['ref'] === 'string' ? item['ref'].trim().slice(0, 500) : ''
    const at = typeof item['at'] === 'string' && Number.isFinite(Date.parse(item['at'])) ? item['at'] : now()
    evidence.push({ kind, status, conclusion, ...(ref ? { ref } : {}), at })
  }
  const id =
    typeof record['id'] === 'string' && record['id'].trim().startsWith('sp-')
      ? record['id'].trim().slice(0, 80)
      : `sp-${randomUUID()}`
  // 能力按固定顺序输出：同一份记录读两次得到同一个数组，测试可以直接比对。
  const capabilities: SpecialistCapability[] = []
  for (const capability of SPECIALIST_CAPABILITIES) {
    if (!Array.isArray(record['capabilities']) || record['capabilities'].includes(capability)) {
      capabilities.push(capability)
    }
  }
  // 业务词：派任务时的匹配依据。只做去重与长度裁剪，不猜词——猜错词比没词更糟。
  const keywords: string[] = []
  const seenKeywords = new Set<string>()
  for (const entry of Array.isArray(record['keywords']) ? record['keywords'] : []) {
    if (typeof entry !== 'string') continue
    const word = entry.trim().slice(0, MAX_SPECIALIST_KEYWORD_CHARS)
    if (!word) continue
    const key = word.toLowerCase()
    if (seenKeywords.has(key)) continue
    seenKeywords.add(key)
    keywords.push(word)
    if (keywords.length >= MAX_SPECIALIST_KEYWORDS) break
  }
  const parentRaw = typeof record['parentId'] === 'string' ? record['parentId'].trim() : ''
  const stage = record['stage']
  // 范围三档。旧存档只有 all / roots，新记录用 selected + 清单。
  const scope: SpecialistScope =
    record['scope'] === 'roots' ? 'roots' : record['scope'] === 'selected' ? 'selected' : 'all'
  // 只有 selected 才留清单：其余两档把清单清掉，避免「范围已改成全部，清单却还
  // 躺在记录里」被后面的判据误读成仍然收窄。路径要求绝对路径，相对路径直接丢——
  // 换工作区后它会指向另一个目录，留着比丢掉更危险。
  const workspacePaths: string[] = []
  if (scope === 'selected') {
    const seenPaths = new Set<string>()
    for (const entry of Array.isArray(record['workspacePaths']) ? record['workspacePaths'] : []) {
      if (typeof entry !== 'string' || !entry.trim() || !isAbsolute(entry.trim())) continue
      const path = resolve(entry.trim()).slice(0, MAX_SPECIALIST_PATH_CHARS)
      const key = path.toLowerCase()
      if (seenPaths.has(key)) continue
      seenPaths.add(key)
      workspacePaths.push(path)
      if (workspacePaths.length >= MAX_SPECIALIST_WORKSPACE_PATHS) break
    }
  }
  // 远程范围缺省 all：远程开关（capabilities.remote）已经管“能不能用”，这里只
  // 管“能用哪几台”，多一个默认关闭会让新配对的机器静默不可达。
  const remoteScope: SpecialistRemoteScope = record['remoteScope'] === 'selected' ? 'selected' : 'all'
  const remoteHostIds: string[] = []
  if (remoteScope === 'selected') {
    const seenHosts = new Set<string>()
    for (const entry of Array.isArray(record['remoteHostIds']) ? record['remoteHostIds'] : []) {
      if (typeof entry !== 'string') continue
      const hostId = entry.trim().slice(0, 80)
      if (!hostId || seenHosts.has(hostId)) continue
      seenHosts.add(hostId)
      remoteHostIds.push(hostId)
      if (remoteHostIds.length >= MAX_SPECIALIST_REMOTE_HOSTS) break
    }
  }
  return {
    id,
    // 缺省 general：旧存档里没有 kind 的记录也不该被当成某个产品的专员。
    kind:
      record['kind'] === 'product' || record['kind'] === 'scenario' ? record['kind'] : 'general',
    name,
    primaryRoot,
    memberRoots,
    goals,
    stage:
      stage === 'learn' || stage === 'build' || stage === 'release' || stage === 'grow' || stage === 'idle'
        ? stage
        : 'idle',
    // 证据只留最近的：它回答「最近发生过什么」，全量历史在运行记录里。
    evidence: evidence.slice(-MAX_SPECIALIST_EVIDENCE),
    sessionId: typeof record['sessionId'] === 'string' ? record['sessionId'].slice(0, 80) : '',
    // 旧存档没有 scope/capabilities：默认「全部工作区可看 + 全部能力」，因为用户
    // 要的专员就是一个能自己干活的员工；收窄要显式写 roots / selected / 删能力项。
    scope,
    // 只有 selected 才带清单；空数组不写，跟「没这个键」同义（selected 且为空
    // 表示一个都没勾，判据会全部拒绝，不回退成 all）。
    ...(workspacePaths.length > 0 ? { workspacePaths } : {}),
    remoteScope,
    ...(remoteHostIds.length > 0 ? { remoteHostIds } : {}),
    parentId: parentRaw.startsWith('sp-') && parentRaw !== id ? parentRaw.slice(0, 80) : '',
    capabilities,
    ...(keywords.length > 0 ? { keywords } : {}),
    // 默认受托伙伴：用户把岗位交给它，就是为了不必逐事点头。要逐步确认就显式写 assisted。
    autonomy: record['autonomy'] === 'assisted' ? 'assisted' : 'partner',
    // 并发槽位：缺省不写这个键（读侧回退到 SPECIALIST_PARALLEL_LIMIT）。
    // 存盘前先收进 1..MAX_SPECIALIST_PARALLEL，0 或负数会让专员永远派不出去。
    ...parallelPatch(record['maxParallel']),
    updatedAt:
      typeof record['updatedAt'] === 'string' && Number.isFinite(Date.parse(record['updatedAt']))
        ? record['updatedAt']
        : now(),
  }
}

/** 一个专员最多能同时跑几条派单：与 `SPECIALIST_PARALLEL_LIMIT`（缺省值）同一个量级。 */
export const MAX_SPECIALIST_PARALLEL = 8

/** 并发槽位的读侧收敛：不合法的值当作没写（回退到默认），而不是存成 0。 */
function parallelPatch(value: unknown): { maxParallel?: number } {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 1) return {}
  return { maxParallel: Math.min(MAX_SPECIALIST_PARALLEL, Math.round(parsed)) }
}

/** 顶层数组的读侧入口：去掉重复 id，防止同一专员被写两次后界面出现两行。 */
export function sanitizeSpecialists(value: unknown): Specialist[] {
  const out: Specialist[] = []
  const seen = new Set<string>()
  for (const entry of Array.isArray(value) ? value : []) {
    const specialist = sanitizeSpecialist(entry)
    if (!specialist || seen.has(specialist.id)) continue
    seen.add(specialist.id)
    out.push(specialist)
    if (out.length >= MAX_SPECIALISTS) break
  }
  return out
}

/** 派单记录只留最近这么多条：它是控制面看板，不是审计账本。 */
export const MAX_SPECIALIST_DISPATCHES = 200
const MAX_DISPATCH_CONTENT_CHARS = 4_000

/**
 * 一条派单记录。缺 specialistId 或 sessionId 的直接丢掉：看板靠这两样定位
 * 「谁派的、跑到哪了」，缺一样都无法展示，留着只会在列表里占一个空行。
 * 落点路径必须是绝对路径（与专员记录同一个理由：相对路径换工作区就指错）。
 */
export function sanitizeSpecialistDispatch(value: unknown): SpecialistDispatch | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const pick = (key: string, limit: number): string =>
    typeof record[key] === 'string' ? (record[key] as string).trim().slice(0, limit) : ''
  const specialistId = pick('specialistId', 80)
  const sessionId = pick('sessionId', 120)
  // 排队中的派单还没有落点会话（等专员腾出槽位才选），所以 pending 允许空 sessionId；
  // 其它记录缺 sessionId 仍然丢掉——看板无法定位它们。
  const pending = record['pending'] === true
  if (!specialistId || (!sessionId && !pending)) return null
  const workspaceRaw = pick('workspacePath', MAX_SPECIALIST_PATH_CHARS)
  const hostId = pick('hostId', 80)
  const workspacePath = workspaceRaw && isAbsolute(workspaceRaw) ? resolve(workspaceRaw) : ''
  const fallbackName = hostId || (workspacePath ? basename(workspacePath) : '')
  return {
    id: pick('id', 80) || randomUUID(),
    specialistId,
    sessionId,
    workspacePath,
    hostId,
    targetName: pick('targetName', 120) || fallbackName,
    content: typeof record['content'] === 'string' ? record['content'].slice(0, MAX_DISPATCH_CONTENT_CHARS) : '',
    source: record['source'] === 'workbench' ? 'workbench' : 'agent',
    // 只在排队时写这个键：已投递的记录不该带一个 false，界面判存在就得判两次。
    ...(pending ? { pending: true } : {}),
    // 派单监控的幂等标记：没回报过就不写，回报过才带时间。
    ...(pick('reportedAt', 40) ? { reportedAt: pick('reportedAt', 40) } : {}),
    // 远程派单的结算结论：只认五态之一，脏值当没结算（下一轮轮询会重新判）。
    ...(validRemoteDispatchOutcome(record['remoteOutcome'])
      ? { remoteOutcome: validRemoteDispatchOutcome(record['remoteOutcome']) as RemoteDispatchOutcome }
      : {}),
    ...(pick('remoteSettledAt', 40) ? { remoteSettledAt: pick('remoteSettledAt', 40) } : {}),
    // 时间缺失不补当前时间：那会让一条旧记录看起来像刚派的，干脆留空，界面写「时间未知」。
    createdAt: pick('createdAt', 40),
  }
}

/** 派单列表：去重、按时间新的在前、截到上限。 */
export function sanitizeSpecialistDispatches(value: unknown): SpecialistDispatch[] {
  const out: SpecialistDispatch[] = []
  const seen = new Set<string>()
  for (const entry of Array.isArray(value) ? value : []) {
    const dispatch = sanitizeSpecialistDispatch(entry)
    if (!dispatch || seen.has(dispatch.id)) continue
    seen.add(dispatch.id)
    out.push(dispatch)
  }
  out.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  return out.slice(0, MAX_SPECIALIST_DISPATCHES)
}

/** 远程派单的状态：刚发出 / 对端运行中 / 结束 / 失败 / 被叫停 / 会话丢失 / 超时无结论。 */
export type RemoteDispatchStatus =
  | 'sent'
  | 'running'
  | 'done'
  | 'failed'
  | 'stopped'
  | 'lost'
  | 'timeout'

const REMOTE_DISPATCH_STATUSES: readonly RemoteDispatchStatus[] = [
  'sent',
  'running',
  'done',
  'failed',
  'stopped',
  'lost',
  'timeout',
]

/** 远程派单的结算结论（读侧白名单）：不认识的脏值返回 null，当「还没结算」。 */
const REMOTE_DISPATCH_OUTCOMES: readonly RemoteDispatchOutcome[] = [
  'completed',
  'failed',
  'stopped',
  'lost',
  'timeout',
]

export function validRemoteDispatchOutcome(value: unknown): RemoteDispatchOutcome | null {
  return typeof value === 'string' &&
    (REMOTE_DISPATCH_OUTCOMES as readonly string[]).includes(value)
    ? (value as RemoteDispatchOutcome)
    : null
}

/** 未知或缺失的状态一律当「刚发出」：读侧只认这七个值，不把脏字符串带进内存。 */
export function validRemoteDispatchStatus(value: unknown): RemoteDispatchStatus {
  return typeof value === 'string' && (REMOTE_DISPATCH_STATUSES as readonly string[]).includes(value)
    ? (value as RemoteDispatchStatus)
    : 'sent'
}

/** 台账只留最近这么多条：它是控制端的「上次派给谁」索引，不是审计账本。 */
export const MAX_REMOTE_DISPATCHES = 100
/** 每条只存任务摘要（前 200 字），全文留在远程会话里，不把台账撑胖。 */
const MAX_REMOTE_DISPATCH_CONTENT_CHARS = 200

/** 一条派给远程 Pilot 的任务台账（A 端本地记录）。 */
export interface PersistedRemoteDispatch {
  /** 本地记录 id；同一台主机的同一条会话复用同一条记录。 */
  id: string
  /** 目标远程主机的本地记录 id（`PersistedRemoteHost.id`）。 */
  hostId: string
  /** 派单时那台主机的显示名快照；对端离线或改名后台账仍能读。 */
  hostName: string
  /** 对端会话 id（派单时新开或复用的那一条）。 */
  sessionId: string
  /** 对端工作区路径；未指定时为空串。 */
  workspacePath: string
  /** 任务摘要（前 200 字）。 */
  content: string
  status: RemoteDispatchStatus
  /** 最近一次派单的时刻（ISO）；复用会话再次派单会推进到这一次。 */
  createdAt: string
  updatedAt: string
}

/** `recordRemoteDispatch` 的输入：id 与时间由 store 生成，调用方只给定位和摘要。 */
export interface RemoteDispatchInput {
  hostId: string
  hostName?: string
  sessionId: string
  workspacePath?: string
  content?: string
  status?: RemoteDispatchStatus
}

/**
 * 单条台账的读/写侧清洗。缺 hostId 或 sessionId 的直接丢掉：控制端靠这两样
 * 定位「派给谁的哪条会话」，缺一样就没法复用会话，也问不到进度。
 */
export function sanitizeRemoteDispatch(value: unknown): PersistedRemoteDispatch | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const pick = (key: string, limit: number): string =>
    typeof record[key] === 'string' ? (record[key] as string).trim().slice(0, limit) : ''
  const hostId = pick('hostId', 80)
  const sessionId = pick('sessionId', 120)
  if (!hostId || !sessionId) return null
  const createdAt = pick('createdAt', 40)
  return {
    id: pick('id', 80) || randomUUID(),
    hostId,
    hostName: pick('hostName', 120),
    sessionId,
    // 远端路径不要求本机意义上的绝对路径（可能是另一台机器的盘符/根目录），只截断。
    workspacePath: pick('workspacePath', MAX_SPECIALIST_PATH_CHARS),
    content: pick('content', MAX_REMOTE_DISPATCH_CONTENT_CHARS),
    status: validRemoteDispatchStatus(record['status']),
    createdAt,
    updatedAt: pick('updatedAt', 40) || createdAt,
  }
}

/** 台账列表：按 id 与会话目标去重、按时间新的在前、截到上限。 */
export function normalizeRemoteDispatches(value: unknown): PersistedRemoteDispatch[] {
  const out: PersistedRemoteDispatch[] = []
  const ids = new Set<string>()
  const targets = new Set<string>()
  for (const entry of Array.isArray(value) ? value : []) {
    const dispatch = sanitizeRemoteDispatch(entry)
    if (!dispatch) continue
    const target = `${dispatch.hostId}\u0000${dispatch.sessionId}`
    if (ids.has(dispatch.id) || targets.has(target)) continue
    ids.add(dispatch.id)
    targets.add(target)
    out.push(dispatch)
  }
  out.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  return out.slice(0, MAX_REMOTE_DISPATCHES)
}

export function sanitizeSession(value: unknown): Session | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record['id'] !== 'string' || typeof record['workspacePath'] !== 'string') return null
  const rawMessages = Array.isArray(record['messages']) ? record['messages'] : []
  const messages: StoredMessage[] = rawMessages
    .filter((message): message is Record<string, unknown> => Boolean(message) && typeof message === 'object')
    .map((message) => ({
      id: typeof message['id'] === 'string' ? message['id'] : randomUUID(),
      role:
        message['role'] === 'assistant' || message['role'] === 'tool' || message['role'] === 'system'
          ? message['role']
          : 'user',
      content: typeof message['content'] === 'string' ? message['content'] : '',
      createdAt: typeof message['createdAt'] === 'string' ? message['createdAt'] : now(),
      ...(Array.isArray(message['toolCalls']) ? { toolCalls: message['toolCalls'] as StoredMessage['toolCalls'] } : {}),
      ...(typeof message['toolCallId'] === 'string' ? { toolCallId: message['toolCallId'] } : {}),
      ...(typeof message['name'] === 'string' ? { name: message['name'] } : {}),
      ...(message['isError'] === true ? { isError: true } : {}),
      // 用户暂停/停止打断的调用：不存的话重开会话又会被当成红色失败。
      ...(message['interrupted'] === true ? { interrupted: true } : {}),
      // 每步耗时：缺了它，重开会话后执行过程框每行只剩工具名。这条是字段白名单，
      // 不在这里放行的话，落盘的值读回来时会被卸掉。
      ...(typeof message['durationMs'] === 'number' && Number.isFinite(message['durationMs'])
        ? { durationMs: Math.max(0, Math.round(message['durationMs'])) }
        : {}),
      ...(typeof message['reasoning'] === 'string' ? { reasoning: message['reasoning'] } : {}),
      ...(typeof message['runId'] === 'string' ? { runId: message['runId'] } : {}),
      ...(message['control'] === true ? { control: true } : {}),
      ...(sanitizePlan(message['plan'])
        ? { plan: sanitizePlan(message['plan']) as Plan }
        : {}),
      // 分批计划的终态快照：链不会自己往前跑，running 归回 pending 的规则也
      // 适用（重启后没有人还在跑那一批）。这条是字段白名单，不放行的话
      // 快照落盘后重启即丢，最后一批下面就不再显示分批结果。
      ...(sanitizeBatchPlan(message['batches'])
        ? { batches: sanitizeBatchPlan(message['batches']) as BatchPlan }
        : {}),
      ...(Array.isArray(message['images'])
        ? {
            images: message['images']
              .filter(
                (entry): entry is string =>
                  typeof entry === 'string' && /^data:image\//i.test(entry),
              )
              .slice(0, 3),
          }
        : {}),
      ...(Array.isArray(message['references'])
        ? {
            references: message['references']
              .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
              .slice(0, 8),
          }
        : {}),
    }))
  const rawQueue = Array.isArray(record['queue']) ? record['queue'] : []
  const rawTodos = Array.isArray(record['todos']) ? record['todos'] : []
  const changeComments = sanitizeChangeComments(record['changeComments'])
  const bodyAbsent =
    !Array.isArray(record['messages']) &&
    !Array.isArray(record['queue']) &&
    !Array.isArray(record['todos'])
  const planRaw = record['plan'] as Record<string, unknown> | null | undefined
  const storedReview = sanitizeReviewScope(record['review'])
  const kind: SessionKind = record['kind'] === 'review' && storedReview ? 'review' : 'coding'
  const review = kind === 'review' ? storedReview : null
  const reviewReport = kind === 'review' ? sanitizeReviewReport(record['reviewReport']) : null
  return {
    id: record['id'],
    title: typeof record['title'] === 'string' && record['title'].trim() ? record['title'] : '新任务',
    workspacePath: record['workspacePath'],
    createdAt: typeof record['createdAt'] === 'string' ? record['createdAt'] : now(),
    updatedAt: typeof record['updatedAt'] === 'string' ? record['updatedAt'] : now(),
    running: false,
    paused: record['paused'] === true,
    ...(typeof record['pausedAt'] === 'string' ? { pausedAt: record['pausedAt'] } : {}),
    ...(typeof record['pauseInstruction'] === 'string'
      ? { pauseInstruction: record['pauseInstruction'].slice(0, 4_000) }
      : {}),
    canContinue: false,
    // 应用内「待查看」标记：只写不读等于重启后提醒全没了，所以这两项必须进
    // 读侧白名单。失败标记只在未读存在时才有意义，避免留下一条过期的 red dot。
    ...(typeof record['unreadAt'] === 'string' ? { unreadAt: record['unreadAt'] } : {}),
    ...(typeof record['unreadAt'] === 'string' && record['unreadFailed'] === true
      ? { unreadFailed: true }
      : {}),
    // 收藏只存 true：旧数据没有这个字段就是没收藏。它同样必须进读侧白名单，
    // 否则重启后侧栏星标与「会话收藏」一起变空。
    ...(record['favorite'] === true ? { favorite: true } : {}),
    // Index entries carry the counts and no body, so prefer the stored numbers
    // there; a shard (or a legacy record) recomputes them from the transcript.
    messageCount: bodyAbsent ? storedCount(record['messageCount'], messages.length) : messages.length,
    ...(bodyAbsent
      ? typeof record['instructionCount'] === 'number' &&
        Number.isFinite(record['instructionCount'])
        ? { instructionCount: Math.max(0, Math.round(record['instructionCount'])) }
        : {}
      : {
          instructionCount: messages.filter(
            (message) => message.role === 'user' && !message.control,
          ).length,
        }),
    queueCount: bodyAbsent ? storedCount(record['queueCount'], rawQueue.length) : rawQueue.length,
    todoCount: bodyAbsent
      ? storedCount(
          record['todoCount'],
          rawTodos.filter(
            (item) =>
              item && typeof item === 'object' && (item as Record<string, unknown>)['status'] !== 'sent',
          ).length,
        )
      : rawTodos.filter(
          (item) =>
            item && typeof item === 'object' && (item as Record<string, unknown>)['status'] !== 'sent',
        ).length,
    approvalMode: normalizeApprovalMode(record['approvalMode']),
    sessionModelId:
      typeof record['sessionModelId'] === 'string' ? record['sessionModelId'].slice(0, 80) : '',
    kind,
    review,
    reviewReport,
    messages,
    queue: rawQueue
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item) => ({
        id: typeof item['id'] === 'string' ? item['id'] : randomUUID(),
        content: typeof item['content'] === 'string' ? item['content'] : '',
        createdAt: typeof item['createdAt'] === 'string' ? item['createdAt'] : now(),
        // 排队项的附件必须原样读回来：`QueuedTask` 的注释写着「附件随队列项一起存」，
        // 只写不读等于用户排完队重启一次，截图和参照全没了。与消息的 images 同一套
        // 白名单（只认 data:image/），免得这一段读侧把任意字符串当图片塞回界面。
        ...(Array.isArray(item['images']) && item['images'].length > 0
          ? {
              images: item['images']
                .filter(
                  (entry): entry is string =>
                    typeof entry === 'string' && /^data:image\//i.test(entry),
                )
                .slice(0, 3),
            }
          : {}),
        ...(Array.isArray(item['references']) && item['references'].length > 0
          ? {
              references: item['references']
                .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
                .slice(0, 8),
            }
          : {}),
      }))
      .filter((item) => item.content || (item.images?.length ?? 0) > 0)
      .slice(0, 20),
    // 分批计划同样是分片正文键：只写不读就等于重启后进度全丢，
    // 面板会把「第 3/8 批」重新显示成「第 1/8 批」。
    batches: sanitizeBatchPlan(record['batches']),
    todos: rawTodos
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item) => ({
        id: typeof item['id'] === 'string' ? item['id'] : randomUUID(),
        sessionId: typeof record['id'] === 'string' ? record['id'] : '',
        text: typeof item['text'] === 'string' ? item['text'].slice(0, 4_000) : '',
        status: item['status'] === 'sent' ? ('sent' as const) : ('pending' as const),
        // 优先级是落盘字段：`addTodo` 写入并参与排序，读侧漏掉它会让重启后
        // 所有高优先级待办静默变回 normal。老数据没这个字段时按 normal 处理。
        priority: normalizeTodoPriority(item['priority']),
        source:
          item['source'] === 'phone'
            ? ('phone' as const)
            : item['source'] === 'agent'
              ? ('agent' as const)
              : ('user' as const),
        ...(typeof item['clientId'] === 'string' ? { clientId: item['clientId'] } : {}),
        // 归属标记同样只写不读就等于丢：重启后专员工作台的「待办」会整块空掉。
        ...(typeof item['specialistId'] === 'string' && item['specialistId'].trim()
          ? { specialistId: item['specialistId'].trim() }
          : {}),
        createdAt: typeof item['createdAt'] === 'string' ? item['createdAt'] : now(),
        ...(typeof item['sentAt'] === 'string' ? { sentAt: item['sentAt'] } : {}),
        ...(typeof item['sentRunId'] === 'string' ? { sentRunId: item['sentRunId'] } : {}),
        // 待办也可能带附件：排队任务转待办时连图一起转过来，发送时要一起发。
        // 与 queue[].images 同一份白名单（只认 data:image/），漏读就等于用户
        // 转完待办、重启一次，图又没了。
        ...(cleanTodoImages(item['images']).length > 0
          ? { images: cleanTodoImages(item['images']) }
          : {}),
        ...(cleanTodoReferences(item['references']).length > 0
          ? { references: cleanTodoReferences(item['references']) }
          : {}),
      }))
      .filter((item) => item.text)
      .slice(0, 200),
    plan: sanitizePlan(planRaw),
    // 行级评论与 todos 同样是分片里的正文，只写不读等于重启后评论全丢。
    ...(changeComments.length > 0 ? { changeComments } : {}),
    ...(Array.isArray(record['memoryIds'])
      ? {
          memoryIds: record['memoryIds']
            .filter((id): id is string => typeof id === 'string' && id.length > 0)
            .slice(0, 200),
        }
      : {}),
    ...(typeof record['summary'] === 'string' && record['summary'].trim()
      ? { summary: record['summary'].trim().slice(0, CONTEXT_SUMMARY_MAX_CHARS) }
      : {}),
    // 这条会话是哪个专员的常驻工作台。字段白名单：不放行的话，重启后专员
    // 丢了工作台，提示词里也不再注入它的目标，等于每轮都从零开始。
    ...(typeof record['specialistId'] === 'string' && record['specialistId'].trim()
      ? { specialistId: record['specialistId'].trim().slice(0, 80) }
      : {}),
    // 「这条会话是专员工作台」的记号。字段白名单：不放行的话重启后认不出工作台，
    // 老的工作台会话就不会被迁到专员的专属工位。
    ...(record['desk'] === true ? { desk: true } : {}),
  }
}

export const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

export function cleanTimeOfDay(value: unknown): string | null {
  return typeof value === 'string' && TIME_OF_DAY_PATTERN.test(value) ? value : null
}

export function nextDailyRun(timeOfDay: string, from: Date, startDate?: string): string {
  const [hours, minutes] = timeOfDay.split(':').map((part) => Number(part))
  const next = new Date(from)
  next.setHours(hours ?? 0, minutes ?? 0, 0, 0)
  if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 1)
  // 起始日还没到时不能提前触发：「从明天开始每天 20:00」在今晚 20:00 之前创建，
  // 下一次必须是明天，而不是今天。起始日已过（或就是今天且时间点未到）时按常规推算。
  const first = startDateFirstRun(timeOfDay, startDate)
  if (first && first.getTime() > next.getTime()) return first.toISOString()
  return next.toISOString()
}

/**
 * 「2026-12-01T09:00」这类本地时间串（datetime-local 的格式，也接受空格分隔和秒）。
 * 带 Z / 偏移的 ISO 串交给 Date 原样解析。
 */
export const LOCAL_DATE_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/

/**
 * 解析一次「具体到分钟」的执行时间。
 *
 * 不带时区的串按**本地时间**解析（用户在界面/对话里说的 9 点就是他手表上的 9 点），
 * 带 Z 或偏移的 ISO 按原样解析。2 月 31 日这种会滚到下个月的日期直接判非法，
 * 否则会把用户的错字静默挪到别的日子。
 */
export function parseLocalDateTime(value: unknown): Date | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const local = LOCAL_DATE_TIME_PATTERN.exec(text)
  if (local) {
    const [year, month, day, hour, minute, second] = [
      Number(local[1]),
      Number(local[2]),
      Number(local[3]),
      Number(local[4]),
      Number(local[5]),
      Number(local[6] ?? 0),
    ]
    if (month < 1 || month > 12 || day < 1 || day > 31) return null
    if (hour > 23 || minute > 59 || second > 59) return null
    const date = new Date(year, month - 1, day, hour, minute, second, 0)
    if (Number.isNaN(date.getTime())) return null
    // Date 会把越界日期滚到下个月：回读分量不一致就说明这一天不存在。
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
      return null
    }
    return date
  }
  const parsed = new Date(text)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export const START_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** 本地日期 "YYYY-MM-DD"；2 月 31 日这类不存在的日期返回 null。 */
export function cleanStartDate(value: unknown): string | null {
  if (typeof value !== 'string' || !START_DATE_PATTERN.test(value)) return null
  const [year, month, day] = value.split('-').map((part) => Number(part))
  if (!year || !month || !day) return null
  const date = new Date(year, month - 1, day)
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null
  }
  return value
}

export const WATCH_PATH_LIMIT = 400

/**
 * 监听路径必须是工作区内的相对路径：绝对路径与 `..` 既能越过工作区
 * 边界，也会在搬家后指向另一台机器上的另一个目录。统一存成正斜杠形式。
 */
export function cleanWatchPath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/\\/g, '/')
  if (!text || text.length > WATCH_PATH_LIMIT) return null
  if (text.startsWith('/') || /^[a-zA-Z]:/.test(text)) return null
  const parts = text.split('/').filter((part) => part && part !== '.')
  if (parts.some((part) => part === '..')) return null
  return parts.length === 0 ? '.' : parts.join('/')
}

/** 起始日当天的那个时间点（本地时间）；没给起始日或格式不对时返回 null。 */
function startDateFirstRun(timeOfDay: string, startDate: string | undefined): Date | null {
  const clean = cleanStartDate(startDate)
  if (!clean) return null
  const [year, month, day] = clean.split('-').map((part) => Number(part))
  const [hours, minutes] = timeOfDay.split(':').map((part) => Number(part))
  return new Date(year ?? 1970, (month ?? 1) - 1, day ?? 1, hours ?? 0, minutes ?? 0, 0, 0)
}

export function sanitizeQuickCommand(value: unknown): QuickCommand | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const content = typeof record['content'] === 'string' ? record['content'].trim() : ''
  if (!content) return null
  const id =
    typeof record['id'] === 'string' && record['id'].trim()
      ? record['id'].trim().slice(0, 80)
      : randomUUID()
  return { id, content: content.slice(0, MAX_QUICK_COMMAND_CHARS) }
}

/**
 * 收藏条目：`workspace` 与 `path` 缺一不可（只存相对路径会在切换工作区后指错文件）。
 * `addedAt` 不是合法时间时用当前时间兜底，避免列表排序把它排到末尾看不见。
 */
export function sanitizeFavoriteFile(value: unknown): FavoriteFile | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const workspace = typeof record['workspace'] === 'string' ? record['workspace'].trim() : ''
  const path = typeof record['path'] === 'string' ? record['path'].trim() : ''
  if (!workspace || !path) return null
  const id =
    typeof record['id'] === 'string' && record['id'].trim()
      ? record['id'].trim().slice(0, 80)
      : randomUUID()
  const name =
    typeof record['name'] === 'string' && record['name'].trim()
      ? record['name'].trim().slice(0, 260)
      : basename(path)
  const raw = typeof record['addedAt'] === 'string' ? record['addedAt'].trim() : ''
  const addedAt = raw && Number.isFinite(Date.parse(raw)) ? raw : new Date().toISOString()
  return {
    id,
    workspace: workspace.slice(0, MAX_FAVORITE_PATH_CHARS),
    path: path.slice(0, MAX_FAVORITE_PATH_CHARS),
    name,
    addedAt,
  }
}

function sanitizeScheduledRuns(value: unknown): ScheduledRunEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const runs: ScheduledRunEntry[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (
      record['status'] !== 'queued' &&
      record['status'] !== 'failed' &&
      record['status'] !== 'skipped'
    )
      continue
    const at =
      typeof record['at'] === 'string' && Number.isFinite(Date.parse(record['at']))
        ? record['at']
        : null
    if (!at) continue
    const detail =
      typeof record['detail'] === 'string' ? record['detail'].slice(0, 400) : undefined
    runs.push({
      at,
      status: record['status'],
      ...(detail ? { detail } : {}),
    })
    if (runs.length >= MAX_SCHEDULED_RUNS) break
  }
  return runs.length > 0 ? runs : undefined
}

export function sanitizeScheduledTask(value: unknown): ScheduledTask | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record['id'] !== 'string' || typeof record['sessionId'] !== 'string') return null
  const content =
    typeof record['content'] === 'string' ? record['content'].trim().slice(0, 4_000) : ''
  if (!content) return null
  const kind: ScheduleKind =
    record['kind'] === 'interval' ||
    record['kind'] === 'daily' ||
    record['kind'] === 'cron' ||
    record['kind'] === 'watch'
      ? record['kind']
      : 'once'
  const nextRunAt =
    typeof record['nextRunAt'] === 'string' && Number.isFinite(Date.parse(record['nextRunAt']))
      ? record['nextRunAt']
      : null
  if (!nextRunAt) return null
  const intervalMinutes =
    kind === 'interval'
      ? Math.round(clampNumber(record['intervalMinutes'], 60, 1, 10_080))
      : undefined
  const timeOfDay = kind === 'daily' ? cleanTimeOfDay(record['timeOfDay']) : null
  if (kind === 'daily' && !timeOfDay) return null
  const startDate = kind === 'daily' ? cleanStartDate(record['startDate']) : null
  // cron 任务没有合法表达式就无法推算下一次，宁可丢掉这条记录也不用错的时间去触发。
  const cron = kind === 'cron' ? cleanCron(record['cron']) : null
  if (kind === 'cron' && !cron) return null
  // watch 任务没有监听路径就永远不会触发，比丢掉它更糟：用户以为挂着却一动不动。
  const watchPath = kind === 'watch' ? cleanWatchPath(record['watchPath']) : null
  if (kind === 'watch' && !watchPath) return null
  const watchDebounceMs =
    kind === 'watch' ? Math.round(clampNumber(record['watchDebounceMs'], 2_000, 300, 600_000)) : undefined
  const runs = sanitizeScheduledRuns(record['runs'])
  // 派给专员的任务：id 先只做形态校验，是否真存在、会话是否还在由 store 层
  // （topLevelState 的 specialists 集合）再校一次——这里拿不到兄弟数组。
  const specialistId =
    typeof record['specialistId'] === 'string' && record['specialistId'].trim().startsWith('sp-')
      ? record['specialistId'].trim().slice(0, 80)
      : ''
  return {
    id: record['id'],
    sessionId: record['sessionId'],
    ...(specialistId ? { specialistId } : {}),
    content,
    kind,
    ...(cron ? { cron } : {}),
    ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
    ...(timeOfDay ? { timeOfDay } : {}),
    ...(startDate ? { startDate } : {}),
    ...(watchPath ? { watchPath } : {}),
    ...(watchDebounceMs !== undefined ? { watchDebounceMs } : {}),
    nextRunAt,
    enabled: record['enabled'] !== false,
    createdAt:
      typeof record['createdAt'] === 'string' && Number.isFinite(Date.parse(record['createdAt']))
        ? record['createdAt']
        : now(),
    ...(typeof record['lastRunAt'] === 'string' ? { lastRunAt: record['lastRunAt'] } : {}),
    ...(record['lastStatus'] === 'queued' ||
    record['lastStatus'] === 'failed' ||
    record['lastStatus'] === 'skipped'
      ? { lastStatus: record['lastStatus'] }
      : {}),
    ...(typeof record['lastError'] === 'string'
      ? { lastError: record['lastError'].slice(0, 1_000) }
      : {}),
    ...(runs ? { runs } : {}),
  }
}

/** Older sessions may have ended while the last plan item was still active. */
export function settleStalePlans(workspaces: PersistedWorkspace[], sessions: Session[]): void {
  const latestRun = new Map<string, RunRecord>()
  for (const workspace of workspaces) {
    for (const run of workspace.runs) {
      const current = latestRun.get(run.sessionId)
      if (!current || run.startedAt > current.startedAt) latestRun.set(run.sessionId, run)
    }
  }
  for (const session of sessions) {
    if (!session.plan) continue
    const next = settlePlan(session.plan, latestRun.get(session.id)?.status ?? 'interrupted', now())
    if (next) session.plan = next
  }
}

export const MAX_JUDGE_PROVIDERS = 6

/** 每条定时任务保留的触发次数：够看出「是不是每次都挂」，又不会让状态文件无界增长。 */
export const MAX_SCHEDULED_RUNS = 10
/** Model resources are cheap to list; evaluation slots are the expensive part. */
export const MAX_MODEL_RESOURCES = 12
export const MAX_EVALUATION_MODELS = 6

export function validateJudgeProviders(input: JudgeProviderInput[]): void {
  if (!Array.isArray(input)) return
  for (const entry of input) {
    if (!entry || typeof entry !== 'object') continue
    if (!normalizeProviderBaseUrl(entry.baseUrl) || !normalizeOptionalText(entry.model, 200)) {
      throw new Error('评审模型的接口地址必须以 http:// 或 https:// 开头，并填写模型名。')
    }
  }
}

export function validateModelResources(input: ModelResourceInput[]): void {
  if (!Array.isArray(input)) throw new Error('模型资源格式不正确。')
  if (input.length === 0) throw new Error('至少保留一个模型资源。')
  if (input.length > MAX_MODEL_RESOURCES) {
    throw new Error(`模型资源最多 ${MAX_MODEL_RESOURCES} 个。`)
  }
  for (const entry of input) {
    if (!entry || typeof entry !== 'object') continue
    if (modelTagLength(entry.tag) > MODEL_TAG_MAX_LENGTH) {
      throw new Error(`模型标签最多 ${MODEL_TAG_MAX_LENGTH} 个字。`)
    }
    if (!normalizeProviderBaseUrl(entry.baseUrl) || !normalizeOptionalText(entry.model, 200)) {
      throw new Error('每个模型资源都要填写 http:// 或 https:// 接口地址和模型名。')
    }
  }
}

export function resourceId(raw: unknown, seen: Set<string>): string {
  const candidate = typeof raw === 'string' ? raw.trim() : ''
  if (/^[\w-]{6,40}$/.test(candidate) && !seen.has(candidate)) return candidate
  return randomUUID()
}

export function sanitizeModelResources(raw: unknown): PersistedModelResource[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: PersistedModelResource[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const baseUrl = normalizeProviderBaseUrl(record['baseUrl'])
    const model = normalizeOptionalText(record['model'], 200)
    if (!baseUrl || !model) continue
    const id = resourceId(record['id'], seen)
    seen.add(id)
    result.push({
      id,
      label: normalizeOptionalText(record['label'], 40) || model,
      baseUrl,
      model,
      tag: normalizeModelTag(record['tag']),
      enabled: record['enabled'] !== false,
      keyCipher: typeof record['keyCipher'] === 'string' ? record['keyCipher'] : null,
      keyPlain: record['keyPlain'] === true,
    })
    if (result.length >= MAX_MODEL_RESOURCES) break
  }
  return result
}

export function normalizeProviderBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const value = raw.trim().replace(/\/+$/, '')
  if (!/^https?:\/\/[^\s]+$/i.test(value)) return ''
  return value.slice(0, 500)
}

/**
 * Reviewer endpoints persist their own encrypted key, so the stored shape never
 * carries a plaintext secret. Entries without a usable endpoint and model are
 * dropped instead of failing the whole settings load.
 */
export function sanitizeJudgeProviders(raw: unknown): PersistedJudgeProvider[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: PersistedJudgeProvider[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const baseUrl = normalizeProviderBaseUrl(record['baseUrl'])
    const model = normalizeOptionalText(record['model'], 200)
    if (!baseUrl || !model) continue
    const candidate = typeof record['id'] === 'string' ? record['id'].trim() : ''
    const id = /^[\w-]{6,40}$/.test(candidate) && !seen.has(candidate) ? candidate : randomUUID()
    seen.add(id)
    result.push({
      id,
      label: normalizeOptionalText(record['label'], 40) || model,
      baseUrl,
      model,
      enabled: record['enabled'] !== false,
      keyCipher: typeof record['keyCipher'] === 'string' ? record['keyCipher'] : null,
      keyPlain: record['keyPlain'] === true,
    })
    if (result.length >= MAX_JUDGE_PROVIDERS) break
  }
  return result
}

export function sanitize(raw: unknown, presetSessions?: Session[]): PersistedState {
  const fallback = defaults()
  if (!raw || typeof raw !== 'object') return fallback
  const record = raw as Record<string, unknown>
  const settingsRaw = (record['settings'] ?? {}) as Record<string, unknown>

  // Model resources are the source of truth. Older stores kept one primary
  // endpoint plus separate reviewer rows; fold both into resources once.
  const legacyBaseUrl = normalizeText(settingsRaw['baseUrl'], fallback.settings.baseUrl, 500)
  const legacyModel = normalizeText(settingsRaw['model'], fallback.settings.model, 200)
  const legacyKeyCipher =
    typeof settingsRaw['apiKeyCipher'] === 'string' && settingsRaw['apiKeyCipher']
      ? settingsRaw['apiKeyCipher']
      : null
  const legacyKeyPlain = settingsRaw['apiKeyPlain'] === true
  const legacyJudges = sanitizeJudgeProviders(settingsRaw['judgeProviders'])
  // 反思发信：三个老邮箱键先合并成一个，再把旧版出厂预置的那份当成「没配置」。
  const mergedMailbox = textOrDefault(
    legacyReflectionMailbox(settingsRaw),
    200,
    fallback.settings.reflectEmailTo,
  )
  const mergedSmtpHost = textOrDefault(
    settingsRaw['reflectSmtpHost'],
    200,
    fallback.settings.reflectSmtpHost,
  )
  const savedSmtpPassword = hasSavedSmtpPassword(settingsRaw)
  const legacyProductMail = isLegacyProductMailbox(mergedMailbox) && !savedSmtpPassword
  // 一次性救援：旧版把预置邮箱（连同它的 163 主机）当「未配置」清掉，却保留了授权码。
  // 于是「授权码在 + 邮箱与主机都空」只可能来自那次清理，按历史预置值还原，
  // 用户升级后不用再重填一遍。`reflectMailboxRestored` 落盘后不再重试。
  const rescueMailbox =
    savedSmtpPassword &&
    settingsRaw['reflectMailboxRestored'] !== true &&
    mergedMailbox === '' &&
    mergedSmtpHost === ''
  const modelResources = sanitizeModelResources(settingsRaw['modelResources'])
  if (modelResources.length === 0) {
    modelResources.push({
      id: 'primary',
      label: '默认模型',
      baseUrl: legacyBaseUrl,
      model: legacyModel,
      tag: '',
      enabled: true,
      keyCipher: legacyKeyCipher,
      keyPlain: legacyKeyPlain,
    })
    for (const judge of legacyJudges) {
      modelResources.push({
        id: judge.id,
        label: judge.label,
        baseUrl: judge.baseUrl,
        model: judge.model,
        tag: '',
        enabled: judge.enabled,
        keyCipher: judge.keyCipher,
        keyPlain: judge.keyPlain,
      })
    }
  }
  const resourceIds = new Set(modelResources.map((resource) => resource.id))
  const storedSessionId =
    typeof settingsRaw['sessionModelId'] === 'string' ? settingsRaw['sessionModelId'] : ''
  const storedSession = modelResources.find((resource) => resource.id === storedSessionId)
  const sessionModelId =
    storedSession && storedSession.enabled
      ? storedSession.id
      : (modelResources.find((resource) => resource.enabled)?.id ?? modelResources[0]!.id)
  const evaluationSource = Array.isArray(settingsRaw['evaluationModelIds'])
    ? settingsRaw['evaluationModelIds']
    : legacyJudges.filter((judge) => judge.enabled).map((judge) => judge.id)
  const evaluationModelIds: string[] = []
  for (const id of evaluationSource) {
    if (typeof id !== 'string' || !resourceIds.has(id) || evaluationModelIds.includes(id)) continue
    evaluationModelIds.push(id)
    if (evaluationModelIds.length >= MAX_EVALUATION_MODELS) break
  }
  const storedReviewId =
    typeof settingsRaw['reviewModelId'] === 'string' ? settingsRaw['reviewModelId'] : ''
  const storedReview = modelResources.find(
    (resource) => resource.id === storedReviewId && resource.enabled,
  )
  const legacyReviewModel = normalizeOptionalText(settingsRaw['reviewModel'], 200)
  const reviewModelId = storedReview
    ? storedReview.id
    : legacyReviewModel
      ? (modelResources.find(
          (resource) => resource.model === legacyReviewModel && resource.enabled,
        )?.id ?? '')
      : ''
  const sessionResource =
    modelResources.find((resource) => resource.id === sessionModelId) ?? modelResources[0]!
  const evaluationResources = evaluationModelIds
    .map((id) => modelResources.find((resource) => resource.id === id))
    .filter((resource): resource is PersistedModelResource => Boolean(resource))

  const settings: PersistedSettings = {
    baseUrl: sessionResource.baseUrl,
    model: sessionResource.model,
    // Migrate the old 30-step / 200K-token defaults once. Anything else was a
    // deliberate choice and is preserved.
    maxSteps: migrateLimit(
      // 0 = 不限，上限跟循环里的硬天花板一致。
      normalizeConfiguredSteps(settingsRaw['maxSteps'], fallback.settings.maxSteps),
      30,
      fallback.settings.maxSteps,
    ),
    maxContextTokens: migrateLimit(
      clampNumber(
        settingsRaw['maxContextTokens'],
        fallback.settings.maxContextTokens,
        SETTING_CONTEXT_MIN,
        SETTING_CONTEXT_MAX,
      ),
      200_000,
      fallback.settings.maxContextTokens,
    ),
    maxTokens: Math.round(clampNumber(settingsRaw['maxTokens'], 0, 0, 20_000_000)),
    // 8_192 曾是出厂默认，也是推理模型被截断的来源：一个 deepseek 回合只把
    // 推理写完就用满额度，返回 `length` 且零工具调用。老设置里存的就是这个
    // 旧默认，不迁移的话 `DEFAULT_OUTPUT_TOKENS` 改了也到不了请求。
    maxOutputTokens: migrateLimit(
      clampNumber(
        settingsRaw['maxOutputTokens'],
        fallback.settings.maxOutputTokens,
        SETTING_OUTPUT_MIN,
        SETTING_OUTPUT_MAX,
      ),
      8_192,
      DEFAULT_OUTPUT_TOKENS,
    ),
    temperature: clampNumber(settingsRaw['temperature'], fallback.settings.temperature, 0, 1),
    reasoningEffort: normalizeReasoningEffort(settingsRaw['reasoningEffort'], fallback.settings.reasoningEffort),
    autoReflect: settingsRaw['autoReflect'] !== false,
    autoEvolve: settingsRaw['autoEvolve'] === true,
    // Missing means a legacy state written before this setting existed; keep
    // the product default (on). An explicit false still wins.
    autoContinue: settingsRaw['autoContinue'] !== false,
    autoContinueLimit: Math.round(
      clampNumber(settingsRaw['autoContinueLimit'], fallback.settings.autoContinueLimit, 1, 10),
    ),
    screenshotFeedback: settingsRaw['screenshotFeedback'] !== false,
    // 新设置，缺失时的默认值必须是「不收紧」：老存档的行为不能因为读一次就变了。
    requireExplicitBind: settingsRaw['requireExplicitBind'] === true,
    scheduledSkipMissed: settingsRaw['scheduledSkipMissed'] === true,
    testTargets: normalizeTestTargets(settingsRaw['testTargets']),
    testCaptchaMode:
      settingsRaw['testCaptchaMode'] === 'fixture' || settingsRaw['testCaptchaMode'] === 'header'
        ? settingsRaw['testCaptchaMode']
        : 'off',
    testCaptchaCipher:
      typeof settingsRaw['testCaptchaCipher'] === 'string' && settingsRaw['testCaptchaCipher']
        ? settingsRaw['testCaptchaCipher']
        : null,
    testCaptchaPlain: settingsRaw['testCaptchaPlain'] === true,
    reflectEnabled: settingsRaw['reflectEnabled'] === true,
    reflectModelId: normalizeOptionalText(settingsRaw['reflectModelId'], 120),
    reflectTriggers: normalizeReflectionTriggers(settingsRaw['reflectTriggers']),
    reflectScheduleMode: resolveReflectionScheduleMode(settingsRaw),
    reflectScheduleModePinned: settingsRaw['reflectScheduleModePinned'] === true,
    reflectIntervalMinutes: clampReflectionInterval(settingsRaw['reflectIntervalMinutes']),
    reflectDailyTime: normalizeReflectionTime(settingsRaw['reflectDailyTime']),
    reflectTopics: normalizeReflectionTopics(settingsRaw['reflectTopics']),
    reflectLastRunAt: normalizeOptionalText(settingsRaw['reflectLastRunAt'], 40),
    reflectLastVersion: normalizeOptionalText(settingsRaw['reflectLastVersion'], 40),
    // 反思发信字段是「用户自己填」的：出厂既没有邮箱地址也没有 SMTP 主机。
    // 老存档把邮箱拆在 reflectEmailTo / reflectSmtpUser / reflectEmailFrom 三个键里，
    // 合并成一个字段时按这个顺序取第一个非空值；否则升级后用户的邮箱会凭空消失。
    // 旧版写进存档的产品方预置邮箱（连同它的 163 主机）在这里清掉，视为没配置。
    reflectEmailEnabled:
      typeof settingsRaw['reflectEmailEnabled'] === 'boolean'
        ? settingsRaw['reflectEmailEnabled']
        : fallback.settings.reflectEmailEnabled,
    // 邮件通知是后来才有的：老存档只有 reflectEmailEnabled，升级时只继承
    // 「反思报告」这一项，否则用户邮箱会突然被任务完成之类的邮件撬开。
    notifyEmailEnabled:
      typeof settingsRaw['notifyEmailEnabled'] === 'boolean'
        ? settingsRaw['notifyEmailEnabled']
        : 'reflectEmailEnabled' in settingsRaw
          ? settingsRaw['reflectEmailEnabled'] === true
          : fallback.settings.notifyEmailEnabled,
    notifyEmailEvents:
      'notifyEmailEvents' in settingsRaw
        ? normalizeNotifyEmailEvents(settingsRaw['notifyEmailEvents'])
        : 'reflectEmailEnabled' in settingsRaw
          ? settingsRaw['reflectEmailEnabled'] === true
            ? ['reflect.report']
            : []
          : fallback.settings.notifyEmailEvents,
    reflectEmailTo: rescueMailbox
      ? LEGACY_PRODUCT_MAILBOX
      : legacyProductMail
        ? ''
        : mergedMailbox,
    reflectSmtpHost: rescueMailbox
      ? LEGACY_PRODUCT_SMTP_HOST
      : legacyProductMail && mergedSmtpHost.toLowerCase() === LEGACY_PRODUCT_SMTP_HOST
        ? ''
        : mergedSmtpHost,
    reflectMailboxRestored: rescueMailbox || settingsRaw['reflectMailboxRestored'] === true,
    reflectSmtpPort: clampSmtpPort(settingsRaw['reflectSmtpPort'] ?? fallback.settings.reflectSmtpPort),
    reflectSmtpSecurity:
      settingsRaw['reflectSmtpSecurity'] === undefined || settingsRaw['reflectSmtpSecurity'] === null
        ? fallback.settings.reflectSmtpSecurity
        : normalizeSmtpSecurity(settingsRaw['reflectSmtpSecurity']),
    reflectSmtpPasswordCipher:
      typeof settingsRaw['reflectSmtpPasswordCipher'] === 'string' &&
      settingsRaw['reflectSmtpPasswordCipher']
        ? settingsRaw['reflectSmtpPasswordCipher']
        : null,
    reflectSmtpPasswordPlain: settingsRaw['reflectSmtpPasswordPlain'] === true,
    approvalTimeoutSec: Math.round(
      clampNumber(settingsRaw['approvalTimeoutSec'], fallback.settings.approvalTimeoutSec, 0, 3_600),
    ),
    // Missing means a fresh store: start with Shell mode enabled. An explicit
    // false written by the user is preserved.
    shellMode: settingsRaw['shellMode'] !== false,
    shellInterpreter: validShellInterpreter(settingsRaw['shellInterpreter']) ?? 'auto',
    defaultApprovalMode: normalizeApprovalMode(settingsRaw['defaultApprovalMode']),
    permissionRules: sanitizePermissionRules(settingsRaw['permissionRules']),
    // 缺省即开：写文件是主力能力，缺省关掉会让升级后的老状态突然写不了文件。
    allowFileWrites: settingsRaw['allowFileWrites'] !== false,
    defaultWorkspacePath:
      typeof settingsRaw['defaultWorkspacePath'] === 'string'
        ? settingsRaw['defaultWorkspacePath']
        : '',
    // 缺省即 false：老状态里没有这个键，说明那个路径是旧版本自动挑的，
    // 启动流程会把它换回 Pilot 目录（用户自己选的会在这里被读回来）。
    defaultWorkspacePinned: settingsRaw['defaultWorkspacePinned'] === true,
    autoWorkspaceDeclined: settingsRaw['autoWorkspaceDeclined'] === true,
    taskFolderMode: settingsRaw['taskFolderMode'] === true,
    trustedCommands: sanitizeCommandList(settingsRaw['trustedCommands']),
    // Classification runs on the session endpoint, so its model follows that
    // resource instead of preserving a name from the single-endpoint era.
    classifierModel: sessionResource.model,
    reviewModel: reviewModelId
      ? (modelResources.find((resource) => resource.id === reviewModelId)?.model ?? '')
      : '',
    modelResources,
    sessionModelId,
    evaluationModelIds,
    reviewModelId,
    judgeProviders: evaluationResources.map((resource) => ({
      id: resource.id,
      label: resource.label,
      baseUrl: resource.baseUrl,
      model: resource.model,
      enabled: resource.enabled,
      keyCipher: resource.keyCipher,
      keyPlain: resource.keyPlain,
    })),
    sandboxMode: settingsRaw['sandboxMode'] === 'auto' ? 'auto' : 'off',
    sandboxNetwork: settingsRaw['sandboxNetwork'] === true,
    sandboxAutoAllow: settingsRaw['sandboxAutoAllow'] !== false,
    allowUnattendedBuild: settingsRaw['allowUnattendedBuild'] === true,
    // 缺省即关：这是一个把多条限制一起放开的档位，必须由用户显式打开。
    fullAutonomy: settingsRaw['fullAutonomy'] === true,
    verificationWindow: settingsRaw['verificationWindow'] === true,
    learningMode: settingsRaw['learningMode'] === true,
    // 缺省即关：联网是任务会话的常规能力，学习模式不接管它。
    learningShellIsolation: settingsRaw['learningShellIsolation'] === true,
    // 缺省即关：打开它等于把一个可被浏览器驱动的入口挂到端口上。
    serverMode: settingsRaw['serverMode'] === true,
    serverPort: normalizeServerPort(settingsRaw['serverPort']),
    learningHosts: Array.isArray(settingsRaw['learningHosts'])
      ? (settingsRaw['learningHosts'] as unknown[])
          .filter((value): value is string => typeof value === 'string')
          .map((value) => value.trim())
          .filter((value) => value.length > 0)
          .slice(0, 64)
      : [],
    ...(() => {
      const selfSource = normalizeSelfSourceSettings({
        mode: settingsRaw['selfSourceMode'],
        gitUrl: settingsRaw['selfSourceGitUrl'],
        gitRef: settingsRaw['selfSourceGitRef'],
        gitPath: settingsRaw['selfSourceGitPath'],
        customPath: settingsRaw['selfSourceCustomPath'],
      })
      return {
        selfSourceMode: selfSource.mode,
        selfSourceGitUrl: selfSource.gitUrl,
        selfSourceGitRef: selfSource.gitRef,
        selfSourceGitPath: selfSource.gitPath,
        selfSourceCustomPath: selfSource.customPath,
      }
    })(),
    qualityGate: settingsRaw['qualityGate'] === true,
    qualityPublishTarget: normalizeQualityPublishTarget(settingsRaw['qualityPublishTarget']),
    qualityTuneEvery: clampNumber(settingsRaw['qualityTuneEvery'], 5, 0, 50),
    checkpointRetention: Math.round(
      clampNumber(settingsRaw['checkpointRetention'], fallback.settings.checkpointRetention, 5, 100),
    ),
    checkpointMaxBytes: Math.round(
      clampNumber(
        settingsRaw['checkpointMaxBytes'],
        fallback.settings.checkpointMaxBytes,
        512 * 1024 * 1024,
        20 * 1024 * 1024 * 1024,
      ),
    ),
    checkpointShell: settingsRaw['checkpointShell'] !== false,
    // 缺字段按「开 + 每次写操作前」处理：升级到这一版的老配置行为不变。
    checkpointEnabled: settingsRaw['checkpointEnabled'] !== false,
    checkpointGranularity: normalizeCheckpointGranularity(settingsRaw['checkpointGranularity']),
    checkpointIntervalMinutes: clampIntervalMinutes(
      clampNumber(settingsRaw['checkpointIntervalMinutes'], 10, 1, 240),
    ),
    checkpointIgnore: normalizeCheckpointIgnore(settingsRaw['checkpointIgnore']),
    checkpointScope: normalizeCheckpointScope(settingsRaw['checkpointScope']),
    notifyDesktop: settingsRaw['notifyDesktop'] !== false,
    // 默认值改成「开」以后，只有显式写 false 才算关闭；缺字段按新默认处理，
    // 手改配置写进 "yes"/1 这类非布尔值仍按关闭处理（系统注册只认布尔语义）。
    openAtLogin:
      settingsRaw['openAtLogin'] === false
        ? false
        : settingsRaw['openAtLogin'] === undefined
          ? fallback.settings.openAtLogin
          : settingsRaw['openAtLogin'] === true,
    // 与开机自启同款语义：缺字段沿用默认值，只有显式 true 才打开；
    // 手改配置写进 "no"/0 这类非布尔值时按关闭处理（值是布尔语义，宁可少杀）。
    reapSessionProcesses:
      settingsRaw['reapSessionProcesses'] === undefined
        ? fallback.settings.reapSessionProcesses
        : settingsRaw['reapSessionProcesses'] === true,
    hooksEnabled: settingsRaw['hooksEnabled'] === true,
    mcpEnabled: settingsRaw['mcpEnabled'] === true,
    relayUrl: normalizeRelayUrl(settingsRaw['relayUrl']) ?? '',
    phoneRoots: normalizePhoneRoots(settingsRaw['phoneRoots']),
    remoteHosts: normalizeRemoteHosts(settingsRaw['remoteHosts']),
    /**
     * 旧存档没有这个字段：读成 `pro`（保持原来的全量界面），
     * 只有显式存过 `daily` 才收起来。新装的默认值在 `defaults()` 里是日常。
     */
    uiMode: settingsRaw['uiMode'] === 'daily' ? 'daily' : 'pro',
    /** Only `dark` and `light` are stored; anything else falls back to `dark`. */
    theme: isThemeMode(settingsRaw['theme']) ? settingsRaw['theme'] : 'dark',
    fontSize: isFontSizePreference(settingsRaw['fontSize']) ? settingsRaw['fontSize'] : 'standard',
    locale: isLocaleSetting(settingsRaw['locale']) ? settingsRaw['locale'] : 'auto',
    apiKeyCipher: sessionResource.keyCipher,
    apiKeyPlain: sessionResource.keyPlain,
  }
  const workspaces = (Array.isArray(record['workspaces']) ? record['workspaces'] : [])
    .map(sanitizeWorkspace)
    .filter((workspace): workspace is PersistedWorkspace => Boolean(workspace))
  const sessions =
    presetSessions ??
    (Array.isArray(record['sessions']) ? record['sessions'] : [])
      .map(sanitizeSession)
      .filter((session): session is Session => Boolean(session))
  const sessionIds = new Set(sessions.map((session) => session.id))
  // 专员挂在会话上：它引用的会话不存在时清空引用，但保留记录本身，否则
  // 删掉一条会话会把「这个专员负责什么」一起删掉。
  const specialists = sanitizeSpecialists(record['specialists']).map((specialist) =>
    specialist.sessionId && !sessionIds.has(specialist.sessionId)
      ? { ...specialist, sessionId: '' }
      : specialist,
  )
  /**
   * 专员归属：工作台按 `specialistId` 认领待办与定时任务，不按工作区范围捞。
   * 升级前记在专员会话里的项没有这个标记，读侧按「会话正是该专员当前常驻会话」
   * 补一次（下一次 save 落盘）；换过工作台的旧会话不跟着走，那已经是历史。
   */
  const owners = new Map<string, string>()
  for (const specialist of specialists) {
    if (specialist.sessionId) owners.set(specialist.sessionId, specialist.id)
  }
  for (const session of sessions) {
    const ownerId = owners.get(session.id)
    if (!ownerId) continue
    for (const todo of session.todos) {
      if (!todo.specialistId) todo.specialistId = ownerId
    }
  }
  const scheduled = (Array.isArray(record['scheduled']) ? record['scheduled'] : [])
    .map(sanitizeScheduledTask)
    .filter(
      (task): task is ScheduledTask =>
        task !== null && sessionIds.has(task.sessionId),
    )
    // 专员被删或换过工作台后，旧标记不可信：落在某专员当前常驻会话上的改按
    // 会话认领，两者都没有就丢掉标记（任务本身保留，它仍绑在一份合法会话上）。
    .map((task) => {
      const declared = task.specialistId
      if (declared && specialists.some((entry) => entry.id === declared)) return task
      const ownerId = owners.get(task.sessionId)
      const next = { ...task }
      if (ownerId) next.specialistId = ownerId
      else delete next.specialistId
      return next
    })
    .slice(0, 500)
  settleStalePlans(workspaces, sessions)
  const activeWorkspaceRaw =
    typeof record['activeWorkspace'] === 'string' ? record['activeWorkspace'] : null
  const activeWorkspace =
    activeWorkspaceRaw && workspaces.some((workspace) => workspace.path === activeWorkspaceRaw)
      ? activeWorkspaceRaw
      : null
  const activeSessionRaw =
    typeof record['activeSession'] === 'string' ? record['activeSession'] : null
  const activeSession =
    activeSessionRaw &&
    sessions.some(
      (session) =>
        session.id === activeSessionRaw &&
        (!activeWorkspace || session.workspacePath === activeWorkspace),
    )
      ? activeSessionRaw
      : null
  const globalProfiles = (Array.isArray(record['globalProfiles']) ? record['globalProfiles'] : [])
    .map(sanitizeProfile)
    .filter((profile): profile is ProfileVersion => Boolean(profile))
    .slice(0, 40)
  const evolutionPolicy = sanitizeEvolutionPolicy(record['evolutionPolicy'])
  // 进化记录不再按条数裁剪：用户要求「保留全部，除非主动清理」，所以这里
  // 只做字段净化，条数由用户自己决定。
  const evolutionPolicyVersions = (
    Array.isArray(record['evolutionPolicyVersions']) ? record['evolutionPolicyVersions'] : []
  )
    .map(sanitizeEvolutionPolicyVersion)
    .filter((version): version is EvolutionPolicyVersion => Boolean(version))
  const evolutionCycles = (Array.isArray(record['evolutionCycles']) ? record['evolutionCycles'] : [])
    .map(sanitizeEvolutionCycle)
    .filter((cycle): cycle is EvolutionCycle => Boolean(cycle))
  const quality = sanitizeQualityState(record['quality'])
  // 题库自升级 spec：不读回来等于重启就被打回旧题，所以它是白名单里的必选项。
  const benchmarkAdapt = sanitizeBenchmarkAdaptState(record['benchmarkAdapt'])
  // 反思报告只留最近的若干份：它是“快照”而非账本，旧报告留太多只会胀大状态文件。
  const reflectionReports = (Array.isArray(record['reflectionReports']) ? record['reflectionReports'] : [])
    .map(sanitizeReflectionReport)
    .filter((report): report is ReflectionReport => Boolean(report))
    .slice(0, MAX_REFLECTION_REPORTS)
  // 自愈记录是账本：一条失败对应一条记录，状态会随修复会话推进而更新，
  // 所以只截断长度，不按 id 去重。
  const selfHealRecords = (Array.isArray(record['selfHealRecords']) ? record['selfHealRecords'] : [])
    .map(sanitizeSelfHealRecord)
    .filter((entry): entry is SelfHealRecord => Boolean(entry))
    .slice(0, MAX_SELF_HEAL_RECORDS)
  // A missing field means "never customized" (null), while an empty array is
  // an explicit choice to show no quick prompts.
  const quickSeen = new Set<string>()
  const quickIds = new Set<string>()
  const quickCommands = Array.isArray(record['quickCommands'])
    ? (record['quickCommands'] as unknown[])
        .map(sanitizeQuickCommand)
        .filter((command): command is QuickCommand => {
          if (!command || quickSeen.has(command.content)) return false
          quickSeen.add(command.content)
          if (quickIds.has(command.id)) command.id = randomUUID()
          quickIds.add(command.id)
          return true
        })
        .slice(0, MAX_QUICK_COMMANDS)
    : null
  // 收藏按「工作区 + 相对路径」去重：同一文件被收藏两次只留最近的一条。
  const favoriteKeys = new Set<string>()
  const favoriteIds = new Set<string>()
  const favoriteFiles = (Array.isArray(record['favoriteFiles']) ? record['favoriteFiles'] : [])
    .map(sanitizeFavoriteFile)
    .filter((entry): entry is FavoriteFile => {
      if (!entry) return false
      const key = `${entry.workspace}\u0000${entry.path}`
      if (favoriteKeys.has(key)) return false
      favoriteKeys.add(key)
      if (favoriteIds.has(entry.id)) entry.id = randomUUID()
      favoriteIds.add(entry.id)
      return true
    })
    .slice(0, MAX_FAVORITE_FILES)

  return {
    version: STATE_VERSION,
    settings,
    workspaces,
    globalProfiles,
    evolutionPolicy,
    evolutionPolicyVersions,
    evolutionCycles,
    quality,
    reflectionReports,
    selfHealRecords,
    benchmarkAdapt,
    reflectLastScheduledAt:
      typeof record['reflectLastScheduledAt'] === 'string' && record['reflectLastScheduledAt']
        ? record['reflectLastScheduledAt']
        : null,
    sessions,
    scheduled,
    specialists,
    // 派单记录的读侧白名单：漏掉这一行，重启后看板会变成空的（只写不读＝重启即丢）。
    specialistDispatches: sanitizeSpecialistDispatches(record['specialistDispatches']),
    // 远程派单台账同理：读侧白名单漏掉这一行，重启后控制端就看不到上次派给谁、哪条会话。
    remoteDispatches: normalizeRemoteDispatches(record['remoteDispatches']),
    quickCommands,
    favoriteFiles,
    activeWorkspace,
    activeSession,
  }
}

export function validApprovalMode(value: unknown): ApprovalMode | null {
  if (
    value === 'auto' ||
    value === 'manual' ||
    value === 'ask' ||
    value === 'acceptEdits' ||
    value === 'plan' ||
    value === 'dontAsk'
  ) {
    return normalizeApprovalMode(value)
  }
  return null
}

export function validTheme(value: unknown): ThemeMode | null {
  return isThemeMode(value) ? value : null
}

export function validFontSize(value: unknown): FontSizePreference | null {
  return value === 'standard' || value === 'large' || value === 'xlarge' ? value : null
}

export function validUiMode(value: unknown): UiMode | null {
  return isUiMode(value) ? value : null
}

export function validShellInterpreter(value: unknown): ShellInterpreter | null {
  return value === 'auto' || value === 'cmd' || value === 'bash' || value === 'wsl'
    ? value
    : null
}

/**
 * Cap on the stored compaction summary. It rides in the session index so a
 * lazily loaded session can answer "what did we already fold away?" without
 * reading its shard, which means it is paid for by every session listing; 4k
 * characters matches the digest cap and is far below the 8k a summarizer may
 * return.
 */
export const CONTEXT_SUMMARY_MAX_CHARS = 4_000

/** Fields kept in the per-session shard and hydrated on demand (never in the index). */
export const BODY_KEYS = ['messages', 'queue', 'todos', 'batches', 'changeComments', 'memoryIds'] as const
export const SEARCH_INDEX_MIN_INTERVAL_MS = 5_000

export interface SessionBodyRef {
  loaded: boolean
  /** True when the shard could not be read: never overwrite it with an empty body. */
  broken?: boolean
  /** How many messages the append-only transcript already contains. */
  messagesOnDisk?: number
  /** Set when the shard still embeds messages (version-1 layout). */
  legacyMessages?: boolean
  /** Set when history was edited or truncated; the transcript must be rewritten. */
  rewriteMessages?: boolean
}

