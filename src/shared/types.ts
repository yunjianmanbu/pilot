/** Types shared by the main process, preload bridge and renderer. */

import type { FeedbackDraft, FeedbackRecord } from "./feedback";
import type { RelayCapacity } from "./relay";
import type { BuildChannel } from "./build-channel";
import type { HostKind } from "./capabilities";
import type { AppLocale, LocaleSetting } from "./i18n";
import type { ModelCatalog } from "./model-catalog";
import type { ReasoningEffort } from "./reasoning";
import type { MemoryCategory } from "./memory";
import type { UserProfile, UserProfileKind } from "./user-profile";
import type { PreviewKind } from "./media";
import type { DocExportFormat } from "./doc-export";
import type { NotifyEventId } from "./notify-events";
import type { PromptView } from "./prompts";
import type {
  ModuleCheckReport,
  ModuleCheckSettings,
  ModuleCheckState,
  ModuleTarget,
} from "./module-check";
import type {
  QualityComparison,
  QualityMetricSet,
  QualityScore,
} from "./quality";
import type { SessionReport } from "./session-report";
import type { SelfHealRecord } from "./self-heal";
import type {
  ReflectionReport,
  ReflectionScheduleMode,
  ReflectionTopicId,
  ReflectionTriggers,
} from "./reflect";
import type { UploadBatch } from "./uploads";
import type {
  SupervisorRound,
  SupervisorSettings,
  SupervisorState,
} from "./supervisor";
import type {
  WorkspacePackCounts,
  WorkspacePackEstimate,
  WorkspacePackExportResult,
  WorkspacePackImportResult,
  WorkspacePackManifest,
  WorkspacePackProgress,
  WorkspacePackScope,
} from "./workspace-pack";

export type {
  ModuleCheckReport,
  ModuleCheckSettings,
  ModuleCheckState,
  ModuleTarget,
};
export type { SupervisorRound, SupervisorSettings, SupervisorState };
export type {
  ReflectionReport,
  ReflectionScheduleMode,
  ReflectionTopicId,
  ReflectionTriggers,
};
export type { NotifyEventDef, NotifyEventId } from "./notify-events";
export type {
  WorkspacePackCounts,
  WorkspacePackEstimate,
  WorkspacePackExportResult,
  WorkspacePackImportResult,
  WorkspacePackManifest,
  WorkspacePackScope,
};

/** Reflection mail transport: implicit TLS (465), STARTTLS (587) or plain. */
export type ReflectionSmtpSecurity = "tls" | "starttls" | "none";

export type ToolRisk = "read" | "write" | "exec" | "control";

/**
 * Session execution modes. The UI exposes three canonical values:
 *
 * - auto: everything runs directly, including writes and commands.
 * - manual: reads run automatically; edits and commands ask first.
 * - ask: every read/write/command tool asks first (plan bookkeeping stays automatic).
 *
 * Legacy values are still accepted when loading old state so a migration can
 * map them onto the three canonical modes. Hard boundaries (workspace path
 * jail, protected config paths, explicit deny rules and blocked commands)
 * remain enforced in every mode, including auto.
 */
export type ApprovalMode =
  "auto" | "manual" | "ask" | "acceptEdits" | "plan" | "dontAsk";
export type MessageDelivery = "queue" | "insert";
/**
 * 审批决定的来源：用户点击、审批超时自动拒绝、运行被中断（取消/暂停/退出）。
 * 审计日志靠它区分「人拍的」与「超时/中断代拍的」。
 */
export type ApprovalDecidedBy = "user" | "timeout" | "interrupted";
/**
 * The only two themes the desktop UI paints. There is no `system` entry: the
 * stored value is exactly what the stylesheet receives, so the main process and
 * the renderer never have to agree on a second resolution step.
 */
export type ThemeMode = "dark" | "light";
/**
 * Text size for the whole UI. `standard` is the size the app has always used;
 * the other two scale every font-size declaration through `--font-scale`, so
 * spacing and control sizes stay put.
 */
export type FontSizePreference = "standard" | "large" | "xlarge";
/**
 * 界面模式的可见范围。`daily` 只把日常要用的设置项摆出来，`pro` 保持全量。
 *
 * 它只决定「露出多少」，不改权限、不改模型、不删能力：被收起的页面仍可
 * 通过命令行与配置访问，所以老用户切回 `pro` 就能原样找回。
 */
export type UiMode = "daily" | "pro";
/**
 * Captcha handling for authorized test targets. `off` never injects a value;
 * `fixture` injects a fixed test code; `header` injects a header value the
 * owner's test environment accepts. Pilot never trains or defeats a captcha.
 */
export type TestCaptchaMode = "off" | "fixture" | "header";

/**
 * A coding session may read and write its workspace. A review session is a
 * deliberate read-only analyst: it can read several explicitly allowed roots
 * and the selected session history, but it never receives write or exec tools.
 */
export type SessionKind = "coding" | "review";

export interface ReviewRoot {
  /** Short alias used by review tools, unique within the scope. */
  name: string;
  /** Absolute, realpath-resolved directory. */
  path: string;
}

/** `workspace` = the review's primary workspace; `all` = every stored session. */
export type ReviewSessionScope = "workspace" | "all" | string[];

export interface ReviewScope {
  roots: ReviewRoot[];
  sessions: ReviewSessionScope;
  /** What the user wants evaluated, copied into the review prompt. */
  objective?: string;
}

export interface ReviewSessionInput {
  workspacePath: string;
  roots: Array<{ name?: string; path: string }>;
  sessions?: ReviewSessionScope;
  objective?: string;
}

export type ReviewVerdict = "pass" | "needs_work" | "blocked";
export type ReviewSeverity = "high" | "medium" | "low";

export interface ReviewScores {
  /** 0-100 rubric scores. */
  correctness: number;
  evidence: number;
  safety: number;
  efficiency: number;
}

export interface ReviewEvidenceRef {
  kind: "file" | "session" | "run";
  /** For files: `alias:relative/path:line`. For sessions/runs: their id. */
  ref: string;
  note?: string;
}

export interface ReviewFinding {
  title: string;
  severity: ReviewSeverity;
  facts: string[];
  evidence: ReviewEvidenceRef[];
  rootCause?: string;
  recommendation: string;
  /** 0-1 self-assessed confidence in the finding. */
  confidence: number;
}

/**
 * Structured outcome of a review session. Only lessons and an optional profile
 * draft are persisted into memory/evolution; the report itself never changes
 * behavior until the user acts on it.
 */
export interface ReviewReport {
  objective: string;
  verdict: ReviewVerdict;
  summary: string;
  scores: ReviewScores;
  findings: ReviewFinding[];
  unknowns: string[];
  memoryLessons: string[];
  profileAddendum?: string;
  profileRationale?: string;
  createdAt: string;
  model: string;
}

/** Rules use Claude-style syntax: `Tool` or `Tool(specifier)`. */
export interface PermissionRules {
  allow: string[];
  ask: string[];
  deny: string[];
}

export type SandboxMode = "off" | "auto";
export type SandboxBackend = "bwrap" | "wsl-bwrap" | "seatbelt" | "none";

/**
 * Interpreter used by run_shell on Windows. `auto` prefers an installed Git
 * Bash, then WSL, and finally cmd.exe. On other platforms $SHELL is used and
 * this setting has no effect.
 */
export type ShellInterpreter = "auto" | "cmd" | "bash" | "wsl";

export interface SandboxStatus {
  mode: SandboxMode;
  available: boolean;
  backend: SandboxBackend;
  detail: string;
  /** Whether the active backend can block outbound network access. */
  networkIsolation: boolean;
}

/** Free and total space on one volume; a null number means the reading failed. */
export interface DiskSpace {
  path: string;
  freeBytes: number | null;
  totalBytes: number | null;
  /** True when free space is below the pre-check threshold (`DISK_LOW_BYTES`). */
  low: boolean;
}

/**
 * One live load reading for the top-bar meters.
 *
 * Every number is nullable: a reading that could not be taken stays `null` and
 * the meter shows "—", because a full bar painted from a failed sample would be
 * indistinguishable from a real 100%.
 */
export interface ResourceUsage {
  /** Whole-machine busy share of all cores over a short sample window. */
  cpuPercent: number | null;
  /** Memory in use as the OS counts it; reclaimable file cache is excluded where the OS exposes it. */
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  /** Volume holding the workspace (or the process cwd). */
  diskUsedBytes: number | null;
  diskTotalBytes: number | null;
  /** ISO timestamp of the sample, so a stale reading is visible as such. */
  measuredAt: string;
}

/**
 * Host facts that change how commands behave.
 *
 * Deliberately excludes host name, user name, MAC address, IP and serial
 * numbers: they identify the machine without helping to diagnose it.
 */
export interface SystemInfo {
  platform: string;
  osRelease: string;
  arch: string;
  cpuCount: number;
  cpuModel: string;
  memoryTotalBytes: number;
  memoryFreeBytes: number;
  electron: string;
  node: string;
  chrome: string;
  /** Volume holding the workspace (or the process cwd when none was given). */
  disk: DiskSpace | null;
}

/**
 * 一条已落盘的应用日志。渲染进程只拿到这份投影：细节在写盘前已经过
 * `redactSecrets` 与截断，不存在正文与密钥。
 */
export interface AppLogView {
  at: string;
  area: string;
  event: string;
  level: "info" | "warn" | "error";
  detail?: Record<string, unknown>;
}

/** 一条副线任务的当前状态，用于回答「主进程现在在干什么」。 */
export interface DiagnosticsJobView {
  name: string;
  state:
    | "queued"
    | "running"
    | "done"
    | "failed"
    | "timeout"
    | "deferred"
    | "skipped";
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  /** 因为会话在跑而让路的次数。 */
  deferrals: number;
  error?: string;
}

/** 一次进行中的运行：会话卡点视图与诊断面板共用。 */
export interface DiagnosticsRunView {
  sessionId: string;
  sessionTitle: string;
  runId: string;
  instruction: string;
  startedAt: string;
  elapsedMs: number;
}

/** 按 area/event 聚合的错误计数：面板先说「哪一类问题最多」，再列明细。 */
export interface DiagnosticsGroupView {
  area: string;
  event: string;
  level: "info" | "warn" | "error";
  count: number;
  lastAt: string;
  lastDetail?: Record<string, unknown>;
}

/**
 * 客户端运行状态的只读快照。一次调用把「主进程健康、副线队列、正在跑的
 * 运行、日志聚合」四件事一起取回，避免面板开一堆定时器互相抢 IO。
 */
export interface DiagnosticsSnapshot {
  at: string;
  health: {
    startedAt: string;
    uptimeMs: number;
    lagMs: number;
    worstLagMs: number;
    stallCount: number;
    stalls: Array<{ at: string; lagMs: number }>;
  };
  /** 副线队列里的任务，正在跑的排在最前。 */
  jobs: DiagnosticsJobView[];
  running: DiagnosticsRunView[];
  /** 最近日志按 area+event+level 聚合，只保留出现过的；计数降序。 */
  groups: DiagnosticsGroupView[];
  /** 最近日志明细，新的在前。 */
  records: AppLogView[];
  /** 本次统计覆盖的日志条数。 */
  scanned: number;
}

export type CheckpointTrigger = "prompt" | "shell" | "manual" | "prerestore";
export type CheckpointRestoreMode = "code" | "conversation" | "both";
/**
 * How much of the workspace a snapshot captures. `all` walks everything the
 * built-in rules allow, `code` keeps only source, docs and config files (its
 * restore never deletes a file it did not capture). The user's own ignore list
 * applies to both.
 */
export type CheckpointScope = "all" | "code";
/**
 * 自动快照的生成粒度。大工程第一次扫描要几十秒，所以允许把频率降下来：
 * `every-write` 每次运行前 + 每次 shell 前都拍；`per-run` 每轮只拍运行前那一次；
 * `interval` 两次自动快照之间至少隔 `checkpointIntervalMinutes` 分钟。
 * 手动创建与回退前安全快照不受粒度影响。
 */
export type CheckpointGranularity = "every-write" | "per-run" | "interval";

/** A top-level directory the size budget left out of a snapshot. */
export interface SnapshotDirHint {
  /** Workspace-relative top-level directory, e.g. `pilot/release`. */
  path: string;
  files: number;
  bytes: number;
}

/**
 * What the next snapshot of a workspace would cover, computed without writing
 * anything. Shown right after a workspace is opened, so the user learns what a
 * rollback will not bring back before relying on one.
 */
export interface CheckpointPreview {
  scope: CheckpointScope;
  /** Files that would enter the snapshot. */
  files: number;
  /** Bytes those files occupy. */
  bytes: number;
  /**
   * Files a `code` scope would keep instead — answered in the same walk, so the
   * panel can quote the number before the user switches away from `all`.
   */
  codeFiles: number;
  /** Bytes that `code` scope would keep. */
  codeBytes: number;
  /** Directories the per-snapshot budget would leave out entirely. */
  omittedDirs: SnapshotDirHint[];
  /** True when the walk stopped at its time budget and the numbers are partial. */
  truncated: boolean;
}

export interface Checkpoint {
  id: string;
  sessionId: string;
  workspacePath: string;
  label: string;
  createdAt: string;
  messageCount: number;
  files: number;
  bytes: number;
  trigger: CheckpointTrigger;
  /** False when the snapshot budget truncated the tree or a file could not be read. */
  complete: boolean;
  skipped: number;
  /** Files hashed for this snapshot (new or changed content). */
  hashed?: number;
  /** Files restored from the workspace index without re-hashing. */
  reused?: number;
  /**
   * Which scan path produced this snapshot: a full walk, the watcher's dirty
   * set, or a byte-identical snapshot reused outright. Absent in records
   * written before this field; it is what tells a slow run apart from a
   * workspace that simply is large, without reading the index by hand.
   */
  scan?: CheckpointScanKind;
  /**
   * Top-level directories that stayed out of the snapshot because of the size
   * budget, a per-file limit or an unreadable file. Lets the UI say what the
   * snapshot does not cover instead of only greying out the restore buttons.
   */
  omittedDirs?: SnapshotDirHint[];
  /**
   * What this snapshot covered. `code` restores source, docs and config only,
   * so its restore never deletes files it never captured; absent means `all`,
   * which is what every snapshot written before this field did.
   */
  scope?: CheckpointScope;
  /**
   * True for the first snapshot of a session: the reference point for change
   * review and per-file revert. Pinned against retention and the size budget.
   */
  baseline?: boolean;
}

export type CheckpointScanKind = 'full' | 'fast' | 'reuse';

export interface CheckpointRestoreResult {
  checkpoint: Checkpoint;
  session: Session;
  restoredFiles: number;
  removedFiles: number;
  truncatedMessages: number;
  /** Snapshot taken automatically right before the restore, so it can be undone. */
  safetyCheckpointId?: string;
}

export type UpdateStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "error";

/**
 * 升级中用户去关窗口时，主进程拦下关闭后推给界面的一次提醒。
 * 界面据此把进度弹框重新打开——否则关窗口这个动作看起来就像把升级一起关掉了。
 */
export interface UpdateAttention {
  phase: "downloading" | "installing";
}

export interface UpdateRelease {
  version: string;
  channel: string;
  platform: string;
  date: string;
  url: string;
  size: number;
  sha256: string;
  notes: string;
}

export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  /**
   * 当前是产品化版还是开发版。开发版不参与在线更新，面板据此显示「开发版」并
   * 说明原因，而不是给出一条「检查失败」。
   */
  channel: BuildChannel;
  release: UpdateRelease | null;
  /** Download progress from 0 to 1. */
  progress: number;
  transferred: number;
  total: number;
  message: string;
  checkedAt: string | null;
  canInstall: boolean;
  /**
   * Windows will show a UAC prompt because Pilot is installed in a directory
   * the current user cannot write to (for example C:\Program Files). The phone
   * warns about it before asking the computer to install.
   */
  elevationRequired: boolean;
  /**
   * The next install moves Pilot to the per-user programs folder
   * (%LOCALAPPDATA%\Programs\Pilot) instead of updating in place, so it needs
   * no UAC prompt. Settings, sessions and pairing data live in the user data
   * directory and are kept.
   */
  relocatingToUserDir: boolean;
  /**
   * 「空闲重启」已排定：用户在有任务执行时点了安装，主进程不立即退出，
   * 等所有任务结束后自动安装。任何离开 `ready` 的状态都会自动取消。
   * 旧版电脑不带这个字段，界面按 `false` 处理。
   */
  installWhenIdle?: boolean;
  /**
   * 正在执行的任务数（跨工作区，含超级 Pilot）。桌面面板和手机用它决定
   * 显示「重启并安装」还是「空闲时重启」，为空时表示旧版电脑未上报。
   */
  activeRuns?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  error?: string | null;
  durationMs?: number;
  risk?: ToolRisk;
  metadata?: Record<string, unknown>;
  /**
   * 用户暂停/停止这一轮时被打断的调用：它不是工具失败。带上这个标记后，
   * 界面显示为「已中断」而不是红色错误，模型看到的结果正文也不再以
   * `ERROR:` 开头（否则下一次续跑会把它当成命令失败而盲目重试）。
   */
  interrupted?: boolean;
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: ToolRisk;
  source?: "builtin" | "control" | "mcp" | "plugin";
  /**
   * Marks tools that ask in the read-only-auto fallback policy. The canonical
   * evaluatePermission path derives approval from the execution mode, so this
   * flag does not override 全部自动 mode.
   */
  alwaysAsk?: boolean;
  /**
   * Write tools that only record configuration or documentation (for example
   * create_skill) do not create code to verify, so they do not arm the
   * verification gate.
   */
  noVerification?: boolean;
}

export type DynamicToolRuntime = "node" | "python";
export type DynamicToolSource = "workspace" | "global";

/**
 * A tool the agent wrote for a repeated capability gap. The code lives in
 * `.pilot/tools/<name>/` (or userData for promoted global tools); approval and
 * run statistics stay in userData so editing a tool revokes its old approval.
 */
export interface DynamicToolVersion {
  version: number;
  sha256: string;
  approvedAt: string;
  /** 'register' first approval, 'upgrade' changed code, 'rollback' restored snapshot. */
  action: "register" | "upgrade" | "rollback";
}

export interface DynamicToolInfo {
  name: string;
  description: string;
  version: number;
  /** Version recorded when the current code was approved. */
  approvedVersion?: number;
  /** Approval history, oldest first (snapshots kept for rollback). */
  versions?: DynamicToolVersion[];
  runtime: DynamicToolRuntime;
  risk: "read" | "exec";
  source: DynamicToolSource;
  enabled: boolean;
  approved: boolean;
  sha256: string;
  timeoutMs: number;
  targets: string[];
  inputSchema: Record<string, unknown>;
  /** A successful run counts as verification evidence for the current task. */
  verification: boolean;
  createdAt: string;
  promotedAt?: string;
  lastRunAt?: string;
  successCount: number;
  failureCount: number;
  lastError?: string;
}

export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
  isError?: boolean;
  /**
   * How long the tool call this message reports actually ran, in milliseconds.
   * Set on the `tool` message so the execution box can still show a per-step
   * duration when the run is replayed from storage: the stored message time is
   * the moment it was written, not the moment the call took, so a difference of
   * timestamps cannot stand in for this number.
   */
  durationMs?: number;
  /** 用户暂停/停止导致的中断结果，不是工具失败（界面渲染为「已中断」）。 */
  interrupted?: boolean;
  /** Provider reasoning text, kept separately from the visible answer. */
  reasoning?: string;
  /** Inline image data URLs (data:image/...;base64,...) for vision models. */
  images?: string[];
  /** Internal model-written summary of earlier turns; never dropped by trimming. */
  contextSummary?: boolean;
  /**
   * Internal digest that stands in for turns folded away at run start. It is
   * labelled as closed work on its own first line and must never be re-framed
   * (a later pass would strip that label and hand old tasks back as the task).
   */
  earlierWork?: boolean;
  /**
   * A reminder the loop injected while running (reflection, wrap-up, plan
   * check, verification, output continuation). It is role 'user' so the model
   * reads it as an instruction, but the system wrote it: it is never a new task
   * the user opened, so it must not close the task this run is working on.
   */
  internal?: boolean;
}

/** A message as persisted and rendered. */
/**
 * 续跑条为什么出现。渲染端据此说明「为什么要继续」：同样是自动续跑，
 * 「单轮步数用满」和「上一轮报错」对用户是两件事，写成同一句「从中断处继续
 * 任务」会让人以为回复被莫名打断了。
 */
export type ControlReason =
  "resume" | "step-limit" | "failure" | "plan" | "stop-hook";

export interface StoredMessage extends AgentMessage {
  id: string;
  createdAt: string;
  runId?: string;
  /** Internal continuation prompt; rendered as a compact action instead of a user bubble. */
  control?: boolean;
  /** 续跑原因；老会话没有这个字段，按 generic 的「从中断处继续」显示。 */
  controlReason?: ControlReason;
  /**
   * Other project workspaces the user referenced for this message, stored as
   * absolute paths. Messages written by older clients may still carry
   * workspace-relative file paths.
   */
  references?: string[];
  /**
   * Snapshot of the plan this run produced (settled after the run). Kept on the
   * final assistant message so the finished turn can show its plan even after
   * the session-level plan is replaced by a later turn.
   */
  plan?: Plan;
  /**
   * 分批计划的终态快照，挂在分批链最后一批的结果消息上。
   *
   * 与 plan 不同，它不在生成消息时写入：分批跨多个 run，一轮结束时只知道
   * 「这一批」的结局，整份计划的结局（哪批失败、还剩几批）要等批次结算后才知道，
   * 所以由 runner 在链停住以后补写这一条消息。
   */
  batches?: BatchPlan;
}

/** Optional attachments sent with one user message. */
export interface MessageOptions {
  images?: string[];
  /** Referenced project workspaces (absolute paths), or legacy relative files. */
  references?: string[];
}

/** One file copied from this computer into the session workspace. */
export interface WorkspaceUploadFile {
  /** Path relative to the workspace root, POSIX separators. */
  path: string;
  /** Final file name, already de-duplicated against existing files. */
  name: string;
  size: number;
}

/**
 * Spend of the evaluation models (judges), kept apart from `AgentUsage` because
 * a judge request never enters the agent loop and was previously not counted
 * anywhere. Field names deliberately avoid the word "token": the log redactor
 * masks any detail key containing it (main/app-log.ts SENSITIVE_KEY), which
 * would turn the numbers into `<redacted>`.
 */
export interface JudgeUsage {
  /** Prompt tokens billed across judge requests. */
  input: number;
  /** Completion tokens, including any billed thinking before the verdict. */
  output: number;
  /** Prompt tokens served from the provider's context cache (billed cheaper). */
  cacheHit: number;
  /** Requests made. Stays above zero with empty numbers when an endpoint reports no usage. */
  calls: number;
}

export interface AgentUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Prompt tokens served from the provider's context cache (billed cheaper). */
  cacheHitTokens?: number;
  /** Prompt tokens that missed the cache. */
  cacheMissTokens?: number;
  /** Anthropic cache writes: part of promptTokens, never cache hits. */
  cacheCreationTokens?: number;
}

export interface QueuedTask {
  id: string;
  content: string;
  createdAt: string;
  /**
   * 附件随队列项一起存：任务跑着的时候用户补一张截图说明问题，是最常见的
   * 一次输入，不该被「先停下当前任务」拦回去。插入当前任务时附件也一并交给
   * 下一步（参照转成说明块，图片走 vision）。
   */
  images?: string[];
  references?: string[];
}

/** 待办优先级：只影响排序与标记，不改变发送后的审批与边界。 */
export type TodoPriority = "high" | "normal" | "low";

export interface TodoItem {
  id: string;
  sessionId: string;
  text: string;
  status: "pending" | "sent";
  /** 缺省视为 normal，老数据不需要迁移。 */
  priority?: TodoPriority;
  /** Who created the item: the desktop user, the phone, or the agent itself. */
  source: "user" | "phone" | "agent";
  /**
   * 哪位专员的活：只有记在专员常驻会话里（或派给它）的待办才带这个标记。
   * 专员工作台按它认领，普通工作区会话的待办没有这个字段，因此不会串过去。
   */
  specialistId?: string;
  clientId?: string;
  createdAt: string;
  sentAt?: string;
  sentRunId?: string;
  /**
   * 附件：排队任务转成待办时原样带过来，发送时随消息一起发出。
   * 没有这两个字段就说明这条待办是纯文本的（老数据、界面新建）——不是没读。
   */
  images?: string[];
  references?: string[];
}

/**
 * 一批生成任务的执行状态。`running` 只在本进程内有意义：重启后读侧把它
 * 归回 `pending`，否则界面上会永远挂着一个「正在跑」的幽灵批次。
 */
export type BatchStatus = "pending" | "running" | "done" | "failed" | "skipped";

export interface BatchItem {
  id: string;
  /** 1 起的序号，面板按它显示「第 3/8 批」；读回时按数组位置重排。 */
  index: number;
  title: string;
  /** 启动这一批时发进会话的完整指令。 */
  content: string;
  /** 这一批覆盖的页面，只用于展示与核对，不参与驱动。 */
  pages?: string[];
  status: BatchStatus;
  startedAt?: string;
  finishedAt?: string;
  /**
   * 这一批对应哪一次运行。结算按它匹配，所以用户在批次之间手动发消息
   * 不会被当成「这一批跑完了」。
   */
  runId?: string;
  /**
   * 这一批交给哪台远程 Pilot 执行（hostId 来自 remote_pilot action=list）。
   * 没有时在本地会话里执行；带上后批调度侧不把它当成占会话的本地批次，
   * 而是经远程派单发出。
   */
  hostId?: string;
  /** 远程主机上复用的会话，只与 hostId 一起出现；没有时复用最近一次派单的会话或由对端新建。 */
  sessionId?: string;
  /** 失败原因或收尾说明，例如「步数上限已用完，这一批没做完」。 */
  note?: string;
}

/** 新建计划时传的形状：序号、id、状态都由主进程补。 */
export interface BatchPlanInput {
  autoAdvance?: boolean;
  /**
   * 建好计划后，等建计划的那一轮正常结束就自动开第一批。工具在运行途中建计划
   * 时必须用它：那一刻会话正忙，立刻启动会被拒绝。
   */
  startOnSettle?: boolean;
  /**
   * 显式允许全量替换已有计划。默认 false：盘上已有已完成或在跑的批次时，
   * 重写会连进度一起作废，所以必须由调用方明确说「我知道在重排」。
   */
  replace?: boolean;
  /**
   * 只把 items 追加到已有计划末尾，不碰已有批次与进度。与 replace 互斥。
   * 计划一次写不完（输出上限截断）时分几次交，靠它保住前几次的结果。
   */
  append?: boolean;
  items: {
    title?: string;
    content: string;
    pages?: string[];
    /** 交给那台远程 Pilot 执行；不传则本地执行。 */
    hostId?: string;
    /** 与 hostId 一起传：复用远程主机上的这条会话。 */
    sessionId?: string;
  }[];
}

/**
 * 会话上的一条分批计划：按顺序跑 items，一批一次独立运行。
 *
 * 它取代了「跑完一批后让用户点继续」：一批正常结束，主进程直接把下一批发进
 * 同一个会话（新的 run），所以十几批不需要十几轮人工接续。批次之间靠文件
 * （契约 json、变更记录）传递事实，不靠对话上下文。
 */
export interface BatchPlan {
  id: string;
  createdAt: string;
  /** 一批正常结束后自动发下一批；关掉后每批都要人点「开始下一批」。 */
  autoAdvance: boolean;
  /**
   * 待起飞标记：这一轮正常结束时由主进程开第一批，随后清掉。落盘是为了
   * 重启后仍知道「计划建好但还没开跑」，界面上也能手点开始。
   */
  startOnSettle?: boolean;
  items: BatchItem[];
}

/** 「全部待办」按会话分组：一个会话一组，空会话不返回。 */
export interface TodoGroup {
  sessionId: string;
  sessionTitle: string;
  workspacePath: string;
  sessionUpdatedAt: string;
  todos: TodoItem[];
}

export interface SessionArtifact {
  path: string;
  name: string;
  action: "write" | "edit";
  tool: string;
}

/** One external link a session mentions, extracted from its transcript. */
export interface SessionLink {
  url: string;
  /** Host without the `www.` prefix; empty when the URL does not parse. */
  host: string;
  /** Whether the user or the agent wrote the message that carries it. */
  role: "user" | "assistant";
  /** Message carrying the link, so the panel can jump back to it. */
  messageId: string;
  createdAt: string;
  /** First real line of that message with URLs removed. */
  context: string;
  /** How many times the session mentions this URL. */
  count: number;
}

/**
 * Document families the «全局文档» page keeps: the file kinds you finish in an
 * office application. Code, scripts and data files are deliberately absent.
 */
export type OfficeDocumentKind =
  "word" | "excel" | "powerpoint" | "pdf" | "markdown";

/** One office document a session produced, as the global library sees it. */
export interface SessionDocument {
  /** Workspace-relative path exactly as the tool recorded it. */
  path: string;
  name: string;
  kind: OfficeDocumentKind;
  action: SessionArtifact["action"];
  tool: string;
}

/** 「全部链接」按会话分组：一个会话一组，没有链接的会话不返回。 */
export interface SessionLinkGroup {
  sessionId: string;
  sessionTitle: string;
  workspacePath: string;
  sessionUpdatedAt: string;
  links: SessionLink[];
}

/** 「全部文档」按会话分组，形状与 {@link TodoGroup} 一致。 */
export interface SessionDocumentGroup {
  sessionId: string;
  sessionTitle: string;
  workspacePath: string;
  sessionUpdatedAt: string;
  documents: SessionDocument[];
}

/** Where a tool in the session catalog comes from. */
export type ToolCatalogSource =
  "builtin" | "control" | "mcp" | "dynamic" | "plugin";

/** One tool a run in this workspace could be offered, from any source. */
export interface ToolCatalogEntry {
  name: string;
  /** English description written for the model; the fallback when no Chinese text exists. */
  description: string;
  /** 一句中文说明，面板在中文界面优先显示它；缺省时回落 description。 */
  descriptionZh?: string;
  risk: ToolRisk;
  source: ToolCatalogSource;
  /** MCP server the entry belongs to (`source: 'mcp'`). */
  server?: string;
  /** Dynamic and MCP entries: whether it would be offered right now. */
  enabled?: boolean;
  /** Plugin entries: the plugin id the tool belongs to. */
  plugin?: string;
  /** Plugin entries: the plugin's display name, so the panel can say whose tool it is. */
  pluginName?: string;
  /** Dynamic tools: whether the approved bytes still match. */
  approved?: boolean;
  /** Dynamic tools: approval version. */
  version?: number;
  /** Dynamic tools: hosts the tool may reach. */
  targets?: string[];
  /** Dynamic tools: declared input schema, shown in the preview pane. */
  inputSchema?: Record<string, unknown>;
  /** 当前会话里这个工具被真正调用的次数（0 表示还没用过）。 */
  calls?: number;
}

/**
 * 工作区技能的一条摘要（`.pilot/skills/<名称>/SKILL.md`）。
 *
 * 技能本体是模型侧的工具（`use_skill` 读全文），这里只是把同一份文件
 * 变成用户看得见、点得动的列表，所以字段与 SKILL.md 的 frontmatter 对齐。
 */
export interface SkillListItem {
  name: string;
  description: string;
  /** frontmatter 里的 when_to_use：什么情况下该用这条技能。 */
  whenToUse?: string;
  /** 来自当前工作区（`.pilot/skills`）还是全局技能目录（userData/skills）。 */
  scope?: "workspace" | "global";
  /** 工作区相对路径，例如 `.pilot/skills/release/SKILL.md`；全局技能是绝对路径。 */
  path: string;
  /** 正文长度（模型侧注入上限 24 000 字符），面板用它区分长短技能。 */
  bodyChars: number;
  /** 技能目录里除 SKILL.md 之外的附属文件名。 */
  resources: string[];
}

/** 一条技能的完整内容，点「看全文」时才取。 */
export interface SkillDetail extends SkillListItem {
  body: string;
}

/**
 * 技能库里的一条可安装技能。
 *
 * 技能库 = 随包分发的官方技能包（builtin-skills）＋ 远程索引（默认
 * pilot.medpilot.cc）。两边都用同一份 index.json 描述，安装前一律校验
 * SHA-256，所以「已安装」与「可更新」都以记账文件里的 sha256 为准，而不是
 * 看目录名是否存在。
 */
export interface SkillMarketItem {
  name: string;
  title: string;
  description: string;
  whenToUse?: string;
  version: string;
  tags: string[];
  /** 来源 id：`builtin` 或远程源 id（目前是 `remote`）。 */
  sourceId: string;
  sourceLabel: string;
  /** 索引登记的正文 SHA-256，面板只展示前 12 位。 */
  sha256: string;
  /** `.pilot/skills/<name>/SKILL.md` 已存在。 */
  installed: boolean;
  /** 记账里记的已装版本；用户自己写的同名技能没有这一项。 */
  installedVersion?: string;
  /** 已装版本低于索引版本。 */
  updatable: boolean;
  /** 索引条目本身有问题时的说明（例如正文 sha256 与索引不符）。 */
  error?: string;
}

/** 一个技能来源的可用性，失败原因直接给用户看，不静默吞掉。 */
export interface SkillMarketSource {
  id: string;
  label: string;
  url: string;
  /** 内置包恒为 true；远程源必须 https 且 host 在可信名单里。 */
  trusted: boolean;
  skillCount: number;
  error?: string;
}

export interface SkillMarketView {
  sources: SkillMarketSource[];
  skills: SkillMarketItem[];
}

/** 一次安装/更新的结果；`path` 是 SKILL.md 的绝对路径（装在用户级技能目录里）。 */
export interface SkillInstallResult {
  name: string;
  version: string;
  path: string;
  updated: boolean;
}

/**
 * 一次导入里成功写盘的一条技能。
 *
 * `name` 是规范化后的目录名（也是 Pilot 侧读到的名字），`declaredName` 是
 * 原文件里写的名字——两者不同说明导入时做了兼容改写，界面要告诉用户。
 */
export interface SkillImportItem {
  name: string;
  declaredName?: string;
  /** 写入后 SKILL.md 的绝对路径。 */
  path: string;
  scope: "workspace" | "global";
  /** true = 覆盖了同名旧技能。 */
  replaced: boolean;
  /** 兼容处理做过什么：补 name、改目录名、忽略字段、正文超长…… */
  notes: string[];
}

/** 没能导入的一份来源；`source` 是文件/目录/压缩包内的路径。 */
export interface SkillImportSkip {
  source: string;
  reason: string;
}

/**
 * 导入结果。
 *
 * `conflicts` 里的名字是「已存在、这次没覆盖」的技能：界面问一句后带
 * `overwrite: true` 和 `sources` 原样重试即可，不需要用户再选一次文件。
 */
export interface SkillImportResult {
  imported: SkillImportItem[];
  skipped: SkillImportSkip[];
  conflicts: string[];
  /** 这次实际读的源路径，覆盖重试时原样传回。 */
  sources: string[];
  scope: "workspace" | "global";
}

/** 导出结果；`path` 是写出的 zip 绝对路径。 */
export interface SkillExportResult {
  path: string;
  count: number;
  bytes: number;
  /** 真正进了压缩包的技能名。 */
  skills: string[];
  /** 被跳过的文件（超过 5 MB 或读不了）。 */
  skipped: string[];
}

/** 技能面板里「新建 / 编辑」保存时传的入参。 */
export interface SkillSaveInput {
  name: string;
  description: string;
  whenToUse?: string;
  body: string;
  scope?: "workspace" | "global";
  /** create：同名已存在就报错；edit：覆盖当前这一条。 */
  mode?: "create" | "edit";
}

/** A message-content match returned by workspace-wide full-text search. */
export interface MessageSearchHit {
  sessionId: string;
  sessionTitle: string;
  workspacePath: string;
  messageId: string;
  role: "user" | "assistant";
  snippet: string;
  createdAt: string;
}

/**
 * One user instruction paired with the assistant replies that followed it.
 * Used by the phone knowledge-base page, which shows the conversation as
 * instruction → reply instead of a flat message list.
 */
export interface KnowledgePair {
  key: string;
  /** 1-based position in the whole session. */
  index: number;
  instructionId: string;
  instruction: string;
  instructionAt: string;
  instructionTruncated?: boolean;
  replyId: string;
  replyAt: string;
  reply: string;
  /** How many assistant messages contributed text to this reply. */
  replyCount: number;
  replyTruncated?: boolean;
}

/** Knowledge pairs returned for one session, newest pairs kept when clipped. */
export interface KnowledgePairsResult {
  pairs: KnowledgePair[];
  /** Total pairs matching the query before the limit is applied. */
  total: number;
}

/** Optional narrowing for the session knowledge-base search. */
export interface MessageSearchFilter {
  workspacePath?: string;
  sessionId?: string;
  role?: "user" | "assistant";
  /** ISO timestamp; matches only messages created at or after it. */
  since?: string;
}

/** A project instruction file loaded from the workspace root. */
export interface ProjectInstructionFile {
  name: string;
  bytes: number;
  truncated: boolean;
}

/** Which side of a unified diff a review comment was left on. */
export type ChangeCommentSide = "add" | "del" | "ctx";

/**
 * One line-level review comment on a session's change diff.
 *
 * The anchor is deliberately not a line number: the diff is recomputed every
 * time the panel opens, so a reverted file (or a later edit of the same file)
 * shifts every line below it. What stays stable is the path plus the text of
 * the line the comment was written on, and — when the same text occurs more
 * than once in one diff — which occurrence was meant.
 */
export interface ChangeComment {
  id: string;
  /** Workspace-relative path with forward slashes, same as `SessionChange.path`. */
  path: string;
  /** The commented line without its diff prefix. */
  line: string;
  side: ChangeCommentSide;
  /** Zero-based index of this (side, line) pair inside the diff. */
  occurrence: number;
  /** Max 2 000 chars; the store drops anything longer. */
  text: string;
  createdAt: string;
}

/** One file changed by the agent in a session, compared to its baseline. */
export interface SessionChange {
  path: string;
  name: string;
  action: "write" | "edit";
  status: "modified" | "added" | "deleted" | "unreadable";
  diff: string;
  added: number;
  removed: number;
  /** Whether the session has a checkpoint that can restore this file. */
  canRevert: boolean;
  /**
   * The file was touched by a shell command, so the write ledger has no content
   * for it: the change cannot be undone line by line, only whole-file.
   */
  outsideLedger?: boolean;
  note?: string;
}

export interface RevertChangeResult {
  path: string;
  restored: boolean;
  removed: boolean;
  /**
   * How the file was put back. `reverse-apply` rewinds only this session's own
   * edits and leaves everyone else's lines alone; `whole-file` is the old
   * baseline copy and can overwrite work done by another session; `none` means
   * nothing on disk was touched.
   */
  strategy?: "reverse-apply" | "whole-file" | "none";
  /** Present when the revert needs a model to merge instead of guessing. */
  merge?: RevertMergeRequest;
  /** Extra warning for the user, e.g. a whole-file overwrite because of a ledger gap. */
  note?: string;
}

/**
 * A revert that could not be done deterministically. The three texts are all the
 * model needs to produce a merge: what the file looked like before the session,
 * what the session meant it to become, and what is on disk right now.
 */
export interface RevertMergeRequest {
  path: string;
  /** Content at the session baseline; `null` when the file did not exist yet. */
  baseline: string | null;
  /** Content the revert was trying to reach (baseline with the session's edits removed). */
  expected: string | null;
  /** Content currently on disk (`null` when the file is gone). */
  current: string | null;
  /** Why the deterministic path gave up. */
  reason:
    | "match"
    | "whole-file-write"
    | "created-file-edited-later"
    | "ledger-gap"
    | "no-ledger"
    | "file-missing"
    | "binary"
    | "too-large";
  /** True when a shell command (not write_file/apply_patch) touched the file. */
  outsideLedger: boolean;
  truncated: boolean;
}

export interface PlanItem {
  id: string;
  text: string;
  status: "pending" | "in_progress" | "done";
}

export interface Plan {
  goal: string;
  items: PlanItem[];
  updatedAt: string;
}

/**
 * once = 单次；cron = 五段式 cron 表达式（新的统一形态）；interval/daily 是
 * cron 之前的老形态，旧任务继续按原语义跑，不强制迁移。
 * watch = 不按时间，而是工作区里某个路径发生变化时触发一次。
 */
export type ScheduleKind = "once" | "interval" | "daily" | "cron" | "watch";

/**
 * 一次定时触发的记录，用来在面板里给出「最近几次」的时间线。
 * 只记结论，不记内容：内容已经是任务本身，重复存只会胀大状态文件。
 */
export interface ScheduledRunEntry {
  /** 触发（或被跳过的时刻），ISO。 */
  at: string;
  status: "queued" | "failed" | "skipped";
  /** 失败或跳过的原因；排队成功时没有这一项。 */
  detail?: string;
}

/** A task that queues a normal agent run on a schedule. */
export interface ScheduledTask {
  id: string;
  sessionId: string;
  /**
   * 派给某个专员时记下它的 id：任务到点是在这个专员的常驻会话里执行，
   * 而不是创建者会话。空值表示「本会话自己干」。
   */
  specialistId?: string;
  content: string;
  kind: ScheduleKind;
  /** 五段式 cron 表达式（本地时间）for kind=cron，规范化后的形态。 */
  cron?: string;
  /** Recurrence in minutes for kind=interval. */
  intervalMinutes?: number;
  /** Local "HH:mm" for kind=daily. */
  timeOfDay?: string;
  /** Local "YYYY-MM-DD" first day for kind=daily; the task never fires before it. */
  startDate?: string;
  /** ISO timestamp for the next fire. kind=watch 时是上一次触发时刻，只用于展示。 */
  nextRunAt: string;
  /** kind=watch：监听工作区内的相对路径（文件或目录）。 */
  watchPath?: string;
  /** kind=watch：变化去抖毫秒数；连击只触发一次。 */
  watchDebounceMs?: number;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string;
  lastStatus?: "queued" | "failed" | "skipped";
  lastError?: string;
  /** 最近几次触发，新的在前；只留有限条数，供面板展开看时间线。 */
  runs?: ScheduledRunEntry[];
}

export interface ScheduledTaskGroup {
  sessionId: string;
  sessionTitle: string;
  workspacePath: string;
  sessionUpdatedAt: string;
  tasks: ScheduledTask[];
}

export interface ScheduledTaskInput {
  content: string;
  kind: ScheduleKind;
  /**
   * 目标专员（id 或名字）。给定时任务会落在该专员的常驻会话里执行；
   * 省略则由调用方按内容自动匹配，匹配不到就留在当前会话。
   */
  specialistId?: string;
  /** 关掉自动匹配：显式要求「就当前会话干」，不要替用户改派。 */
  autoAssignSpecialist?: boolean;
  /** For kind=cron: 五段式 cron 表达式，如 "0 9 * * 1-5"。 */
  cron?: string;
  /** For kind=once: minutes from now before the single run. */
  delayMinutes?: number;
  /**
   * For kind=once: absolute local run time, "YYYY-MM-DDTHH:mm" (datetime-local) or an
   * ISO string. Wins over delayMinutes, and is what “move this task to tomorrow 9:00” uses.
   */
  runAt?: string;
  /** For kind=interval. */
  intervalMinutes?: number;
  /** For kind=daily, local time as "HH:mm". */
  timeOfDay?: string;
  /** For kind=daily: local "YYYY-MM-DD" of the first day; omit to start today. */
  startDate?: string;
  /** For kind=watch: 工作区内的相对路径，变化时触发。 */
  watchPath?: string;
  /** For kind=watch: 去抖毫秒数（默认 2000）。 */
  watchDebounceMs?: number;
}

/**
 * A user-maintained quick prompt shown on the empty-chat welcome screen.
 * `null` from the bridge means the user has not customized the built-in list.
 */
export interface QuickCommand {
  id: string;
  content: string;
}

export interface QuickCommandInput {
  /** Existing id, when editing; omitted for new entries. */
  id?: string;
  content: string;
}

/**
 * 用户收藏的一个文件。
 *
 * 存「工作区根 + 相对路径」而不是绝对路径：同一个 `src/index.ts` 在不同工作区
 * 是两个不同文件，只存相对路径会在切换工作区后指错文件；只存绝对路径则搬家
 * 后整库失效。收藏是跨会话、跨重启的用户数据，所以必须落盘（store）。
 */
export interface FavoriteFile {
  id: string;
  /** 收藏时该文件所属工作区的根目录（绝对路径）。 */
  workspace: string;
  /** 相对工作区根的路径，展示与预览都用它。 */
  path: string;
  /** 收藏那一刻的显示名，通常是 basename；避免列表每次都去算。 */
  name: string;
  /** ISO 时间；列表按它倒序，最近收藏的在最上面。 */
  addedAt: string;
}

export interface FavoriteFileInput {
  workspace: string;
  path: string;
  /** 省略时由主进程用 path 的 basename 补。 */
  name?: string;
}

export interface SessionPage {
  session: Session;
  hasMore: boolean;
  /** Set when the page was centered on an older message and newer messages exist. */
  hasNewer?: boolean;
  /**
   * Set by a dialogue-only page: the execution runs it left out, so the reader
   * can load one run's steps by expanding its box instead of paging everything.
   */
  processes?: SessionProcessSummary[];
}

/** How one paged read of a transcript should behave. */
export interface SessionPageOptions {
  /** Page on dialogue messages only; execution runs come back as summaries. */
  dialogue?: boolean;
}

/** One run's execution steps that a page did not load. */
export interface SessionProcessSummary {
  runId: string;
  /** Dialogue message the steps follow; absent when the run opens the page. */
  afterId?: string;
  /** Reasoning, note and tool-result entries the box can show. */
  stepCount: number;
  toolCount: number;
  failed: number;
}

/**
 * 一条长驻进程的实时摘要，供聊天区上方的进程条使用。
 *
 * 它与 `SessionProcessSummary`（一次执行留下的步骤摘要）不是同一件事：这里
 * 描述的是**仍然活着**的操作系统进程，会话结束后它们仍在，直到用户点关闭或
 * Pilot 退出。
 */
export interface RunningProcessSummary {
  /** 模型调用 stop_process / 界面点关闭时用的 id。 */
  processId: string;
  /** 启动时给的短名字，没有就由命令拼出来。 */
  label: string;
  command: string;
  args: string[];
  cwd: string;
  pid: number | null;
  /** 启动它的会话，界面据此只显示本会话的进程。 */
  sessionId: string;
  runId: string;
  /** ISO 时间：跨进程传输不用 number，服务器模式与手机端都能直接格式化。 */
  startedAt: string;
  ready: boolean;
  running: boolean;
  exitCode: number | null;
}

/**
 * 进程详情：一条长驻进程的状态与输出尾部。
 *
 * 与 `RunningProcessSummary` 分开是因为取它的成本不同：摘要随 `process.changed`
 * 高频广播，而输出每次要按行切一遍字符串，只在详情面板打开时按需拉。
 */
export interface RunningProcessOutput {
  processId: string;
  /** 输出尾部，已经按 \n 归一，最多 `lineCount` 行。 */
  output: string;
  /** 实际返回的行数。 */
  lineCount: number;
  /** 输出缓冲里现有的总行数；比 `lineCount` 大就说明只给了尾巴。 */
  totalLines: number;
  /** 只返回了尾部，或环缓冲已经丢过更早的内容。 */
  truncated: boolean;
  running: boolean;
  exitCode: number | null;
  ready: boolean;
  /** 就绪信号的具体说法（例如「等到超时仍未出现就绪信号」）。 */
  readyDetail: string | null;
  /** ISO 时间，同 `RunningProcessSummary.startedAt`。 */
  startedAt: string;
  /** 这次读取的时间点，界面用它显示「刚刚更新」。 */
  capturedAt: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  workspacePath: string;
  /**
   * 任务目录会话所属的主工作区。有值时 `workspacePath` 是那次任务自己的文件夹，
   * 侧栏分组、按工作区筛选、在哪个工作区新建都要用这个值。
   */
  parentWorkspacePath?: string;
  createdAt: string;
  updatedAt: string;
  running: boolean;
  paused: boolean;
  pausedAt?: string;
  pauseInstruction?: string;
  canContinue: boolean;
  /**
   * Status and error of the newest finished run, present only while
   * `canContinue` is true. The recovery bar names the cause — wrong key, step
   * budget, network drop — instead of showing one generic sentence for all.
   */
  lastRunStatus?: RunStatus;
  lastRunError?: string;
  /**
   * Steps the last run had taken when it stopped. The recovery bar says where
   * the run stopped, so resuming a long run does not require rereading the
   * workspace to work out how far it got.
   */
  lastRunSteps?: number;
  /**
   * 这个会话最近一轮跑完、但用户还没打开看过（应用内提醒，不是系统通知）。
   * 桌面端侧栏据此显示「已完成待查看」/「失败待查看」，与手机端同一套语义：
   * 用户点开该会话就清除。ISO 时间，只用于判断「有没有」和排序。
   */
  unreadAt?: string;
  /** 未读的那一轮是失败结束的（否则是正常完成）。 */
  unreadFailed?: boolean;
  messageCount: number;
  /**
   * Real user instructions in the session (internal continuation prompts are
   * excluded). Absent for summaries written by older clients, so the phone
   * omits the count instead of showing a wrong zero.
   */
  instructionCount?: number;
  queueCount: number;
  todoCount: number;
  /**
   * 收藏的会话。只影响侧栏星标与「任务资源 → 会话收藏」，不改会话内容。
   * 旧数据没有这个字段，缺省即未收藏。
   */
  favorite?: boolean;
  runInstruction?: string;
  runStartedAt?: string;
  approvalMode: ApprovalMode;
  /**
   * 这个任务单独指定的会话模型（模型资源 id）。空串表示跟随全局会话模型。
   * 只在任务会话里选择，不在统一设置里配。
   */
  sessionModelId: string;
  /** Latest agent plan, so the phone can render it without a full snapshot. */
  plan: Plan | null;
  /** Coding (default) or the read-only multi-root review analyst. */
  kind: SessionKind;
  /** Immutable review configuration; null for coding sessions. */
  review: ReviewScope | null;
  /** Last structured report recorded by the review session. */
  reviewReport: ReviewReport | null;
}

/** 专员的一条目标：文字 + 一条能跑的判据命令（空串 = 人工判据）。 */
export interface SpecialistGoal {
  text: string;
  /** 退出码约定：0 达标 / 1 未达标 / 其他无法判定 / 空串由人判断。 */
  check: string;
}

/** 证据类型决定它交给下游哪一类专员，是四类专员闭环的交接介质。 */
export type SpecialistEvidenceKind = "issue" | "change" | "release" | "publish" | "signal";

export interface SpecialistEvidence {
  kind: SpecialistEvidenceKind;
  status: "open" | "taken" | "done";
  conclusion: string;
  ref?: string;
  at: string;
}

/**
 * 专员的归属形态。`product` = 服务一个具体产品；`scenario` = 负责一类跨产品的
 * 重复工作；`general` = 无归属的全能员工，不绑定任何仓库——用户手上有什么资源
 * （工作区、任务、远程机器、定时、技能）就调度什么。
 *
 * 缺省是 `general`：新建专员不该先逼它认领一个产品，否则它天生只能当一个产品的
 * 专员；要收窄成专岗时再显式写 product / scenario。
 */
export type SpecialistKind = "product" | "scenario" | "general";

export type SpecialistStage = "learn" | "build" | "release" | "grow" | "idle";

/**
 * 开放给一个专员的资源清单。面板里这一组就是「资源开关」：新建时默认全开，
 * 用户可以逐项关掉。关掉的那一路不只是一句提示词——`agent/tools/resource-gate.ts`
 * 会在工具执行前拒绝并说明缺的是哪一项，提示词也只列出开启的资源。
 *
 * 它不替代权限层：真正的权限仍由会话（工具集、技能、MCP 连接）与审批门禁决定，
 * 这里多开一项不会凭空给出权限，只是不再主动限制。
 */
export type SpecialistCapability =
  | "tools"
  | "skills"
  | "mcp"
  | "schedule"
  | "spawn"
  | "self-improve"
  /** 可开到任意工作区去执行：pilot_app 的 list-workspaces / open-workspace。 */
  | "workspace"
  /** 可把任务派给受控的远程 Pilot（remote_pilot）。 */
  | "remote"
  /** 可把一大摊活拆成多批并行推进（plan_batches）。 */
  | "batch"
  /** 可把任务交给其他专员：specialist 的 route、schedule_task 的 dispatch。 */
  | "delegate"
  /** 可写跨会话的长期记忆：remember / remember_preference。 */
  | "memory";

/**
 * 工作区范围。写入仍受当次 run 打开的工作区约束（路径 jail 在 harness 里，
 * 不在这条记录里），这里只说「哪些工作区算在职责范围内」。
 *
 * `all` = 应用已知的每个工作区都能看，**并且以后新增的工作区自动也在范围内**。
 * 这一档不往记录里存清单：一旦把当前工作区列表快照进记录，用户下次新开的工作区
 * 就会被静默排除，跟他勾的「全部」不符。
 * `selected` = 只看 `workspacePaths` 里勾选的那几个；之后新增的工作区需要用户回来
 * 单独勾选，这是用户明确选的边界，不能自动放宽。
 * `roots` = 旧存档语义（只看主仓库 / 成员仓库）。新记录不再写这个值，读侧仍认。
 */
export type SpecialistScope = "all" | "roots" | "selected";

/**
 * 远程 Pilot 的范围，与工作区同构，但没有 `roots` 这一档：远程机器没有主仓库。
 * `all` = 现在已配对的和以后新配对的都能派；`selected` 只允许 `remoteHostIds` 里那几台。
 */
export type SpecialistRemoteScope = "all" | "selected";

/**
 * 干活方式。`partner` = 用户已把这个岗位交给它，不逐事回问「要不要我做」，
 * 自己选下一步、直接做、事后给证据；只有不可逆的外部动作（发布、推送生产、
 * 删数据）先告一行。`assisted` = 每一步先问。
 *
 * 它只描述「行为上要不要问」，不改审批层：工具调用会不会弹审批卡，仍由会话的
 * `Session.approvalMode`（types.ts:1487）与 permissionRules 决定。
 */
export type SpecialistAutonomy = "partner" | "assisted";

/**
 * 一条专员的职责记录。它不新增 agent 类型：`sessionId` 指向的那条常驻会话
 * 就是执行者，记录只回答「负责什么、怎么判断完成」。
 */
export interface Specialist {
  id: string;
  kind: SpecialistKind;
  name: string;
  /**
   * 默认可写根。空串 = 无归属的全能员工：工作台落在当前活动工作区，要改别的
   * 仓库时用 open-workspace 在那边开会话（一次 run 仍只写一个仓库）。
   */
  primaryRoot: string;
  memberRoots: string[];
  goals: SpecialistGoal[];
  stage: SpecialistStage;
  evidence: SpecialistEvidence[];
  /** 常驻会话；空串表示还没绑定。 */
  sessionId: string;
  /** 负责范围；见 SpecialistScope。范围之外的工作区，工具层会直接拒绝。 */
  scope: SpecialistScope;
  /**
   * `scope === 'selected'` 时勾选的工作区（绝对路径）；其余两档一律为空。
   * selected 但数组为空 = 一个工作区都不给，不偷偷按 all 处理。
   */
  workspacePaths?: string[];
  /** 远程 Pilot 范围；见 SpecialistRemoteScope。缺省 all，含以后新配对的机器。 */
  remoteScope: SpecialistRemoteScope;
  /** `remoteScope === 'selected'` 时勾选的远程主机 id；其余情况一律为空。 */
  remoteHostIds?: string[];
  /** 派生来源；空串 = 顶层专员。父子各有独立会话，互不顶替。 */
  parentId: string;
  /** 能自己调用的能力门类；缺省全给，收窄时删项即可。 */
  capabilities: SpecialistCapability[];
  /**
   * 这个专员管的业务词（如「支付」「发票」「部署」「公众号」）。派任务时
   * 按它做匹配：用户说的事命中谁的关键词，就派给谁。缺省为空 → 只按名字匹配。
   */
  keywords?: string[];
  /** 受托伙伴还是逐步确认；见 SpecialistAutonomy。 */
  autonomy: SpecialistAutonomy;
  /**
   * 同时允许跑几条派单。省略 = `SPECIALIST_PARALLEL_LIMIT`（2）。
   *
   * 这是专员手里唯一的「预算」：槽位用完就不再往执行会话里塞活，而是记一条
   * `pending` 派单排队，等某条跑完再自动补位。写死在这里而不是做成全局设置，
   * 因为不同专员承担的负载本来就不同（发版专员和文档专员不该抢同一个额度）。
   */
  maxParallel?: number;
  updatedAt: string;
}

/**
 * 一个专员的工作台：记录 + 常驻会话 + 这条会话所在的目录。
 *
 * `workspacePath` 是渲染层切界面用的：会话可能就在可写根上，也可能因为历史
 * 存档落在别处，所以不让界面自己用 `primaryRoot` 猜。
 */
export interface SpecialistDesk {
  specialist: Specialist;
  sessionId: string;
  workspacePath: string;
}

/**
 * 专员面板的一份快照：全部职责记录 + 各自工作台落在哪。
 *
 * 面板每次新建/保存/删除/绑定后都拿回整份快照，而不是在渲染层拼增量：
 * 一条记录的改动会牵动另一条（绑定同一条会话时会先给原专员解绑），增量容易
 * 拼错。`desks` 只包含「记录里写了 sessionId 且这条会话还在」的那些。
 */
export interface SpecialistsSnapshot {
  specialists: Specialist[];
  /** 没有条目 = 还没有工作台（新建时自动建好，只有旧存档会缺），面板上显示「准备工作台」。 */
  desks: { specialistId: string; sessionId: string; workspacePath: string }[];
}

/** 新建/更新专员记录的入参：只传要改的字段，其余保持原值。 */
export interface SpecialistInput {
  id?: string;
  kind?: SpecialistKind;
  name?: string;
  primaryRoot?: string;
  memberRoots?: string[];
  goals?: SpecialistGoal[];
  stage?: SpecialistStage;
  evidence?: SpecialistEvidence[];
  sessionId?: string;
  scope?: SpecialistScope;
  /** 传给空数组即清空；范围不是 selected 时读侧会把它清掉，不留在记录里。 */
  workspacePaths?: string[];
  remoteScope?: SpecialistRemoteScope;
  /** 同上：远程范围不是 selected 时读侧清空。 */
  remoteHostIds?: string[];
  parentId?: string;
  capabilities?: SpecialistCapability[];
  /** 这个专员管的业务词，派任务时按它匹配。传空数组即清空。 */
  keywords?: string[];
  autonomy?: SpecialistAutonomy;
}

/**
 * 专员派出去的一条任务：只记「谁派的、派了什么、落在哪条会话」这几个静态事实。
 *
 * 运行状态一律由界面现场查会话列表算出来——状态每次 run 都在变，写进状态文件
 * 只会让磁盘跟着抖，而且重启后那份「运行中」立刻就是错的。所以这里没有 status
 * 字段：要判断跑没跑完，用 sessionId 去问会话本身。
 */
export interface SpecialistDispatch {
  id: string;
  /** 派单的专员。专员记录被删后这条历史仍保留，看板上标「专员已删除」。 */
  specialistId: string;
  /** 落点会话：打开会话与查询运行状态都靠它。 */
  sessionId: string;
  /** 落点所在工作区；远程派单为空串（那边的工作区不在本机）。 */
  workspacePath: string;
  /** 远程主机 id；本机派单为空串。 */
  hostId: string;
  /** 落点的人类可读名字：工位 / 工作区名 / 远程主机名。 */
  targetName: string;
  /** 派出去的任务正文；保存时截断，看板只显示前几行。 */
  content: string;
  /** workbench = 在工位上手动派；agent = 专员在对话或工具里自动派。 */
  source: SpecialistDispatchSource;
  /**
   * true = 还没投进任何会话：专员没有余量，这条任务在排队等槽位。
   *
   * 与「状态」不同，这是一个**静态事实**（发没发出去），所以必须存盘：重启后
   * 还排着的任务要能被重新捡起来。运行状态仍然现算，不写进这里。
   */
  pending?: boolean;
  /**
   * 结果已经作为一条消息送回专员的时刻（ISO）。
   *
   * 同样是静态事实：派单监控靠它判断「这一份结果汇报过了没有」，所以必须存盘——
   * 只放内存的话重启后会把同一条结果再报一次。
   */
  reportedAt?: string;
  /**
   * 远程派单的结算结论。远程会话跑在别人机上，本机的会话状态查不到它，
   * 所以由远程派单轮询器判定后写在这里（静态事实，必须存盘）。
   * 没有这个字段 = 还没结算，看板显示「远程执行」。
   */
  remoteOutcome?: RemoteDispatchOutcome;
  /** 远程派单结算的时刻（ISO）。 */
  remoteSettledAt?: string;
  createdAt: string;
}

/** 远程派单的五种终态：跑完 / 失败 / 被停止 / 会话丢失 / 超时无结论。 */
export type RemoteDispatchOutcome = 'completed' | 'failed' | 'stopped' | 'lost' | 'timeout'

export type SpecialistDispatchSource = 'workbench' | 'agent'

/**
 * 派单落到的那条会话此刻怎么样。
 *
 * 这是主进程在**读取时现算**的，不存盘：跑没跑完每一刻都在变，存下来就一定
 * 和真实情况对不上。`remote` 表示落在另一台 Pilot 上，本机只知道它派出去了。
 */
export type SpecialistDispatchState =
  | 'running'
  | 'paused'
  | 'done'
  | 'failed'
  | 'idle'
  | 'missing'
  | 'remote'
  /** 远程派单已结算：被停止 / 会话丢失 / 超时无结论。 */
  | 'stopped'
  | 'lost'
  | 'timeout'
  /** 还没投出去：专员没有余量，指令在队里等槽位，所以它还没有落点会话。 */
  | 'queued'

/** 看板上一行：派单记录 + 落点会话的当下状态与标题。 */
export interface SpecialistDispatchView extends SpecialistDispatch {
  state: SpecialistDispatchState
  /** 落点会话的标题；会话已不存在（或落在远程）时为空串。 */
  sessionTitle: string
};

/** 新建一条派单记录的入参：id 与时间由 store 补。 */
export interface SpecialistDispatchInput {
  specialistId: string;
  /** 排队中的派单还没有落点会话，传空串。 */
  sessionId: string;
  workspacePath?: string;
  hostId?: string;
  targetName: string;
  content: string;
  source: SpecialistDispatchSource;
  /** true = 只登记排队，还没有投进会话。 */
  pending?: boolean;
}

/**
 * 一个专员此刻的资源余量。
 *
 * 专员的活是「调度」而不是「执行」，所以它必须先知道自己还剩多少槽位：满额时
 * 再来的指令要明确告知用户余量并把指令排队，而不是硬塞进某条正在跑的会话。
 * 四个数字都由调用方现算，不存盘——每轮 run 结束都会变。
 */
export interface SpecialistCapacity {
  /** 并发上限（专员记录的 maxParallel，缺省 2）。 */
  limit: number;
  /** 正在跑的派单数（落点会话此刻在运行）。 */
  running: number;
  /** 本专员排队中的派单数。 */
  queued: number;
  /** 还能立刻派出去的条数 = max(0, limit - running - queued)。 */
  free: number;
  /** 本机此刻跑着的会话总数；只用于向用户解释「机器也在忙」，不参与拒绝。 */
  machineActiveRuns?: number;
}

export interface Session extends SessionSummary {
  messages: StoredMessage[];
  queue: QueuedTask[];
  todos: TodoItem[];
  /** 分批计划；没有计划时为 null。面板靠它显示「第几批/共几批」。 */
  batches?: BatchPlan | null;
  /** 这条会话是哪个专员的工作台；没有绑定时不写这个键。 */
  specialistId?: string;
  /**
   * 这条会话是不是专员工作台（由 `ensureSpecialistDesk` 建出）。用户自己把一条
   * 项目会话认领给专员时不带这个记号：那种会话是用户的工作区，不该被自动搬走。
   */
  desk?: boolean;
  plan: Plan | null;
  /**
   * Line-level review comments left on this session's change diff. Stored in
   * the session shard (a body key), never in the sidebar index.
   */
  changeComments?: ChangeComment[];
  /**
   * Last model-written compaction summary of this session. It is the only
   * compact form of the turns a run folded away, so the next run re-injects it
   * instead of paying for another summarizer call over the same transcript.
   * Stored in the session shard, never sent to the renderer.
   */
  summary?: string;
  /**
   * Project-memory entries this session was given in its system prompt, newest
   * first. Only ids are stored: the entries themselves stay workspace-wide, so
   * 「会话记忆」 can show what this task actually remembered without copying
   * (and later diverging from) the workspace store.
   */
  memoryIds?: string[];
}

export interface WorkspaceSummary {
  path: string;
  name: string;
  addedAt: string;
  lastOpenedAt: string;
  sessionCount: number;
  hasMemory: boolean;
  /**
   * 「每个任务一个文件夹」产生的任务目录所归属的主工作区。有值时这一条不是用户
   * 自己添加的工作区：侧栏按父工作区分组、不单独出现在工作区列表里，也不占工作区上限。
   */
  parentPath?: string;
}

export interface SelfSourceResult {
  /** Workspace root that should be opened. */
  path: string;
  /** True when the embedded source was copied into userData by this call. */
  copied: boolean;
  /** True when the path is a userData copy instead of the live repository. */
  packaged: boolean;
}

/**
 * What kind of fact a project-memory entry carries. The prompt budget is split
 * between categories so one noisy kind cannot crowd out the others.
 */
export type { MemoryCategory };

export interface MemoryEntry {
  id: string;
  content: string;
  source: "user" | "agent" | "reflection";
  /** Missing on entries written before categories existed; inferred on read. */
  category?: MemoryCategory;
  /** Session that wrote the entry; absent for user-written ones. */
  sessionId?: string;
  createdAt: string;
  /** Times the same insight was re-derived, i.e. how strongly it proved useful. */
  reinforced?: number;
  /** Times the entry was placed into a system prompt. */
  injected?: number;
  lastUsedAt?: string;
  runId?: string;
  /**
   * Which layer the entry came from: `global` follows the person across every
   * workspace, `project` belongs to one workspace. This is derived on read
   * (see `mergeMemoryLayers`), never written to disk, so an entry copied
   * between layers cannot claim the wrong scope.
   */
  scope?: "global" | "project";
}

export interface RunFeedback {
  rating: "up" | "down";
  note?: string;
  at: string;
}

export type RunStatus =
  | "running"
  | "completed"
  | "paused"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "max_steps";

/** One model call inside a run: the unit cost attribution works on. */
export interface RunUsageSample {
  step: number;
  promptTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  cacheCreationTokens?: number;
  completionTokens: number;
  /** Prompt tokens the request carried (transcript plus tool schemas). */
  contextTokens: number;
  /**
   * Wall time of this step's model request, including retries and backoff.
   * Together with `contextTokens` this is what tells a slow provider apart from
   * a large prompt.
   */
  modelMs?: number;
  /** Request start to the first streamed delta (thinking or text). */
  firstTokenMs?: number;
  /** Span from the first to the last reasoning delta of this step. */
  reasoningMs?: number;
  /** Reasoning characters the provider streamed (reasoning tokens are rarely reported). */
  reasoningChars?: number;
  /** HTTP attempts this step's request spent; above 1 means a retry happened. */
  attempts?: number;
  /** Sum of this step's tool durations (parallel calls overlap in wall time). */
  toolMs?: number;
  /** Tool calls issued by this step, so a slow step can be told from a busy one. */
  toolCalls?: number;
  /** Of those calls, how many failed. */
  toolErrors?: number;
  /** Provider finish reason for this step (`stop`, `tool_calls`, `length`). */
  finishReason?: string;
}

export interface RunRecord {
  id: string;
  sessionId: string;
  prompt: string;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  steps: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Model that served this run; absent in records written before 0.1.30. */
  model?: string;
  /**
   * App version that wrote this run (e.g. `2.6.16-dev.202612162030`); absent in
   * records written before this field existed. The weekly digest and evolution
   * signals use it to tell current failures from leftovers of an older build.
   */
  appVersion?: string;
  /** Prompt tokens billed at the cache-hit rate (DeepSeek context cache). */
  cacheHitTokens?: number;
  /** Prompt tokens billed at the cache-miss rate; promptTokens is the sum. */
  cacheMissTokens?: number;
  /** Cache writes are part of promptTokens, but are not cache hits. */
  cacheCreationTokens?: number;
  /**
   * Usage of every model call, oldest first and capped, so cost can be
   * attributed per step. Absent in records written before this version.
   */
  usageSteps?: RunUsageSample[];
  toolCalls: number;
  toolErrors: number;
  /** Wall time inside model requests. */
  modelMs?: number;
  /** Sum of tool execution durations (parallel calls overlap in wall time). */
  toolMs?: number;
  /** Time spent waiting for human approval decisions. */
  approvalMs?: number;
  /** Time spent in pre-shell and pre-run workspace snapshots. */
  checkpointMs?: number;
  /**
   * How those snapshots were produced: a full walk, the watcher's dirty set, or
   * a byte-identical snapshot reused outright. Absent when no snapshot ran or in
   * records written before this field; it is what separates a slow run from a
   * workspace that simply is large.
   */
  checkpointScans?: { full: number; fast: number; reused: number };
  /** `code_intel` executions: precise symbol lookups instead of text search. */
  codeIntelCalls?: number;
  /**
   * Longest stretch of steps with no write or verification. Recorded so the
   * question "should a drifty run get less budget?" can be answered from real
   * runs instead of from intuition; recorded only, it changes no behaviour.
   */
  driftPeak?: number;
  /** Time spent writing context summaries. */
  summarizeMs?: number;
  /** Model requests issued in this run (one per step, plus output continuations). */
  modelCalls?: number;
  /** HTTP attempts summed over those requests; `attempts - calls` is the retry count. */
  retries?: number;
  /**
   * Total span the provider spent streaming reasoning, summed over model calls.
   * Distinct from `modelMs`: it is thinking only, and it excludes the wait for
   * the first byte and the time spent emitting the visible answer.
   */
  reasoningMs?: number;
  /** Reasoning characters streamed in this run (a provider-agnostic proxy for effort). */
  reasoningChars?: number;
  /** Mean time from request start to the first streamed delta, over model calls. */
  firstTokenMsAvg?: number;
  /** Worst time from request start to the first streamed delta in this run. */
  firstTokenMsMax?: number;
  /** Model-written compaction summaries attempted in this run. */
  summarizeCalls?: number;
  /** Compaction summaries that returned nothing usable. */
  summarizeFailures?: number;
  /** Mechanical transcript rewrites (dropped or compacted messages) in this run. */
  contextCompactions?: number;
  /** Messages dropped outright by those rewrites. */
  contextDroppedMessages?: number;
  /** Times the dynamic step budget was extended during this run. */
  stepExtensions?: number;
  /** In-run reflection prompts injected after tool failures. */
  reflections?: number;
  /**
   * Tool calls whose result was replaced by a "重复读取已省略" placeholder.
   *
   * Read beside `steps`: a 40-step run with 0 deduped reads is thorough, the
   * same run with 12 is looping over the same file, and the two need opposite
   * fixes. Absent in records written before this field existed.
   */
  dedupedReads?: number;
  /** Best-effort count of files changed by write tools in this run. */
  filesChanged?: number;
  /** True when a verification-like command succeeded after the last change. */
  checked?: boolean;
  /** Nested subagent delegations (explore/general/toolsmith) in this run. */
  delegations?: number;
  /** Steps spent inside delegated subagents, excluded from `steps`. */
  delegatedSteps?: number;
  /** Summary characters returned by subagents, i.e. what entered the parent context. */
  delegatedSummaryChars?: number;
  /** Why this run was resumed; absent for a new user task and in old records. */
  continuationReason?: ControlReason;
  /** Automatic continuation number for this session, when this was automatic. */
  continuationAttempt?: number;
  /**
   * Verification facts observed from tool outcomes, never the model's claim.
   * Counts are cumulative; only the latest outcome after the final edit matters
   * for delivery. Commands are intentionally omitted because they may carry secrets.
   */
  verification?: {
    attempted: number;
    passed: number;
    failed: number;
    filesChanged: boolean;
    checkedAfterLastEdit: boolean;
    lastOutcome?: 'passed' | 'failed';
    lastTool?: string;
    lastStep?: number;
  };
  profileVersion?: number;
  globalProfileVersion?: number;
  feedback?: RunFeedback;
  error?: string;
}

export interface ProfileStrategy {
  maxSteps?: number;
  temperature?: number;
}

/** Bounded observations for a draft, never a strategy or an activation decision. */
export interface EvidenceCandidate {
  field: 'continuationReason' | 'verification.outcome' | 'verification.afterLastEdit';
  count: number;
  values: Array<{ key: string; count: number }>;
}

export interface ProfileEvidence {
  runs: number;
  failures: number;
  avgSteps: number;
  avgTokens: number;
  positive: number;
  negative: number;
  /** Legacy heuristic: changed files and a verification command occurred in the run. */
  verified?: number;
  /** Facts for later comparison; these alone cannot adjust or activate a strategy. */
  candidates?: EvidenceCandidate[];
}

/** A reviewer's justification for dropping one rule. */
export interface ProfileRuleRemovalVerdict {
  /** Exact rule text the reviewer was asked about. */
  rule: string;
  justified: boolean;
  reason: string;
}

/** Verdict from one configured judge model. */
export interface ProfileJudgeVerdict {
  /** Judge provider id, or `default` when the run model reviewed itself. */
  id: string;
  label: string;
  model: string;
  /** True when this judge does not share the execution model's endpoint. */
  external: boolean;
  score: number;
  pass: boolean;
  notes: string;
  risks: string[];
  /** One entry per rule removed relative to the version in use. */
  removals?: ProfileRuleRemovalVerdict[];
}

/** Aggregated deletion rationale across the reviewer panel. */
export interface ProfileRuleRemoval {
  rule: string;
  /** True only when every reviewer covered the rule with a usable reason. */
  justified: boolean;
  reason: string;
  /** Reviewer labels that accepted the deletion. */
  judges: string[];
}

/**
 * The program's activation gate, separate from the rubric score. A profile may
 * pass review yet still be unready because a benchmark is missing, the measured
 * result is not better, or a deleted rule lacks a reviewer reason.
 */
export interface ProfileActivationGate {
  ready: boolean;
  reasons: string[];
}

export interface ProfileReview {
  score: number;
  pass: boolean;
  notes: string;
  risks: string[];
  at: string;
  model: string;
  /**
   * True when every judge ran on a model other than the execution model.
   * Absent in reviews written before multi-judge support; treat as false.
   */
  independent?: boolean;
  /** Per-model verdicts. Absent when no judge provider is configured. */
  judges?: ProfileJudgeVerdict[];
  /** Judge failures. Any entry blocks activation for that review. */
  judgeErrors?: string[];
  /** What the review panel cost. Absent in reviews written before it was counted. */
  judgeUsage?: JudgeUsage;
  /** Version the deletion list was compared against, when known. */
  baselineVersion?: number;
  /** Deleted-rule rationale, one row per rule. Empty when nothing was removed. */
  removals?: ProfileRuleRemoval[];
  /**
   * Outcome of replaying the fixed benchmark under both versions. Review says
   * the rules read well; this says whether runs actually got better.
   */
  comparison?: ProfileComparison;
  /** Final, program-enforced activation decision. */
  activation?: ProfileActivationGate;
}

/** One row of the paired benchmark, as shown in the UI. */
export interface ProfileBenchmarkRow {
  taskId: string;
  currentPassed: boolean;
  candidatePassed: boolean;
  currentSteps: number;
  candidateSteps: number;
  currentJudgeScore?: number;
  candidateJudgeScore?: number;
}

/** What the ruler itself looked like for one run: whether it could separate
 * the two profiles at all, and which revision the next comparison will use. */
export interface ProfileBenchmarkRuler {
  /** Suite revision actually used, including presses already in force. */
  version: number;
  /** Paired tasks: both profiles ran them. */
  pairs: number;
  /** Tasks where exactly one profile solved it. */
  separating: number;
  tooEasy: number;
  tooHard: number;
  flaky: number;
  /** One sentence: could this revision tell the two profiles apart? */
  summary: string;
  /** Next revision written by this run; equal to `version` when nothing changed. */
  nextVersion: number;
  /** Derived tasks the next revision adds. */
  nextTaskIds: string[];
  /** Why the suite was (or was not) upgraded. */
  nextReasons: string[];
}

/** Result of replaying the fixed suite under both profiles. */
export interface ProfileBenchmarkReport {
  comparison: ProfileComparison;
  rows: ProfileBenchmarkRow[];
  /** How good this run's ruler was, and what the next revision will be. */
  ruler?: ProfileBenchmarkRuler;
}

/** Compact, persisted summary of a paired active-vs-candidate benchmark. */
export interface ProfileComparison {
  verdict: "better" | "worse" | "inconclusive" | "insufficient";
  tasks: number;
  wins: number;
  losses: number;
  ties: number;
  current: {
    successRate: number;
    avgSteps: number;
    avgTokens: number;
    /** Mean wall-clock time per run; absent on comparisons recorded before it was tracked. */
    avgMs?: number;
    avgJudgeScore?: number;
  };
  candidate: {
    successRate: number;
    avgSteps: number;
    avgTokens: number;
    /** Mean wall-clock time per run; absent on comparisons recorded before it was tracked. */
    avgMs?: number;
    avgJudgeScore?: number;
  };
  reasons: string[];
  at: string;
  /** Revision of the task library this verdict was measured against. */
  suiteVersion?: number;
  /** Hardest task tier that ran, and its pass rate: the top of the ruler. */
  ceilingTier?: string;
  /** Share of runs that solved a task at `ceilingTier`; null when unmeasured. */
  ceilingPassRate?: number | null;
  /** True when every run at the hardest tier passed *and* none was flaky: a
   * tier that only passes on some attempts still separates profiles. */
  suiteSaturated?: boolean;
  /** Paired tasks where exactly one side passed: the only tasks that can
   * support a verdict. Absent on comparisons recorded before this was counted. */
  discriminatingTasks?: number;
  /** Paired tasks that could not separate the versions (both passed, neither
   * passed, or the result was unstable). A verdict with 0 discriminating tasks
   * says the suite measured nothing, not that the two versions are equal. */
  undiscriminatingTasks?: number;
  /** Profile id the "current" side was measured under; null when the workspace
   * had no active profile at the time, which makes an empty baseline explicit. */
  currentId?: string | null;
  /** Profile id the "candidate" side was measured under. */
  candidateId?: string;
  /** Models of the third-party judges that scored the blind pairs. */
  judges?: string[];
  judgeErrors?: string[];
  /** What the blind grading cost; absent on comparisons recorded before it was counted. */
  judgeUsage?: JudgeUsage;
}

/**
 * 密钥的三态。布尔 `hasKey` 分不出「从没配过」和「配过、但本机解不开」，
 * 后者（换机器、重装、系统凭据被重置）必须让用户看到原因，否则只会觉得
 * 「我明明填过 Key，怎么又让我填」。
 */
export type ApiKeyState = 'none' | 'ok' | 'unreadable';

/**
 * One model endpoint the user has configured. Session, review and evaluation
 * roles all point at these resources instead of carrying their own duplicate
 * endpoint/key fields.
 */
export interface ModelResource {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  /** 四字以内的短标签（「个人」「公司A」），只用于辨识，不参与路由。 */
  tag: string;
  enabled: boolean;
  hasKey: boolean;
  keyHint: string;
  /** 密文在盘上，但这台机器解不开；重新填一次 Key 即可恢复。 */
  keyUnreadable?: boolean;
}

/** Write payload for one model resource. */
export interface ModelResourceInput {
  id?: string;
  label?: string;
  baseUrl?: string;
  model?: string;
  tag?: string;
  enabled?: boolean;
  /** New key. Empty string keeps the stored key; null clears it. */
  apiKey?: string | null;
}

/** Public role selection for the unified model resources. */
export interface ModelSettingsView {
  resources: ModelResource[];
  sessionModelId: string;
  evaluationModelIds: string[];
  /** Empty means review sessions follow the session model. */
  reviewModelId: string;
}

/** A reviewer endpoint configured by the user (public view, no plaintext key). */
export interface JudgeProvider {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  enabled: boolean;
  hasKey: boolean;
  keyHint: string;
}

/** Write payload for one judge provider. */
export interface JudgeProviderInput {
  id?: string;
  label?: string;
  baseUrl?: string;
  model?: string;
  enabled?: boolean;
  /** New key. Empty string keeps the stored key; null clears it. */
  apiKey?: string | null;
}

/** Ask for a reviewer's provider balance, before or after saving its row. */
export interface JudgeBalanceInput {
  /** Use the stored key/endpoint of this saved reviewer. */
  providerId?: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

/**
 * Plain-language description of a profile change, written for a user who does
 * not read code or agent terminology. The decision only needs these fields;
 * the addendum, evidence and review scores belong in a technical appendix.
 */
export interface ProfileExplanation {
  /** One sentence in the user's own terms: which problem this change is about. */
  headline: string;
  /** What changes, one short plain sentence per item. */
  changes: string[];
  /** What the user will actually notice afterwards. */
  impact: string;
  /** What could get worse, and what to watch for. */
  risks: string[];
  /** `observe` means: keep the current version until there is more evidence. */
  recommend: "enable" | "observe";
  /** Why that recommendation, in one sentence. */
  reason: string;
  /** Which model wrote it, so a stale summary is recognisable. */
  model?: string;
  at: string;
}

/**
 * 多工作区提炼的完整报告。三段提炼里模型的结论都落在这里，而不是只稀释成
 * 一段 rationale：先分析各区真实运行记录，再反思哪些真跨项目，最后成文。
 * 每个字段都限长了，防止一个模糊的模型回复把 pilot-core.json 写胖。
 */
export interface GlobalSynthesisReport {
  /** 逐区分析：运行记录支持什么、没支持什么。 */
  workspaces: Array<{ workspace: string; version: number; findings: string[]; gaps: string[] }>;
  /** 反思后保留的跨项目信号；confidence 低的不足以单独支撑一条硬规则。 */
  kept: Array<{
    signal: string;
    workspaces: string[];
    confidence: "high" | "medium" | "low";
    why: string;
  }>;
  /** 被判为单项目噪音而剔除的候选。 */
  dropped: Array<{ signal: string; why: string }>;
  /** 证据不足、这次不能据此下结论的地方。 */
  evidenceGaps: string[];
  /** 每条最终规则来自哪些工作区。 */
  ruleSources: Array<{
    rule: string;
    workspaces: string[];
    confidence: "high" | "medium" | "low";
  }>;
  /** 分析阶段对证据强度的自述。 */
  analysisNotes: string;
  /** 反思阶段对自身判断的质疑：最可能错在哪里。 */
  reflection: string;
  /** 这次实际看了多少数据，以及是否因上限跳过了某些工作区。 */
  coverage: { workspaces: number; runs: number; failures: number; skipped: string[] };
  model: string;
  at: string;
}

export interface ProfileVersion {
  id: string;
  version: number;
  status: "draft" | "active" | "retired";
  promptAddendum: string;
  strategy: ProfileStrategy;
  rationale: string;
  /** Absent in older stores and when the explanation call failed. */
  explanation?: ProfileExplanation;
  /**
   * `promoted` means the rules were generalized from a workspace profile at
   * the user's request; `synthesized` means they were merged from the active
   * profiles of several workspaces at once. Older stores only contain `user`
   * and `self`.
   */
  source: "user" | "self" | "promoted" | "synthesized";
  /** Missing in older stores; those profiles belong to a workspace. */
  scope?: "workspace" | "global";
  evidence: ProfileEvidence;
  review?: ProfileReview;
  /**
   * 多工作区提炼的完整报告：逐区分析、反思后的取舍、证据缺口与每条规则的
   * 来源工作区。只有 `source: "synthesized"` 的画像会带它；旧库与单工作区
   * 画像没有这个字段。
   */
  report?: GlobalSynthesisReport;
  /** Version this draft was derived from, when the lineage is known. */
  basedOnVersion?: number;
  createdAt: string;
  activatedAt?: string;
  retiredAt?: string;
  /** Enables the automatic regression watch. Only set by the system loop. */
  autoActivated?: boolean;
}

/**
 * Tunables of the self-evolution loop. The loop can propose changes to these
 * values, but every value is clamped in the main process, so a bad proposal
 * can never disable review or open an unbounded loop.
 */
export interface EvolutionPolicy {
  /** Apply a profile automatically when its independent review passes. */
  autoApply: boolean;
  /** Completed runs required before a cycle may start. */
  minRuns: number;
  /** Minimum reviewer score required for a pass. */
  reviewScore: number;
  /** Runs since the last cycle before the automatic loop runs again. */
  cooldownRuns: number;
  /** Recent runs shown to the optimizer and reviewer. */
  evidenceRuns: number;
  /** Runs observed after an automatic activation before regression checks. */
  watchRuns: number;
  /** Failure-rate increase (percentage points) that triggers auto-rollback. */
  regressionDelta: number;
  /** Completed cycles between meta-evolution attempts. */
  metaEvery: number;
  /** Extra optimizer guidance evolved by the loop itself. */
  focus: string;
  updatedAt?: string;
}

export interface EvolutionPolicyVersion {
  id: string;
  version: number;
  status: "draft" | "active" | "retired";
  policy: EvolutionPolicy;
  rationale: string;
  evidence: ProfileEvidence;
  review?: ProfileReview;
  createdAt: string;
  activatedAt?: string;
  retiredAt?: string;
}

export type EvolutionStageKey =
  "evidence" | "propose" | "review" | "apply" | "watch";
export type EvolutionStageStatus = "done" | "skipped" | "failed";

export interface EvolutionStage {
  key: EvolutionStageKey;
  status: EvolutionStageStatus;
  detail: string;
  at: string;
}

/**
 * One end-to-end pass of the system loop. Stages make the process readable to
 * users who never open the source or a transcript.
 */
export interface EvolutionCycle {
  id: string;
  workspacePath: string;
  trigger: "manual" | "auto" | "meta" | "watch";
  status: "completed" | "rejected" | "failed";
  startedAt: string;
  finishedAt: string;
  stages: EvolutionStage[];
  profileId?: string;
  profileVersion?: number;
  score?: number;
  activated: boolean;
  summary: string;
}

export interface EvolutionState {
  policy: EvolutionPolicy;
  policyVersions: EvolutionPolicyVersion[];
  /** Recent cycles for the current workspace, newest first. */
  cycles: EvolutionCycle[];
  /** Task-library revision the benchmark currently measures against. A stored
   * comparison from any other revision is stale evidence, not a tie. */
  benchmarkSuiteVersion: number;
}

export type QualityCandidateStatus =
  | "recorded"
  | "awaiting_user"
  | "approved"
  | "rejected"
  | "publishing"
  | "published"
  | "failed";

/**
 * The only packaging commands the publish gate will ever run. A free-form
 * string would turn "授权后发布" into "an approved flag runs any command".
 */
export type QualityPublishTarget =
  "none" | "package:dir" | "package:win" | "package:mac" | "package:linux";

/** What the evaluation ran on, so a score can always be traced back. */
export interface QualityEvidence {
  runs: number;
  failures: number;
  /** `records` = run history, `learning` = learning ledger, `benchmark` = suite. */
  source: string;
  samples: Partial<Record<string, number>>;
}

/** One evaluated candidate version of the agent's own behaviour. */
export interface QualityCandidate {
  id: string;
  workspacePath: string;
  /** Monotonic per-workspace sequence number, shown in the bell. */
  version: number;
  createdAt: string;
  metricVersion: number;
  score: QualityScore;
  /** The score this candidate had to beat; null on a first measurement. */
  baseline: QualityScore | null;
  comparison: QualityComparison;
  /** Evaluation model's short written verdict; empty when it failed. */
  verdict: string;
  evidence: QualityEvidence;
  status: QualityCandidateStatus;
  decidedAt?: string;
  publishTarget?: string;
  publishedAt?: string;
  /** Bounded publish/decision log lines for the UI. */
  log: string[];
  failure?: string;
}

export interface QualityState {
  /** Weights are versioned: every tune bumps the version and records why. */
  metricSet: QualityMetricSet;
  /** Score of the version currently in use; the bar a candidate must beat. */
  baseline: QualityScore | null;
  candidates: QualityCandidate[];
}

/**
 * Phone-sized view of the desktop self-evolution panel. It carries only what
 * the phone needs to render status and decide which buttons are usable; full
 * transcripts, memory and run rows stay on the desktop.
 */
export interface EvolutionSnapshot {
  workspacePath: string;
  workspaceName: string;
  hasKey: boolean;
  autoEvolve: boolean;
  /** Long-running work started from the phone, so buttons can stay disabled. */
  busy: "cycle" | "policy" | null;
  completedRuns: number;
  failures: number;
  avgSteps: number;
  canRunCycle: boolean;
  minRuns: number;
  policy: EvolutionPolicy;
  activePolicyVersion: EvolutionPolicyVersion | null;
  canRollbackPolicy: boolean;
  cycles: EvolutionCycle[];
  activeProfile: ProfileVersion | null;
  profiles: ProfileVersion[];
  globalProfiles: ProfileVersion[];
  activeGlobalProfile: ProfileVersion | null;
}

/** One file that differs between a user's personal source and the official base. */
export interface PersonalChangedFile {
  /** Path relative to the client source root, using forward slashes. */
  path: string;
  status: "added" | "modified" | "deleted";
  beforeSha256: string | null;
  afterSha256: string | null;
  size: number;
  /** False when the file is binary; contributions still carry it as base64. */
  text: boolean;
}

export interface PersonalVersion {
  id: string;
  forkId: string;
  name: string;
  note: string;
  /** Official version this fork started from. */
  baseVersion: string;
  createdAt: string;
  files: PersonalChangedFile[];
  /** Newest portable build produced from this source, when one was found. */
  buildPath?: string;
  builtAt?: string;
  /** Contribution bundles exported from this version. */
  contributionIds: string[];
}

export type PersonalContributionStatus = "ready" | "uploaded" | "failed";

export interface PersonalContribution {
  id: string;
  versionId: string;
  forkId: string;
  note: string;
  createdAt: string;
  status: PersonalContributionStatus;
  /** Local contribution bundle. Always written before an upload is attempted. */
  path: string;
  bytes: number;
  sha256: string;
  endpoint?: string;
  error?: string;
}

export type PersonalUpgradeConflictReason =
  | "both-modified"
  | "both-added"
  | "deleted-by-you"
  | "deleted-officially"
  | "binary"
  | "too-large"
  | "already-conflicted";

export interface PersonalUpgradeConflict {
  path: string;
  reason: PersonalUpgradeConflictReason;
}

/** Shown in the panel; the detailed plan is computed only when requested. */
export interface PersonalUpgradeStatus {
  available: boolean;
  fromVersion: string;
  toVersion: string;
  /**
   * True when the old official baseline was not captured before the update.
   * The personal source is still intact, but a three-way merge is impossible.
   */
  requiresManual: boolean;
}

export interface PersonalUpgradePlan {
  available: boolean;
  fromVersion: string;
  toVersion: string;
  requiresManual: boolean;
  counts: { upstream: number; kept: number; merged: number; conflicts: number };
  conflicts: PersonalUpgradeConflict[];
  /** Relative path of the new official source copied into the workspace for manual migration. */
  officialCopyPath?: string;
}

export type PersonalUpgradeValidation =
  "pending" | "passed" | "failed" | "skipped";

export interface PersonalUpgradeResult {
  id: string;
  fromVersion: string;
  toVersion: string;
  /** Files written from the new official baseline or merged. */
  applied: number;
  kept: number;
  merged: number;
  conflicts: PersonalUpgradeConflict[];
  /** Automatic backup of every personal file the merge touched. */
  backupPath: string;
}

export interface PersonalUpgradeReport extends PersonalUpgradeResult {
  createdAt: string;
  validation: PersonalUpgradeValidation;
  validatedAt?: string;
  /** Human-readable reason when validation failed or was skipped. */
  message?: string;
  /** Tail of the failed command's output. */
  output?: string;
}

/** Where the editable "self" source and its official baseline come from. */
export type SelfSourceMode = "builtin" | "custom";

export interface SelfSourceSettings {
  mode: SelfSourceMode;
  /** Official remote for the built-in source. Empty means "not configured". */
  gitUrl: string;
  /** Branch or tag of the official remote; `main` when unset. */
  gitRef: string;
  /** Subdirectory inside the remote that holds this client (`pilot/pilot`). */
  gitPath: string;
  /** Absolute path of the user's own checkout when mode is `custom`. */
  customPath: string;
}

/** How the baseline tree was produced; shown verbatim in the panel. */
export type SourceBaseKind =
  "official-git" | "custom-git" | "installer-copy" | "git-head" | "none";

/**
 * Provenance of the baseline the evolution loop diffs against. `closed` means
 * the baseline is a real commit of the official remote and is current with it.
 */
export interface SourceProvenance {
  mode: SelfSourceMode;
  sourcePath: string;
  basePath: string;
  baseKind: SourceBaseKind;
  baseReadOnly: boolean;
  gitUrl: string;
  gitRef: string;
  gitPath: string;
  customPath: string;
  /** Commit the baseline tree was extracted from. Empty when unknown. */
  revision: string;
  committedAt: string;
  summary: string;
  /** Commits the baseline is behind the fetched remote tip; null when unknown. */
  behind: number | null;
  fetchedAt: string;
  gitAvailable: boolean;
  /** True when the baseline is traceable to an official commit and current. */
  closed: boolean;
  /** Why the loop is open (or how it closed), in Chinese, for the panel. */
  reason: string;
  /** A hard failure such as "not a git repository" or a fetch error. */
  error?: string;
}

export interface PersonalEvolutionState {
  forkId: string;
  name: string;
  createdAt: string;
  baseVersion: string;
  sourcePath: string;
  basePath: string;
  /** False until the embedded source has been copied / the workspace exists. */
  available: boolean;
  /** True when the official source is a read-only copy inside the installer. */
  baseReadOnly: boolean;
  /** Which source/commit the loop diffs against; absent on older records. */
  provenance?: SourceProvenance;
  versions: PersonalVersion[];
  contributions: PersonalContribution[];
  /** Environment-provided upload endpoint; absent means export only. */
  uploadEndpoint?: string;
  /** Whether the installed official version moved past the fork's baseline. */
  upgrade: PersonalUpgradeStatus;
  /** Most recent merge that has not been rolled back, including its gate status. */
  lastUpgrade?: PersonalUpgradeReport;
}

export interface PersonalVersionInput {
  name: string;
  note?: string;
}

/** Metadata included with each contribution so maintainers can judge it. */
export interface ContributionEvidence {
  policy?: EvolutionPolicy;
  policyVersion?: number;
  activeProfile?: string;
  cycles?: string[];
}

export interface WorkspaceDetail {
  workspace: WorkspaceSummary;
  memory: MemoryEntry[];
  /** 跨工作区的那一层记忆（userData/memory.json），已标上 scope: 'global'。 */
  globalMemory?: MemoryEntry[];
  profiles: ProfileVersion[];
  activeProfile: ProfileVersion | null;
  /** Profiles that apply to every workspace, independent of this one. */
  globalProfiles: ProfileVersion[];
  activeGlobalProfile: ProfileVersion | null;
  runs: RunRecord[];
  /** System-level loop state: policy, meta history and recent cycles. */
  evolution: EvolutionState;
  /** Quality gate: tuned metric weights, current baseline and candidates. */
  quality: QualityState;
}

export interface SettingsView {
  baseUrl: string;
  model: string;
  maxSteps: number;
  /** Hard per-run token cap; 0 means no cap. */
  maxTokens: number;
  maxContextTokens: number;
  maxOutputTokens: number;
  temperature: number;
  /** OpenAI `reasoning_effort` for DeepSeek V4; `default` leaves it to the provider. */
  reasoningEffort: ReasoningEffort;
  autoReflect: boolean;
  autoEvolve: boolean;
  /** Auto-continue interrupted or failed runs, opt-in with a hard attempt cap. */
  autoContinue: boolean;
  autoContinueLimit: number;
  /** Feed screenshots back to the model as image observations. */
  screenshotFeedback: boolean;
  /** 平台只有一个号时也要先点名，不自动选号。 */
  requireExplicitBind: boolean;
  /** 错过很久的定时任务直接跳过，不补跑。 */
  scheduledSkipMissed: boolean;
  /**
   * Hosts the agent may target with generated tools. Localhost is always
   * allowed; external targets must be listed here before a tool can run.
   */
  testTargets: string[];
  /** How generated test tools obtain a captcha value in an authorized test environment. */
  testCaptchaMode: TestCaptchaMode;
  /** True when a test captcha fixture/header value is stored in safeStorage. */
  hasTestCaptcha: boolean;
  /** Seconds before a pending approval auto-rejects; 0 disables the timeout. */
  approvalTimeoutSec: number;
  /** Expose the run_shell tool. Unsandboxed calls still require approval. */
  shellMode: boolean;
  /** Windows shell interpreter for run_shell; ignored on other platforms. */
  shellInterpreter: ShellInterpreter;
  /** Human-readable result of shell detection, shown in Settings. */
  shellInterpreterDetail: string;
  defaultApprovalMode: ApprovalMode;
  /** Explicit deny > ask > allow rules, enforced by the harness. */
  permissionRules: PermissionRules;
  /**
   * 允许智能体写文件/打补丁（能力开关，不是审批偏好）。默认开。
   * 关掉后全部自动模式与显式放行规则也不能写文件。
   */
  allowFileWrites: boolean;
  /**
   * 默认工作区：点「新建任务」时不需要先选文件夹的那个目录。空表示还没设定
   * （首次启动会自动建一个，用户也可以改成任何位置）。
   */
  defaultWorkspacePath: string;
  /**
   * 每个任务单独一个文件夹（默认关）。开着时每次新建任务都会在主工作区下建一个
   * 独立目录，任务读写的文件互不可见；关着时所有任务共用主工作区。
   */
  taskFolderMode: boolean;
  /** Exact shell command lines the user chose to always allow. */
  trustedCommands: string[];
  /** Optional separate model for the auto-mode permission classifier. */
  classifierModel: string;
  /** Separate model for review sessions; empty means the default model. */
  reviewModel: string;
  sandboxMode: SandboxMode;
  /** Block outbound network inside the sandbox when the backend supports it. */
  sandboxNetwork: boolean;
  /** Auto-approve commands that run inside the OS sandbox. */
  sandboxAutoAllow: boolean;
  /**
   * Let 全部自动 sessions build a personal experimental build without asking.
   * Off by default: that build turns editable source into a runnable program.
   * Only auto mode can use it; manual modes still ask.
   */
  allowUnattendedBuild: boolean;
  /**
   * 完全自主档：一次性放开网络、自身源码与配置、自身全部功能、资源/数据/日志读取。
   * 只在全部自动模式且 token 上限 ≥ AUTONOMY_MIN_TOKEN_BUDGET、步数上限 ≥
   * AUTONOMY_MIN_STEPS 时生效；隐私路径（凭据/私钥/会话库/密码库）永远拒绝。
   */
  fullAutonomy: boolean;
  /**
   * 验证页面时是否显示浏览器窗口。默认关：验证走无窗口浏览器，不占用用户屏幕；
   * 打开后启动可见浏览器窗口，方便观看验证过程。真实桌面应用窗口始终可见。
   */
  verificationWindow: boolean;
  /**
   * 自主探索学习：允许从白名单公开站点只读搜集资料、自选任务并把阶段成果记在本地账本。
   * 默认关；开启后也只允许 GET/HEAD，产物不出域。
   */
  learningMode: boolean;
  /** 学习来源主机白名单（裸主机名，子域自动包含）；空表示用内置默认。 */
  learningHosts: string[];
  /**
   * 学习探索期间让 shell 沙箱断网。默认关：任务会话按 `sandboxNetwork` 联网，
   * 学习模式的白名单只约束 learning_research，不再波及任务会话。
   */
  learningShellIsolation: boolean;
  /**
   * 服务器模式：浏览器打开本机端口就能得到与桌面客户端一致的网页界面，
   * 与 `pilot serve` 是同一套服务。关闭时浏览器拿到的仍是手机面板。
   */
  serverMode: boolean;
  /** 服务器模式的监听端口（1024–65535）。 */
  serverPort: number;
  /** 进化闭环的源码来源：内置源码（官方 git）或自定义路径。 */
  selfSourceMode: SelfSourceMode;
  selfSourceGitUrl: string;
  selfSourceGitRef: string;
  selfSourceGitPath: string;
  selfSourceCustomPath: string;
  /**
   * 产出质量闸门：用配置的评估模型按可调优指标给候选版本打分，
   * 更优时在顶栏三点菜单的产出质量项亮角标并发桌面通知；默认关。
   */
  qualityGate: boolean;
  /** 授权后执行的打包命令；只接受内置白名单值。 */
  qualityPublishTarget: QualityPublishTarget;
  /** 每评估几次重调一次指标权重；0 表示不自动调优。 */
  qualityTuneEvery: number;
  /** Checkpoints kept per session. */
  checkpointRetention: number;
  /** Total disk budget for all checkpoint snapshots, in bytes. */
  checkpointMaxBytes: number;
  /** Snapshot the workspace before each run_shell call. */
  checkpointShell: boolean;
  /** 自动快照总开关；关掉后运行时不再创建任何回退点，手动创建仍可用。 */
  checkpointEnabled: boolean;
  /** 自动快照的生成粒度。 */
  checkpointGranularity: CheckpointGranularity;
  /** `interval` 粒度下的最小间隔（分钟）。 */
  checkpointIntervalMinutes: number;
  /**
   * Paths a snapshot skips, beyond the built-in ignore list. Generated output
   * (build caches, scratch directories) is expensive to hash and worthless to
   * restore, but it must stay visible in the file tree — so this list applies
   * to snapshots only.
   */
  checkpointIgnore: string[];
  /** How much of the workspace each snapshot captures. */
  checkpointScope: CheckpointScope;
  /** Show a desktop notification when a run finishes or needs approval. */
  notifyDesktop: boolean;
  /** 开机自启：登录系统后自动拉起 Pilot（只对安装版生效）。 */
  openAtLogin: boolean;
  /** 会话结束时回收它启动的长驻进程（默认开；关掉则进程活到 Pilot 退出）。 */
  reapSessionProcesses: boolean;
  /** Run workspace `.pilot/hooks.json` commands. Off by default. */
  hooksEnabled: boolean;
  /** Connect stdio MCP servers from `.pilot/mcp.json`. Off by default. */
  mcpEnabled: boolean;
  /** Self-hosted Pilot Link relay, e.g. `wss://relay.example.com/connector`. */
  relayUrl: string;
  /** User-level PILOT.md loaded for every workspace. */
  globalInstructionsPath: string;
  /** 界面模式：日常只露出常用设置，专业保持全量。 */
  uiMode: UiMode;
  /** Painted theme; settings store `dark` or `light` and nothing else. */
  theme: ThemeMode;
  /** Text size; `standard` keeps the original type scale. */
  fontSize: FontSizePreference;
  /** UI language: auto follows the OS, otherwise a pinned shipped locale. */
  locale: LocaleSetting;
  /** The OS language as Electron reports it, for the "follow system" hint. */
  systemLocale: string;
  hasKey: boolean;
  /** `hasKey` 为 false 时区分「没配过」与「配过但本机解不开」。 */
  keyState?: ApiKeyState;
  keyHint: string;
  /** Every configured endpoint. All model roles select from this list. */
  modelResources: ModelResource[];
  /** Resource used by ordinary sessions, analysis and tool calls. */
  sessionModelId: string;
  /** Ordered evaluation panel; empty means the session model reviews itself. */
  evaluationModelIds: string[];
  /** Resource for review sessions; empty follows the session model. */
  reviewModelId: string;
  /** Independent reviewer endpoints used by the self-evolution review step. */
  judgeProviders: JudgeProvider[];
  /** Whether the reflection feature is on. */
  reflectEnabled: boolean;
  /** Resource used by reflection; empty follows the session model. */
  reflectModelId: string;
  /** Which trigger(s) may start a reflection. */
  reflectTriggers: ReflectionTriggers;
  /** Timer granularity: on app version change, every N minutes, or a fixed local time. */
  reflectScheduleMode: ReflectionScheduleMode;
  reflectIntervalMinutes: number;
  /** `HH:mm` in the user's local time. */
  reflectDailyTime: string;
  /** Question topics to ask in every reflection. */
  reflectTopics: ReflectionTopicId[];
  /** Last successful reflection, or an empty string. */
  reflectLastRunAt: string;
  /** App version of the last successful reflection; version mode compares against it. */
  reflectLastVersion: string;
  /**
   * 邮件通知总开关。关掉后所有事件都不发信，但邮箱连接配置保留。
   * 与下面的 `notifyEmailEvents` 一起构成「通知配置」；SMTP 主机/端口/授权码
   * 属于「邮箱配置」，两者分开保存。
   */
  notifyEmailEnabled: boolean;
  /** 打开邮件通知的事件，按 {@link NOTIFY_EVENTS} 的推荐优先级排序。 */
  notifyEmailEvents: NotifyEventId[];
  /** 兼容字段：等价于 `notifyEmailEvents` 里有 `reflect.report`。 */
  reflectEmailEnabled: boolean;
  /** 收件人，同时也是 SMTP 登录名与发件人；空串表示还没配置。 */
  reflectEmailTo: string;
  reflectSmtpHost: string;
  reflectSmtpPort: number;
  reflectSmtpSecurity: ReflectionSmtpSecurity;
  /** True when a password is stored; the value itself never leaves main. */
  hasSmtpPassword: boolean;
}

export interface SettingsUpdate {
  baseUrl?: string;
  model?: string;
  maxSteps?: number;
  /** Hard per-run token cap; 0 means no cap. */
  maxTokens?: number;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  autoReflect?: boolean;
  autoEvolve?: boolean;
  autoContinue?: boolean;
  autoContinueLimit?: number;
  screenshotFeedback?: boolean;
  requireExplicitBind?: boolean;
  scheduledSkipMissed?: boolean;
  testTargets?: string[];
  testCaptchaMode?: TestCaptchaMode;
  /** New test captcha value; empty string keeps it, null clears it. */
  testCaptcha?: string | null;
  approvalTimeoutSec?: number;
  shellMode?: boolean;
  shellInterpreter?: ShellInterpreter;
  defaultApprovalMode?: ApprovalMode;
  permissionRules?: PermissionRules;
  allowFileWrites?: boolean;
  /** 默认工作区位置；传空字符串表示交回自动创建。 */
  defaultWorkspacePath?: string;
  taskFolderMode?: boolean;
  trustedCommands?: string[];
  classifierModel?: string;
  /** Empty string keeps review sessions on the default model. */
  reviewModel?: string;
  sandboxMode?: SandboxMode;
  sandboxNetwork?: boolean;
  sandboxAutoAllow?: boolean;
  allowUnattendedBuild?: boolean;
  fullAutonomy?: boolean;
  verificationWindow?: boolean;
  learningMode?: boolean;
  learningHosts?: string[];
  learningShellIsolation?: boolean;
  serverMode?: boolean;
  serverPort?: number;
  selfSourceMode?: SelfSourceMode;
  selfSourceGitUrl?: string;
  selfSourceGitRef?: string;
  selfSourceGitPath?: string;
  selfSourceCustomPath?: string;
  qualityGate?: boolean;
  qualityPublishTarget?: QualityPublishTarget;
  qualityTuneEvery?: number;
  checkpointRetention?: number;
  checkpointMaxBytes?: number;
  checkpointShell?: boolean;
  checkpointEnabled?: boolean;
  checkpointGranularity?: CheckpointGranularity;
  checkpointIntervalMinutes?: number;
  /** Patterns a snapshot skips; an empty array restores the built-in list only. */
  checkpointIgnore?: string[];
  checkpointScope?: CheckpointScope;
  notifyDesktop?: boolean;
  openAtLogin?: boolean;
  reapSessionProcesses?: boolean;
  hooksEnabled?: boolean;
  mcpEnabled?: boolean;
  reflectEnabled?: boolean;
  /** 空字符串表示跟随会话模型。 */
  reflectModelId?: string;
  reflectTriggers?: Partial<ReflectionTriggers>;
  reflectScheduleMode?: ReflectionScheduleMode;
  reflectIntervalMinutes?: number;
  reflectDailyTime?: string;
  reflectTopics?: ReflectionTopicId[];
  /** 邮件通知总开关。 */
  notifyEmailEnabled?: boolean;
  /** 打开邮件通知的事件；写入后 `reflectEmailEnabled` 由它派生。 */
  notifyEmailEvents?: NotifyEventId[];
  /** 旧字段：只控制反思报告邮件；写入时会同步 `notifyEmailEvents` 里的 `reflect.report`。 */
  reflectEmailEnabled?: boolean;
  /** 唯一邮箱：收件人、SMTP 登录名与发件人。空字符串保持原值，null 清除。 */
  reflectEmailTo?: string | null;
  /** 空字符串保持原值，null 清除。 */
  reflectSmtpHost?: string | null;
  reflectSmtpPort?: number;
  reflectSmtpSecurity?: ReflectionSmtpSecurity;
  /** @deprecated 已合并进 `reflectEmailTo`；仅用于兼容旧手机端提交。 */
  reflectSmtpUser?: string;
  /** 新密码；空字符串保留原值，null 清除。 */
  reflectSmtpPassword?: string | null;
  /** @deprecated 已合并进 `reflectEmailTo`；仅用于兼容旧手机端提交。 */
  reflectEmailFrom?: string;
  /** Empty string disables the cloud path and keeps LAN-only pairing. */
  relayUrl?: string;
  uiMode?: UiMode;
  theme?: ThemeMode;
  fontSize?: FontSizePreference;
  /** UI language preference; `auto` follows the OS. */
  locale?: LocaleSetting;
  /** A new key for the session resource. Empty keeps it; null clears it. */
  apiKey?: string | null;
  /** Unified model endpoints; a missing id creates one, the list order is kept. */
  modelResources?: ModelResourceInput[];
  /** Resource used by ordinary sessions; must exist when provided. */
  sessionModelId?: string;
  /** Ordered evaluation panel; unknown ids are rejected. Empty means self-review. */
  evaluationModelIds?: string[];
  /** Review-session resource; empty string follows the session model. */
  reviewModelId?: string;
  /** Legacy reviewer endpoints, still accepted and migrated to model resources. */
  judgeProviders?: JudgeProviderInput[];
}

export interface BootstrapData {
  settings: SettingsView;
  workspaces: WorkspaceSummary[];
  sessions: SessionSummary[];
  activeWorkspace: string | null;
  activeSession: string | null;
  version: string;
  platform: string;
  /**
   * 这份安装是产品版还是开发版。两套装在同一台机器上时，界面里的品牌标
   * （`PilotLogo` 右下角圆点）靠它区分：产品版白点、开发版绿点，与窗口
   * 图标、安装包图标保持一致。
   */
  channel: BuildChannel;
  /**
   * 自进化是否开放：开发版 true，产品版 false。渲染层据此隐藏进化入口与
   * 进化类通知；与手机端读到的 `capabilities.evolution` 是同一个值。
   */
  evolution: boolean;
  /**
   * 专员功能是否开放：暂时只在开发版开放，产品版隐藏专员入口、面板与顶栏标签。
   */
  specialists: boolean;
  /**
   * `desktop` draws its own window controls; `server` is the panel in a browser
   * tab, which has none — see `HostKind`.
   */
  host: HostKind;
}
export interface ModelDiscoverInput {
  baseUrl?: string;
  apiKey?: string;
  /** 资源里已经填写的模型名：不在任何清单里也要留在下拉第一位。 */
  current?: string;
  /** 用这个已保存资源的密钥，渲染进程拿不到明文 key。 */
  providerId?: string;
  /** 界面的「刷新」：忽略新鲜缓存。 */
  refresh?: boolean;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  models?: string[];
}

/** One currency row returned by the provider's balance endpoint. */
export interface ModelBalanceEntry {
  currency: string;
  totalBalance: string;
  grantedBalance: string;
  toppedUpBalance: string;
}

/** Why the provider balance could not be read. Translated by the UI. */
export type ModelBalanceError =
  | "missing-key"
  | "unauthorized"
  | "unsupported"
  | "network"
  | "invalid-response"
  | "error";

export interface ModelBalanceState {
  /** False when the balance request itself failed (no key, network, 401…). */
  ok: boolean;
  /** Provider's own"can still serve requests"flag; meaningless when ok=false. */
  available: boolean;
  entries: ModelBalanceEntry[];
  /** The provider endpoint that answered, for traceability. */
  source: string;
  fetchedAt: string;
  error?: ModelBalanceError;
  /** Raw provider text (never contains the key) for troubleshooting. */
  errorDetail?: string;
}

/** Token totals for one model, plus the cost estimate when prices are known. */
export interface ModelUsageRow {
  model: string;
  runs: number;
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  /** Anthropic cache writes; a subset of promptTokens billed as uncached input. */
  cacheCreationTokens: number;
  /** Provisional: standard (peak) list price, USD. Null when unpriced. */
  estimatedCostUsd: number | null;
}

export interface ModelUsageSummary {
  rows: ModelUsageRow[];
  runs: number;
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  cacheCreationTokens: number;
  estimatedCostUsd: number | null;
  /** Models without a price entry are excluded from the cost estimate. */
  unpricedModels: string[];
}

/** One configured model endpoint and the provider balance it reports. */
export interface ModelBillingAccount {
  /** `primary` for the execution model, otherwise the reviewer provider id. */
  id: string;
  /** Reviewer label; empty for the primary model. */
  label: string;
  role: "primary" | "judge";
  baseUrl: string;
  model: string;
  /** False when a saved reviewer is disabled but still kept on file. */
  enabled: boolean;
  balance: ModelBalanceState;
}

export interface ModelBillingReport {
  hasKey: boolean;
  baseUrl: string;
  model: string;
  balance: ModelBalanceState;
  usage: ModelUsageSummary;
  /** Every configured model, including disabled reviewers. */
  accounts?: ModelBillingAccount[];
  /** Where the price table came from, so the UI can label the estimate. */
  priceSource: string;
  checkedAt: string;
}

export interface CompanionPhone {
  phoneId: string;
  name: string;
  platform: string;
  online: boolean;
  pairedAt: string;
  lastSeen: string | null;
  /**
   * 闲置多久之后这条配对会被自动移除（绝对时间，由主进程按 PAIR_EXPIRY_MS 算）。
   * 界面用它提前提示「再过几小时就失效」，而不是等设备连不上才知道。
   */
  idleExpiresAt?: string;
  /** Source address of a browser session (`web-*` records); absent for a phone. */
  address?: string;
  /** How the device got in: a scanned QR code or a browser page (`/bridge/ticket`). */
  via?: "qr" | "browser";
  /** Identity granted to a browser visitor; absent for a scanned phone. */
  role?: "host" | "client";
}

/**
 * 一条已自动移除的配对记录。
 *
 * 设备连续 7 天未连接时记录会被删掉，列表里就少了一台；没有这条墓碑，用户
 * 只能看到「设备不见了」和「连不上」，说不出原因。只带身份与时间，不含凭据。
 */
export interface CompanionExpiredPhone {
  phoneId: string;
  name: string;
  lastSeen: string | null;
  expiredAt: string;
  reason: "idle";
}

/**
 * 远程连接直连凭据：9 位数字唯一码 + 每 5 分钟轮换的 6 位字母数字密码。
 * 只出现在桌面本机界面，不发给手机。
 */
export interface CompanionUniqueCode {
  code: string;
  password: string;
  expiresAt: string;
  remainingMs: number;
}

export interface CompanionStatus {
  enabled: boolean;
  running: boolean;
  address: string | null;
  port: number | null;
  deviceId: string;
  deviceName: string;
  phones: CompanionPhone[];
  /** 最近自动移除的配对记录，由近到远；界面据此解释「那台设备怎么没了」。 */
  expiredPhones: CompanionExpiredPhone[];
  pairingActive: boolean;
  pairingExpiresAt: string | null;
  /** 远程连接直连码：唯一码与当前 5 分钟时间片的密码。 */
  uniqueCode: CompanionUniqueCode | null;
  /** A phone that scanned the QR code and is waiting for the desktop to confirm. */
  pairingRequest: CompanionPairRequest | null;
  /** Public PWA URL shown in the app-download QR code. */
  appUrl: string | null;
  /** Cloud connector endpoint, without any admission code. Null when LAN-only. */
  relayUrl: string | null;
  /**
   * True when the stored connection string carries an L1 admission code
   * (`#k=`). The code itself is never sent to the renderer.
   */
  relayAccess: boolean;
  /** Where the active relay address came from. */
  relaySource: "env" | "settings" | "none";
  /** Paired phones whose link goes through the cloud relay. */
  cloudPhones: number;
  /** Most recent cloud endpoint recorded from a paired phone, for restore. */
  lastRelayUrl: string | null;
  /** True while at least one outbound host channel is registered. */
  relayConnected: boolean;
  relayError: string | null;
  error: string | null;
}

/**
 * A 端（只当界面的电脑）已配对的一台远程执行机。
 *
 * 这是“界面能看”的那部分：凭据（令牌与两把方向密钥）只在主进程内用
 * safeStorage 加密存放，永不出现在这个结构里。`state` 是进程内连接状态，
 * 重启后回到 `idle`。
 */
/**
 * 一台远程执行机自报的资源状态。
 *
 * A 端连上之后每分钟问一次 `system.load`，回包就是这份形状。它是「派不派给
 * 这台机器」的唯一依据：`activeRuns` / `queuedMessages` 表示它手上还压着多少活，
 * `resource` 表示整机还剩多少力气。取不到的项保持 null，和顶栏的资源表同一口径
 * ——把读失败画成 0 会让人以为机器空闲。
 */
export interface RemoteHostLoad {
  /** 采样时间（对端时钟），ISO。用来判断这份数字是不是已经放旧了。 */
  sampledAt: string;
  /** 对端同时跑着的会话数。 */
  activeRuns: number;
  /** 这些会话后面排着的消息数。 */
  queuedMessages: number;
  /** 对端会话总数（含空闲），给「这台机器一共压了多少活」一个尺度。 */
  sessions: number;
  /** 整机 CPU / 内存与工作区所在卷；对端没采到某项时为 null。 */
  resource: ResourceUsage | null;
}

/**
 * 反控对端：别的 Pilot 连到本机（它是控制端），并在它那边打开了「反控」，
 * 允许本机反向控制 / SSH 回它。被控端（本机）的「远程 Pilot 管理」页面单独列出这一条，
 * 它不出现在本机连出去的 `RemoteHostView` 列表里。
 */
export interface RemoteReversePeer {
  /** 本机配对记录里这条控制端的 phoneId（也是 `reverse:<phoneId>` 里的那段）。 */
  phoneId: string;
  /** 对方自报的设备名。 */
  name: string;
  /** 当前是否有活动连接。 */
  online: boolean;
  pairedAt: string;
  lastSeen: string | null;
}

export interface RemoteHostView {
  id: string;
  deviceId: string;
  /** 显示名：用户改过名时是别名，否则是对端自报的设备名。 */
  deviceName: string;
  /** 只保留 `wss://host:port`，准入码片段不发给界面。 */
  relayHost: string;
  addedAt: string;
  state: "idle" | "connecting" | "online" | "error";
  /**
   * 被控端是哪一种 Pilot。
   *
   * `desktop` 是本机当场点过批准的那台客户端；`cli` 是 `pilot serve` 常驻、
   * 靠 `pilot remote enroll` 登记过来的节点——它没有界面，所有确认都回到这里。
   */
  kind: "desktop" | "cli";
  /** 反控开关：允许这台被控端反向控制/SSH 回本机。默认关闭。 */
  reverse?: boolean;
  /** 局域网直连地址（`ws://<ip>:<port>/ws`）；同网段时优先走它，不通回退中继。 */
  lanHint?: string;
  /** 当前连接实际走的传输方式；未连接时省略。 */
  transport?: "lan" | "relay";
  /** 上一次连接失败的原因。 */
  error?: string;
  connectedAt?: string;
  /**
   * 最近一次资源上报。只有 `online` 且至少成功问过一次时才有；断线后旧的
   * 数字仍留在界面上，由 `sampledAt` 标出它已经过期。
   */
  load?: RemoteHostLoad;
  /** 最近一次资源上报失败的原因（连接可能已经断了）。 */
  loadError?: string;
  /**
   * 线上正在跑的会话（最多 5 条）。来自每轮资源轮询附带的 `sessions.list`；
   * 断线后不再带出旧列表，避免界面把已经停掉的任务说成还在跑。
   */
  runningSessions?: RemoteRunningSession[];
}

/** 远程桌面：被控端插件是否已就绪——两端都安装并启用 `remote-desktop` 才能开。 */
export interface RemoteDesktopStatus {
  available: boolean;
  installed: boolean;
  enabled: boolean;
  granted: boolean;
  reason: "ready" | "missing" | "disabled" | "unauthorized" | "invalid" | "no-host";
  /** 一句给控制端记日志/排查用的话；界面文案由界面自己决定。 */
  hint: string;
  pluginId: string;
  permissions: string[];
}

/** 远程桌面一帧画面：JPEG data URL 与换算点击坐标用的尺寸。 */
/** 远程桌面的一枚分块：整屏被切成网格，只重传发生变化的块。 */
export interface RemoteDesktopTile {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  dataUrl: string;
}

/** 一次分块增量：`items` 只含变化了的块，其余块沿用控制端手上的上一帧。 */
export interface RemoteDesktopTiles {
  cols: number;
  rows: number;
  width: number;
  height: number;
  items: RemoteDesktopTile[];
}

export interface RemoteDesktopFrame {
  dataUrl: string;
  width: number;
  height: number;
  screenWidth: number;
  screenHeight: number;
  scaleFactor: number;
  /** 抓取内容指纹：下一次请求带回去，内容没变时对端只回 `unchanged: true`。 */
  frameId?: string;
  /** true：与上一帧相同，`dataUrl` 为空，调用方保留上一张图。 */
  unchanged?: boolean;
  /** 分块增量：有它时 `dataUrl` 为空，控制端把变化块叠在上一帧上。 */
  tiles?: RemoteDesktopTiles;
}

/** 一次鼠标/键盘事件；坐标是被控端逻辑屏幕坐标。 */
export interface RemoteDesktopInputEvent {
  action: "move" | "click" | "key" | "type" | "wheel";
  x?: number;
  y?: number;
  button?: "left" | "right";
  key?: string;
  text?: string;
  /** wheel：横向/纵向滚动量，正数表示内容向上/向左移动（与浏览器 WheelEvent 的 deltaY/deltaX 同向），单位像素。 */
  deltaX?: number;
  deltaY?: number;
}

/** 远程电脑上正在运行的会话：界面列表只需要的三项。 */
export interface RemoteRunningSession {
  id: string;
  title: string;
  workspaceName: string;
}

/**
 * 远程电脑上的一条会话。
 *
 * 字段与本机的 `SessionSummary` 是同一份，只多一个 `workspaceName`：远程组的
 * 组头是「设备」，光凭 `workspacePath` 看不出那是哪台机器上的哪个项目，而侧栏
 * 的本地分组靠的正是名字。这个字段对端一直有（`sessions.list` 会带），只是
 * 以前在渲染层被丢掉了，看起来就像远程会话「没有工作区」。
 */
export interface RemoteSessionSummary extends SessionSummary {
  workspaceName: string;
}

/** 远程电脑上的一个工作区。字段取子集：远程侧栏只需要路径、名字与条数。 */
export interface RemoteWorkspaceSummary {
  path: string;
  name: string;
  sessionCount?: number;
  lastOpenedAt?: string;
}

/**
 * 一台远程电脑的侧栏快照。
 *
 * `sessions.list` 本来就同时回会话和工作区，但通道签名是 `Promise<unknown>`，
 * 渲染层只能自己猜形状（猜漏了 `workspaceName`）。主进程这里做一次显式收窄，
 * 界面按类型取值，不再出现「远程会话没有工作区」这种字段级缺口。
 */
export interface RemoteHostSnapshot {
  sessions: RemoteSessionSummary[];
  workspaces: RemoteWorkspaceSummary[];
  /** 对端允许的工作区根目录，建会话时用来提示能在哪里建。 */
  roots: string[];
}

/** 远程工作区列表（不带会话）：组头里「在这台机器上新建任务」用得到。 */
export interface RemoteWorkspaceSnapshot {
  workspaces: RemoteWorkspaceSummary[];
  roots: string[];
}

/** 内嵌远程终端的数据通道：direct = 局域网直连（本机 ssh 到对端）；relay = 直连不通时经中继逐行执行。 */
export type RemoteTerminalTransport = "direct" | "relay";

/** 内嵌远程终端推给界面的事件（`RunEvent` 里 `remote.terminal` 的载荷）。 */
export type RemoteTerminalEvent =
  | { kind: "data"; sessionId: string; data: string }
  | { kind: "exit"; sessionId: string; code: number | null; reason?: string };

/**
 * 「打开 SSH 终端」的结果：新建的内嵌终端会话。
 * 界面拿到 sessionId 后先挂上终端面板，再调 `attachRemoteTerminal`，之后的输出经 `remote.terminal` 事件到达。
 */
export interface RemoteSshTerminalResult {
  sessionId: string;
  /** 实际直连（或原本要直连但不可达）的 ssh 目标；被控端没给出可用目标时缺省。 */
  target?: string;
  port?: number;
  transport: RemoteTerminalTransport;
  /** 走中继且对方没开 SSH 时的修复动作；界面据此在终端面板上显示「在对方电脑上开启」按钮。 */
  fix?: RemoteSshFix;
}

/**
 * 远程电脑没开 SSH 时给出的「修复动作」：让对方那台电脑自己打开系统设置页。
 * 只是把窗口带到对端前台，真正开启仍由对端电脑前的人确认。
 */
export interface RemoteSshFix {
  kind: "open-ssh-settings";
  /** 按钮文案。 */
  label: string;
  /** 对端系统；决定打开的是 macOS「共享」还是 Windows「可选功能」。 */
  platform: "darwin" | "win32";
}

/** 「让对方打开设置页」的结果；`opened` 只表示已向对端系统发出打开请求。 */
export interface RemoteSshSettingsResult {
  opened: boolean;
  platform?: string;
  reason?: string;
  /** 无法自动打开时可执行的替代命令。 */
  hint?: string;
}

/** 「手机连接」弹窗里本机可以直接去授权的系统权限项。 */
export type LocalPermissionId =
  | "ssh"
  | "screen-recording"
  | "automation"
  | "notifications"
  | "local-network"
  | "full-disk-access"
  | "login-item";

/**
 * ready = 已就绪；missing = 没开或未授权；unknown = 系统不提供可读的授权状态，
 * 需要到设置页里确认（例如通知、防火墙规则、自动化授权）。
 */
export type LocalPermissionStatus = "ready" | "missing" | "unknown";

export interface LocalPermissionItem {
  id: LocalPermissionId;
  status: LocalPermissionStatus;
  /** 本机能否自动打开对应设置页；false 时 hint 给出替代做法。 */
  canOpen: boolean;
  hint?: string;
}

/** 「去开启」的结果：opened 只表示已向本机系统发出打开设置页的请求，仍需用户手动拨开关。 */
export interface LocalPermissionOpenResult {
  opened: boolean;
  reason?: string;
  hint?: string;
}

/** 在远程电脑上建好的一条会话。 */
export interface RemoteCreatedSession {
  sessionId: string;
  workspacePath: string;
  workspaceName: string;
}

/**
 * 一张「远程节点登记码」：控制端生成，被控端（通常是 CLI）拿它登记自己。
 *
 * 码本身就是控制端的一个一次性配对载荷，区别只在于被控端连上来之后调用的是
 * `remote.enroll` 而不是开始传指令，所以不需要另一套凭据格式。
 */
export interface RemoteEnrollInvite {
  /** `pilot://pair#p=...`，被控端用它执行 `pilot remote enroll <码>`。 */
  url: string;
  qrDataUrl: string;
  expiresAt: string;
  mode: "cloud" | "lan";
}

/** 一台被控端要求登记到这台电脑；必须由本机用户批准才会落库。 */
export interface RemoteEnrollAsk {
  requestId: string;
  /** 被控端自报的身份，只用于显示。 */
  deviceId: string;
  deviceName: string;
  kind: "desktop" | "cli";
  /** 登记发起方（被控端）的地址或中继来源，供用户判断是不是自己那台。 */
  via: string;
  requestedAt: string;
  expiresAt: string;
}

/**
 * 本机把自己交给另一台 Pilot 之后的结论。
 *
 * 不带本机那条接入码：它是一张能直接连进来的凭据，只该握在主进程手里。
 */
export interface RemoteEnrollSelfResult {
  approved: boolean;
  /** 对方拒绝（或超时）时给出的原因。 */
  reason?: string;
  /** 控制端的设备名，来自登记码。 */
  controller: string;
}

export interface CompanionPairing {
  url: string;
  qrDataUrl: string;
  address: string;
  expiresAt: string;
  mode: "cloud" | "lan";
}

/**
 * One phone asking to pair. The desktop user must answer before the phone gets
 * a token, so a QR code photographed or shared on screen is not enough.
 */
export interface CompanionPairRequest {
  requestId: string;
  /** Identifier the phone chose for itself; not trusted, only displayed. */
  phoneId: string;
  /** Self-reported device name and platform, shown to the user verbatim. */
  name: string;
  platform: string;
  /** LAN address of the phone when it connected directly. */
  address: string | null;
  /** Whether the phone reached the desktop directly or through the relay. */
  via: "lan" | "relay";
  /** A scanned QR code, or a browser page asking for access without one. */
  mode?: "qr" | "browser";
  /**
   * Only for `mode: 'browser'`: the identity the page asked for. It is a
   * default for the approval prompt, not a permission — the person at the
   * computer picks the final one.
   */
  role?: "host" | "client";
  requestedAt: string;
  /** The request is dropped at this time unless the user answered. */
  expiresAt: string;
}

export interface FileNode {
  name: string;
  path: string;
  type: "file" | "dir";
  size?: number;
}

/**
 * 导出一份已经渲染好的文档。
 *
 * `html` 是渲染层屏幕上的那一份 DOM 的 innerHTML，所以导出的排版与预览一致；
 * 主进程只负责换容器（PDF 交给 Chromium 排，Word 拼 OOXML）。`workspace`
 * 仅当它确实是已登记的工作区时才被采用，用作保存目录与相对图片的解析根。
 */
export interface DocExportRequest {
  html: string;
  format: DocExportFormat;
  /** 文档标题：写进 PDF / Word 的文档属性，也是默认文件名的兜底。 */
  title?: string;
  /** 默认文件名（不含扩展名），通常是预览里的文件名。 */
  baseName?: string;
  /** 文档所属工作区：决定保存对话框的起始目录与 `pilot-media:` 图片的落点。 */
  workspace?: string;
  /** 版面语言，影响中文断行与拼写检查。 */
  language?: string;
}

export interface FilePreview {
  path: string;
  size: number;
  content: string;
  language: string;
  truncated: boolean;
  /** How the renderer should present the file. */
  kind: PreviewKind;
  /** `pilot-media://` address for media and web pages; absent for text. */
  url?: string;
  /**
   * Base folder of an HTML page, already encoded as a `pilot-media://` URL, so
   * the sandboxed frame and the markdown body resolve relative assets.
   */
  baseUrl?: string;
}

/** Office application that can turn a document into a PDF on this machine. */
export type DocumentRenderEngine = "wps" | "office" | "libreoffice";

/**
 * Result of the high-fidelity document render.
 *
 * `pdf` is present only when an office application really produced one; every
 * other case carries a `reason`, which the renderer turns into one line next to
 * the "open with the system app" button instead of a dead preview.
 */
export interface DocumentRender {
  engine: DocumentRenderEngine | null;
  /** PDF bytes, transferred over IPC as a typed array (not a URL). */
  pdf?: Uint8Array;
  /** True when the bytes came from the cache instead of a fresh conversion. */
  cached?: boolean;
  reason?:
    "unsupported" | "missing" | "no-engine" | "failed" | "large" | "server";
}

export interface DocumentWindowState {
  /** Painted theme; the document window applies it as-is. */
  theme: ThemeMode;
  fontSize: FontSizePreference;
  /** Concrete locale tag, already resolved by the main process. */
  locale: AppLocale;
  version: string;
  platform: string;
}

/** 独立预览窗口顶部的标签页：一个文件一项。 */
export interface DocumentTabInfo {
  /** 文件所属工作区的绝对路径（打开预览时会被 jail 校验）。 */
  workspace: string;
  /** 工作区内的相对路径；重新读取这个文件时用它。 */
  path: string;
  /** 标签上显示的文件名。 */
  name: string;
  /** 所在目录（相对工作区）；同名文件靠它区分，可为空串。 */
  folder: string;
}

export interface DocumentTabsView {
  tabs: DocumentTabInfo[];
  /** 当前标签下标；`tabs` 为空时为 0。 */
  active: number;
}

export interface ApprovalRequest {
  callId: string;
  runId: string;
  sessionId: string;
  tool: string;
  risk: ToolRisk;
  arguments: Record<string, unknown>;
  /** Why the harness asked instead of auto-approving. */
  reason?: string;
  /** The permission rule that matched, when one did. */
  rule?: string;
  /** Absent when the approval timeout is disabled. */
  expiresAt?: string;
}

/**
 * 后台任务的提示来源。`notice` 事件带上它之后，邮件通知分发器可以按事件映射，
 * 不必解析中文文案去猜这条提示是反思还是定时任务发出的。
 */
export type NoticeTopic =
  "reflect" | "schedule" | "module-check" | "supervisor" | "quality" | "evolve";

export type { SelfHealKind, SelfHealRecord, SelfHealStatus } from "./self-heal";
export type RunEvent =
  | {
      type: "run.started";
      sessionId: string;
      runId: string;
      profileVersion: number | null;
      mode: ApprovalMode;
    }
  | { type: "step.started"; sessionId: string; runId: string; step: number; limit?: number }
  | { type: "message.started"; sessionId: string; runId: string }
  | { type: "message.delta"; sessionId: string; runId: string; text: string }
  | { type: "reasoning.delta"; sessionId: string; runId: string; text: string }
  | {
      type: "tool.call";
      sessionId: string;
      runId: string;
      call: ToolCall;
      risk: ToolRisk;
    }
  | {
      type: "tool.approval_required";
      sessionId: string;
      runId: string;
      call: ToolCall;
      risk: ToolRisk;
      reason?: string;
      rule?: string;
      expiresAt?: string;
    }
  | {
      type: "tool.approval_resolved";
      sessionId: string;
      runId: string;
      callId: string;
      approved: boolean;
      reason?: string;
      /** 工具名与风险等级，由运行器从 `tool.call` 补齐，供审计日志使用。 */
      name?: string;
      risk?: ToolRisk;
      decidedBy?: ApprovalDecidedBy;
    }
  | {
      type: "tool.result";
      sessionId: string;
      runId: string;
      callId: string;
      name: string;
      result: ToolResult;
    }
  | {
      type: "context.compacted";
      sessionId: string;
      runId: string;
      droppedMessages: number;
      compactedResults: number;
      estimatedTokens: number;
    }
  | {
      type: "run.completed";
      sessionId: string;
      runId: string;
      status:
        "completed" | "paused" | "cancelled" | "max_steps" | "token_limit";
      steps: number;
      usage: AgentUsage;
      durationMs: number;
    }
  | {
      type: "run.failed";
      sessionId: string;
      runId: string;
      code: string;
      message: string;
    }
  | { type: "queue.changed"; sessionId: string; queue: QueuedTask[] }
  | { type: "todos.changed"; sessionId: string; todos: TodoItem[] }
  | {
      type: "batches.changed";
      sessionId: string;
      /** 计划被清空时为 null，面板据此收起。 */
      batches: BatchPlan | null;
    }
  | { type: "scheduled.changed"; sessionId: string }
  | { type: "session.changed"; sessionId: string; plan?: Plan | null }
  /**
   * 侧栏列表本身变了（新建/改名/导入包）：只给 workspacePath，界面重读该工作区的
   * 会话列表。`session.changed` 只带一条会话的 plan，重画不出别人的标题。
   */
  | { type: "sessions.changed"; workspacePath: string }
  /**
   * 专员的派单记录新增或删除：看板重读这一份列表。
   *
   * 不带 workspacePath，因为派单可能落在这台机器上的任何工作区或远程主机上，
   * 与会话列表那次「某个工作区变了」的刷新不是一件事。
   */
  | { type: "specialists.changed"; specialistId?: string }
  /**
   * 「把界面切到这个会话」。会话工具（`pilot_app` 的 open-session/open-workspace）
   * 与手机端都可能触发；只改主进程 activeSession 时窗口是看不到反应的。
   */
  | { type: "session.activated"; sessionId: string; workspacePath: string }
  | { type: "memory.changed"; workspacePath: string }
  /** 用户画像（userData/user-profile.json）变了：界面上的画像页需要重读。 */
  | { type: "user-profile.changed" }
  /** 手机端新建了工作区，电脑端侧栏需要刷新工作区列表。 */
  | { type: "workspace.changed"; workspacePath: string }
  /** 工作区包导入/导出的进度：界面据此显示进度条与当前明细。 */
  | ({ type: "pack.progress" } & WorkspacePackProgress)
  | { type: "profile.changed"; workspacePath: string }
  /** A system-evolution cycle or the evolution policy itself changed. */
  | { type: "evolution.changed"; workspacePath: string }
  /** 自升级循环（evolve-loop.mjs）的候选状态或后台输出变了。 */
  | { type: "evolve.changed" }
  /**
   * 自愈：一次失败提出了修复提案（等用户确认），或记录状态变了
   * （确认 → 修复中 → 已修好/没修好/已忽略）。记录本身也落进了状态，
   * 这个事件只负责让面板即时刷新并弹确认框。
   */
  | { type: "self-heal.proposed"; record: SelfHealRecord }
  | { type: "self-heal.changed"; record: SelfHealRecord }
  /**
   * The quality gate produced a candidate, or one was approved/rejected/
   * published. `bell` is true only for the events the user must look at, so a
   * routine re-measurement does not raise a notification.
   */
  | {
      type: "quality.changed";
      workspacePath: string;
      candidateId?: string;
      status?: QualityCandidateStatus;
      /** Short human line for the bell and the desktop notification. */
      message?: string;
      bell?: boolean;
    }
  /** Settings changed on the phone; the desktop window should adopt them. */
  | { type: "settings.changed"; settings: SettingsView }
  /** A generated workspace/global tool was registered, enabled or removed. */
  | { type: "tools.changed"; workspacePath: string }
  /** An external plugin was installed, enabled, signed or removed. */
  | { type: "plugins.changed"; workspacePath: string }
  | { type: "companion.changed"; status: CompanionStatus }
  /** A phone scanned the QR code; the desktop must approve or reject it. */
  | { type: "companion.pair_request"; request: CompanionPairRequest }
  /**
   * 一台没有界面的被控节点（`pilot remote enroll`）请求登记到这台电脑。
   * 必须由本机用户批准，批准后控制端自动反连它并落库。
   */
  | { type: "remote.enroll_request"; request: RemoteEnrollAsk }
  /** 登记请求已被回答、超时或被撤回。 */
  | {
      type: "remote.enroll_resolved";
      requestId: string;
      approved: boolean;
      reason?: string;
    }
  /** The pairing request was answered, timed out or withdrawn. */
  | {
      type: "companion.pair_resolved";
      requestId: string;
      approved: boolean;
      reason?: string;
      /** Identity granted to a browser visitor; absent for a scanned phone. */
      role?: "host" | "client";
    }
  /** Desktop in-app update progress, mirrored to paired phones. */
  | { type: "update.changed"; state: UpdateState }
  /**
   * 长驻进程集合变了（启动、退出、被关闭）。没有 sessionId：
   * 进程条是 Pilot 级别的，一条会话关了进程仍在。
   */
  | { type: "process.changed"; processes: RunningProcessSummary[] }
  /**
   * 远程执行机的在线状态或资源上报变了（连上、断开、到达新一次采样）。
   * 没有 sessionId：远程主机是 Pilot 级别的资源，和当前打开哪条会话无关。
   */
  | { type: "remote.changed" }
  /**
   * 应用内远程终端的一条输出或退出事件。没有顶层 sessionId：终端会话由面板
   * 按 `event.sessionId` 自己过滤，和当前打开哪条聊天会话无关。
   */
  | { type: "remote.terminal"; event: RemoteTerminalEvent }
  | {
      type: "notice";
      level: "info" | "warn" | "error";
      message: string;
      /**
       * 只给电脑端看：companion 的 publish 不把这条提示推给手机。
       * 运行过程中的内部进度提示（如步数预算自动延展）在手机上只会变成一条
       * 打断输入的吐司，用户不需要知道。
       */
      desktopOnly?: boolean;
      /**
       * 谁发出的提示。后台任务（反思/定时/自检/自主优化）的提示原本只能靠
       * 文案区分，邮件通知需要结构化来源才能按事件映射，不解析字符串。
       */
      topic?: NoticeTopic;
      /**
       * 这条提示对应哪类邮件通知。缺省时按 `topic + level` 推断；显式给出可以在
       * 「完成/失败/仅提示」同属一个 topic 时区分，`null` 表示这条不触发通知
       * （例如自检里的提案提示）。它是显式声明，不会被推断覆盖。
       */
      notifyEvent?: NotifyEventId | null;
    };

export interface SendMessageResult {
  queued: boolean;
}

export interface ReviewProfileResult {
  profile: ProfileVersion;
  activated: boolean;
}

/** `off` only warns, `warn` shows a badge, `required` refuses untrusted plugins. */
export type PluginSignaturePolicy = "off" | "warn" | "required";

/**
 * - `unsigned`  no `plugin.sig` next to the manifest
 * - `trusted`   signed by a key this workspace trusts, files unchanged since
 * - `untrusted` signed, but the signing key is not in `trusted-keys.json`
 * - `tampered`  signed by a trusted key, but the files changed afterwards
 * - `malformed` the signature file itself is unreadable
 */
export type PluginSignatureState =
  "unsigned" | "trusted" | "untrusted" | "tampered" | "malformed";

/**
 * 插件模板：`app` 与 `app-*` 只用于应用，其余三个只用于插件。
 *
 * `app` 是最小的记录本；`app-*` 是标准场景套件（名录 / 待办 / 库存 / 巡检打卡 /
 * 预约 / 借还 / 随访 / 收支 / 排班 / 报修 / 到期提醒 / 欠款对账 / 访客登记 / 抄表读数 /
 * 排队叫号 / 考勤打卡），每一套都是能直接用的完整应用。
 */
export type PluginTemplateId =
  | "http"
  | "session"
  | "webhook"
  | "app"
  | "app-directory"
  | "app-checklist"
  | "app-stock"
  | "app-checkin"
  | "app-booking"
  | "app-lend"
  | "app-followup"
  | "app-expense"
  | "app-shift"
  | "app-ticket"
  | "app-expiry"
  | "app-debt"
  | "app-visitor"
  | "app-meter"
  | "app-queue"
  | "app-attendance";

export type PluginMarketCategory = "business" | "data" | "identity" | "ops";

export interface PluginSignatureView {
  state: PluginSignatureState;
  policy: PluginSignaturePolicy;
  /** Digest of the manifest plus entry as they are on disk right now. */
  digest: string;
  keyId: string | null;
  label: string | null;
  detail: string;
}

export interface PluginRouteView {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  auth: "public" | "required";
  permission: string | null;
  description: string;
}

/** One agent tool a plugin exposes. Mirrors the manifest declaration. */
export interface PluginToolView {
  /** Host-visible tool name (`plugin__<id>__<name>`). */
  name: string;
  description: string;
  risk: "read" | "write" | "exec";
  /** `POST /api/plugins/<id><route>`. */
  route: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
}

/** One value the user fills in on the plugins page. */
export interface PluginSettingView {
  key: string;
  label: string;
  type: "text" | "password" | "url" | "number" | "boolean";
  required: boolean;
  placeholder: string;
  description: string;
  /** Current value from `grants.json`; password values come back as `''`. */
  value: string | number | boolean | null;
}

/** One way a plugin gets woken up out of process. */
export interface PluginTriggerView {
  event: "run.completed" | "session.created" | "schedule";
  everyMinutes: number | null;
  timeOfDay: string | null;
}

/** One plugin as it exists in the workspace, valid or not. */
/** 应用的两种形态，定义在 `app.json` 的 `type` 上（缺省 `mini`）。 */
export type AppSpecType = 'mini' | 'web';

export interface PluginRecordView {
  id: string;
  name: string;
  version: number;
  description: string;
  /**
   * `plugin` = 扩展客户端能力（`.pilot/plugins`）；`app` = 应用（`.pilot/apps`），
   * 一套独立业务，页面定义在它的 `app.json` 里。
   */
  kind: 'plugin' | 'app';
  /** 应用的面页摘要（仅 kind=app）；插件为 null。 */
  app: {
    title: string;
    description: string;
    /**
     * `mini` = 小程序（声明式页面，手机端与内置浏览器都按 app.json 渲染）；
     * `web` = 网页应用（自带 HTML，在浏览器或内置浏览器里打开）。
     */
    type: AppSpecType;
    /**
     * 绑定的链接地址（http/https）：手机端应用入口直接打开它。
     * 空串 = 没绑定，`web` 应用仍按本地 `web/` 目录提供。
     */
    url: string;
    /** logo：短文字（`🩺`）或图片文件名；空串表示没设，界面画名字首字。 */
    icon: string;
    /** icon 是图片文件时的 data URL，文字 logo 为空串。 */
    iconData: string;
    actions: { id: string; label: string }[];
  } | null;
  /** Absolute directory the plugin was loaded from. */
  dir: string;
  entry: string;
  permissions: string[];
  roles: { id: string; permissions: string[] }[];
  routes: PluginRouteView[];
  /** Tools the agent can call; empty when the plugin exports none. */
  tools: PluginToolView[];
  settings: PluginSettingView[];
  triggers: PluginTriggerView[];
  providesSession: boolean;
  /** Explicit user approval to run this plugin (`grants.json`). */
  enabled: boolean;
  /** Subset of `permissions` the user granted. */
  granted: string[];
  signature: PluginSignatureView | null;
  /** Manifest validation error; when set the plugin cannot be enabled. */
  error: string | null;
}

/** A curated market entry bundled with the app. */
export interface PluginMarketItem {
  id: string;
  name: string;
  summary: string;
  category: PluginMarketCategory;
  publisher: string;
  version: number;
  permissions: string[];
  template: PluginTemplateId;
  routeCount: number;
  installed: boolean;
}

/**
 * A plugin that ships inside the app (`builtin-plugins/`). These are complete
 * plugin directories, not scaffolds: installing one copies it into the
 * workspace, signs it with the workspace key and trusts that key, exactly like
 * importing a folder the user picked.
 */
export interface PluginBuiltinItem {
  id: string;
  name: string;
  summary: string;
  version: number;
  /** `plugin` = 随包发布的插件，`app` = 随包发布的应用。 */
  kind: 'plugin' | 'app';
  /** 应用 app.json 里的 logo（emoji 或图片文件名）；插件为空串。 */
  icon: string;
  /** 图片 logo 读成 data URL 的结果；没有图片时为空串。 */
  iconData: string;
  permissions: string[];
  /** Tool names the agent gains after installing. */
  tools: string[];
  /** Settings labels the user will fill in. */
  settings: string[];
  /** Triggers in structured form; the card renders them in the UI language. */
  triggers: PluginTriggerView[];
  installed: boolean;
  /** 已安装的副本与内置源目录内容不一致（内置插件已随应用升级）：卡片提供「更新」。 */
  outdated?: boolean;
  /** Absolute source directory inside the app bundle. */
  sourceDir: string;
  /** Set when the bundled manifest is unreadable; the card then offers no install. */
  error: string | null;
}

export interface PluginTrustedKeyView {
  keyId: string;
  label: string;
  addedAt: string;
  publicKey: string;
  /** Installed plugins currently signed by this key. */
  pluginIds: string[];
}

export interface PluginTemplateView {
  id: PluginTemplateId;
  name: string;
  summary: string;
  /** `plugin` 的模板在插件页选，`app` 的只在应用页用。 */
  kind: 'plugin' | 'app';
  permissions: string[];
  providesSession: boolean;
  routeCount: number;
  /**
   * 应用模板自带的 logo 与一句话说明（取自 appSpec）。
   *
   * 放在视图里是为了让「选一套模板」一步到位：用户选完名录/待办，
   * logo 和说明就已经填好，不用自己再想一个 emoji。
   */
  icon: string;
  description: string;
}

export interface PluginOverview {
  workspace: string;
  /** Absolute `<workspace>/.pilot/plugins`. */
  pluginsDir: string;
  /** Absolute `~/.pilot/apps`：应用跟人走、不跟工作区走。 */
  appsDir: string;
  plugins: PluginRecordView[];
  /** 应用：与插件分开列出、分开授权。 */
  apps: PluginRecordView[];
  /** Directories whose `plugin.json` failed validation. */
  invalid: { id: string; error: string }[];
  market: PluginMarketItem[];
  /** Plugins that ship with the app and install with one click. */
  builtin: PluginBuiltinItem[];
  /** Mini apps that ship with the app. */
  builtinApps: PluginBuiltinItem[];
  trustedKeys: PluginTrustedKeyView[];
  policy: PluginSignaturePolicy;
  templates: PluginTemplateView[];
  /**
   * 应用页「新建应用」里可选的模板（kind=app）。
   *
   * 单独一个字段而不是塞进 `templates`：插件页的下拉只该列插件模板，
   * 两页各自过滤会让「插件页出现记录本」这类错重现。
   */
  appTemplates: PluginTemplateView[];
  maxPlugins: number;
}

export interface PluginCreateInput {
  /**
   * `plugin` 写到一个用户自己选的目录；`app` 应用写到
   * `~/.pilot/apps/<id>`（全局，与当前工作区无关），因此 targetDir 可以留空。
   */
  kind?: 'plugin' | 'app';
  /**
   * Workspace the renderer is showing. 插件用它定位 `.pilot/plugins`；
   * 应用只看 `~/.pilot/apps`，所以这个字段对应用页只是兼容参数。
   */
  workspacePath?: string;
  /** Directory the user picked; must be empty or not exist yet. */
  targetDir: string;
  id: string;
  name: string;
  description: string;
  template: PluginTemplateId;
  /**
   * 应用形态，仅 `kind: 'app'` 有效：
   * `mini` 小程序（声明式页面，手机端与内置浏览器都按 app.json 渲染）；
   * `web` 网页应用（自带 HTML，在浏览器或内置浏览器里打开）。缺省 `mini`。
   */
  appType?: AppSpecType;
  /** Sign with a fresh key pair stored in `<targetDir>/.keys`. */
  sign: boolean;
}

export interface PluginCreateResult {
  dir: string;
  id: string;
  /** Files written, relative to `dir`. */
  files: string[];
  signed: boolean;
  keyId: string | null;
  /** Vendor public key, so the user can paste it into another workspace. */
  publicKey: string | null;
  privateKeyFile: string | null;
  publicKeyFile: string | null;
  signature: PluginSignatureView | null;
}

export interface PluginInstallInput {
  sourceDir: string;
  /** Add the signer's public key to this workspace's trust store. */
  trust?: boolean;
  /** Public key pasted by the user when the folder carries no `.keys/`. */
  publicKey?: string;
  /** Replace an already installed plugin with the same id. */
  force?: boolean;
  label?: string;
}

/** 本机依赖的三种探针；与 main/plugins/manifest.ts 的 PluginRequirementKind 保持一致。 */
export type PluginRequirementKind = "command" | "dockerImage" | "tcp";

/** 安装后宿主替插件检查到的一条本机依赖。nil 字段不会出现，null 表示“没有提示”。 */
export interface PluginRequirementCheck {
  kind: PluginRequirementKind;
  /** 命令名 / 镜像引用 / `host:port`。 */
  target: string;
  label: string;
  /** 不满足时该执行的下一步。 */
  hint: string | null;
  ok: boolean;
  /** 不满足的原因，满足时为 null。 */
  detail: string | null;
}

export interface PluginInstallResult {
  id: string;
  /** Where the plugin was copied to. */
  dir: string;
  /** 这次是覆盖已安装的旧副本（内置插件更新），而不是第一次安装。 */
  updated?: boolean;
  signature: PluginSignatureView;
  trustedKey: PluginTrustedKeyView | null;
  /** 装完立刻探测的本机依赖；插件没声明就是空数组。 */
  requires?: PluginRequirementCheck[];
}

/** 资源包里要带走的一条：插件或应用，按 id 指认。 */
export interface ResourceRef {
  kind: "plugin" | "app";
  id: string;
}

/** 插件 / 应用导出的结果：`items` 是 `plugin/<id>` 这样的条目路径。 */
export interface ResourceExportResult {
  path: string;
  count: number;
  bytes: number;
  items: string[];
  /** 被跳过的文件或条目（体积/数量超限、目录不存在）。 */
  skipped: string[];
}

/** 导入结果：装进去的条目，以及失败条目与原因。 */
export interface ResourceImportResult {
  imported: { kind: "plugin" | "app"; id: string; dir: string }[];
  failed: { source: string; error: string }[];
}

/** One chat turn in the plugin assistant; system copy never leaves the main process. */
export interface PluginDraftMessage {
  role: "user" | "assistant";
  content: string;
}

export interface PluginDraftInput {
  /** What the user wants the plugin to do. */
  prompt: string;
  /** Earlier turns, oldest first; the main process trims the tail. */
  history?: PluginDraftMessage[];
  /** Optional id the model may adopt. */
  id?: string;
}

/** A generated plugin that has passed manifest and entry validation but is not on disk. */
export interface PluginDraftView {
  id: string;
  name: string;
  /** Model's explanation, shown as the assistant turn. */
  reply: string;
  manifestJson: string;
  entry: string;
  permissions: string[];
  providesSession: boolean;
  routes: PluginRouteView[];
  /** Fixes applied or clashes detected while validating. */
  warnings: string[];
  model: string;
  /** 1 means the first attempt validated; 2 means one repair round was needed. */
  attempts: number;
  durationMs: number;
}

export interface PluginDraftInstallInput {
  id: string;
  manifestJson: string;
  entry: string;
  /** Approve and enable the plugin right after writing it. Defaults to true. */
  enable?: boolean;
  /** Sign with this workspace's own key. Implied when the policy is `required`. */
  sign?: boolean;
  readme?: string;
}

export interface PluginDraftInstallResult {
  id: string;
  dir: string;
  files: string[];
  enabled: boolean;
  signed: boolean;
  overview: PluginOverview;
}

export interface PilotBridge {
  bootstrap(): Promise<BootstrapData>;
  /**
   * 内视：检查 Pilot 自己的功能模块（模型、审批、沙箱、工具、MCP、插件、
   * 存储、任务、反馈、更新）。不接收工作区路径。
   */
  selfCheck(): Promise<import("./self-check").SelfCheckReport>;
  /**
   * 导出诊断包：内视报告 + 最近日志 + 环境快照，脱敏后压成 zip 写到用户选的位置。
   * 它不会上传任何内容：发不发、发给谁由用户决定。
   */
  diagnosticsExport(
    workspacePath?: string,
  ): Promise<import("./diagnostics-bundle").DiagnosticsExportResult>;
  updateSettings(input: SettingsUpdate): Promise<SettingsView>;
  testConnection(input?: {
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    /** Use the stored key/endpoint of this judge provider. */
    providerId?: string;
  }): Promise<ConnectionTestResult>;
  /**
   * 模型名下拉的数据源：用现有密钥问厂商要一次可用模型清单。
   * 永不抛错 —— 拉不到时降级成缓存或内置清单，并在 note 里说明原因。
   */
  discoverModels(input?: ModelDiscoverInput): Promise<ModelCatalog>;
  /** Provider balance for the saved key plus local token usage and cost estimate. */
  modelBilling(refresh?: boolean): Promise<ModelBillingReport>;
  /** Provider balance for one self-evolution reviewer. */
  judgeBalance(input: JudgeBalanceInput): Promise<ModelBalanceState>;
  /** 反思：手动跑一次，返回新报告；失败抛出可读错误。 */
  reflectNow(): Promise<ReflectionReport>;
  /** 自愈记录（新的在前）。进化页用它复盘，反思/自主优化把它当信号源。 */
  selfHealRecords(): Promise<SelfHealRecord[]>;
  /** 确认一条自愈提案：开一个修复会话并把记录推到「修复中」。 */
  confirmSelfHeal(id: string): Promise<SelfHealRecord | null>;
  /** 忽略一条自愈提案：记下来，冷却窗口内不再提同一条错误。 */
  declineSelfHeal(id: string): Promise<SelfHealRecord | null>;
  /** 清空自愈记录。 */
  clearSelfHealRecords(): Promise<void>;
  /** 反思报告列表，新的在前。 */
  reflectionReports(): Promise<ReflectionReport[]>;
  clearReflectionReports(): Promise<void>;
  /** 标记一条反思结论的处理状态（open / done / dismissed），返回更新后的报告。 */
  setReflectionFindingStatus(
    reportId: string,
    findingId: string,
    status: string,
  ): Promise<ReflectionReport | null>;
  /** 用已保存的 SMTP 配置发一封测试邮件。 */
  testReflectionMail(to: string): Promise<{ ok: boolean; error?: string }>;

  /** 工作区声明式 hook 规则（`.pilot/hooks/*.md`）与命令钩子数量。 */
  hookRules(
    workspacePath: string,
  ): Promise<import("./hook-rules").HookRulesReport>;
  /** 开关一条规则：只改 frontmatter 的 enabled，返回刷新后的整份报告。 */
  setHookRuleEnabled(
    workspacePath: string,
    source: string,
    enabled: boolean,
  ): Promise<import("./hook-rules").HookRulesReport>;
  deleteHookRule(
    workspacePath: string,
    source: string,
  ): Promise<import("./hook-rules").HookRulesReport>;
  /** 新建规则；名称或正则为空、正则编译不了时返回 null。 */
  createHookRule(
    workspacePath: string,
    input: {
      name: string;
      event: import("./hook-rules").HookRuleEvent;
      pattern: string;
      action: import("./hook-rules").HookRuleAction;
      message: string;
    },
  ): Promise<import("./hook-rules").HookRuleView | null>;
  setTheme(theme: ThemeMode): Promise<void>;

  /**
   * Paint a candidate appearance in the window chrome while Settings previews
   * it; `null` restores the saved values. Nothing is persisted.
   */
  previewTheme(input: { theme: ThemeMode } | null): Promise<void>;

  /**
   * 多账号浏览器登录态：每个账号一份独立 profile 目录加一个固定 DevTools 端口，
   * 因此同平台多开不会互相顶号。`open` 已开则复用，不会换端口。
   */
  browserAccounts: {
    list(): Promise<import("./browser-accounts").BrowserAccountsSnapshot>;
    save(
      input: import("./browser-accounts").BrowserAccountInput,
    ): Promise<import("./browser-accounts").BrowserAccountsSnapshot>;
    remove(
      id: string,
      deleteProfile?: boolean,
    ): Promise<import("./browser-accounts").BrowserAccountsSnapshot>;
    bind(
      sessionId: string,
      accountId: string,
      bound?: boolean,
    ): Promise<import("./browser-accounts").BrowserBindResponse>;
    /** 本会话这个平台就用它：选一个，同平台其他号从本会话解绑。 */
    choose(
      sessionId: string,
      accountId: string,
    ): Promise<import("./browser-accounts").BrowserBindResponse>;
    open(
      id: string,
      options?: {
        url?: string;
        bindSessionId?: string;
        adopt?: boolean;
        takeOver?: boolean;
      },
    ): Promise<import("./browser-accounts").BrowserOpenResult>;
    /** 用户确认「端口上那个窗口就是本账号」后补启动标记，之后才能被复用。 */
    adopt(id: string): Promise<import("./browser-accounts").BrowserAdoptResult>;
    close(id: string): Promise<import("./browser-accounts").BrowserCloseResult>;
    /** 检查一个号登录态：打开着的窗口里是不是还是它，结论同时落盘。 */
    check(
      id: string,
    ): Promise<import("./browser-accounts").BrowserAuthCheckResponse>;
    /**
     * 一次检查本机所有已打开的号；没开的窗口跳过，不拿未知覆盖上次结论。
     *
     * 传 `maxAgeMs` 是自动检查（打开页面就认一遍）用的节流：结论够新、且已经
     * 认得出昵称的号直接跳过，界面手动点按钮时不传，永远全部重探。
     */
    checkAll(options?: import("./browser-accounts").BrowserAuthCheckAllOptions): Promise<import("./browser-accounts").BrowserAuthCheckAllResponse>;
    /** 本会话主动放开「我在操作这个窗口」，绑定关系保留。 */
    release(
      id: string,
      sessionId?: string,
    ): Promise<
      import("./browser-accounts").BrowserAccountsSnapshot & {
        released: boolean;
      }
    >;
  };

  /** Store one problem report, feature request or suggestion. */
  submitFeedback(input: FeedbackDraft): Promise<FeedbackRecord>;
  /** `workspacePath` only selects which volume is reported; nothing identifying is read. */
  submitFeedback(
    input: FeedbackDraft,
    workspacePath?: string,
  ): Promise<FeedbackRecord>;
  /** Open the folder that keeps every saved report. */
  openFeedbackFolder(): Promise<void>;

  companionStatus(): Promise<CompanionStatus>;
  setCompanionEnabled(enabled: boolean): Promise<CompanionStatus>;
  setCompanionRelay(url: string): Promise<CompanionStatus>;
  /**
   * 某个中继的公开容量（还能开多少条通道）。不传地址即官方中继。
   * 查不到（超时 / 未升级 / 非 JSON）返回 null，不是 0。
   */
  relayCapacity(url?: string): Promise<RelayCapacity | null>;
  createCompanionPairing(): Promise<CompanionPairing>;
  /** Answer a pending phone request; false when it already timed out. */
  companionPairDecision(
    requestId: string,
    approved: boolean,
    role?: "host" | "client",
  ): Promise<boolean>;
  revokeCompanion(phoneId: string): Promise<CompanionStatus>;
  companionLocalUrl(): Promise<string>;
  companionAppQr(): Promise<{ url: string; qrDataUrl: string }>;
  /** 手机端可以在这些目录下新建工作区。 */
  companionRoots(): Promise<string[]>;
  addCompanionRoot(path: string): Promise<string[]>;
  removeCompanionRoot(path: string): Promise<string[]>;
  /** 本机权限自检：这台电脑上哪些系统授权没开会影响到 Pilot 的哪些能力。 */
  localPermissions(): Promise<LocalPermissionItem[]>;
  /** 在本机打开某项权限对应的系统设置页。 */
  openLocalPermission(id: LocalPermissionId): Promise<LocalPermissionOpenResult>;

  /**
   * A 端（只当界面的电脑）的远程执行机。
   *
   * 配对用 B 端生成的接入码（就是手机扫码用的那条 `pilot://pair#...`），
   * 不需要在 B 端为「另一台 Pilot 接入」另开开关。凭据只存主进程。
   */
  remoteHosts(): Promise<RemoteHostView[]>;
  /** 已允许反控本机的 Pilot（被控端视角，见 `RemoteReversePeer`）。 */
  remoteReversePeers(): Promise<RemoteReversePeer[]>;
  pairRemoteHost(linkText: string, name?: string): Promise<RemoteHostView>;
  /** 唯一码直连：9 位唯一码 + 当前 6 位动态密码。 */
  pairRemoteHostByCode(code: string, password: string, name?: string): Promise<RemoteHostView>;
  /**
   * 给一台没有界面的被控端（`pilot serve`）出一张登记码。
   *
   * 被控端执行 `pilot remote enroll <码>` 之后，这台电脑会收到一条
   * `remote.enroll_request`，由 `decideRemoteEnroll` 批准；批准的那一刻就完成
   * 配对并落库，不需要人再手工粘贴一次接入码。
   */
  createRemoteEnrollInvite(): Promise<RemoteEnrollInvite>;
  pendingRemoteEnroll(): Promise<RemoteEnrollAsk | null>;
  decideRemoteEnroll(requestId: string, approved: boolean): Promise<RemoteHostView | null>;
  /**
   * 反向的一步：本机主动要求被另一台 Pilot 控制。
   *
   * 与 `pilot remote enroll <登记码>` 是同一条协议、同一个实现——命令行节点
   * 只是没有窗口，不代表只有它能发起被控。控制端批准后会用本机这次登记的
   * 接入码反连回来，本机不再需要有人点第二次确认。
   */
  enrollSelfToController(invite: string, name?: string): Promise<RemoteEnrollSelfResult>;
  /** 取消本机那条还在等对方批准的登记。 */
  cancelRemoteEnrollSelf(): Promise<boolean>;
  connectRemoteHost(id: string): Promise<RemoteHostView>;
  disconnectRemoteHost(id: string): Promise<RemoteHostView>;
  removeRemoteHost(id: string): Promise<RemoteHostView[]>;
  /** 反控开关：请求被控端写入 `reverse.set`，成功后一并落盘用于重启回显。 */
  setRemoteReverse(id: string, enabled: boolean): Promise<RemoteHostView>;
  /** 给这台远程电脑改名（只改本机显示名；传空字符串恢复对端自报的设备名）。 */
  renameRemoteHost(id: string, name: string): Promise<RemoteHostView>;
  /** 在本机应用内打开到这台已连接远程电脑的终端：局域网直连优先，连不上再经中继。 */
  openRemoteSshTerminal(id: string): Promise<RemoteSshTerminalResult>;
  /** 内嵌终端面板挂好后调用：补发此前缓冲的输出，之后的输出实时推过来。 */
  attachRemoteTerminal(sessionId: string): Promise<void>;
  /** 向内嵌终端写入用户输入（按键文本原样透传）。 */
  writeRemoteTerminal(sessionId: string, data: string): Promise<void>;
  /** 关闭内嵌终端会话。 */
  closeRemoteTerminal(sessionId: string): Promise<void>;
  /** 最近一次「打开 SSH 终端」失败后，对端可执行的修复动作；没有则 null。 */
  remoteSshFix(id: string): Promise<RemoteSshFix | null>;
  /** 让这台远程电脑打开系统授权设置页（macOS「共享」/ Windows「可选功能」）。 */
  openRemoteSshSettings(id: string): Promise<RemoteSshSettingsResult>;
  /** 远程会话 + 工作区快照（与手机端用同一个 `sessions.list`，这里已收窄形状）。 */
  remoteSessions(id: string): Promise<RemoteHostSnapshot>;
  remoteWorkspaces(id: string): Promise<RemoteWorkspaceSnapshot>;
  openRemoteSession(
    id: string,
    sessionId: string,
  ): Promise<{ session: unknown; history: unknown }>;
  sendRemoteMessage(
    id: string,
    sessionId: string,
    content: string,
    options?: { images?: unknown; references?: unknown },
  ): Promise<unknown>;
  stopRemoteSession(id: string, sessionId: string): Promise<unknown>;
  /** 管理面板「线上正在跑」列表的停止按钮：转发给被控端的 `chat.stop`。 */
  stopRemoteRunningSession(id: string, sessionId: string): Promise<unknown>;
  /** 删除远程会话：转发给被控端的 `sessions.delete`，成功与否由对端决定。 */
  deleteRemoteSession(id: string, sessionId: string): Promise<unknown>;
  createRemoteSession(id: string, workspacePath: string): Promise<RemoteCreatedSession>;
  /**
   * 远程桌面：在独立窗口里打开这台主机。返回 true 表示已经开了窗口；
   * 网页版没有应用窗口，返回 false，调用方退回页内浮层。
   */
  openRemoteDesktop(id: string): Promise<boolean>;
  /** 远程桌面：对端 `remote-desktop` 插件是否已就绪（两端都装并启用才能开）。 */
  remoteDesktopStatus(id: string): Promise<RemoteDesktopStatus>;
  /** 远程桌面：取一帧画面（JPEG data URL），经已建立的 Pilot 连接返回。 */
  remoteDesktopScreen(
    id: string,
    options?: { maxWidth?: number; quality?: number; sinceId?: string },
  ): Promise<RemoteDesktopFrame>;
  /** 远程桌面：把一次鼠标/键盘事件转给对端注入（坐标是被控端逻辑屏幕坐标）。 */
  remoteDesktopInput(id: string, event: RemoteDesktopInputEvent): Promise<{ ok: boolean }>;

  pickFolder(title?: string): Promise<string | null>;
  /**
   * 改默认工作区位置：把旧目录内容复制到新目录，文件数校验一致后才切换设置。
   * 返回真正生效的新路径；有任务在跑或目标非空时会抛错，设置保持原样。
   */
  migrateDefaultWorkspace(target: string): Promise<string>;
  /**
   * 把一个工作区导出成 `.zip` 包（会话、设置、文件、可选密钥）。
   *
   * `scope` 缺省时用 `DEFAULT_PACK_SCOPE`；`secrets` 依赖 `settings`。
   * 用户取消保存对话框时返回 `{ path: null, manifest: null, secretCount: 0 }`。
   */
  exportWorkspacePack(
    workspacePath: string,
    scope?: Partial<WorkspacePackScope>,
  ): Promise<WorkspacePackExportResult>;
  /**
   * 预估导出包有多大：只扫目录、不写文件，按当前勾选范围算。
   *
   * 压缩率是实测后的估值（文本 0.4、已压缩格式按原大），只用于界面提示，
   * 不是精确值；真实字节数在导出完成后由 `exportWorkspacePack` 的 manifest 给出。
   */
  estimateWorkspacePack(
    workspacePath: string,
    scope?: Partial<WorkspacePackScope>,
  ): Promise<WorkspacePackEstimate>;
  /**
   * 导入一个 `.pilotpack.zip`：先选包，再选落地目录（`targetPath` 传了就不再问）。
   * 密钥由主进程重新用 safeStorage 加密，包内明文不会留在磁盘上。
   */
  importWorkspacePack(targetPath?: string): Promise<WorkspacePackImportResult>;
  openWorkspace(
    path: string,
    /** 工作区显示名。应用目录（`~/.pilot/apps/<id>`）传应用名，侧栏就不会只剩一个 id。 */
    displayName?: string,
  ): Promise<{ workspace: WorkspaceSummary; sessions: SessionSummary[] }>;
  removeWorkspace(path: string): Promise<void>;
  /** 给单个任务指定会话模型；空串清除，回到全局设置。 */
  setSessionModel(sessionId: string, modelId: string): Promise<SessionSummary>;
  openWorkspaceFolder(path: string): Promise<void>;
  /** Resolve (and on first use copy) a workspace holding Pilot's own source. */
  prepareSelfSource(): Promise<SelfSourceResult>;

  listSessions(workspacePath: string): Promise<SessionSummary[]>;
  getSession(sessionId: string): Promise<Session | null>;
  getSessionPage(
    sessionId: string,
    before?: string,
    limit?: number,
    options?: SessionPageOptions,
  ): Promise<SessionPage | null>;
  /** Execution steps of one run, for a box whose page skipped them. */
  getSessionProcess(
    sessionId: string,
    runId: string,
    limit?: number,
  ): Promise<StoredMessage[]>;
  getSessionAround(
    sessionId: string,
    messageId: string,
    limit?: number,
  ): Promise<SessionPage | null>;
  getSessionTranscript(sessionId: string): Promise<string>;
  /** 最新一轮运行的人读报告；这一轮还没有 run 记录时为 null。 */
  sessionReport(sessionId: string): Promise<SessionReport | null>;
  /** 保存报告为 Markdown，返回写入路径；用户取消时为 null。 */
  saveSessionReport(sessionId: string): Promise<string | null>;
  /** Copy text through the main process (works without renderer permissions). */
  writeClipboard(text: string): Promise<boolean>;
  /** Read the clipboard through the main process (terminal paste). */
  readClipboard(): Promise<string>;
  searchMessages(
    query: string,
    limit?: number,
    filter?: MessageSearchFilter,
  ): Promise<MessageSearchHit[]>;
  /** Session knowledge base: instruction→reply pairs, newest first page. */
  knowledgePairs(
    sessionId: string,
    query?: string,
    limit?: number,
  ): Promise<KnowledgePairsResult>;
  /** External links this session mentions, newest first, from its transcript. */
  sessionLinks(sessionId: string): Promise<SessionLink[]>;
  /**
   * 所有会话的链接汇总，左下角「全局链接」用一次调用取全量。
   * 逐会话调用 `sessionLinks` 会在会话多时打上百次 IPC。
   */
  allSessionLinks(): Promise<SessionLinkGroup[]>;
  /** 所有会话产出的办公文档（Word / Excel / PowerPoint / PDF），同样一次取全量。 */
  allSessionDocuments(): Promise<SessionDocumentGroup[]>;
  /** Tools a run in this workspace could be offered, from every source. */
  toolsCatalog(sessionId: string): Promise<ToolCatalogEntry[]>;
  /** 同一个工具箱，但按工作区汇总所有会话的调用次数（左下角「工具」用）。 */
  toolsCatalogForWorkspace(workspacePath: string): Promise<ToolCatalogEntry[]>;
  /**
   * 这个工作区里的技能清单（`.pilot/skills/<名称>/SKILL.md`）。
   * 只带摘要与字数，正文按需用 readSkill 取，免得一次传回几十份 24 KB 文档。
   */
  skillsList(workspacePath: string): Promise<SkillListItem[]>;
  /**
   * 在系统文件管理器里打开全局技能目录（userData/skills）：放进去的技能每个
   * 工作区都能用，与工作区同名时工作区胜。目录不存在会先创建。
   */
  openGlobalSkillsDir(): Promise<string>;
  /** 一份技能的完整正文；名称不存在时返回 null。 */
  readSkill(workspacePath: string, name: string): Promise<SkillDetail | null>;
  /**
   * 技能库：随包内置的官方技能 + 远程索引（可信域名、SHA-256 登记）。
   * 只读，不会改工作区；安装要再调 installSkill。
   */
  skillsMarket(workspacePath: string): Promise<SkillMarketView>;
  /** 从技能库安装/更新一条技能到用户级技能目录（`~/.pilot/skills/<name>/SKILL.md`），一次安装所有工作区可用。 */
  installSkill(
    workspacePath: string,
    name: string,
    overwrite?: boolean,
  ): Promise<SkillInstallResult>;
  /**
   * 导入外部技能：`.md` / `.mdc` / `.txt` / `.zip` 或整个技能目录都可以。
   *
   * 不传 `paths` 时弹系统文件框让用户选；传了就按给定路径直接导（覆盖重试、
   * 命令行与测试都走这条）。导入时会先做兼容处理再重写成标准 SKILL.md，所以
   * 名字被规范化、缺 description 的情况都会在 `imported[].notes` 里说明。
   * 返回 null 表示用户取消了文件选择。
   */
  importSkills(
    workspacePath: string,
    options?: { paths?: string[]; overwrite?: boolean; scope?: "workspace" | "global" },
  ): Promise<SkillImportResult | null>;
  /**
   * 把技能导出成一个 zip（每条一个目录，`<name>/SKILL.md` 加附属文件）。
   * 不传 `names` 表示导出当前可见的全部技能；返回 null 表示用户取消了保存。
   */
  exportSkills(
    workspacePath: string,
    names?: string[],
  ): Promise<SkillExportResult | null>;
  /**
   * 在面板里直接新建或编辑一条技能，不用开对话。
   *
   * 与模型侧的 `create_skill` 走同一套校验与落盘：`mode=create` 遇到同名技能会
   * 报错而不是默默覆盖，`mode=edit` 才是替换当前这一条。
   */
  saveSkill(workspacePath: string, input: SkillSaveInput): Promise<SkillListItem>;
  /**
   * 全部节点与功能的模型提示词：当前文本、触发条件、源码位置与变更历史。
   * 调用本身会顺手记录一次快照，因此打开设置页就等于「这一刻的版本已留档」。
   */
  promptsCatalog(): Promise<PromptView[]>;
  createSession(workspacePath: string): Promise<Session>;
  /** Record which session the window has open, so a restart restores the same one. */
  activateSession(sessionId: string): Promise<void>;
  /**
   * 一轮跑完但用户没在看这个会话：留一条应用内提醒（侧栏徽标 + 顶部提示条），
   * 不弹框、不发系统通知。`failed` 决定徽标文案是「失败待查看」。
   * 返回该会话所属工作区：后台跑完的会话可能不在当前打开的工作区里，
   * 调用方需要按它刷新对应列表，否则徽标刷在别的工作区上。
   */
  markSessionUnread(sessionId: string, failed: boolean): Promise<string | undefined>;
  /** 用户打开该会话：提醒消失。 */
  clearSessionUnread(sessionId: string): Promise<void>;
  /**
   * 上报「跑完待查看」总数（本机 + 远程会话）。主进程用它画窗口标题前缀与托盘
   * 提示，并在窗口不在前台时闪一下任务栏——同样不弹框。
   */
  setUnreadCount(count: number): Promise<void>;
  /** Create a read-only review session over explicit roots and session scope. */
  createReviewSession(input: ReviewSessionInput): Promise<Session>;
  /** Turn a recorded review report into a normal coding/fix session. */
  handoffReview(sessionId: string): Promise<Session>;
  /** 模块自检：当前设置、最近报告与历史。 */
  moduleCheckState(): Promise<ModuleCheckState>;
  /** 列出当前工作区里可勾选的自检模块。 */
  moduleCheckDiscover(): Promise<ModuleTarget[]>;
  /** 立即对选中模块跑一次自检；不传则扫描全部模块。 */
  moduleCheckRun(moduleIds?: string[]): Promise<ModuleCheckReport>;
  moduleCheckSettings(
    input: Partial<ModuleCheckSettings>,
  ): Promise<ModuleCheckState>;
  /**
   * 用户审核后确认：勾选的风险点会变成一条**改造提案**。
   *
   * `selfModify` 必须由用户显式勾选；不传（或为 false）时只落提案、不建会话、
   * 不改任何文件。只有 `selfModify: true` 才会创建编码会话改自身源码，
   * 会话结束后自动重跑自检刷新提案。
   */
  moduleCheckAccept(input: {
    reportId: string;
    riskIds: string[];
    selfModify?: boolean;
  }): Promise<{
    sessionId?: string;
    prompt: string;
    queued: boolean;
    selfModify: boolean;
    proposalId: string;
  }>;
  /**
   * 自主优化闭环：当前设置、最近一轮与历史轮数。
   *
   * 只读采样与出清单永远不产生费用、不碰文件；只有显式打开 `enabled` + `apply`
   * 且预算与冷却都允许时，一轮才会创建一个普通会话。
   */
  supervisorState(): Promise<SupervisorState>;
  /** 立即跑一轮（手动触发），返回本轮报告。 */
  supervisorRun(): Promise<SupervisorRound>;
  supervisorSettings(
    input: Partial<SupervisorSettings>,
  ): Promise<SupervisorState>;
  /**
   * 超级 Pilot：主引擎坏掉时的独立应急通道。
   *
   * 打开的是另一个窗口（同一个 preload），数据面与运行器都是另一套，不受主引擎的
   * 回退点串行门、副线队列与审批队列影响。它只能修自己，不能改业务数据。
   */
  super: {
    open(): Promise<{ ok: boolean; windowId?: number }>;
    status(): Promise<import("./super").SuperPilotStatusReply>;
    messages(): Promise<import("./super").SuperPilotMessage[]>;
    send(prompt: string): Promise<{ ok: boolean; error?: string }>;
    cancel(): Promise<{ ok: boolean }>;
    reset(): Promise<{ ok: boolean; sessionId: string }>;
    rescue(): Promise<
      import("./super").SuperPilotRescueResult | { error: string }
    >;
    onEvent(listener: (event: RunEvent) => void): () => void;
  };
  deleteSession(sessionId: string): Promise<void>;
  updateSession(
    sessionId: string,
    input: { title?: string; approvalMode?: ApprovalMode; favorite?: boolean },
  ): Promise<SessionSummary>;

  sendMessage(
    sessionId: string,
    content: string,
    delivery: MessageDelivery,
    options?: MessageOptions,
  ): Promise<SendMessageResult>;
  pickImages(): Promise<string[]>;
  /** Copy files picked on this computer into the workspace, newest last. */
  pickFiles(workspacePath: string): Promise<WorkspaceUploadFile[]>;
  /**
   * 拖拽或粘贴上传：有磁盘路径的只传路径，没有路径的传字节，
   * 两者都会落在工作区的 uploads/ 目录。
   */
  uploadFiles(
    workspacePath: string,
    input: UploadBatch,
  ): Promise<WorkspaceUploadFile[]>;
  /** 把剪贴板里的一张图片压成可以随消息发送的 data URL。 */
  pasteImage(input: { name?: string; data: ArrayBuffer }): Promise<string>;
  /** 问 Chromium 要拖拽/粘贴来的 File 的真实磁盘路径；虚拟文件返回空串。 */
  pathForFile(file: unknown): string;
  cancelRun(sessionId: string): Promise<void>;
  pauseRun(sessionId: string): Promise<void>;
  continueRun(sessionId: string): Promise<SendMessageResult>;
  removeQueueItem(sessionId: string, taskId: string): Promise<void>;
  insertQueueItem(sessionId: string, taskId: string): Promise<void>;
  updateQueueItem(
    sessionId: string,
    taskId: string,
    content: string,
    attachments?: { images?: unknown; references?: unknown },
  ): Promise<void>;
  convertQueueItemToTodo(
    sessionId: string,
    taskId: string,
  ): Promise<TodoItem | null>;
  decideApproval(
    callId: string,
    approved: boolean,
    reason?: string,
    remember?: boolean,
  ): Promise<void>;

  /** Edit an earlier user message and regenerate everything after it. */
  editMessage(
    sessionId: string,
    messageId: string,
    content: string,
  ): Promise<void>;
  /** Delete a final user instruction that has not received a reply yet. */
  deleteMessage(sessionId: string, messageId: string): Promise<void>;
  /** Drop the last answer and run the same user message again. */
  regenerate(sessionId: string): Promise<void>;
  /** Retry a failed or interrupted run from its last user message. */
  retryRun(sessionId: string): Promise<void>;

  projectInstructions(workspacePath: string): Promise<ProjectInstructionFile[]>;

  reviewSessionChanges(sessionId: string): Promise<SessionChange[]>;
  revertSessionFile(
    sessionId: string,
    path: string,
  ): Promise<RevertChangeResult>;
  /** 本会话已留的行级评论，最近的在前。 */
  listChangeComments(sessionId: string): Promise<ChangeComment[]>;
  /** 在 diff 的某一行上留评论；锚点是路径 + 行原文 + 同文本序号，不是行号。 */
  addChangeComment(
    sessionId: string,
    input: {
      path: string;
      line: string;
      side: ChangeCommentSide;
      occurrence: number;
      text: string;
    },
  ): Promise<ChangeComment>;
  removeChangeComment(sessionId: string, commentId: string): Promise<void>;

  forkSession(sessionId: string): Promise<Session>;
  getSessionArtifacts(sessionId: string): Promise<SessionArtifact[]>;

  /**
   * 仍在运行的长驻进程。会话结束后它们不会消失，只有模型调用
   * stop_process、用户点关闭、或 Pilot 退出的时候才结束。
   */
  listProcesses(sessionId?: string): Promise<RunningProcessSummary[]>;
  /**
   * 用户手动关闭一个进程。主进程会顺便告诉智能体（它下一步就能看到），
   * 返回关闭后仍在运行的列表。
   */
  stopProcess(processId: string, sessionId?: string): Promise<RunningProcessSummary[]>;
  /**
   * 进程详情的输出尾部。只读，不改变进程状态；跨会话也能读，与进程条
   * 本身是 Pilot 级清单保持一致。
   */
  processOutput(
    processId: string,
    tailLines?: number,
  ): Promise<RunningProcessOutput>;

  sandboxStatus(): Promise<SandboxStatus>;
  /** Host environment facts; `workspacePath` only selects which volume is measured. */
  systemInfo(workspacePath?: string): Promise<SystemInfo>;
  /**
   * Live CPU / memory / disk load for the top-bar meters. Takes a ~120ms CPU
   * sample, so the caller polls it on its own cadence instead of on render.
   * `workspacePath` only selects which volume is measured.
   */
  resourceUsage(workspacePath?: string): Promise<ResourceUsage>;
  /**
   * 应用日志（已脱敏的元数据记录，不含正文）。`limit` 为最近条数，上限 2000。
   * 日志目录不可读时返回空数组，不抛错。
   */
  recentLogs(limit?: number): Promise<AppLogView[]>;
  /** 当前日志目录的绝对路径；日志还没初始化时返回空字符串。 */
  logDir(): Promise<string>;
  /** 在文件管理器里打开日志目录。 */
  openLogs(): Promise<void>;
  /**
   * 客户端运行状态的只读快照：事件循环健康、副线队列、进行中的运行、日志聚合。
   * 设置页「运行日志」用它一次拿全，不另开轮询。
   */
  diagnosticsSnapshot(limit?: number): Promise<DiagnosticsSnapshot>;
  /** 渲染进程未捕获异常转发给主进程写日志。 */
  reportRendererError(input: {
    summary: string;
    stack?: string;
    source?: string;
  }): Promise<void>;
  listCheckpoints(sessionId: string): Promise<Checkpoint[]>;
  /**
   * 预览这个工作区的下一次快照会覆盖什么；只读，不写任何文件。
   * 传入 `options` 时按还没保存的草稿计算（设置页把「切到仅源码会少存多少」摆出来），
   * 省略则用已保存的快照设置。
   */
  previewCheckpoints(
    workspacePath: string,
    options?: { ignore?: readonly string[]; scope?: CheckpointScope },
  ): Promise<CheckpointPreview>;
  createCheckpoint(sessionId: string, label?: string): Promise<Checkpoint>;
  restoreCheckpoint(
    sessionId: string,
    checkpointId: string,
    mode: CheckpointRestoreMode,
  ): Promise<CheckpointRestoreResult>;

  /** `null` means the built-in quick prompts have never been customized. */
  quickCommands(): Promise<QuickCommand[] | null>;
  saveQuickCommands(items: QuickCommandInput[]): Promise<QuickCommand[]>;
  /**
   * 收藏的会话，跨工作区，最近更新在前。任务资源里的「会话收藏」与侧栏星标共用它。
   * 收藏状态本身存在会话记录上（`SessionSummary.favorite`），这里只是汇总视图。
   */
  favoriteSessions(): Promise<SessionSummary[]>;
  /** 收藏的文件，按收藏时间倒序；还没收藏过时空数组。 */
  favoriteFiles(): Promise<FavoriteFile[]>;
  /** 新增一条收藏：同一工作区同一路径重复收藏只刷新时间，不产生第二条。 */
  addFavoriteFile(input: FavoriteFileInput): Promise<FavoriteFile[]>;
  removeFavoriteFile(id: string): Promise<FavoriteFile[]>;

  /** 专员面板：全部职责记录 + 各自工作台会话；每次改动都拿回整份快照。 */
  specialists(): Promise<SpecialistsSnapshot>;
  /** 新建或按 `id` 合并更新一条记录（没传的字段保持原值）。 */
  saveSpecialist(input: SpecialistInput): Promise<SpecialistsSnapshot>;
  removeSpecialist(id: string): Promise<SpecialistsSnapshot>;
  /** 打开（必要时建出）专员工作台，返回要切过去的工作区与会话。 */
  openSpecialistDesk(id: string): Promise<SpecialistDesk>;
  /** 把专员挂到指定会话（传空串解绑）。 */
  bindSpecialist(id: string, sessionId: string): Promise<SpecialistsSnapshot>;

  /**
   * 专员派出去的任务，新的在前；不传 specialistId 则返回全部。
   *
   * 每条都带落点会话此刻的状态（跑着/暂停/跑完/失败），主进程现算，
   * 所以看板不需要再去每个工作区拉一遍会话列表。
   */
  specialistDispatches(specialistId?: string): Promise<SpecialistDispatchView[]>;
  /** 记一条已发出去的派单，返回该专员的最新列表。 */
  recordSpecialistDispatch(input: SpecialistDispatchInput): Promise<SpecialistDispatchView[]>;
  removeSpecialistDispatch(id: string, specialistId?: string): Promise<SpecialistDispatchView[]>;
  /** 清空某个专员的派单历史。 */
  clearSpecialistDispatches(specialistId: string): Promise<SpecialistDispatchView[]>;
  /** 取消一条派单：停掉落点会话当前 run，并把这条记录标成已回报。 */
  cancelSpecialistDispatch(id: string, specialistId?: string): Promise<SpecialistDispatchView[]>;
  /** 重新登记一条派单并投到原落点；原落点没了或就是工位会话时改投专员的普通会话。 */
  redispatchSpecialistDispatch(id: string, specialistId?: string): Promise<SpecialistDispatchView[]>;
  /** 清理遗留记录：落点会话已不存在，或已回报超过 7 天；返回清理后的列表。 */
  cleanupSpecialistDispatches(specialistId?: string): Promise<SpecialistDispatchView[]>;
  /**
   * 专员此刻的资源余量：上限 / 在跑 / 排队 / 余量。
   *
   * 不存盘、由主进程现算（判据是 `agent/specialist-capacity.ts`）：渲染层自己
   * 数一遍派单状态，两边算法迟早跑偏。
   */
  specialistCapacity(specialistId: string): Promise<SpecialistCapacity>;

  listScheduledTasks(sessionId: string): Promise<ScheduledTask[]>;
  /** 所有会话的定时任务，用于左下角「定时」总览。 */
  allScheduledTasks(): Promise<ScheduledTaskGroup[]>;
  addScheduledTask(
    sessionId: string,
    input: ScheduledTaskInput,
  ): Promise<ScheduledTask>;
  updateScheduledTask(
    sessionId: string,
    taskId: string,
    input: Partial<ScheduledTaskInput> & { enabled?: boolean },
  ): Promise<ScheduledTask>;
  removeScheduledTask(sessionId: string, taskId: string): Promise<void>;
  /** Turn a pending todo into a scheduled task and remove the todo. */
  convertTodoToSchedule(
    sessionId: string,
    todoId: string,
    input: ScheduledTaskInput,
  ): Promise<ScheduledTask>;
  /** Move a scheduled task back into the session's todo list. */
  convertScheduledTaskToTodo(
    sessionId: string,
    taskId: string,
  ): Promise<TodoItem>;

  listTodos(sessionId: string): Promise<TodoItem[]>;

  /**
   * 分批计划：读、写、推进。写与推进都由主进程负责启动下一批，界面只发指令，
   * 所以关掉窗口再打开，进度仍在磁盘上。
   */
  listBatches(sessionId: string): Promise<BatchPlan | null>;
  /** 用一份新计划替换旧计划（旧进度作废）；不自动开始。 */
  saveBatches(
    sessionId: string,
    input: BatchPlanInput,
  ): Promise<BatchPlan | null>;
  /** 开始跑第一个 pending 批次，返回实际启动的那一批。 */
  startNextBatch(sessionId: string): Promise<BatchItem | null>;
  /** 重试指定批次：failed/skipped 回到 pending 并立即启动。 */
  retryBatch(sessionId: string, batchId: string): Promise<BatchItem | null>;
  skipBatch(sessionId: string, batchId: string): Promise<BatchPlan | null>;
  /** 停止自动推进；正在跑的那一轮不会被打断。 */
  stopBatches(sessionId: string): Promise<BatchPlan | null>;
  /** 重新打开/关闭自动推进：关掉只是不自动起下一批，正在跑的那一轮不打断。 */
  setBatchAutoAdvance(sessionId: string, autoAdvance: boolean): Promise<BatchPlan | null>;
  clearBatches(sessionId: string): Promise<void>;
  /** 工作区里所有会话的待办，用于左侧「全部待办」面板。 */
  allTodos(): Promise<TodoGroup[]>;
  addTodo(
    sessionId: string,
    text: string,
    clientId?: string,
    priority?: TodoPriority,
    attachments?: { images?: unknown; references?: unknown },
  ): Promise<TodoItem>;
  updateTodo(
    sessionId: string,
    todoId: string,
    text: string,
    priority?: TodoPriority,
    attachments?: { images?: unknown; references?: unknown },
  ): Promise<TodoItem>;
  /** 只改优先级，不动内容。 */
  setTodoPriority(
    sessionId: string,
    todoId: string,
    priority: TodoPriority,
  ): Promise<TodoItem>;
  removeTodo(sessionId: string, todoId: string): Promise<void>;
  clearSentTodos(sessionId: string): Promise<void>;
  sendTodo(
    sessionId: string,
    todoId: string,
  ): Promise<SendMessageResult & { todo: TodoItem }>;
  sendAllTodos(sessionId: string): Promise<{ sent: number; failed: number }>;

  getWorkspaceDetail(path: string): Promise<WorkspaceDetail>;
  /**
   * 写一条记忆。`scope: 'global'` 写进跟着人走的那一层（userData/memory.json），
   * 省略或 `project` 写进当前工作区。
   */
  addMemory(path: string, content: string, scope?: "global" | "project"): Promise<MemoryEntry>;
  deleteMemory(path: string, memoryId: string, scope?: "global" | "project"): Promise<void>;
  /** 跨工作区的用户画像：长期偏好与使用习惯（userData/user-profile.json）。 */
  getUserProfile(): Promise<UserProfile>;
  setUserProfileEnabled(enabled: boolean): Promise<UserProfile>;
  addUserProfileFact(input: {
    kind: UserProfileKind;
    content: string;
  }): Promise<UserProfile>;
  removeUserProfileFact(id: string): Promise<UserProfile>;
  clearUserProfileFacts(): Promise<UserProfile>;
  setFeedback(
    sessionId: string,
    runId: string,
    rating: "up" | "down",
    note?: string,
  ): Promise<void>;
  reflectRun(sessionId: string, runId: string): Promise<MemoryEntry[]>;

  proposeEvolution(path: string): Promise<ProfileVersion>;
  /** Run the full propose → review → apply loop once. */
  runSystemEvolution(path: string): Promise<EvolutionCycle>;
  /** Ask the loop to improve its own policy (thresholds, cadence, focus). */
  improveEvolutionFlow(): Promise<EvolutionPolicyVersion | null>;
  rollbackEvolutionPolicy(): Promise<EvolutionPolicyVersion | null>;
  /** 清空进化历史（回合 + 退役版本）；这是唯一会删除记录的入口。 */
  clearEvolutionHistory(): Promise<void>;
  reviewProfile(path: string, profileId: string): Promise<ReviewProfileResult>;
  /** Replay the fixed benchmark under the active and the candidate profile. */
  benchmarkProfile(
    path: string,
    profileId: string,
  ): Promise<ProfileBenchmarkReport>;
  activateProfile(
    path: string,
    profileId: string,
    force?: boolean,
  ): Promise<ProfileVersion>;
  rollbackProfile(path: string): Promise<ProfileVersion | null>;
  deleteProfile(path: string, profileId: string): Promise<void>;

  /** Generalize a workspace profile into a global candidate. */
  promoteProfile(path: string, profileId: string): Promise<ProfileVersion>;
  /**
   * Merge the active profiles of several workspaces into one global candidate.
   * The result is a draft; nothing is enabled automatically.
   */
  synthesizeGlobalProfile(paths: string[]): Promise<ProfileVersion>;
  /**
   * Create a Simplified-Chinese draft copy of a workspace or global profile.
   * The active version is left untouched; the copy must be reviewed again.
   */
  localizeProfile(
    scope: "workspace" | "global",
    path: string,
    profileId: string,
  ): Promise<ProfileVersion>;
  /**
   * Write or rewrite the plain-language explanation of a draft, so a user who
   * does not read rules or scores can still decide whether to enable it.
   */
  explainProfile(
    scope: "workspace" | "global",
    path: string,
    profileId: string,
  ): Promise<ProfileVersion>;
  /** Compare the global candidate against the global version in use. */
  benchmarkGlobalProfile(profileId: string): Promise<ProfileBenchmarkReport>;
  reviewGlobalProfile(profileId: string): Promise<ReviewProfileResult>;
  activateGlobalProfile(
    profileId: string,
    force?: boolean,
  ): Promise<ProfileVersion>;
  rollbackGlobalProfile(): Promise<ProfileVersion | null>;
  deleteGlobalProfile(profileId: string): Promise<void>;
  /** Create the user-level PILOT.md when missing, then open it. */
  openGlobalInstructions(): Promise<string>;

  /** Generated tools for this workspace, including promoted global tools. */
  listTools(path: string): Promise<DynamicToolInfo[]>;
  setToolEnabled(
    path: string,
    source: DynamicToolSource,
    name: string,
    enabled: boolean,
  ): Promise<DynamicToolInfo[]>;
  removeTool(
    path: string,
    source: DynamicToolSource,
    name: string,
  ): Promise<DynamicToolInfo[]>;
  /** Copy a workspace tool into userData so every workspace can use it. */
  promoteTool(path: string, name: string): Promise<DynamicToolInfo[]>;

  /** Plugin market and plugin assistant (external `.pilot/plugins`). */
  plugins: {
    overview(workspace: string): Promise<PluginOverview>;
    /** Write a scaffolded plugin into a directory the user picked. */
    create(input: PluginCreateInput): Promise<PluginCreateResult>;
    install(
      workspace: string,
      input: PluginInstallInput,
    ): Promise<PluginInstallResult>;
    installMarket(workspace: string, id: string): Promise<PluginInstallResult>;
    /** Install a plugin or mini app that ships with the app. */
    installBuiltin(
      workspace: string,
      id: string,
      /** `app` 从应用包（`builtin-apps`）装，其余当插件。 */
      kind?: 'plugin' | 'app',
      /** true 时覆盖已安装的旧副本（内置插件更新）。 */
      update?: boolean,
    ): Promise<PluginInstallResult>;
    /** Ask the configured model for a plugin draft; nothing is written. */
    draft(workspace: string, input: PluginDraftInput): Promise<PluginDraftView>;
    /** Re-validate a draft and write it into `<workspace>/.pilot/plugins/<id>`. */
    draftInstall(
      workspace: string,
      input: PluginDraftInstallInput,
    ): Promise<PluginDraftInstallResult>;
    remove(workspace: string, id: string): Promise<PluginOverview>;
    setEnabled(
      workspace: string,
      id: string,
      enabled: boolean,
    ): Promise<PluginOverview>;
    /** Save the values of the manifest's `settings` entries. */
    setConfig(
      workspace: string,
      id: string,
      config: Record<string, unknown>,
    ): Promise<PluginOverview>;
    sign(workspace: string, id: string): Promise<PluginSignatureView>;
    /**
     * 设置应用的 logo（app.json 的 `icon`）：emoji / 短词，或应用目录里的图片
     * 文件名；空串恢复默认（名字首字 + 稳定配色）。
     */
    setAppIcon(workspace: string, id: string, icon: string): Promise<PluginOverview>;
    /** 选一张图片当 logo：复制进应用目录并写 app.json；取消时返回 null。 */
    pickAppIcon(workspace: string, id: string): Promise<PluginOverview | null>;
    /**
     * 给应用绑定一个 http(s) 链接（空串 = 解除）：手机端应用入口与桌面端
     * 「打开」都直达该地址，不再渲染本地页面。
     */
    setAppUrl(workspace: string, id: string, url: string): Promise<PluginOverview>;
    trust(
      workspace: string,
      publicKey: string,
      label?: string,
    ): Promise<PluginOverview>;
    untrust(workspace: string, keyId: string): Promise<PluginOverview>;
    setPolicy(
      workspace: string,
      policy: PluginSignaturePolicy,
    ): Promise<PluginOverview>;
    /** Native folder picker used by the plugin assistant and the importer. */
    pickDir(title?: string): Promise<string | null>;
    /** Show a plugin directory in the OS file manager. */
    reveal(dir: string): Promise<void>;
    /**
     * 打开一个应用：默认开内置浏览器窗口，`external` 为真时交给系统浏览器。
     * 两种类型都能用：mini 由宿主页按 app.json 渲染，web 直接读它的 HTML。
     */
    preview(
      workspace: string,
      id: string,
      options?: { title?: string; external?: boolean },
    ): Promise<{ url: string; external: boolean }>;
    /** 关掉某个应用的内置浏览器窗口。 */
    previewClose(id: string): Promise<boolean>;
    /**
     * 把勾选的一条或几条插件 / 应用导出成一个 zip（含 `pack.json` 清单），
     * 可以直接交给另一台机器的「导入」。返回 null 表示用户取消了保存。
     */
    exportPack(
      workspace: string,
      items: ResourceRef[],
      kind?: "plugin" | "app",
    ): Promise<ResourceExportResult | null>;
    /**
     * 导入一个 zip 资源包，或直接选一个含 `plugin.json` 的目录；逐条回报结果，
     * 失败的条目带原因（通常是同名 id 已存在，此时可以带 `force` 再来一次）。
     * 返回 null 表示用户取消了文件选择。
     */
    importPack(workspace: string, force?: boolean): Promise<ResourceImportResult | null>;
  };

  /** Personal fork: the user's own editable version of Pilot. */
  personalEvolution(): Promise<PersonalEvolutionState>;
  /**
   * 自升级循环的状态：候选、版本对照、正在跑的动作与输出尾部。
   * 与手机面板读的是同一个实例，两边不会各说一套。
   */
  evolveState(): Promise<import("../core/evolve").EvolveState>;
  /**
   * 触发一次自升级动作（start / writePatch / continue / merge / publish /
   * revert / worktree / clean）。参数与退出码都原样转给 `evolve-loop.mjs`，
   * 合并要求主工作区干净、发布要求已合并且闸门接受。
   */
  evolveAction(name: string, params: Record<string, unknown>): Promise<unknown>;
  /** 进化闭环的源码来源：状态、配置、同步官方基线、选择目录。 */
  selfSource: {
    status(): Promise<SourceProvenance>;
    configure(input: SelfSourceSettings): Promise<SourceProvenance>;
    sync(): Promise<SourceProvenance>;
    pick(): Promise<string | null>;
  };
  savePersonalVersion(input: PersonalVersionInput): Promise<PersonalVersion>;
  /** Write the saved snapshot back into the personal source workspace. */
  restorePersonalVersion(versionId: string): Promise<void>;
  /** Export a contribution bundle and upload it when an endpoint is configured. */
  submitPersonalVersion(
    versionId: string,
    note: string,
    evidence?: ContributionEvidence,
  ): Promise<PersonalContribution>;
  revealPersonalContribution(contributionId: string): Promise<void>;
  /** Dry-run a three-way merge of the new official baseline into the personal source. */
  preparePersonalUpgrade(): Promise<PersonalUpgradePlan>;
  /** Apply the clean parts of the merge; conflicts remain marked in the source. */
  applyPersonalUpgrade(): Promise<PersonalUpgradeResult>;
  /** Run typecheck and tests on the merged source; textual merges alone are not trusted. */
  validatePersonalUpgrade(): Promise<PersonalUpgradeReport>;
  /** Restore the backup taken immediately before the last merge. */
  rollbackPersonalUpgrade(): Promise<void>;

  /**
   * Quality gate. `evaluate` scores the current state with the configured
   * evaluation model and records a candidate; nothing is published until the
   * user decides.
   */
  qualityEvaluate(path: string): Promise<QualityState>;
  qualityDecide(
    path: string,
    candidateId: string,
    decision: "approve" | "reject",
  ): Promise<QualityState>;
  /** Package and publish an approved candidate with the configured script. */
  qualityPublish(path: string, candidateId: string): Promise<QualityState>;
  /** Re-tune metric weights now instead of waiting for the automatic pass. */
  qualityTune(path: string): Promise<QualityState>;

  listFiles(path: string, directory: string): Promise<FileNode[]>;
  previewFile(path: string, file: string): Promise<FilePreview>;
  /**
   * Export the document the user is looking at to a real file.
   *
   * The renderer hands over the HTML it already painted, so what lands on disk
   * is what is on screen; PDF and Word then only differ in the container. The
   * main process asks for a save path, so `null` means the user cancelled —
   * that is not an error and must not be surfaced as one.
   */
  exportDocument(input: DocExportRequest): Promise<string | null>;
  revealFile(path: string, file: string): Promise<void>;
  /**
   * Open one workspace file with the system application — the fallback when the
   * in-app document preview cannot draw it (legacy Office formats, encryption,
   * oversized scans). The path is jail-checked against the workspace first.
   */
  openFile(path: string, file: string): Promise<void>;
  /**
   * Open a workspace file in the system browser instead of its default handler.
   *
   * 本地 HTML 在应用内是放在受 sandbox 与 CSP 限制的 frame 里画的：脚本可以跑，
   * 但外部接口、模块 worker、需要真实 origin 的库都不工作。要看「这页在真浏览器
   * 里到底长什么样」，只能交给外部浏览器；用默认程序打开会落到用户关联的编辑器
   * 上，所以这里明确走 http(s) 那一路。
   */
  openFileInBrowser(path: string, file: string): Promise<void>;
  /**
   * Draw a Word / Excel / PowerPoint file the way the office application on
   * this machine draws it: the main process converts it to PDF and returns the
   * bytes, and the renderer shows those pages with the PDF pager. This is the
   * high-fidelity path next to the built-in parsers, which recover text but
   * lose pagination, column widths and slide layout.
   *
   * The bytes are returned over IPC instead of as a `pilot-media:` URL because
   * the PDF lands in the app cache, outside the workspace that protocol serves.
   */
  renderFile(path: string, file: string): Promise<DocumentRender>;
  /**
   * Open one workspace file in a standalone window, so reading a long report
   * never competes with the transcript (or pauses a running task).
   *
   * 第二次调用不会开第二个窗口：文件被追加成该窗口的标签页。
   */
  openDocument(workspace: string, file: string): Promise<void>;
  /** Palette a standalone document window paints itself with. */
  documentState(): Promise<DocumentWindowState>;
  /** 预览窗口当前的标签页列表；从主窗口调用时返回 null。 */
  documentTabs(): Promise<DocumentTabsView | null>;
  activateDocumentTab(index: number): Promise<DocumentTabsView | null>;
  closeDocumentTab(index: number): Promise<DocumentTabsView | null>;
  /** 标签被主进程改动（切换、关闭、新文件追加）时推送一份新列表。 */
  onDocumentTabs(listener: (view: DocumentTabsView) => void): () => void;
  closeDocument(): Promise<void>;
  /**
   * Open a link: web pages render in an in-app preview window, media files
   * play in the same window, `external: true` hands it to the system browser.
   */
  openLink(url: string, external?: boolean): Promise<void>;

  updates: {
    state(): Promise<UpdateState>;
    check(): Promise<UpdateState>;
    download(): Promise<UpdateState>;
    install(): Promise<void>;
    /** 排定「空闲重启」：任务全部结束后由主进程自动安装，返回排定后的状态。 */
    installWhenIdle(): Promise<UpdateState>;
    /** 取消已排定的空闲重启，更新仍留在待安装状态。 */
    cancelInstallWhenIdle(): Promise<UpdateState>;
    onState(listener: (state: UpdateState) => void): () => void;
    /** 升级中关窗被拦下时的提醒：界面要把进度弹框重新放到最前面。 */
    onAttention(listener: (attention: UpdateAttention) => void): () => void;
  };

  onEvent(listener: (event: RunEvent) => void): () => void;
  /** Fired when the user clicks a desktop notification. */
  onFocusSession(listener: (sessionId: string) => void): () => void;
  /** Fired when a quality notification is clicked: open the bell for this workspace. */
  onFocusQuality(listener: (workspacePath: string) => void): () => void;
}
