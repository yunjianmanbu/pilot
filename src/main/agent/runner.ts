import { createHash, randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, normalize, resolve } from 'node:path'
import type { BrowserWindow } from 'electron'
import type {
  AgentMessage,
  AgentToolDefinition,
  ApprovalMode,
  ApprovalRequest as SharedApprovalRequest,
  BatchItem,
  BatchPlanInput,
  CheckpointScanKind,
  CheckpointTrigger,
  ControlReason,
  MessageOptions,
  Plan,
  ProfileExplanation,
  QueuedTask,
  ReviewRoot,
  RunEvent,
  RunRecord,
  RunStatus,
  RunningProcessOutput,
  RunningProcessSummary,
  Session,
  SettingsView,
  SpecialistDispatch,
  StoredMessage,
  TodoItem,
  ToolCall,
  ToolResult,
} from '../../shared/types'
import { browserAccountService } from '../browser/service'
import type { CheckpointService } from '../checkpoints'
import {
  decideAutoSnapshot,
  lastAutoSnapshotAt,
  reserveAutoSnapshot,
  type AutoSnapshotPolicy,
  type AutoSnapshotTrigger,
} from '../checkpoint-policy'
import { createPilotAppHost } from './app-bridge'
import { dispatchReportMessage, reportableDispatches } from './dispatch-monitor'
import {
  RemoteDispatchWatcher,
  toRemoteDispatchStatus,
  type RemoteDispatchReport,
} from './remote-dispatch-monitor'
import { resolveSeat } from './specialist-seat'
import { addGrant, clearGrants, grantRoots, recognizeWorkspaceGrant, type WorkspaceGrantIntent } from './workspace-grant'
import { isWorkspaceBoundaryError } from './workspace-boundary'
import { toolRisk } from './tools/risk'
import { evolutionEnabled } from '../evolution-gate'
import { specialistsEnabled } from '../specialists-gate'
import {
  loadGlobalInstructions,
  loadProjectInstructions,
  loadProjectInstructionsDetailed,
  type InstructionIssues,
} from '../instructions'
import type { Store } from '../store'
import { batchChainStopped } from '../../shared/batches'
import { sandboxStatus } from '../sandbox'
import {
  autonomyAuditKind,
  autonomyPolicy,
  extraWritableRoots,
  type AutonomyAuditKind,
  type AutonomyPolicy,
} from '../../shared/autonomy'
import { autonomyAuditEntry } from '../app-audit'
import { writeAppLog } from '../app-state'
import { shellInterpreterLabel } from '../shell'
import { listDirectoryTree, resolveExisting } from '../workspace'
import { MAX_QUEUED_IMAGE_CHARS, sanitizeImages, sanitizeReferences } from './attachments'
import { detectCheckCommands } from './checks'
import { createDeltaCoalescer, type DeltaCoalescer } from './delta-buffer'
import {
  CLASSIFIER_TRANSCRIPT_WINDOW,
  classifyToolCall,
  createClassifierMemo,
} from './classifier'
import {
  TOOL_OUTPUT_CHARS,
  collapseCompletedTurns,
  estimateTokens,
  summaryMessageContent,
  truncateMiddle,
} from './context'
import {
  CONTINUE_PROMPT,
  continuationPrompt,
  type ContinuationContext,
} from './continuation-prompt'
import { EvolutionService, formatToolFailures, type ProfileJudge } from './evolution'
import { QualityService } from './quality'
import { HookService } from './hooks'
import { extractContinueDirective } from './hook-rules'
import { effectiveContextTokens, subagentContextTokens } from '../../shared/modelLimits'
import { capStepBudget, carriedSteps, countTaskGroups, planStepBudget } from '../../shared/step-budget'
import { SCALE_WORDS } from '../../shared/plan-guard'
import { PLAN_BATCHES } from './tools/spec'
import { McpService, saveMcpServer } from './mcp'
import { runExploreSubagent } from './explore'
import { runAgentLoop, type ApprovalRequest, type LoopEvent, type LoopResult, type ToolPolicyResult } from './loop'
import { SkillsService, writeSkill } from './skills'
import { ensureBuiltinSkills } from './skills-market'
import { userSkillsRoot } from '../pilot-home'
import { runSubagent } from './subagent'
import { summarizeConversation } from './summarize'
import { DeepSeekClient, ModelError, isFatalProviderError } from './model'
import { FAILURE_ACTION_TEXT, failureAction } from '../../shared/run-failure'
import { isEmptyAssistant } from './message-guard'
import { commandLine } from './permissions'
import { continuationFacts, shouldAutoContinue } from './auto-continue'
import { settlePlan, shouldResetPlan } from './plan'
import { createScheduleTaskBridge } from './schedule-bridge'
import { deliverTask } from './dispatch'
import { moveQueuedTask, sameQueueOrder, type QueueMoveDirection } from './queue-order'
import { canPromoteQueuedTask, shouldPromoteQueue, insertMustQueue } from './queue-policy'
import { buildSystemPrompt, finalLanguageReminder } from './prompt'
import { recognizeUserIntent, type UserIntent } from './user-intent'
import { looksLikeCorrection, selectMemories } from './memory'
import { userProfileService } from '../user-profile-service'
import { globalMemoryService } from '../global-memory-service'
import { mergeMemoryLayers } from '../../shared/memory'
import type { UserProfileKind, UserProfilePromptView } from '../../shared/user-profile'
import {
  buildFixPrompt,
  buildReviewSystemPrompt,
  executeReviewTool,
  isReviewToolName,
  reviewToolsFor,
  type ReviewRuntime,
} from './review'
import { resolveToolPolicy } from './permission-policy'
import { createSelfUpdateBridge } from './self-update-bridge'
import { ProcessManager } from './processes'
import { captureScreenshot, listCapturableWindows } from './screenshots'
import {
  buildExecutionRecordsReport,
  buildSystemStrategyReport,
  grantCovers,
  parseAccessRequest,
  READ_EXECUTION_RECORDS,
  READ_SYSTEM_STRATEGY,
  REQUEST_SYSTEM_ACCESS,
  type SystemAccessGrant,
} from './system-access'
import { ensureBuiltinTools } from './builtin-tools'
import { DynamicToolRegistry } from './toolsmith'
import { PluginToolBridge } from './plugin-tools'
import {
  executePilotTool,
  filterDeferredTools,
  filterLearningTools,
  LEARNING_LOG,
  LEARNING_RESEARCH,
  pilotTools,
  RUN_SHELL,
  toolGroup,
  withAutonomyAccess,
  withReferenceRoots,
  withShellDescription,
  type PlanUpdate,
  type ToolHost,
} from './tools'
import { ADD_TODO, REMOTE_PILOT, REMOTE_SSH, SPECIALIST, UPDATE_PLAN } from './tools/spec'
import { runRemotePilotTool } from './tools/remote'
import {
  appendLearningEntry,
  fetchLearningSource,
  readLearningLedger,
  resolveLearningPolicy,
  sandboxNetworkFor,
  summarizeLearning,
} from './learning'

/**
 * 测量阀门：`PILOT_NO_BOOKKEEPING=1` 时本轮不下发记账类工具（update_plan /
 * add_todo），并同时关掉计划门——否则模型会去调用一个不存在的工具，把省下
 * 的步数又赔回去。
 *
 * 它存在的唯一理由是测量：题库里「纯记账步」占 17.7%，每步约 3 万 token，
 * 只有把记账工具抽掉才能量出这块代价到底多大。默认关闭，不改变任何行为。
 */
const BOOKKEEPING_OFF = process.env['PILOT_NO_BOOKKEEPING'] === '1'

interface PendingSteer {
  message: AgentMessage
  stored: StoredMessage
  consumed: boolean
}
/** 一次回退点创建的结果：耗时与它实际走的扫描路径。 */
interface SnapshotOutcome {
  ms: number
  scan?: CheckpointScanKind
}

interface ActiveRun {
  runId: string
  sessionId: string
  workspacePath: string
  approvalMode: ApprovalMode
  instruction: string
  checkpointMessageCount: number
  paused: boolean
  /** 用户点了「停止」：与 paused 一起拦住队列推进，但没有可续跑的暂停态。 */
  stoppedByUser: boolean
  controller: AbortController
  pendingSteering: PendingSteer[]
  /**
   * 用户在这一轮进行中手动关掉的进程。下一步会作为一条内部消息交给模型，
   * 让它不再去等一个已经死掉的端口。不落盘：这是运行时事实，不是对话。
   */
  pendingNotes: string[]
  pendingApprovals: Set<string>
  startedAt: string
  /** User-approved, read-only access to Pilot's own records and strategy. */
  systemAccess?: SystemAccessGrant
  /**
   * 本次运行里用户已批准过 remote_ssh：同一任务内后续远程命令直接放行，
   * 不再逐次弹框。只挂在这个 run 对象上，不落盘，下一个任务重新授权。
   */
  remoteSshApproved?: boolean
}

interface PendingApproval {
  resolve: (decision: {
    approved: boolean
    reason?: string
    decidedBy?: 'user' | 'timeout' | 'interrupted'
  }) => void
  run: ActiveRun
  view: SharedApprovalRequest
  timer?: NodeJS.Timeout
}

const AUTO_CONTINUE_DELAY_MS = 5_000
/**
 * Streaming text is coalesced for this long before it is broadcast. Keeps the
 * stream visibly live (~16fps) while cutting IPC, renderer and companion
 * WebSocket traffic by roughly two orders of magnitude.
 */
const DELTA_FLUSH_INTERVAL_MS = 60
/**
 * 每轮读用户这句是不是授权时，模型这次小调用最多等多久。超时当「不改边界」，
 * 不拖慢开工：真正要用的越界调用还有审批卡片那条路。
 */
const WORKSPACE_GRANT_TIMEOUT_MS = 8_000
/**
 * 每轮读用户这句是不是只读分析/要求改进自己时，模型这次小调用最多等多久。
 * 超时当「普通路径」，不拖慢开工。
 */
const USER_INTENT_TIMEOUT_MS = 8_000
/**
 * 多久问一次远程派单的会话快照（见 remote-dispatch-monitor.ts）。
 *
 * 一轮远程任务动辄几分钟，15 秒一次只多一次轻量 `sessions.get`；太频繁会
 * 给对端通道添没必要的心跳。
 */
const REMOTE_DISPATCH_POLL_MS = 15_000

function now(): string {
  return new Date().toISOString()
}

/** 失败提示里最多列几个文件名，再多就用「等 N 个」收尾。 */
const MAX_LISTED_EDITS = 6

/**
 * 失败提示后补上「这一轮已经把哪些文件写进磁盘」。
 *
 * 流中断、进程被终止、到了步数上限都会落在失败分支，而工具在失败前往往已经落盘：
 * 只回一句错误，用户会以为什么都没发生，既不知道工作区已经变了，也不知道要回退
 * 到哪个点；模型下一次续写还会在看不到自己前一步改动的前提下重做一遍。列出路径
 * 就能直接接上，也不用让用户自己去 `git status` 找。
 */
export function withLandedEdits(message: string, edited: Set<string>): string {
  if (edited.size === 0) return message
  const paths = [...edited]
  const shown = paths.slice(0, MAX_LISTED_EDITS).join('、')
  const rest = paths.length > MAX_LISTED_EDITS ? ` 等 ${paths.length} 个` : ''
  return `${message}\n\n本轮已写入磁盘但未验证的文件：${shown}${rest}（可在「回退点」恢复到本轮开始前）`
}

/** 队列最多保留的条数；超出时丢掉最旧的一条（与「最近发生的最相关」一致）。 */
const MAX_QUEUE_ITEMS = 20

/**
 * 消息正文为空、只带了附件的指令。
 *
 * 发送与从队列取出一条消息时必须用同一份规则：排队项可以是纯附件（用户拖了一张
 * 图就发了），此时模型需要一个能执行的指令，否则会收到空 prompt。
 */
function attachmentInstruction(
  text: string,
  images: string[],
  references: string[],
): string {
  if (text) return text
  return images.length > 0
    ? '请查看这张图片，并说明你看到的内容。'
    : references.length > 0
      ? '请读取我参照的文件，并说明你看到的内容。'
      : text
}

function storedUser(
  content: string,
  runId: string,
  control: boolean | ControlReason = false,
  options: MessageOptions = {},
): StoredMessage {
  const images = options.images ?? []
  const references = options.references ?? []
  return {
    id: randomUUID(),
    role: 'user',
    content,
    createdAt: now(),
    runId,
    ...(control ? { control: true } : {}),
    // 字符串形式就是原因：渲染端据此说明「为什么要续跑」，而不是笼统写「中断」。
    ...(typeof control === 'string' ? { controlReason: control } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(references.length > 0 ? { references } : {}),
  }
}

function pathKey(value: string): string {
  const normalized = normalize(resolve(value))
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** Stable alias per referenced workspace, independent of list order. */
function referenceAlias(path: string): string {
  const base =
    basename(path)
      .replace(/[^\w.-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'workspace'
  const digest = createHash('sha1').update(pathKey(path)).digest('hex').slice(0, 6)
  return `${base}-${digest}`
}

/** Absolute references name other workspaces; anything else is legacy. */
export function workspaceReferences(references: string[]): ReviewRoot[] {
  const roots: ReviewRoot[] = []
  const seen = new Set<string>()
  for (const path of references) {
    if (!isAbsolute(path)) continue
    const key = pathKey(path)
    if (seen.has(key)) continue
    seen.add(key)
    roots.push({ name: referenceAlias(path), path })
  }
  return roots
}

function referenceBlock(references: string[]): string {
  const blocks: string[] = []
  const roots = workspaceReferences(references)
  if (roots.length > 0) {
    blocks.push(
      [
        '[用户参照了以下其他工作区（只读）。读取其中文件或目录时，把文件工具的 root 参数设为对应别名，path 仍相对该工作区]',
        ...roots.map((root) => `- ${root.name} → ${root.path}`),
      ].join('\n'),
    )
  }
  const files = references.filter((path) => !isAbsolute(path))
  if (files.length > 0) {
    blocks.push(
      [
        '[用户参照了当前工作区的以下文件，需要时请先用 read_file 查看再回答]',
        ...files.map((path) => `- ${path}`),
      ].join('\n'),
    )
  }
  return blocks.join('\n\n')
}

/** Referenced workspaces remain readable for later turns of the same session. */
function sessionReferenceRoots(session: Session): ReviewRoot[] {
  const paths: string[] = []
  for (let index = session.messages.length - 1; index >= 0; index -= 1) {
    const message = session.messages[index]
    if (!message || message.role !== 'user' || message.control) continue
    paths.push(...(message.references ?? []))
    if (paths.length >= 24) break
  }
  const roots: ReviewRoot[] = []
  const seen = new Set<string>()
  for (const root of workspaceReferences(paths)) {
    const key = pathKey(root.path)
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(root)
    if (roots.length >= 8) break
  }
  return roots
}

/**
 * Older sessions may already hold an assistant message with no content and no
 * tool calls (a reasoning-only turn the loop used to persist). Replaying it
 * makes the provider reject the whole request, so those turns are skipped on
 * the way back into the model context; the rest of the history still replays.
 */
function isReplayableMessage(message: StoredMessage): boolean {
  return !isEmptyAssistant(message)
}

/**
 * Rebuild the model-side transcript from storage. Exported for the regression
 * test that pins the `control` → `internal` round trip: losing it turned every
 * auto-resume prompt back into a brand new user task.
 */
export function toAgentMessage(message: StoredMessage): AgentMessage {
  const references = message.role === 'user' ? message.references ?? [] : []
  return {
    role: message.role,
    content: references.length > 0
      ? `${message.content}${message.content.trim() ? '\n\n' : ''}${referenceBlock(references)}`
      : message.content,
    ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
    ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
    ...(message.name ? { name: message.name } : {}),
    ...(message.isError ? { isError: true } : {}),
    ...(message.images && message.images.length > 0 ? { images: message.images } : {}),
    // A persisted continuation prompt (`control`) is the same thing the loop
    // marks as `internal` while running: the system wrote it, the user did not
    // open a task with it. Round-tripping it without the mark made the replayed
    // transcript hand "continue where you left off" back as a brand new user
    // task, so the real request was labelled closed work and every auto-resume
    // started from a one-line instruction with no task of its own.
    ...(message.control ? { internal: true } : {}),
  }
}

/**
 * 本轮结果里最后一条有内容的 assistant 消息。
 *
 * 分批计划的快照挂在这里：它和「本轮计划」同一位置，用户看到最后一批的结果时，
 * 下面的第一块就是整份分批情况。没有可见回答的轮次没有可挂的点，返回 undefined。
 */
function lastAnswerMessageId(messages: StoredMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message && message.role === 'assistant' && message.content.trim()) return message.id
  }
  return undefined
}

function toStoredMessages(
  produced: AgentMessage[],
  reasoningTurns: string[],
  runId: string,
  plan?: Plan | null,
): StoredMessage[] {
  let reasoningIndex = 0
  const messages: StoredMessage[] = produced.map((message) => {
    const reasoning =
      message.role === 'assistant' ? reasoningTurns[reasoningIndex++] ?? '' : ''
    return {
      id: randomUUID(),
      role: message.role,
      content:
        message.role === 'tool'
          ? truncateMiddle(message.content, 64_000)
          : truncateMiddle(message.content, 160_000),
      createdAt: now(),
      runId,
      ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
      ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
      ...(message.name ? { name: message.name } : {}),
      ...(message.isError ? { isError: true } : {}),
      // 暂停打断的结果也要落盘：不然重开会话时它又被当成红色失败。
      ...(message.interrupted ? { interrupted: true } : {}),
      // Carried so a replayed execution box can print each step's duration.
      ...(typeof message.durationMs === 'number' ? { durationMs: message.durationMs } : {}),
      ...(reasoning ? { reasoning } : {}),
    }
  })
  if (plan && plan.items.length > 0) {
    // Attach the plan to the final answer only, so the UI can offer "本轮计划"
    // under the conclusion without repeating it on every intermediate block.
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message && message.role === 'assistant' && message.content.trim()) {
        message.plan = plan
        break
      }
    }
  }
  return messages
}

function reflectionFromProduced(prompt: string, produced: AgentMessage[]): string {
  const parts = [`USER: ${truncateMiddle(prompt, 1_800)}`]
  for (const message of produced) {
    if (message.role === 'assistant') {
      if (message.content.trim()) {
        parts.push(`ASSISTANT: ${truncateMiddle(message.content, 2_500)}`)
      }
      for (const call of message.toolCalls ?? []) {
        parts.push(
          `TOOL CALL ${call.name} ${truncateMiddle(JSON.stringify(call.arguments ?? {}), 400)}`,
        )
      }
    } else if (message.role === 'tool') {
      parts.push(
        `TOOL ${message.name ?? ''} ${message.isError ? 'ERROR' : 'OK'}: ${truncateMiddle(message.content, 800)}`,
      )
    }
  }
  return parts.join('\n')
}

/**
 * Simplified fallback policy for callers that do not have a workspace. The
 * real runner uses evaluatePermission so protected paths and deny rules still
 * apply in every mode.
 */
export function policyFor(mode: ApprovalMode) {
  return (tool: AgentToolDefinition): 'auto' | 'ask' | 'deny' => {
    if (mode === 'plan' || mode === 'dontAsk') {
      return tool.risk === 'read' || tool.risk === 'control' ? 'auto' : 'deny'
    }
    if (tool.risk === 'control') return 'auto'
    if (mode === 'ask') return 'ask'
    if (mode === 'auto') return 'auto'
    if (tool.alwaysAsk) return 'ask'
    if (tool.risk === 'read') return 'auto'
    if (mode === 'acceptEdits' && tool.risk === 'write') return 'auto'
    return 'ask'
  }
}

/**
 * 只读分析与评审这一轮不下发 plan_batches。
 *
 * 这两类 run 不设分批门（runner.ts 的 `review || analysisRun` 分支），但工具只要
 * 还在列表里，loop 的 `batchToolOffered` 就会为真，模型会按「任务数达到 N 项」
 * 的提示去建分批计划，把只读分析拆成会改动工作区的独立运行。
 */
export function dropBatchToolForReadOnly<T extends { name: string }>(
  tools: T[],
  readOnly: boolean,
): T[] {
  return readOnly ? tools.filter((tool) => tool.name !== PLAN_BATCHES) : tools
}

/**
 * 这一轮是否该按只读分析来跑（小步数预算、无计划、不自动续跑）。
 *
 * 意图判定（`user-intent.ts`）只对**用户真正发出的新指令**有意义。续跑消息是
 * 循环自己拼的控制文本（resume / auto-continue / stop-hook），里面既有
 * `CONTINUE_PROMPT` 的原话，也可能带着用户手写的暂停指令；那些词描述的是上一轮
 * **做过什么**，不是要求这一轮只做只读分析。
 *
 * 这道门只是「评审会话与续跑永远不算只读分析」的机械判据，意图本身由模型读。
 */
export function isAnalysisRun(input: {
  /** 模型对用户这句话的意图结论：只读分析、不要改动。 */
  analysis: boolean
  /** 代码评审会话固定走评审路径，不参与分析判定。 */
  review?: boolean | null
  /** 控制消息续跑（resume / auto-continue / stop-hook）。 */
  continuation?: boolean
}): boolean {
  if (input.review) return false
  if (input.continuation) return false
  return input.analysis === true
}

/**
 * Decide whether a request is substantial enough to require a visible plan
 * before the first edit. Short one-line fixes stay frictionless; multi-step
 * or multi-clause requests must plan first.
 */
export function shouldRequirePlan(prompt: string): boolean {
  const trimmed = prompt.trim()
  if (!trimmed) return false
  const multiStep =
    /(依次|全部|所有|多个|整个|全量|完整|整体|端到端|全站|1:1|一比一|重构|迁移|发布|打包|实现.+并|新增.+并|修复.+并|排查.+并|依次做|一项一项|逐一|然后|接着|最后|同时|multi-step|end[- ]to[- ]end)/i.test(
      trimmed,
    )
  // A single short instruction ("run the tests", "open the app and screenshot
  // it") does not need a plan round trip, even when the user pasted context
  // that makes the prompt long. Explicit multi-step wording still wins.
  const oneShot =
    /^(?:请|帮我|麻烦|先)?\s*(?:运行|执行|跑一下|跑|启动|打开|查看|看下|看一下|查询|搜索|找出|读取|检查|验证|测试|构建|安装|格式化|列出|打印|显示|统计|git|npm|pnpm|npx|node|python|pytest|cargo|go|dotnet)/i.test(
      trimmed,
    )
  if (oneShot && !multiStep && trimmed.split(/\n+/).filter((line) => line.trim()).length <= 2) {
    return false
  }
  if (trimmed.length >= 180) return true
  if (trimmed.split(/\n+/).filter((line) => line.trim()).length >= 3) return true
  return multiStep
}

/**
 * 本身就是规模声明、不依赖后面跟什么对象的词。
 */
const SCALE_STRONG = /(1:1|一比一|端到端|全站|一次做完)/

/**
 * 规模词后面必须紧跟的工作对象，才算「整摊活」：「整个项目」「全部页面」。
 *
 * 只要求「出现任一规模词」在说明句上会翻车：基准集 7 道题的 ISSUE 末句都是
 * 「验收由隐藏测试判定，全部用例通过才算解决」，于是 7/7 被判成整摊活，5 道题上
 * 分批门与计划守卫一共自拦 10 次（量化见 `tmp/bench/classify-failures.mjs`）。
 * 这里收紧成「规模词 + 工作对象」，把「全部用例 / 所有测试 / 全部字段」这类
 * 验收与数据口径让给句子级排除，见 SCALE_DATA_SCOPE。
 */
const SCALE_SCOPE =
  /(?:整个|全部|全量|完整|所有|整体)(?:的)?\s*(?:项目|页面|系统|文件|模块|功能|接口|代码|仓库|站点|工程|业务|产品|应用|组件|样式|路由|服务|流程|需求|原型|文档|设计|改造|重构|落地|实现|开发|迁移|检查|重建|替换|梳理)/

/**
 * 验收/数据口径：这类句子里的「全部」说的是判定范围，不是工作量。
 * 命中时不参与整摊活判定，其余句子照常判断。
 */
const SCALE_DATA_SCOPE =
  /(?:整个|全部|全量|完整|所有|整体)(?:的)?\s*(?:用例|测试|断言|字段|校验|检验|取原值|取值)/

/**
 * 用户原话本身是否在说「这是一整摊活」（整个项目 / 1:1 / 全部页面）。
 *
 * 与 shouldRequirePlan 分开：那条判据决定要不要先出步骤计划，这条决定要不要先出
 * 分批计划。一个小时的活也可能要 3 步计划，但不需要分批；反过来，「按原型 1:1
 * 落地整个项目」结构上没有编号，countRequestedTasks 只能数出 1，却明显一轮做不完。
 * 词表与计划守卫共用 SCALE_WORDS（后者判断「目标里的规模限定不能凭空消失」，
 * 那里保持宽松是对的）；这里只看「规模词有没有修饰一个工作对象」。
 */
export function isLargeRequest(prompt: string): boolean {
  const text = String(prompt ?? '')
  if (!SCALE_WORDS.test(text)) return false
  if (SCALE_STRONG.test(text)) return true
  for (const sentence of text.split(/[。；;！!？?\n，,]+/)) {
    if (!SCALE_WORDS.test(sentence)) continue
    if (SCALE_DATA_SCOPE.test(sentence)) continue
    if (SCALE_SCOPE.test(sentence)) return true
  }
  return false
}

/**
 * 按完整 id 或唯一前缀找一条定时任务（实现见 schedule-bridge，供测试与工具两侧共用）。
 */
export { matchScheduledTask } from './schedule-bridge'

export interface SelfHealProposal {
  sessionId: string
  runId: string
  workspacePath: string
  error: unknown
  cancelled?: boolean
  paused?: boolean
  /** 模型侧致命错误（密钥/余额/模型权限）：改代码不会改变结果，不提案。 */
  fatal?: boolean
  sessionKind?: string
  toolErrors?: number
  evidence?: string[]
}

/** 自愈钩子：runner 只在两个点上叫它——一轮失败、一轮结束。 */
export interface SelfHealHook {
  propose(input: SelfHealProposal): Promise<unknown> | void
  settle(sessionId: string, status: RunStatus, detail: string): Promise<void> | void
}

export class AgentRunner {
  private readonly active = new Map<string, ActiveRun>()
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  /**
   * 用户本次任务已授权 remote_ssh 的会话：同一任务（含续跑、自动继续）内
   * 不再逐次弹框；用户发新任务、重跑或队列推进到下一项时清掉，重新授权。
   * 只在内存里，重启即失效。
   */
  private readonly remoteSshGrants = new Set<string>()
  private readonly evolving = new Set<string>()
  private readonly autoContinueAttempts = new Map<string, number>()
  private readonly autoContinueTimers = new Map<string, NodeJS.Timeout>()
  /**
   * 延时已到、正在把续跑拉起来的那一小段。timer 一旦被删，active 还没有被
   * 续跑占住，这中间如果队列推进，两边就换了个位置：排队任务先跑，上一轮就
   * 再也没人接了。所以这个窗口也得算「续跑待跑」。
   */
  private readonly autoContinueClaims = new Set<string>()
  /**
   * 长驻进程的整个生命周期管理器：与 Pilot 同寿，不随单轮执行改朝换代。
   * 运行集合变化时把快照广播出去，聊天区上方的进程条据此刷新。
   */
  private readonly processes = new ProcessManager(() => this.publishProcesses())
  /**
   * 用户上一轮手动关掉的进程：那一轮已经结束，模型没机会听说。下一轮开始
   * 时作为一条内部备注交给它，免得它接着等一个已经关掉的服务器。
   * 只存最近几条，这些是短期事实，不是长期账本。
   */
  private readonly closedProcessNotes = new Map<string, string[]>()
  /**
   * 最近几条失败的工具调用（名称 + 错误首行），只服务于自愈提案的证据段落。
   * 按运行清空：它描述的是「这一轮为什么失败」，不是长期账本。
   */
  private recentToolFailures: string[] = []
  /**
   * `pilot run --max-steps` 的硬帽：0 表示不设。
   *
   * 动态预算（`planStepBudget`）会把「按任务数估的下限」压在用户设定的数字
   * 之上，单任务时 byTask=85，于是 `--max-steps 12` 实测跑到 85 步——CLI 文档
   * 写的是「本次最多几步」，被无声抬掉就是违反约定。UI 里的最大步数保持动态
   * 语义（用户要的是「别被切断」），只有命令行这个显式的单次上限当硬帽。
   */
  private stepCap = 0
  /** 宿主注入的自愈钩子：失败时提提案，修复会话结束时回写结论。 */
  private selfHeal: SelfHealHook | null = null
  /**
   * 宿主注入的分批驱动器：一批跑完由它起下一批，并把结果写回批次计划。
   * 注入而非直接 import，是因为它要反向调本类的 sendMessage。
   */
  private batches: import('./batches').BatchController | null = null
  /**
   * 宿主注入的远程 Pilot 通道（受控的另一台电脑）。
   *
   * 只在桌面版接线：网页/服务器模式没有远程连接服务，`remote_pilot` 那时报不可用。
   */
  private remotePilots: import('./tools/spec').RemotePilotHost | null = null
  /**
   * 专员排队派单的补位入口（由应用桥交出）。一条 run 结束后调一次：
   * 有专员腾出槽位时，它会把排队最久的那条派出去。
   */
  private dispatchDrainer: (() => Promise<number>) | null = null
  /**
   * 派单监控：一条执行会话跑完，把结果作为一条消息送回派它的专员。
   *
   * 为什么不让专员自己等：专员的 run 把单发出去就结束了，守着等结果要么堵住
   * 它的对话，要么变成它反复去查会话。这里挂在收尾上，跑完就汇报一次，
   * 报完在派单记录上写 `reportedAt`，同一份结果不会报第二次。
   *
   * 只认「完成 / 失败」两种终态：暂停与中途取消说明任务还没结束，这时汇报
   * 只会让专员把同一件活又派一遍。
   */
  private async reportDispatches(
    sessionId: string,
    status: RunStatus,
    answer: string,
    error?: string,
  ): Promise<void> {
    if (status !== 'completed' && status !== 'failed') return
    const targets = reportableDispatches(this.store.specialistDispatches(), sessionId)
    if (targets.length === 0) return
    // 落点是工位会话（任何专员的工位）：工位是控制面，不是汇报对象。以前这里
    // 直接 return，落点是工位的派单永远不结算、每轮收尾都被重新算一遍。
    // 现在直接标掉，看板上不再一直挂着「未回报」。
    if (this.store.specialistForSession(sessionId)) {
      for (const dispatch of targets) {
        await this.store.markSpecialistDispatchReported(dispatch.id).catch(() => false)
        this.emit({ type: 'specialists.changed', specialistId: dispatch.specialistId })
      }
      return
    }
    const sessionTitle = this.store.session(sessionId)?.title ?? ''
    for (const dispatch of targets) {
      const owner = this.store.specialist(dispatch.specialistId)
      const deskSessionId = owner?.sessionId ?? ''
      // 专员记录被删、还没绑会话、或绑的就是刚跑完的这条：没人可报，
      // 直接标掉，否则每次收尾都会重新算一遍同一个名单。
      if (!owner || !deskSessionId || deskSessionId === sessionId) {
        await this.store.markSpecialistDispatchReported(dispatch.id).catch(() => false)
        continue
      }
      const message = dispatchReportMessage({
        dispatch,
        outcome: status,
        answer,
        sessionTitle,
        ...(error ? { error } : {}),
      })
      try {
        // queue 投递：专员可能正在跟用户说话，这条汇报排在那一轮之后，不抢跑。
        await this.sendMessage(deskSessionId, message, 'queue')
      } catch {
        // 发不出去就不标：下一次收尾或用户回来问时还能补报一次。
        continue
      }
      await this.store.markSpecialistDispatchReported(dispatch.id).catch(() => false)
      this.emit({ type: 'specialists.changed', specialistId: dispatch.specialistId })
    }
  }
  /**
   * 上一轮因步数上限结束时已用掉的步数，按会话记。续跑用它抬高天花板，
   * 否则同一个大任务会被同一个数字反复切开（「又中断了一次」）。
   * 用户主动发新指令、或这一轮正常完成时清除。
   */
  private readonly stepCarry = new Map<string, number>()
  private readonly classifierBlocks = new Map<
    string,
    { consecutive: number; total: number }
  >()
  /**
   * Streaming deltas arrive once per token. Each one used to become an IPC
   * message, a renderer state update and a WebSocket frame per companion
   * device. They are accumulated here and flushed on a short timer, and always
   * flushed before any non-streaming event so ordering and content stay exact.
   */
  private readonly deltaBuffers = new Map<string, DeltaCoalescer>()
  readonly evolution: EvolutionService
  /**
   * 产出质量闸门。和进化服务一样独占一份状态：评估用配置的评估模型，
   * 发布只跑白名单里的打包脚本，两者都不直接动现行版本。
   */
  readonly quality: QualityService

  /**
   * 质量闸门只对“要动产出质量”的运行注入提示：开启闸门即生效，
   * 但只在学习模式下的探索任务里额外点明本轮该盯哪一指标。
   */
  private qualityPromptInput(workspacePath: string, learning: boolean): { block: string; focusMetric?: string } | null {
    if (!this.store.settings().qualityGate) return null
    const status = this.quality.state(workspacePath)
    const block = this.quality.promptBlock(workspacePath)
    const weakest = status.baseline
      ? [...status.baseline.metrics].sort((left, right) => left.value - right.value)[0]
      : undefined
    return learning && weakest ? { block, focusMetric: weakest.label } : { block }
  }

  constructor(
    private readonly store: Store,
    private readonly emit: (event: RunEvent) => void,
    private readonly checkpoints: CheckpointService | null = null,
    private readonly userDataDir = '',
    private readonly getWindow: (() => BrowserWindow | null) | null = null,
    private readonly packageRoot = '',
    /** 宿主提供的窗口配色应用函数；未提供时只广播事件，由渲染层自己换肤。 */
    private readonly applyTheme: ((theme: 'dark' | 'light') => void) | null = null,
    /**
     * 跟着「人」走的那一层（`~/.pilot`）：全局技能、全局记忆、画像、全局指令。
     * 空串时退回 userData，宿主没传（客户机用户、独立引擎）就与旧行为一致。
     */
    private readonly userHomeDir = '',
  ) {
    this.evolution = new EvolutionService(
      store,
      () => this.makeClient(),
      () => this.store.sessionModelTarget()?.model ?? this.store.settings().model,
      () => this.judgeClients(),
    )
    this.quality = new QualityService({
      store,
      judges: () => this.judgeClients(),
      makeClient: () => this.makeClient(),
      packageRoot: this.packageRoot,
      onEvent: (event) => this.emit(event),
    })
    // 会话从库里消失就是它在 Pilot 里的终点：它启动的长驻进程一并回收，否则
    // 会话删了、进程还占着端口，而进程条按会话过滤后再也关不掉它。默认为真，
    // 「运行参数」里关掉后恢复「进程跟 Pilot 同寿」的旧行为。
    store.onSessionsDropped((ids) => {
      // 回收失败只是「进程还留着」，下次开机自启或手动关掉即可；链上 catch
      // 才不会让一次拒绝变成未处理的 rejection 把主进程带崩。
      for (const id of ids) void this.reapSessionProcesses(id).catch(() => 0)
    })
  }

  /**
   * 回收某个会话启动的进程。设置关掉时什么也不做（进程活到 Pilot 退出）。
   * 返回结束的进程数：0 既可能是没进程，也可能是设置关着，调用方不必区分。
   */
  async reapSessionProcesses(sessionId: string): Promise<number> {
    if (this.store.settings().reapSessionProcesses === false) return 0
    const stopped = await this.processes.stopSession(sessionId).catch(() => 0)
    if (stopped > 0) {
      this.emit({ type: 'process.changed', processes: this.processes.summaries() })
    }
    return stopped
  }

  /** 用户级数据的根目录；`~/.pilot` 拿不到时退回 userData，绝不写到盘符根目录。 */
  private get userRootDir(): string {
    return this.userHomeDir || this.userDataDir
  }

  /**
   * 注入自愈钩子。用注入而不是直接 import 服务实例：提案要开一个新会话，
   * 而「开会话」与「发消息」在本进程里只有宿主知道完整上下文。
   */
  useSelfHeal(hook: SelfHealHook): void {
    this.selfHeal = hook
  }

  /** 注入分批驱动器（宿主在创建 Runner 后调一次）。 */
  useBatches(controller: import('./batches').BatchController | null): void {
    this.batches = controller
  }

  /** 远程派单回执轮询器（见 remote-dispatch-monitor.ts）的定时器。 */
  private remoteDispatchTimer: ReturnType<typeof setInterval> | null = null

  /**
   * 注入远程 Pilot 通道；传 null 即回收（服务器模式、退出时）。
   *
   * 除了转给工具层，这里还做两件只有本机 runner 能做的事：
   * ① 专员派到远程的活写进专员派单台账（工作台看板读的是 specialistDispatches，
   *    不是远程台账；不记这一笔，派出去的单在工作台上根本看不到）；
   * ② 起一个轮询器，远程那一轮跑完以后把结论作为消息投回专员的工位会话——
   *    远程会话跑在别人机上，本机 runner 收不到它的收尾事件。
   */
  useRemotePilots(host: import('./tools/spec').RemotePilotHost | null): void {
    if (this.remoteDispatchTimer) {
      clearInterval(this.remoteDispatchTimer)
      this.remoteDispatchTimer = null
    }
    this.remotePilots = host
      ? {
          ...host,
          recordSpecialistDispatch:
            host.recordSpecialistDispatch ??
            (async (input) => {
              await this.store.recordSpecialistDispatch(input)
              this.emit({ type: 'specialists.changed', specialistId: input.specialistId })
            }),
        }
      : null
    if (!this.remotePilots) return
    const remote = this.remotePilots
    const watcher = new RemoteDispatchWatcher({
      dispatches: () => this.store.specialistDispatches(),
      request: (hostId, method, params) => remote.request(hostId, method, params),
      deliver: (dispatch, report) => this.deliverRemoteReport(dispatch, report),
    })
    this.remoteDispatchTimer = setInterval(() => {
      void watcher.tick().catch(() => undefined)
    }, REMOTE_DISPATCH_POLL_MS)
    // 光靠定时器不该拖住进程退出。
    this.remoteDispatchTimer.unref?.()
  }

  /**
   * 远程那一轮跑完了：把结论按同一份回执文案（dispatchReportMessage）投回专员的
   * 工位会话，并写上 reportedAt。专员被删或没绑会话时直接标掉，免得每轮重算。
   * 返回 false 表示这次没投出去，下一轮轮询还会再试。
   */
  private async deliverRemoteReport(
    dispatch: SpecialistDispatch,
    report: RemoteDispatchReport,
  ): Promise<boolean> {
    const owner = this.store.specialist(dispatch.specialistId)
    const deskSessionId = owner?.sessionId ?? ''
    if (!owner || !deskSessionId || deskSessionId === dispatch.sessionId) {
      await this.settleRemoteReport(dispatch, report)
      return true
    }
    const message = dispatchReportMessage({
      dispatch,
      outcome: report.outcome,
      answer: report.answer,
      sessionTitle: report.sessionTitle,
    })
    try {
      await this.sendMessage(deskSessionId, message, 'queue')
    } catch {
      return false
    }
    await this.settleRemoteReport(dispatch, report)
    return true
  }

  /**
   * 远程派单结算：写下五态结论（看板据此显示终态）并把「派给远程 Pilot」台账
   * 推到对应状态；写 reportedAt 免得下一轮轮询重复投。只投递成功或无人可报时才调。
   */
  private async settleRemoteReport(
    dispatch: SpecialistDispatch,
    report: RemoteDispatchReport,
  ): Promise<void> {
    await this.store
      .settleSpecialistDispatchRemote(dispatch.id, report.outcome)
      .catch(() => false)
    const ledger = this.store
      .remoteDispatches(dispatch.hostId)
      .find((entry) => entry.sessionId === dispatch.sessionId)
    if (ledger) {
      await this.store
        .updateRemoteDispatchStatus(ledger.id, toRemoteDispatchStatus(report.outcome))
        .catch(() => false)
    }
    this.emit({ type: 'specialists.changed', specialistId: dispatch.specialistId })
  }

  /**
   * 远程批次派单：走 remote_pilot 的 dispatch 同一条路，把一批指令交给那台远程主机。
   *
   * 没有远程通道、主机不在线、被专员范围拒绝或发不出去时返回 dispatched:false，
   * 由 BatchController 退回本地执行并在批次 note 写明原因——这一批不能被丢掉。
   */
  async dispatchRemote(item: BatchItem): Promise<import('./batches').BatchRemoteDispatchResult> {
    const hostId = (item.hostId ?? '').trim()
    if (!hostId) return { dispatched: false, reason: '这一批没有指定远程主机' }
    const remote = this.remotePilots
    if (!remote) return { dispatched: false, reason: '当前宿主没有接入远程连接服务' }
    // 与模型调 remote_pilot 用同一份实现：主机状态、专员范围、台账与回执都由它给出。
    const toolHost = { root: '', remotePilots: remote } as ToolHost
    try {
      const result = await runRemotePilotTool(
        REMOTE_PILOT,
        {
          action: 'dispatch',
          hostId,
          ...(item.sessionId ? { sessionId: item.sessionId } : {}),
          content: item.content,
        },
        toolHost,
      )
      const metadata = result?.metadata ?? {}
      if (result?.ok && metadata['assigned'] === true) {
        return {
          dispatched: true,
          ...(typeof metadata['sessionId'] === 'string'
            ? { remoteSessionId: metadata['sessionId'] }
            : {}),
          ...(typeof metadata['hostName'] === 'string' ? { hostName: metadata['hostName'] } : {}),
        }
      }
      const reason = (result?.error ?? result?.output ?? '').trim().split('\n')[0] ?? ''
      return { dispatched: false, reason: reason || '远程没有接单' }
    } catch (error) {
      return { dispatched: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 本机现在有多忙：同时跑着的会话数，加上它们后面排着的消息数。
   *
   * `remote_pilot` 用它判断「要不要把活派给另一台电脑」。只数已经在跑的会话：
   * 没在跑的会话里堆着的旧队列是用户自己的待办，不是本机压力。
   */
  loadSnapshot(): import('./remote-dispatch').LocalLoad {
    let queuedMessages = 0
    for (const sessionId of this.active.keys()) {
      queuedMessages += this.store.session(sessionId)?.queue.length ?? 0
    }
    return { activeRuns: this.active.size, queuedMessages }
  }

  /**
   * 分批链停住之后，把整份分批计划的终态快照挂到本批的结果消息上：最后一批的
   * 结果下面就带着整份计划（与「本轮计划」一样可折叠）。
   *
   * 只在链不会再自己往前走时写。settle 之后还有待跑批次，说明下一批马上就开，
   * 它会有自己的结果消息；在这里写会让十几批的任务每条结果下面都挂一份越来越
   * 长的计划。失败中止算停住：没有谁会跨过失败批次自动推进，那时最后跑的那一批
   * 就是用户看到的最后一条结果，快照正好说明停在第几批。
   */
  private async attachBatchSnapshot(
    sessionId: string,
    messageId: string | undefined,
    runId: string,
  ): Promise<void> {
    if (!messageId) return
    // 这一轮不是批次跑出来的（普通对话、排队任务）就没有快照可挂。
    if (this.batches?.owns(sessionId, runId) !== true) return
    // 链还在自己往前走时不挂：下一批会有自己的结果消息。
    if (!batchChainStopped(this.store.batches(sessionId))) return
    const plan = this.store.batches(sessionId)
    if (!plan) return
    await this.store.attachBatchesToMessage(sessionId, messageId, plan).catch(() => undefined)
  }

  /**
   * Reviewer clients for the self-evolution review step. Each configured judge
   * provider keeps its own key and endpoint; a provider that resolves to the
   * run model is still allowed but flagged so the review is not called
   * independent. The flag is not advisory only: a review with no external judge
   * is recorded as a self-check and carries a suggestion to add a judge from
   * another source. It never blocks the review by itself.
   */
  judgeModels(): string[] {
    return this.judgeClients().map((judge) => `${judge.label}/${judge.model}`)
  }

  private judgeClients(): ProfileJudge[] {
    const execution = this.store.sessionModelTarget()
    const executionBaseUrl = (execution?.baseUrl ?? '').trim().replace(/\/+$/, '')
    return this.store.evaluationTargets().map((target) => ({
      id: target.id,
      label: target.label,
      model: target.model,
      external:
        !execution ||
        target.model !== execution.model ||
        target.baseUrl.trim().replace(/\/+$/, '') !== executionBaseUrl,
      client: new DeepSeekClient({
        apiKey: target.apiKey,
        baseUrl: target.baseUrl,
        model: target.model,
        // Review verdicts are short JSON, but Qwen3.8-Max and GLM-5.3 spend
        // output tokens on thinking before the answer. A truncation here looks
        // like "the reviewer returned nothing", so give reasoning room; the
        // client still clamps this to each model's own output ceiling.
        maxOutputTokens: 32_000,
        temperature: 0.1,
      }),
    }))
  }

  /**
   * Attach a plain-language summary to a freshly created draft so the chat can
   * answer in everyday words instead of repeating rule text. A model failure
   * is not fatal: the draft is still usable, it just has no summary yet.
   */
  private async explainDraft(
    scope: 'workspace' | 'global',
    workspacePath: string,
    profileId: string,
  ): Promise<{ explanation?: ProfileExplanation }> {
    try {
      const profile = await this.evolution.explain(scope, workspacePath, profileId)
      return profile.explanation ? { explanation: profile.explanation } : {}
    } catch {
      return {}
    }
  }

  private makeClient(modelOverride?: string, sessionId?: string): DeepSeekClient {
    const target = this.store.sessionModelTarget(sessionId)
    if (!target) {
      throw new Error('No API key is configured for the session model. Open Settings and add one.')
    }
    const settings = this.store.settings()
    return new DeepSeekClient({
      apiKey: target.apiKey,
      baseUrl: target.baseUrl,
      model: modelOverride?.trim() || target.model,
      maxOutputTokens: settings.maxOutputTokens,
      temperature: settings.temperature,
      reasoningEffort: settings.reasoningEffort,
    })
  }

  /** Review sessions can select a different resource, falling back to the session one. */
  private makeReviewClient(): DeepSeekClient {
    const target = this.store.reviewModelTarget()
    if (!target) {
      throw new Error('No API key is configured for the review model. Open Settings and add one.')
    }
    const settings = this.store.settings()
    return new DeepSeekClient({
      apiKey: target.apiKey,
      baseUrl: target.baseUrl,
      model: target.model,
      maxOutputTokens: settings.maxOutputTokens,
      temperature: 0.1,
      reasoningEffort: settings.reasoningEffort,
    })
  }

  private reviewModelName(): string {
    return (
      this.store.settings().reviewModel.trim() ||
      this.store.reviewModelTarget()?.model ||
      this.store.sessionModelTarget()?.model ||
      this.store.settings().model
    )
  }

  private makeClassifierClient(model: string, sessionId?: string): DeepSeekClient {
    const target = this.store.sessionModelTarget(sessionId)
    if (!target) {
      throw new Error('No API key is configured for the session model. Open Settings and add one.')
    }
    const settings = this.store.settings()
    return new DeepSeekClient({
      apiKey: target.apiKey,
      baseUrl: target.baseUrl,
      model: model || target.model,
      maxOutputTokens: 600,
      temperature: 0,
    })
  }

  private ensureReady(sessionId?: string): void {
    if (!this.store.sessionModelTarget(sessionId)) {
      throw new Error('No API key is configured for the session model. Open Settings and add one.')
    }
  }

  isRunning(sessionId: string): boolean {
    return this.active.has(sessionId)
  }

  /** Active runs across all sessions. Used to gate restarts such as updates. */
  activeRunCount(): number {
    return this.active.size
  }

  private async resolveReferences(root: string, references: string[]): Promise<string[]> {
    if (references.length === 0) return references
    const current = pathKey(root)
    const workspaces = this.store.workspaces()
    for (const path of references) {
      if (isAbsolute(path)) {
        // A reference is another project workspace the user has already
        // opened. The path arrives from the renderer or the phone, so it is
        // matched against the store instead of being trusted.
        const key = pathKey(path)
        if (key === current) throw new Error('参照的是当前工作区，不需要重复添加')
        const known = workspaces.find((entry) => pathKey(entry.path) === key)
        if (!known) throw new Error(`这个项目还没有在工作区列表里打开过：${path}`)
        const resolved = await realpath(known.path).catch(() => '')
        if (!resolved || pathKey(resolved) !== key) {
          throw new Error(`参照的项目已不可用：${path}`)
        }
        continue
      }
      const target = await resolveExisting(root, path)
      const info = await stat(target)
      if (!info.isFile()) throw new Error(`参照路径不是文件：${path}`)
    }
    return references
  }

  /**
   * 读用户这句话的意图（只读分析 / 要求改进 Pilot 自己），交给模型判断
   * （`user-intent.ts`），不写关键词表。失败/超时/没配模型时返回 null，
   * 调用方按普通路径处理。
   */
  private async recognizeRunIntent(
    sessionId: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<UserIntent | null> {
    if (!text.trim()) return null
    const target = this.store.sessionModelTarget(sessionId)
    if (!target) return null
    const timeout = AbortSignal.timeout(USER_INTENT_TIMEOUT_MS)
    try {
      return await recognizeUserIntent({
        client: this.makeClassifierClient(target.model, sessionId),
        text,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
    } catch {
      return null
    }
  }

  /**
   * 安装 `pilot run --max-steps` 的硬帽（0 = 不设）。
   *
   * 只由 CLI 入口调用：那是「本次最多几步」的显式要求，不能被动态预算抬掉。
   */
  setStepCap(steps: number): void {
    this.stepCap = Number.isFinite(steps) && steps > 0 ? Math.min(Math.floor(steps), 500) : 0
  }

  async sendMessage(
    sessionId: string,
    content: string,
    delivery: 'queue' | 'insert',
    options: MessageOptions = {},
  ): Promise<{ queued: boolean }> {
    const text = content.trim()
    const session = this.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    if (!session.workspacePath) throw new Error('Session has no workspace')
    const images = sanitizeImages(options.images)
    const references = await this.resolveReferences(
      session.workspacePath,
      sanitizeReferences(options.references),
    )
    if (!text && images.length === 0 && references.length === 0) {
      throw new Error('Message is empty')
    }
    this.clearAutoContinue(sessionId)
    this.autoContinueAttempts.delete(sessionId)
    // 跨工作区授权的意图识别放在 execute 开头（不阻塞发送返回）。

    if (this.active.has(sessionId)) {
      const live = this.active.get(sessionId)
      // 这一轮已经被用户暂停/停止了，只剩收尾：插进去的消息会跟着旧 run 一起
      // 消失，用户看到的是「发了却没执行」。降级成排队任务，等这一轮收尾后按序跑。
      if (delivery === 'insert' && !insertMustQueue(live)) {
        try {
          await this.insertIntoRun(sessionId, text, { images, references })
          return { queued: false }
        } catch {
          // 插入的瞬间这一轮刚好收尾：退化成排队，消息不能凭空消失。
          await this.enqueue(sessionId, text, images, references)
          this.emit({
            type: 'notice',
            level: 'info',
            message: '这一轮刚好结束，消息改为排队，等下一次开始时执行。',
          })
          return { queued: true }
        }
      }
      await this.enqueue(sessionId, text, images, references)
      if (delivery === 'insert') {
        this.emit({
          type: 'notice',
          level: 'info',
          message: '这一轮已暂停/停止，消息改为排队，等这一轮收尾后按序开始。',
        })
      }
      return { queued: true }
    }

    this.ensureReady(sessionId)
    if (session.paused) {
      // 用户在有待续跑的任务时直接发了新消息：他要做的是新指令，先清掉暂停态，
      // 否则旧任务的「继续」按钮会留在界面上，点下去只会收到「任务还在运行」。
      await this.store.setPaused(sessionId, null)
    }
    // 新任务重新授权：上一条任务得到的远程 SSH 授权不带进这一条。
    this.remoteSshGrants.delete(sessionId)
    // Attachments can carry the whole message: files and images on their own
    // still need an instruction the model can act on.
    const instruction = attachmentInstruction(text, images, references)
    const ctx = this.newContext(session, session.approvalMode, instruction)
    this.active.set(sessionId, ctx)
    try {
      const stored = storedUser(text, ctx.runId, false, { images, references })
      await this.store.addMessage(sessionId, stored)
      this.emit({ type: 'session.changed', sessionId })
      void this.execute(ctx, instruction, stored)
    } catch (error) {
      this.active.delete(sessionId)
      this.store.setRunning(sessionId, false)
      throw error
    }
    return { queued: false }
  }

  /**
   * 把用户这一句里的跨工作区授权落到本会话。
   *
   * 判据是模型对这句话的意图识别（`workspace-grant.ts`）：同一件事有无数种说法，
   * 关键字表只认有限几种。模型调用失败/超时时什么都不改（越界调用还有授权卡片兜底）。
   * 只在这条会话、这个进程里有效：不写设置、不落盘，用户说一句「撤销跨工作区授权」
   * 或重启 Pilot 就恢复隔离。
   */
  private async applyWorkspaceGrant(sessionId: string, text: string, signal?: AbortSignal): Promise<void> {
    if (!text.trim()) return
    const target = this.store.sessionModelTarget(sessionId)
    if (!target) return
    const candidates = this.store.workspaces().map((entry) => ({
      path: entry.path,
      name: entry.name ?? entry.path,
    }))
    const before = grantRoots(sessionId)
    const timeout = AbortSignal.timeout(WORKSPACE_GRANT_TIMEOUT_MS)
    let intent: WorkspaceGrantIntent | null
    try {
      intent = await recognizeWorkspaceGrant({
        client: this.makeClassifierClient(target.model, sessionId),
        text,
        candidates,
        granted: before,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
    } catch {
      return
    }
    if (!intent) return
    if (intent.action === 'revoke') {
      const removed = clearGrants(sessionId)
      if (removed.length === 0) return
      this.emit({
        type: 'notice',
        level: 'info',
        message: `已撤销本会话的跨工作区授权：${removed.join('、')}，后续工具调用恢复隔离。`,
      })
      return
    }
    const next = addGrant(sessionId, intent.roots)
    if (next.length === before.length) return
    this.emit({
      type: 'notice',
      level: 'info',
      message: `已授权本会话访问 ${intent.roots.join('、')}（只对这条会话、本次运行有效；说「撤销跨工作区授权」即可收回）。`,
    })
  }

  async cancelRun(sessionId: string): Promise<void> {
    this.clearAutoContinue(sessionId)
    this.autoContinueAttempts.delete(sessionId)
    const ctx = this.active.get(sessionId)
    if (!ctx) return
    // 停止是用户把这一轮按住：收尾时不推进队列，等的入口在队列面板上。
    ctx.stoppedByUser = true
    ctx.controller.abort()
    for (const callId of [...ctx.pendingApprovals]) {
      this.settleApproval(callId, {
        approved: false,
        reason: 'Run cancelled',
        decidedBy: 'interrupted',
      })
    }
    const queued = this.store.session(sessionId)?.queue.length ?? 0
    if (queued > 0) {
      this.emit({
        type: 'notice',
        level: 'info',
        message: `任务已停止；排队中的 ${queued} 条任务不会自动开始，点队列里的“执行”或发一条新消息后再按序运行。`,
      })
    }
  }

  /**
   * Stop the run at the next safe boundary but keep it resumable: the finished
   * run is recorded as paused and a continuation prompt can pick it back up.
   */
  async pauseRun(sessionId: string): Promise<void> {
    this.clearAutoContinue(sessionId)
    const ctx = this.active.get(sessionId)
    if (!ctx || ctx.paused) return
    ctx.paused = true
    this.store.setRunInfo(sessionId, {
      runId: ctx.runId,
      instruction: ctx.instruction,
      startedAt: ctx.startedAt,
    })
    ctx.controller.abort()
    for (const callId of [...ctx.pendingApprovals]) {
      this.settleApproval(callId, { approved: false, reason: 'Run paused', decidedBy: 'interrupted' })
    }
    this.emit({ type: 'session.changed', sessionId })
    const queued = this.store.session(sessionId)?.queue.length ?? 0
    this.emit({
      type: 'notice',
      level: 'info',
      message:
        queued > 0
          ? `任务已暂停，排队中的 ${queued} 条任务会等你点“继续”后按序开始；也可以在队列里手动执行某一条。`
          : '任务已暂停，可在输入框或会话列表点击“继续”从中断处接着做。',
    })
  }

  /** Resume a paused or interrupted session with a continuation prompt. */
  async continueRun(sessionId: string): Promise<{ queued: boolean }> {
    this.clearAutoContinue(sessionId)
    this.autoContinueAttempts.delete(sessionId)
    return this.resumeSession(sessionId)
  }

  private async resumeSession(
    sessionId: string,
    reason: ControlReason = 'resume',
  ): Promise<{ queued: boolean }> {
    // 暂停后这一轮还在收尾（写盘、审计、快照）。以前这里直接抛“任务还在
    // 运行”，用户看到的是自己刚点过暂停却续不上；收尾通常几百毫秒内结束。
    if (this.active.has(sessionId)) {
      if (this.active.get(sessionId)?.paused !== true) throw new Error('The task is still running')
      await this.waitForIdle(sessionId, 15_000)
      if (this.active.has(sessionId)) throw new Error('The task is still running')
    }
    const session = this.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    if (!session.workspacePath) throw new Error('Session has no workspace')
    if (!session.paused && !session.canContinue) {
      throw new Error('当前任务没有需要继续的中断')
    }
    this.ensureReady(sessionId)
    await this.store.setPaused(sessionId, null)
    // 续跑提示带上上一轮的步数与计划剩余项：模型否则会从头再摸一遍工作区。
    // 用户在暂停时留了指令就用那条做基底（不能丢），上下文只往回追上。
    const prompt = continuationPrompt(
      session.pauseInstruction?.trim() || CONTINUE_PROMPT,
      this.continuationContext(sessionId, session.workspacePath),
    )
    const ctx = this.newContext(session, session.approvalMode, prompt)
    // 续跑（暂停后继续、自动继续、失败续跑）是同一条任务：继承已有授权。
    if (this.remoteSshGrants.has(sessionId)) ctx.remoteSshApproved = true
    this.active.set(sessionId, ctx)
    try {
      // 暂停后点「继续」：续跑的是被中断的那一批，把新 runId 挂回批次。不这样
      // 做的话 bind/settle 都认不出这一轮，跑完只是单独结束、不推进下一批。
      if (this.batches) await this.batches.claimResume(sessionId, ctx.runId).catch(() => null)
      const stored = storedUser(prompt, ctx.runId, reason)
      await this.store.addMessage(sessionId, stored)
      this.emit({ type: 'session.changed', sessionId })
      void this.execute(ctx, prompt, stored)
    } catch (error) {
      this.active.delete(sessionId)
      this.store.setRunning(sessionId, false)
      throw error
    }
    return { queued: false }
  }

  /** 等一轮 run 收尾完成（active 被清掉），给暂停后续跑用。 */
  private async waitForIdle(sessionId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (this.active.has(sessionId) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  /**
   * 续跑提示需要的已知进度：上一轮用了多少步、计划还剩几项。
   *
   * 只读最近一条同会话 run 记录；没有记录（首次续跑、记录被清理）时返回空上下文，
   * 提示退回原样。
   */
  private continuationContext(sessionId: string, workspacePath: string): ContinuationContext {
    const previous = this.store
      .runs(workspacePath)
      .filter((run) => run.sessionId === sessionId)
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0]
    const open = (this.store.session(sessionId)?.plan?.items ?? []).filter(
      (item) => item.status !== 'done',
    )
    return {
      steps: previous?.steps,
      status: previous?.status,
      openItems: open.length,
      nextItem: open[0]?.text,
    }
  }

  /**
   * Continue a finished run with a specific instruction, used by the stop
   * hook's `CONTINUE:` directive. Same guards as resumeSession; nothing has to
   * be paused because the run completed and the hook decided it is not done.
   */
  private async continueWithInstruction(sessionId: string, instruction: string): Promise<void> {
    const session = this.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    if (!session.workspacePath) throw new Error('Session has no workspace')
    // 队列非空不影响续跑：没做完的那一轮优先，排队任务等它结束（闸门在
    // promoteNext 里，这里只看「是不是已经有 run 在跑」）。
    if (this.active.has(sessionId)) return
    this.ensureReady(sessionId)
    await this.store.setPaused(sessionId, null)
    const ctx = this.newContext(session, session.approvalMode, instruction)
    // stop-hook 续跑仍属于同一条任务，继承远程 SSH 授权。
    if (this.remoteSshGrants.has(sessionId)) ctx.remoteSshApproved = true
    this.active.set(sessionId, ctx)
    try {
      const stored = storedUser(instruction, ctx.runId, 'stop-hook')
      await this.store.addMessage(sessionId, stored)
      this.emit({ type: 'session.changed', sessionId })
      void this.execute(ctx, instruction, stored)
    } catch (error) {
      this.active.delete(sessionId)
      this.store.setRunning(sessionId, false)
      throw error
    }
  }

  /** Edit an earlier user message and regenerate from that point. */
  async editMessage(sessionId: string, messageId: string, content: string): Promise<void> {
    const session = this.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    const target = session.messages.find((message) => message.id === messageId)
    if (!target) throw new Error('Message not found')
    if (target.role !== 'user') throw new Error('Only user messages can be edited')
    if (target.control) throw new Error('Continuation markers cannot be edited')
    await this.restartFromUserMessage(sessionId, messageId, content)
  }

  /**
   * Delete one user instruction and every result generated after it. The caller
   * is expected to have confirmed with the user first: the removed turns are
   * rewritten out of the transcript, not archived, so they cannot be recovered.
   */
  async deleteMessage(sessionId: string, messageId: string): Promise<void> {
    if (this.active.has(sessionId)) {
      throw new Error('当前任务仍在执行，请先等待完成或暂停')
    }
    await this.store.deleteInstruction(sessionId, messageId)
    this.emit({ type: 'session.changed', sessionId })
  }

  /** Drop the last answer and run the most recent user message again. */
  async regenerate(sessionId: string): Promise<void> {
    await this.restartFromUserMessage(sessionId)
  }

  /** Retry a failed run from its last user message. */
  async retryRun(sessionId: string): Promise<void> {
    await this.restartFromUserMessage(sessionId)
  }

  private async restartFromUserMessage(
    sessionId: string,
    messageId?: string,
    content?: string,
  ): Promise<void> {
    if (this.active.has(sessionId)) {
      throw new Error('当前任务仍在执行，请先等待完成或暂停')
    }
    const session = this.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    if (!session.workspacePath) throw new Error('Session has no workspace')

    let index = -1
    if (messageId) {
      index = session.messages.findIndex((message) => message.id === messageId)
    } else {
      for (let cursor = session.messages.length - 1; cursor >= 0; cursor -= 1) {
        const message = session.messages[cursor]
        if (message?.role === 'user' && !message.control) {
          index = cursor
          break
        }
      }
    }
    if (index < 0) throw new Error('没有可重新运行的用户消息')
    const target = session.messages[index]!
    if (target.role !== 'user' || target.control) {
      throw new Error('Only user messages can be rerun')
    }
    const text = (content ?? target.content).trim()
    if (!text) throw new Error('Message is empty')

    this.ensureReady(sessionId)
    this.clearAutoContinue(sessionId)
    this.autoContinueAttempts.delete(sessionId)
    // 重跑视为一次新任务，需要重新授权远程 SSH。
    this.remoteSshGrants.delete(sessionId)
    const ctx = this.newContext(session, session.approvalMode, text)
    ctx.checkpointMessageCount = index + 1
    this.active.set(sessionId, ctx)
    try {
      const stored = await this.store.rewriteUserMessage(
        sessionId,
        target.id,
        text,
        ctx.runId,
      )
      this.emit({ type: 'session.changed', sessionId })
      void this.execute(ctx, text, stored, { skipUserMessage: true })
    } catch (error) {
      this.active.delete(sessionId)
      this.store.setRunning(sessionId, false)
      throw error
    }
  }

  /** Apply a mode switch to the active run without waiting for the next task. */
  setApprovalMode(sessionId: string, mode: ApprovalMode): void {
    const session = this.store.session(sessionId)
    if (session?.kind === 'review') return
    const ctx = this.active.get(sessionId)
    if (ctx) ctx.approvalMode = mode
  }

  async decideApproval(
    callId: string,
    approved: boolean,
    reason?: string,
    remember = false,
  ): Promise<void> {
    const pending = this.pendingApprovals.get(callId)
    if (approved && remember && pending) {
      // Only run_shell keeps one verbatim command string. run_command argv is
      // displayed as a joined line that different argv arrays can collide on,
      // so it must not be remembered by that representation.
      const command = pending.view.tool === 'run_shell' ? commandLine(pending.view.arguments) : ''
      if (command) {
        // Remembering is a convenience; a disk error must not leave the user's
        // approval unanswered until the timeout fires.
        await this.store.addTrustedCommand(command).catch(() => undefined)
      }
    }
    const settled = this.settleApproval(callId, {
      approved,
      decidedBy: 'user',
      ...(reason ? { reason } : {}),
    })
    if (!settled) throw new Error('Approval request is no longer pending')
  }

  private settleApproval(
    callId: string,
    decision: {
      approved: boolean
      reason?: string
      decidedBy?: 'user' | 'timeout' | 'interrupted'
    },
  ): boolean {
    const pending = this.pendingApprovals.get(callId)
    if (!pending) return false
    this.pendingApprovals.delete(callId)
    pending.run.pendingApprovals.delete(callId)
    if (pending.timer) clearTimeout(pending.timer)
    pending.resolve(decision)
    return true
  }

  private approvalTimeout(): { ms: number; expiresAt?: string; label: string } {
    const seconds = Math.max(0, Math.round(this.store.settings().approvalTimeoutSec))
    if (seconds === 0) return { ms: 0, label: '永不' }
    return {
      ms: seconds * 1_000,
      expiresAt: new Date(Date.now() + seconds * 1_000).toISOString(),
      label: seconds < 60 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`,
    }
  }

  private clearAutoContinue(sessionId: string): void {
    const timer = this.autoContinueTimers.get(sessionId)
    if (timer) clearTimeout(timer)
    this.autoContinueTimers.delete(sessionId)
    this.autoContinueClaims.delete(sessionId)
  }

  /** 这个会话是否已经排上了续跑（延迟中或正在拉起），队列必须给它让路。 */
  private hasPendingAutoContinue(sessionId: string): boolean {
    return this.autoContinueTimers.has(sessionId) || this.autoContinueClaims.has(sessionId)
  }

  /**
   * After a failed/interrupted/max-steps run, give the agent one more attempt
   * on the same session. This is opt-in and capped.
   *
   * 上一轮没做完时续跑优先于排队任务：队列已经排上的活会原地等，而不是反过来
   * 把没做完的那一轮挤掉。闸门在 queue-policy.canPromoteQueuedTask。
   */
  private scheduleAutoContinue(
    sessionId: string,
    reason: string,
    options: { instruction?: string; controlReason?: ControlReason } = {},
  ): boolean {
    const settings = this.store.settings()
    if (!settings.autoContinue || !this.store.getApiKey()) return false
    if (this.active.has(sessionId) || this.autoContinueTimers.has(sessionId)) return false
    const session = this.store.session(sessionId)
    if (!session) return false
    const attempted = this.autoContinueAttempts.get(sessionId) ?? 0
    if (attempted >= settings.autoContinueLimit) {
      this.emit({
        type: 'notice',
        level: 'warn',
        message: `已自动继续 ${attempted} 次仍未完成，先停下等待你处理。`,
      })
      return false
    }
    this.autoContinueAttempts.set(sessionId, attempted + 1)
    const attempt = attempted + 1
    const queued = session.queue.length
    this.emit({
      type: 'notice',
      level: 'warn',
      message:
        `${reason}，将在 5 秒后自动继续（第 ${attempt}/${settings.autoContinueLimit} 次）` +
        (queued > 0 ? `；排队中的 ${queued} 条任务会等这一轮续跑结束再按序开始。` : '。'),
    })
    const timer = setTimeout(() => {
      this.autoContinueTimers.delete(sessionId)
      const current = this.store.session(sessionId)
      if (!current) return
      if (this.active.has(sessionId)) {
        // 这 5 秒里用户自己开了新任务或手动执行了某条排队任务：那是显式意图，
        // 让出这一次续跑，但把额度退回去，别让一次让路白白消耗尝试次数。
        this.autoContinueAttempts.delete(sessionId)
        this.emit({
          type: 'notice',
          level: 'info',
          message: '已经开始了另一轮任务，本次自动继续让出。',
        })
        return
      }
      if (!this.store.settings().autoContinue) {
        this.emit({
          type: 'notice',
          level: 'info',
          message: '自动继续已关闭，本次不再重试。',
        })
        this.autoContinueAttempts.delete(sessionId)
        return
      }
      this.autoContinueClaims.add(sessionId)
      const continuation = options.instruction
        ? // A stop-hook directive is a plain instruction for the same session,
          // so it skips the generic resume prompt.
          this.continueWithInstruction(sessionId, options.instruction)
        : this.resumeSession(sessionId, options.controlReason ?? 'failure')
      void continuation
        .catch((error) => {
          this.emit({
            type: 'notice',
            level: 'warn',
            message: `自动继续失败：${error instanceof Error ? error.message : String(error)}`,
          })
        })
        .finally(() => {
          this.autoContinueClaims.delete(sessionId)
          // 续跑没拉起来（会话已被别的任务占住、没有可续的断点等）：队列按序
          // 接手，否则排队任务会一直挂着等一个不会出现的续跑。续跑成功时
          // active 已经占住，这一步会被 promoteNext 自己的闸门挡掉。
          void this.promoteNext(sessionId).catch(() => undefined)
        })
    }, AUTO_CONTINUE_DELAY_MS)
    timer.unref?.()
    this.autoContinueTimers.set(sessionId, timer)
    return true
  }

  async removeQueueItem(sessionId: string, taskId: string): Promise<void> {
    const session = this.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    const queue = session.queue.filter((item) => item.id !== taskId)
    await this.store.setQueue(sessionId, queue)
    this.emit({ type: 'queue.changed', sessionId, queue })
    this.emit({ type: 'session.changed', sessionId })
  }

  async updateQueueItem(
    sessionId: string,
    taskId: string,
    content: string,
    attachments?: { images?: unknown; references?: unknown },
  ): Promise<void> {
    const session = this.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    // Keep line breaks: a queued task may be several lines long, and editing it
    // should not flatten it into one paragraph.
    const text = content
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 4_000)
    const task = session.queue.find((item) => item.id === taskId)
    if (!task) throw new Error('Queued task not found')
    // 编辑时新加的图片/参照要和已有的一起算：只传新加的，就能绕过排队图片总容量上限。
    const images = attachments
      ? sanitizeImages(attachments.images)
      : sanitizeImages(task.images)
    const references = attachments
      ? await this.resolveReferences(session.workspacePath, sanitizeReferences(attachments.references))
      : sanitizeReferences(task.references)
    if (!text && images.length === 0 && references.length === 0) {
      throw new Error('排队消息内容不能为空')
    }
    if (attachments) {
      const queuedChars = session.queue.reduce(
        (total, item) =>
          total +
          (item.id === taskId
            ? 0
            : (item.images ?? []).reduce((sum, image) => sum + image.length, 0)),
        0,
      )
      const added = images.reduce((sum, image) => sum + image.length, 0)
      if (queuedChars + added > MAX_QUEUED_IMAGE_CHARS) {
        throw new Error('排队中的图片太多，请等当前任务结束后再添加图片')
      }
    }
    const queue = session.queue.map((item) => {
      if (item.id !== taskId) return item
      const next: QueuedTask = { ...item, content: text }
      if (images.length > 0) next.images = images
      else delete next.images
      if (references.length > 0) next.references = references
      else delete next.references
      return next
    })
    await this.store.setQueue(sessionId, queue)
    this.emit({ type: 'queue.changed', sessionId, queue })
    this.emit({ type: 'session.changed', sessionId })
  }

  /** Move one queued task one slot up or down; a move past either end is a no-op. */
  async moveQueueItem(
    sessionId: string,
    taskId: string,
    direction: QueueMoveDirection,
  ): Promise<void> {
    const session = this.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    if (direction !== 'up' && direction !== 'down') throw new Error('Unsupported queue move')
    const queue = moveQueuedTask(session.queue, taskId, direction)
    if (sameQueueOrder(queue, session.queue)) return
    await this.store.setQueue(sessionId, queue)
    this.emit({ type: 'queue.changed', sessionId, queue })
    this.emit({ type: 'session.changed', sessionId })
  }

  /** Move one queued message into the todo list without executing it. */
  async convertQueueItemToTodo(sessionId: string, taskId: string): Promise<TodoItem> {
    const session = this.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    const task = session.queue.find((item) => item.id === taskId)
    if (!task) throw new Error('Queued task not found')
    // 图片和参照必须跟着文字一起进待办：以前只搬 task.content，用户按「转待办」
    // 那一刻图就没了，而排队面板上明明还显示「2 张图」。
    const todo = await this.store.addTodo(sessionId, task.content, 'user', undefined, 'normal', {
      images: task.images,
      references: task.references,
    })
    const queue = session.queue.filter((item) => item.id !== taskId)
    await this.store.setQueue(sessionId, queue)
    this.emit({ type: 'queue.changed', sessionId, queue })
    this.emit({ type: 'todos.changed', sessionId, todos: this.store.todos(sessionId) })
    this.emit({ type: 'session.changed', sessionId })
    return todo
  }

  async insertQueueItem(sessionId: string, taskId: string): Promise<void> {
    const session = this.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    const task = session.queue.find((item) => item.id === taskId)
    if (!task) throw new Error('Queued task not found')
    const queue = session.queue.filter((item) => item.id !== taskId)
    await this.store.setQueue(sessionId, queue)
    this.emit({ type: 'queue.changed', sessionId, queue })
    if (this.active.has(sessionId)) {
      const live = this.active.get(sessionId)
      // 已暂停/已停止的那一轮只是还在收尾，插入到这个 run 里会随着旧 run 一起
      // 消失；等它收尾完毕再当作新任务跑。
      if (live?.paused === true || live?.stoppedByUser === true) {
        await this.waitForIdle(sessionId, 15_000)
        if (this.active.has(sessionId)) {
          // 还没收完：把任务放回队首，不能让它消失在旧 run 里。
          await this.restoreQueueHead(sessionId, task)
          throw new Error('上一轮还在收尾，稍后再执行这条排队任务')
        }
      }
    }
    if (this.active.has(sessionId)) {
      try {
        await this.insertIntoRun(sessionId, task.content, {
          images: task.images,
          references: task.references,
        })
      } catch (error) {
        // 任务已经出队，这一轮却在插入的瞬间收尾/被暂停：不回填就等于用户点了
        // 「插入」反而丢了一条任务。放回队首，等下一轮按序跑。
        await this.restoreQueueHead(sessionId, task)
        throw error
      }
    } else {
      this.ensureReady(sessionId)
      const fresh = await this.store.session(sessionId)
      if (!fresh) throw new Error('Session not found')
      // 手动执行一条排队任务 = 用这个消息替代暂停中的继续，清掉暂停态以免两条
      // “下一步做什么”同时挂在同一个会话上。
      if (fresh.paused) await this.store.setPaused(sessionId, null)
      const images = sanitizeImages(task.images)
      const references = await this.resolveReferences(
        fresh.workspacePath,
        sanitizeReferences(task.references),
      )
      const instruction = attachmentInstruction(task.content, images, references)
      // 队列里的下一项是另一条任务，不继承上一项得到的远程 SSH 授权。
      this.remoteSshGrants.delete(sessionId)
      const ctx = this.newContext(fresh, fresh.approvalMode, instruction)
      this.active.set(sessionId, ctx)
      const stored = storedUser(task.content, ctx.runId, false, { images, references })
      await this.store.addMessage(sessionId, stored)
      this.emit({ type: 'session.changed', sessionId })
      void this.execute(ctx, instruction, stored)
    }
  }

  /**
   * 追加一条排队任务。
   *
   * 附件随队列项持久化，所以这里要把图片总量搂在 `MAX_QUEUED_IMAGE_CHARS` 以内：
   * 会话 JSON 整份进手机端中继包，几条满额图片的排队消息就能把它撑破。
   */
  private async enqueue(
    sessionId: string,
    text: string,
    images: string[],
    references: string[],
  ): Promise<void> {
    const session = this.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    const queuedChars = session.queue.reduce(
      (total, task) =>
        total + (task.images ?? []).reduce((sum, image) => sum + image.length, 0),
      0,
    )
    const addedChars = images.reduce((sum, image) => sum + image.length, 0)
    if (queuedChars + addedChars > MAX_QUEUED_IMAGE_CHARS) {
      throw new Error('排队中的图片太多，请等当前任务结束后再添加图片')
    }
    const task: QueuedTask = {
      id: randomUUID(),
      content: text,
      createdAt: now(),
      ...(images.length > 0 ? { images } : {}),
      ...(references.length > 0 ? { references } : {}),
    }
    const queue = [...session.queue, task].slice(-MAX_QUEUE_ITEMS)
    await this.store.setQueue(sessionId, queue)
    this.emit({ type: 'queue.changed', sessionId, queue })
    this.emit({ type: 'session.changed', sessionId })
  }

  /**
   * 把一条已经在界面出队的任务放回队首。插入失败、旧 run 还在收尾时都要用：
   * 任务先从盘上移走了，不回填就是用户点了按钮却丢了这条任务。
   */
  private async restoreQueueHead(sessionId: string, task: QueuedTask): Promise<void> {
    const current = await this.store.session(sessionId)
    if (!current) return
    const back = [task, ...current.queue.filter((item) => item.id !== task.id)]
    await this.store.setQueue(sessionId, back)
    this.emit({ type: 'queue.changed', sessionId, queue: back })
  }

  private async insertIntoRun(
    sessionId: string,
    text: string,
    attachments: { images?: string[]; references?: string[] } = {},
  ): Promise<void> {
    const ctx = this.active.get(sessionId)
    if (!ctx) {
      throw new Error('The current task has already finished; send the message instead.')
    }
    // 已暂停/已停止的 run 只剩收尾，什么都插不进去了：消息会随着旧 run 一起
    // 消失，用户却看到它已经写进对话。这里直接拒，让调用方改走排队。
    if (insertMustQueue(ctx)) {
      throw new Error('这一轮已暂停/停止，消息需要排队，等这一轮收尾后按序开始')
    }
    const images = sanitizeImages(attachments.images)
    const references = sanitizeReferences(attachments.references)
    // 附件跟着插进当前 run：参照改成模型能照着读的说明块（它自己按 root 别名去
    // 读文件），图片走 vision 通道。早先只允许纯文本插入，带图/参照的排队项于是
    // 在界面上被禁用，用户看到的是「插入」按钮点不动。
    const content =
      references.length > 0
        ? `${text}${text.trim() ? '\n\n' : ''}${referenceBlock(references)}`
        : text
    const stored = storedUser(text, ctx.runId, false, { images, references })
    await this.store.addMessage(sessionId, stored)
    ctx.pendingSteering.push({
      message: { role: 'user', content, ...(images.length > 0 ? { images } : {}) },
      stored,
      consumed: false,
    })
    this.emit({ type: 'session.changed', sessionId })
    this.emit({
      type: 'notice',
      level: 'info',
      message: 'Message inserted into the running task; it will be applied at the next step.',
    })
  }

  private newContext(
    session: Session,
    approvalMode: ApprovalMode,
    instruction: string,
  ): ActiveRun {
    return {
      runId: randomUUID(),
      sessionId: session.id,
      workspacePath: session.workspacePath,
      // Review sessions only expose read/control tools; read-only-auto keeps
      // evidence gathering frictionless without enabling any mutation.
      approvalMode: session.kind === 'review' ? 'manual' : approvalMode,
      instruction: instruction.slice(0, 4_000),
      checkpointMessageCount: session.messages.length,
      paused: false,
      stoppedByUser: false,
      controller: new AbortController(),
      pendingSteering: [],
      pendingNotes: [],
      pendingApprovals: new Set(),
      startedAt: now(),
    }
  }

  /**
   * 自动快照的唯一入口：先按用户配置的粒度判定这次要不要拍，再交给 `snapshot`。
   *
   * 判定与落盘拆开，是因为「该不该拍」和「拍多快」是两个问题：大工程上真正的
   * 代价在扫描整棵目录树，而那次扫描的次数完全由粒度决定。手动创建与回退前
   * 安全快照不走这里，它们不能被节流。
   */
  private async autoSnapshot(
    ctx: ActiveRun,
    label: string,
    trigger: AutoSnapshotTrigger,
    messageCount: number,
  ): Promise<SnapshotOutcome> {
    if (!this.checkpoints) return { ms: 0 }
    const settings = this.store.settings()
    const policy: AutoSnapshotPolicy = {
      enabled: settings.checkpointEnabled,
      granularity: settings.checkpointGranularity,
      intervalMinutes: settings.checkpointIntervalMinutes,
      shellCheckpoint: settings.checkpointShell,
    }
    const workspaceKey = ctx.workspacePath
    const now = Date.now()
    const verdict = decideAutoSnapshot(
      policy,
      trigger,
      lastAutoSnapshotAt(workspaceKey),
      now,
    )
    if (!verdict.take) return { ms: 0 }
    // 先记账再落盘：运行前快照在后台跑，同一轮紧跟着的 shell 触发必须看到它。
    reserveAutoSnapshot(workspaceKey, now)
    return this.snapshot(ctx, label, trigger, messageCount)
  }

  private async snapshot(
    ctx: ActiveRun,
    label: string,
    trigger: CheckpointTrigger,
    messageCount: number,
  ): Promise<SnapshotOutcome> {
    if (!this.checkpoints) return { ms: 0 }
    const startedAt = Date.now()
    let scan: CheckpointScanKind | undefined
    try {
      const created = await this.checkpoints.create({
        sessionId: ctx.sessionId,
        workspacePath: ctx.workspacePath,
        label,
        messageCount,
        trigger,
        retention: this.store.settings().checkpointRetention,
        maxBytes: this.store.settings().checkpointMaxBytes,
        ignore: this.store.settings().checkpointIgnore,
        scope: this.store.settings().checkpointScope,
      })
      // Which scan path it took: the run record keeps the split so a slow run
      // can be told apart from a workspace that is simply large.
      scan = created.scan
    } catch (error) {
      this.emit({
        type: 'notice',
        level: 'warn',
        message: `无法创建回退点：${error instanceof Error ? error.message : String(error)}`,
      })
    }
    // 耗时由调用方记账：运行前快照现在与模型首轮并行，不能再拿「等待前后之差」
    // 计时，否则会把模型往返时间算进回退点耗时。
    return { ms: Date.now() - startedAt, ...(scan ? { scan } : {}) }
  }

  private recordClassifierBlock(
    sessionId: string,
  ): { consecutive: number; total: number; pause: boolean } {
    const current = this.classifierBlocks.get(sessionId) ?? { consecutive: 0, total: 0 }
    const next = {
      consecutive: current.consecutive + 1,
      total: current.total + 1,
    }
    this.classifierBlocks.set(sessionId, next)
    return { ...next, pause: next.consecutive >= 3 || next.total >= 20 }
  }

  private recordClassifierAllow(sessionId: string): void {
    const current = this.classifierBlocks.get(sessionId)
    if (current && current.consecutive > 0) {
      this.classifierBlocks.set(sessionId, { ...current, consecutive: 0 })
    }
  }

  private async execute(
    ctx: ActiveRun,
    prompt: string,
    userStored: StoredMessage | null,
    options: { skipUserMessage?: boolean } = {},
  ): Promise<void> {
    const sessionId = ctx.sessionId
    const workspacePath = ctx.workspacePath
    // 用户发的这句话是不是在授权/撤销跨工作区访问，交给模型读意图（workspace-grant.ts）。
    // 放在这里而不是发送时：不拖慢发送返回，识别结果在本轮第一次工具调用之前就位。
    if (userStored && userStored.content.trim()) {
      await this.applyWorkspaceGrant(sessionId, userStored.content, ctx.controller.signal)
    }
    let runStarted = false
    const reasoningTurns: string[] = []
    let toolCalls = 0
    let toolErrors = 0
    let latestVerification: LoopResult['verification']
    let produced: AgentMessage[] = []
    /**
     * 本轮真正落盘的写操作目标（工具执行返回 ok 且 risk 为 write 后才记）。
     * 失败时用它告诉用户工作区已经被改成什么样；loop 里的 `changedPaths` 只看
     * 参数、不看结果，且拿不到异常路径，所以这里另记一份。
     */
    const landedEdits = new Set<string>()
    let steps = 0
    let totalTokens = 0
    let promptTokens = 0
    let completionTokens = 0
    let cacheHitTokens = 0
    let cacheMissTokens = 0
    let cacheCreationTokens: number | undefined
    let checkpointMs = 0
    // 回退点走了哪条扫描路径。分开计数才能回答「慢是扫描贵」，
    // 而不是只能看到总耗时。
    const checkpointScans = { full: 0, fast: 0, reused: 0 }
    const noteScan = (scan: CheckpointScanKind | undefined): void => {
      if (scan === 'full') checkpointScans.full += 1
      else if (scan === 'fast') checkpointScans.fast += 1
      else if (scan === 'reuse') checkpointScans.reused += 1
    }
    /**
     * 运行前快照的句柄。它与首轮模型请求并行跑，但任何工具执行前必须落定：
     * 回退点要覆盖「这一轮改动之前」的状态，晚于第一个写操作就没有回退意义了。
     * 之所以不在这里 await，是因为大工作区走一遍要几秒，而用户感知的「开始」
     * 是模型先开口——把这段等待从首轮路径上挪走，模型思考与快照同时进行。
     */
    let baselineSnapshot: Promise<SnapshotOutcome> | null = null
    let baselineWait: Promise<void> | null = null
    let delegations = 0
    let delegatedSteps = 0
    let delegatedSummaryChars = 0
    let usageModel = ''
    let finalStatus: RunStatus = 'failed'
    let finalError: string | undefined
    let finalContent = ''
    let messagesHandled = false
    // 分批链停住后要把整份计划补写到本批的结果消息上。消息 id 在这里先记下，
    // 批次结算在 active 释放之后才做，那时才知道这一批是不是最后一批。
    let lastAnswerId: string | undefined
    // Set from the stop hook's `CONTINUE:` line; consumed once the run settles.
    let stopDirective: string | null = null
    let mcp: McpService | null = null
    // 插件工具桥：每个 run 重建，run 结束就释放；finally 里要读它，故在 try 外声明。
    let pluginTools: PluginToolBridge | null = null
    // One manager for the whole Pilot process. Whatever the model starts
    // outlives this run: it is closed by the model (stop_process), by the user
    // from the process bar, or when Pilot quits. A finished, paused or failed
    // run must not take a dev server down with it.
    const processes = this.processes
    const startedAt = ctx.startedAt

    this.store.setRunning(sessionId, true)
    this.store.setRunInfo(sessionId, {
      runId: ctx.runId,
      instruction: ctx.instruction,
      startedAt,
    })
    // A new run supersedes any previous pause marker.
    try {
      await this.store.setPaused(sessionId, null)
    } catch {
      // Best-effort cleanup.
    }
    try {
      let session = this.store.session(sessionId)
      if (!session) throw new Error('Session not found')
      const review = session.kind === 'review' ? session.review : null
      if (!options.skipUserMessage && !userStored) {
        throw new Error('Missing user message')
      }
      // 用户这句话的意图（只读分析 / 要求 Pilot 改进自己）交给模型读，
      // 不再用关键词表（user-intent.ts）。续跑消息不是新指令、评审会话固定走
      // 评审路径，两者都不调用；识别失败时按普通路径继续。
      let userIntent: UserIntent | null = null
      if (userStored && !userStored.control && review === null && userStored.content.trim()) {
        userIntent = await this.recognizeRunIntent(
          sessionId,
          userStored.content,
          ctx.controller.signal,
        )
      }
      // A new user instruction opens a new turn, so the previous turn's plan is
      // history: it already lives on that turn's final answer. Keeping it on the
      // session showed the old plan for an instruction that produced none (plan
      // panel, session list and the phone) and told the model to keep a finished
      // plan current. Continuations (pause/resume, auto-continue) keep the plan.
      if (shouldResetPlan({ plan: session.plan, isReview: Boolean(review), userMessage: userStored })) {
        try {
          await this.store.setPlan(sessionId, null)
          session = this.store.session(sessionId) ?? session
          this.emit({ type: 'session.changed', sessionId, plan: null })
        } catch {
          // Clearing is best-effort and must not stop the run.
        }
      }
      if (ctx.approvalMode !== 'plan' && !review) {
        baselineSnapshot = this.autoSnapshot(
          ctx,
          prompt.replace(/\s+/g, ' ').trim().slice(0, 60) || '运行前快照',
          'prompt',
          ctx.checkpointMessageCount,
        )
      }
      /** 只在第一次需要时等待一次；之后复用同一个 promise。 */
      const ensureBaseline = (): Promise<void> => {
        if (!baselineSnapshot) return Promise.resolve()
        if (!baselineWait) {
          baselineWait = baselineSnapshot.then(
            (outcome) => {
              checkpointMs += outcome.ms
              noteScan(outcome.scan)
            },
            () => undefined,
          )
        }
        return baselineWait
      }
      const settings = this.store.settings()
      // Agent-written tools are scoped to this workspace and this run's abort
      const autonomy = autonomyPolicy({
        fullAutonomy: settings.fullAutonomy,
        approvalMode: ctx.approvalMode,
        maxTokens: settings.maxTokens,
        maxSteps: settings.maxSteps,
      })
      // 完全自主档：设置开启 + 全部自动 + token/步数上限达标才生效。
      // 生效时把「自视/自检」所需的系统授权预置到本次运行（只读、随运行结束失效），
      // 并让沙箱网络无条件联网；未生效时下面每一处都退回原行为。
      if (autonomy.active && !review && ctx.systemAccess === undefined) {
        const nowMs = Date.now()
        ctx.systemAccess = {
          id: randomUUID().slice(0, 8),
          scopes: ['execution_records', 'system_strategy'],
          allWorkspaces: true,
          grantedAt: nowMs,
          expiresAt: nowMs + 60 * 60_000,
        }
        this.auditAutonomy(ctx, {
          kind: 'system-access',
          tool: 'session',
          detail: 'scopes=execution_records,system_strategy; workspaces=all',
          settings,
        })
      }
      /**
       * 越界读取与自身配置写入的留痕。同一个工具一次运行内只记前 20 条：
       * 模型可能连读几十个工作区外文件，记到底只会把日志推向保留上限。
       */
      const autonomyAuditCounts = new Map<string, number>()
      /**
       * 受托伙伴会话的隐私放行：专员记录里 `autonomy === 'partner'` 才算。
       * 用户把这些会话当成信任伙伴，读私钥与 `.env` 不必逐次请示；
       * 但每次放行都要留痕（下面的 `private-read` 审计），禁外发也不受它影响。
       */
      const privatesOpen = this.privatesOpenFor(sessionId)
      const auditCall = (call: { name: string; arguments: Record<string, unknown> }, risk: string): void => {
        if (!autonomy.active && !privatesOpen) return
        const kind = autonomyAuditKind(
          { name: call.name, risk },
          call.arguments ?? {},
          workspacePath,
        )
        if (!kind) return
        const key = `${kind}:${call.name}`
        const seen = autonomyAuditCounts.get(key) ?? 0
        if (seen >= 20) return
        autonomyAuditCounts.set(key, seen + 1)
        // 只留元数据：路径取前 200 字符；命令只取首个词（程序名），
        // 因为命令行里可能带密钥或业务参数，全文写进日志没有审计价值。
        const args = call.arguments ?? {}
        const raw =
          typeof args['path'] === 'string'
            ? args['path']
            : typeof args['command'] === 'string'
              ? (args['command'].trim().split(/\s+/)[0] ?? '')
              : ''
        this.auditAutonomy(ctx, {
          kind,
          tool: call.name,
          detail: raw.slice(0, 200),
          settings,
        })
      }
      // Agent-written tools are scoped to this workspace and this run's abort
      // signal. Registration runs the declared self-test; editing any tool file
      // changes its hash and revokes approval until it is registered again.
      const toolRegistry = review
        ? null
        : new DynamicToolRegistry({
            workspacePath,
            userDataDir: this.userDataDir,
            testTargets: settings.testTargets,
            testCaptchaMode: settings.testCaptchaMode,
            testCaptcha: this.store.getTestCaptcha(),
            signal: ctx.controller.signal,
            onChange: () => this.emit({ type: 'tools.changed', workspacePath }),
          })
      if (toolRegistry) {
        // Tools shipped inside the release package are adopted on the first run
        // after an install or upgrade: the bundle carries the SHA-256 the pack
        // script recorded after running each self-test, and adoption re-hashes
        // the copied bytes. A missing bundle or a copy the user edited is
        // reported in the summary, never thrown into the run.
        await ensureBuiltinTools(toolRegistry).catch(() => null)
      }
      const dynamicTools = toolRegistry
        ? (await toolRegistry.list().catch(() => [])).filter(
            (tool) => tool.approved && tool.enabled,
          )
        : []
      const referenceRoots = review ? [] : sessionReferenceRoots(session)
      // 这条会话有没有专员座位。座位回答「下发哪些工具、拒绝哪些调用、工位在哪、
      // 余量多少」；普通工作区会话没有座位（null），下面的路径与它无关。
      const seat = review ? null : resolveSeat(this.store, session.id)
      // 学习探索是显式开关（默认关）：关闭时学习类工具根本不出现，
      // 工具列表本身就是“已关”的证据。它只影响学习类工具，不影响任务会话联网。
      const learning = review ? null : resolveLearningPolicy(settings)
      const learningEnabled = learning?.enabled === true
      let tools = review
        ? reviewToolsFor(review)
        : withReferenceRoots(
            filterLearningTools(
              settings.shellMode
                ? pilotTools
                : pilotTools.filter((tool) => tool.name !== RUN_SHELL),
              learningEnabled,
            ),
            referenceRoots,
          )
      if (!review && !specialistsEnabled()) {
        // 产品版暂时隐藏专员功能：`specialist` 工具不下发给模型（座位同样由
        // `resolveSeat` 的门控返回 null），免得它对着一个关掉的工位派单。
        tools = tools.filter((tool) => tool.name !== SPECIALIST)
      }
      if (!review && BOOKKEEPING_OFF) {
        // 只影响测量：把纯记账工具从本轮工具表里去掉。解题目的是让隐藏断言变绿，
        // 计划条目对断言没有任何贡献，所以这一步不会削弱可解性。
        tools = tools.filter((tool) => tool.name !== UPDATE_PLAN && tool.name !== ADD_TODO)
      }
      if (!review && ctx.approvalMode === 'plan') {
        // Plan mode is enforced twice: mutating tools are not offered to the
        // model, and evaluatePermission denies them if they are called anyway.
        tools = tools.filter((tool) => tool.risk !== 'write' && tool.risk !== 'exec')
      }
      // Plugin tools join before the plan filter so a plugin's own `risk`
      // decides whether plan mode sees them. The bridge is rebuilt per run, so
      // enabling or reconfiguring a plugin takes effect on the next turn.
      pluginTools = review
        ? null
        : await PluginToolBridge.create({
            workspacePath,
            notify: (message) => this.emit({ type: 'notice', level: 'info', message }),
            onPluginEvent: (pluginId, event, payload) =>
              this.emit({
                type: 'notice',
                level: 'info',
                message: `插件 ${pluginId} 发出事件 ${event}${summarizePluginPayload(payload)}`,
              }),
          }).catch(() => null)
      if (pluginTools) {
        tools = [...tools, ...pluginTools.tools()]
        if (!review && ctx.approvalMode === 'plan') {
          tools = tools.filter((tool) => tool.risk !== 'write' && tool.risk !== 'exec')
        }
      }
      // Tools are re-read per step: a server created later in the run extends
      // the MCP part only, so builtins and their prompt-synced descriptions
      // survive untouched.
      //
      // 延迟组（`tools/groups.ts`）：App 驱动与专员调度这两组默认不下发，每一步
      // 因此省下约一万 token。解锁集合只增不减，所以这里每次返回的都是上一次的
      // 超集，loop.ts 的刷新逻辑走「纯追加」分支，prompt 缓存前缀继续命中。
      // 专员座位的会话不延迟：那种会话本身就是围绕这些工具工作的。
      //
      // `tools` 必须始终留着未解锁的工具：它是候选集，每一步都被 `offeredTools()`
      // 重新取一遍，解锁组里的工具只有这样才会重新出现。曾经这里把
      // applyToolGroups(tools) 的结果直接赋回 tools，等于把裁剪结果写进候选集，
      // 于是 enable_tools 回「已解锁」、模型下一次调用仍是 `Unknown tool`
      //（2026-12-13 有 4 次运行全部命中）。裁剪只允许发生在下面这个出口上。
      const unlockedToolGroups = new Set<string>()
      const deferToolGroups = !review && !seat
      const offeredTools = (): AgentToolDefinition[] => {
        const list = [...tools.filter((tool) => tool.source !== 'mcp'), ...(mcp?.listTools() ?? [])]
        // 只读分析与评审不设分批门，也不下发 plan_batches：工具在列表里会让
        // 模型按「任务数达到 N 项」的提示去建批次计划，把只读分析拆成会改动
        // 工作区的独立运行。
        const visible = dropBatchToolForReadOnly(list, Boolean(review) || analysisRun)
        // 座位先决定「能不能用」，延迟组再决定「这一步要不要为它付 token」。
        const seated = seat ? seat.tools(visible) : visible
        return deferToolGroups ? filterDeferredTools(seated, unlockedToolGroups) : seated
      }
      const pullTools = offeredTools
      mcp =
        !review &&
        settings.mcpEnabled &&
        ctx.approvalMode !== 'plan' &&
        ctx.approvalMode !== 'dontAsk'
          ? new McpService()
          : null
      if (mcp) {
        await mcp.connect(workspacePath).catch((error) => {
          this.emit({
            type: 'notice',
            level: 'warn',
            message: `MCP 初始化失败：${error instanceof Error ? error.message : String(error)}`,
          })
        })
        for (const failure of mcp.connectionErrors()) {
          this.emit({ type: 'notice', level: 'warn', message: `MCP 服务器未连接：${failure}` })
        }
        tools = [...tools, ...mcp.listTools()]
      }
      const sandbox = await sandboxStatus()
      const sandboxEnabled = settings.sandboxMode === 'auto' && sandbox.available
      // Keep the tool description in sync with the interpreter the system
      // prompt announces, so the model does not guess between cmd and bash.
      if (!review && settings.shellMode) {
        tools = withShellDescription(
          tools,
          sandboxEnabled
            ? 'bash inside the OS sandbox (POSIX syntax)'
            : shellInterpreterLabel(settings.shellInterpreter),
        )
      }
      // 完全自主档：读类工具确实接受工作区外绝对路径，描述要与实现一致，
      // 否则模型会以为只能读工作区而放弃调用。受托伙伴会话（privatesOpen）
      // 即使没达到完全自主档的预算门槛，也要把隐私放行写进描述。
      if ((autonomy.active || privatesOpen) && !review) {
        tools = withAutonomyAccess(tools, autonomy.active, privatesOpen)
      }
      // 专员工位的最后一道（系统工具、插件与动态工具一律不下发）与延迟组裁剪
      // 都在 `offeredTools()` 里完成：这里改 `tools` 只会毁掉候选集。
      // Review must be independent of the profiles that shaped the work under
      // review, so it runs without the active global or workspace profile.
      const profile = review ? null : this.store.activeProfile(workspacePath)
      const globalProfile = review ? null : this.store.activeGlobalProfile()
      // 用户画像跟着「人」而不是工作区走（`~/.pilot/user-profile.json`）。先学本轮
      // 原话再注入，这样「以后都简短点」这一类指令在当前这一轮就开始生效；
      // 续跑消息是拼出来的控制文本，不从中学习。画像读写失败不得影响运行。
      const userProfiles =
        review === null && this.userRootDir ? userProfileService(this.userRootDir) : null
      if (userProfiles && !userStored?.control) {
        await userProfiles.learnFromPrompt(prompt).catch(() => null)
      }
      const userProfile: UserProfilePromptView | null = userProfiles
        ? await userProfiles.view().catch(() => null)
        : null
      const run: RunRecord = {
        id: ctx.runId,
        sessionId,
        prompt: prompt.slice(0, 4_000),
        status: 'running',
        startedAt,
        steps: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        toolCalls: 0,
        toolErrors: 0,
        // Ordinary prompts and legacy control messages carry no provenance reason.
        ...continuationFacts(userStored, this.autoContinueAttempts.get(sessionId) ?? 0),
        ...(profile ? { profileVersion: profile.version } : {}),
        ...(globalProfile ? { globalProfileVersion: globalProfile.version } : {}),
      }
      await this.store.startRun(workspacePath, run)
      runStarted = true
      this.emit({
        type: 'run.started',
        sessionId,
        runId: ctx.runId,
        profileVersion: profile?.version ?? null,
        mode: ctx.approvalMode,
      })
      // 运行已经开始：把「刚发起的批次」和这次运行绑上，结算才能认出是谁。
      void this.batches?.bind(sessionId, ctx.runId)

      let topLevel = ''
      try {
        topLevel = await listDirectoryTree(workspacePath, '.', 1)
      } catch {
        topLevel = '(workspace listing unavailable)'
      }
      let globalInstructions: Awaited<ReturnType<typeof loadGlobalInstructions>> = []
      try {
        globalInstructions = review ? [] : await loadGlobalInstructions(this.userRootDir)
      } catch {
        // The user-level instruction file is optional.
      }
      let projectInstructions: Awaited<ReturnType<typeof loadProjectInstructions>> = []
      let instructionIssues: InstructionIssues | null = null
      try {
        if (!review) {
          const loaded = await loadProjectInstructionsDetailed(workspacePath)
          projectInstructions = loaded.files
          const { truncated, unreadable } = loaded.issues
          if (truncated.length > 0 || unreadable.length > 0) instructionIssues = loaded.issues
        }
      } catch {
        // Instruction files are optional; a broken one must not stop the run.
      }
      if (instructionIssues) {
        const parts: string[] = []
        for (const entry of instructionIssues.truncated) {
          parts.push(`${entry.name} 超过 24 KB，只注入了开头部分（${entry.bytes} 字节）`)
        }
        for (const entry of instructionIssues.unreadable) {
          parts.push(`${entry.name} 无法读取（${entry.reason}）`)
        }
        this.emit({
          type: 'notice',
          level: 'warn',
          message: `项目指令文件未完整加载，本轮可能缺少这些约定：${parts.join('；')}。可把关键规则收紧到 24 KB 以内或改成普通文件。`,
        })
      }
      // 全局技能跟人走：`~/.pilot/skills` 一份，全工作区共用；同名时工作区里
      // 的那份优先，让「这个项目不要那么干」仍能就地覆盖。
      const globalSkills = userSkillsRoot(this.userRootDir)
      const skills = new SkillsService(workspacePath, globalSkills || undefined)
      let skillList: Awaited<ReturnType<SkillsService['load']>> = []
      try {
        if (!review) {
          // 内置办公技能是默认拥有的：还没装过就装一次（进程内缓存，正常情况只是
          // 几条 stat）。装失败不能影响本轮，所以整段 catch 掉。
          try {
            // 官方技能库装进用户级目录，不再往每个工作区复制一份。
            if (globalSkills) await ensureBuiltinSkills(globalSkills)
          } catch {
            // 内置包缺失或磁盘不可写时，照常带上工作区已有技能继续。
          }
        }
        skillList = review ? [] : await skills.load()
      } catch {
        // A broken skills directory must not stop the run.
      }
      const reviewModel = this.reviewModelName()
      // A read-only analysis must not inherit a plan left by earlier work: the
      // system prompt would tell it to keep that stale plan current.
      // 续跑不是新指令：任务性质由它正在续的那一轮决定，续跑话术里的「排查」
      // 「分析」不能把开发任务降级成只读分析（见 isAnalysisRun 的注释）。
      const analysisRun = isAnalysisRun({
        analysis: userIntent?.analysis === true,
        review: review !== null,
        continuation: userStored?.control === true,
      })
      // 两层记忆合并后再排名：项目层更具体，排前面且同内容时覆盖全局层。
      // 全局层是一人一份的小 JSON（`~/.pilot/memory.json`），读失败就当没有。
      const globalMemoryEntries =
        review === null && this.userRootDir
          ? await globalMemoryService(this.userRootDir)
              .list()
              .catch(() => [])
          : []
      const mergedMemory = mergeMemoryLayers(this.store.memory(workspacePath), globalMemoryEntries)
      // Ranking happens once here so the same ids can be recorded as injected;
      // a review run gets no memory at all.
      const injectedMemory = review === null ? selectMemories(mergedMemory) : []
      const system =
        review && session.review
          ? buildReviewSystemPrompt({
              scope: session.review,
              primaryRoot: workspacePath,
              topLevel,
              plan: session.plan,
              locale: this.store.uiLocale(),
              localePinned: this.store.localePinned(),
            })
          : buildSystemPrompt({
              root: workspacePath,
              topLevel,
              memory: injectedMemory,
              profile,
              globalProfile,
              userProfile,
              globalInstructions,
              // Thinking text follows the app/UI language; the answer follows
              // the user's language unless Settings pins the app language.
              locale: this.store.uiLocale(),
              localePinned: this.store.localePinned(),
              plan: analysisRun ? null : session.plan,
              // 用户在本会话里授权的跨区工作区：不告诉模型，它会以为能力不存在而直接报错。
              crossWorkspaceRoots: review ? [] : grantRoots(sessionId),
              // 绑定了专员就每轮带上职责与目标：这是「围绕目标持续干活」全靠的一条，
              // 存储层写了不代表模型看得到。
              specialist: seat?.specialist ?? null,
              // Only the analysis rules (read-only, ~20 tool calls) are gated:
              // sending them on a change request was telling the model not to
              // edit files while the user asked for an edit.
              analysis: analysisRun,
              // A control message (resume / plan carry-on) exists to finish the
              // previous task, so the "earlier turns are closed" rule must not
              // be sent with it.
              continuation: Boolean(userStored?.control),
              verificationWindow: settings.verificationWindow,
              selfUpdate: userIntent?.selfUpdate === true,
              projectInstructions,
              skills: skillList,
              dynamicTools: dynamicTools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                source: tool.source,
                risk: tool.risk,
                version: tool.approvedVersion ?? tool.version,
              })),
              shellMode: settings.shellMode,
              shellInterpreter: sandboxEnabled
                ? undefined
                : shellInterpreterLabel(settings.shellInterpreter),
              approvalMode: ctx.approvalMode,
              sandboxed: sandboxEnabled && settings.shellMode,
              fullAutonomy: autonomy.active,
              ...(learningEnabled && learning
                ? {
                    learning: {
                      hosts: learning.hosts,
                      summary: summarizeLearning(await readLearningLedger(workspacePath)),
                      // 如实反映本轮 shell 是否真能联网：只在隔离开关开着且沙箱生效时为 false。
                      shellNetwork: sandboxEnabled
                        ? sandboxNetworkFor(
                            learning,
                            settings.sandboxNetwork,
                            settings.learningShellIsolation,
                          )
                        : true,
                    },
                  }
                : {}),
              ...(() => {
                const quality = this.qualityPromptInput(workspacePath, learningEnabled)
                return quality ? { quality } : {}
              })(),
            })
      // Second extraction signal: a correction from the user is the moment a
      // durable constraint becomes visible, so ask for it to be captured — but
      // only after the corrected fact is verified, never as a guess.
      const correctionNote =
        review === null && looksLikeCorrection(prompt)
          ? [
              '',
              'User correction detected in this turn. Once the corrected fact is verified with a tool, save the durable part with the remember tool as one short sentence (what is true, not what happened). Do not save anything you have not confirmed in this run.',
            ].join('\n')
          : ''
      if (injectedMemory.length > 0) {
        const fromGlobal = injectedMemory.filter((entry) => entry.scope === 'global')
        const fromProject = injectedMemory.filter((entry) => entry.scope !== 'global')
        if (fromProject.length > 0) {
          void this.store
            .noteMemoryInjected(
              workspacePath,
              fromProject.map((entry) => entry.id),
              session.id,
            )
            .catch(() => undefined)
        }
        if (fromGlobal.length > 0 && this.userRootDir) {
          void globalMemoryService(this.userRootDir)
            .noteInjected(fromGlobal.map((entry) => entry.id))
            .catch(() => undefined)
        }
      }
      // Only the newest turns replay verbatim. Replaying a whole long session
      // kept its first instruction — often the largest user message — in every
      // prompt, and the model kept working on it instead of on the message the
      // user just sent. Older turns become one closed-work digest; the session
      // record itself is untouched.
      const replayed = collapseCompletedTurns(
        session.messages.filter(isReplayableMessage).map(toAgentMessage),
      )
      // The summary the last run wrote is the only compact form of the turns
      // that have already been folded away, and it cannot be rebuilt from the
      // stored transcript (which keeps every message). Re-injecting it is what
      // stops a long session from paying for the same summarizer call on every
      // turn. It is only used once turns are actually being folded: with a short
      // transcript there is nothing it stands in for, and it would duplicate
      // history the prompt still carries verbatim. Review runs keep their own
      // scoped prompt, so they neither write nor receive it.
      const storedSummary =
        review === null && replayed.collapsedTurns > 0
          ? this.store.contextSummary(sessionId)
          : null
      const summaryMessages: AgentMessage[] = storedSummary
        ? [
            {
              role: 'user',
              content: summaryMessageContent(storedSummary),
              contextSummary: true,
            },
          ]
        : []
      const messages: AgentMessage[] = [
        {
          role: 'system',
          content: `${system}${correctionNote}${this.takeClosedProcessNote(sessionId)}`,
        },
        ...summaryMessages,
        ...replayed.messages,
      ]

      // Whether this run created or changed the plan. Only those turns get a
      // per-answer plan snapshot; unrelated follow-ups stay clean.
      let planTouched = false

      // 完全自主档的写边界：工作区之外只允许多改自身源码（自定义路径优先，
      // 否则就是打包脚本 / 安装后自带的 self-src）。文件工具与 shell 沙箱共用
      // 这一个值，免得「写文件能改、shell 改不了」这种漂移。
      // 产品版没有源码树：恒为空，不把 store 里可能残留的 selfSourceCustomPath
      // （开发版留下的）当成本进程的可写根。
      const selfSourceRoot =
        !autonomy.active || !evolutionEnabled()
          ? ''
          : settings.selfSourceMode === 'custom' && settings.selfSourceCustomPath.trim() !== ''
            ? settings.selfSourceCustomPath.trim()
            : this.packageRoot
      const sandboxWritableRoots = autonomy.active
        ? extraWritableRoots(workspacePath, selfSourceRoot)
        : []

      // 派单与定时任务共用同一个桥：时间格式、最小间隔、专员落点的校验只写一份。
      const scheduleBridge = createScheduleTaskBridge(
        this.store,
        sessionId,
        () => this.emit({ type: 'scheduled.changed', sessionId }),
        {
          // 派单要把任务送进「另一位专员的会话」，这是 runner 才有能力做的事；
          // bridge 只负责「派给谁」，真正送消息由这里接手。
          sendToSession: async (target, content) => {
            await this.sendMessage(target, content, 'queue')
          },
          // 派单留痕：对话旁的看板靠它知道派了什么、落到哪条会话。
          recordDispatch: async (input) => {
            const workspacePath = this.store.session(input.sessionId)?.workspacePath ?? ''
            await this.store.recordSpecialistDispatch({
              ...input,
              workspacePath,
              source: 'agent',
            })
            this.emit({ type: 'specialists.changed', specialistId: input.specialistId })
          },
        },
      )

      const host: ToolHost = {
        root: workspacePath,
        sessionId,
        // 按需解锁一组延迟工具（`tools/groups.ts`）。只记录意图，真正的列表由
        // pullTools 在下一次刷新时追加——那是唯一能让缓存前缀不失效的时机。
        enableToolGroup: (groupId) => {
          const group = toolGroup(groupId)
          if (!group) {
            return { ok: false, error: `Unknown tool group: ${groupId || '(empty)'}` }
          }
          unlockedToolGroups.add(group.id)
          return { ok: true, tools: [...group.tools] }
        },
        // 跨工作区判据需要「用户注册了哪些工作区」：别的注册工作区要越过必须有座位
        // 范围覆盖（workspace-boundary.ts）。每次现取，用户刚加的工作区立刻生效。
        workspaces: () =>
          this.store.workspaces().map((entry) => ({ path: entry.path, name: entry.name ?? entry.path })),
        // 用户在本会话里授权的跨区工作区；每次现取，他刚说的那句授权对
        // 下一次工具调用就生效（见 `workspace-grant.ts`）。
        crossWorkspaceRoots: () => grantRoots(sessionId),
        // 座位每次现取：专员可能在这次 run 中途才认领这条会话，缓存一份会让
        // 资源判据停在「还没有座位」的那一刻。
        specialist: () => (review ? null : (resolveSeat(this.store, sessionId)?.specialist ?? null)),
        // 自己的工位目录：资源范围判据里永远放行（见 resource-gate.ts）。
        deskWorkspace: () => (review ? '' : (resolveSeat(this.store, sessionId)?.deskWorkspace ?? '')),
        // Pilot 自己的操作面（改名、切会话、搜索、主题、通知、包导入）。
        // 只读评审会话不给：那里的写操作会绕过「不改代码」的约束。
        ...(review
          ? {}
          : {
              pilotApp: createPilotAppHost({
                store: this.store,
                // emit 就是宿主的 publish（最终落到 diagnostics.broadcast），
                // 所以工具发出的事件和主进程自己发的一样，会同期到达桌面/
                // 手机/网页三端。
                broadcast: this.emit,
                applyTheme: (theme) => this.applyTheme?.(theme),
                checkpointRoot: join(this.userDataDir || process.cwd(), 'checkpoints'),
                sessionId,
                // 派单通道：任务要投进「目标工作区里那条执行会话」并让它开跑，
                // 而不是在专员的对话会话里排队。sendMessage 对空闲会话就是直接
                // 开一轮，对正在跑的会话是排队——两种都在那条会话里执行。
                sendToSession: async (target, content) => {
                  await this.sendMessage(target, content, 'queue')
                },
                // 补位入口：run 结束后由本进程调一次，把排队中的派单接到空出来的槽位上。
                registerDispatchDrainer: (drain) => {
                  this.dispatchDrainer = drain
                },
              }),
            }),
        browserAccounts: this.userDataDir
          ? {
              snapshot: () => {
                const service = browserAccountService(this.userDataDir ?? '')
                // 工作区列表随增删变化，每次取快照时刷新，否则新工作区 tmp 下的
                // 登录态目录永远不会被发现。
                service.setWorkspacePaths(this.store.workspaces().map((item) => item.path))
                return service.snapshot()
              },
              // 设置里的「必须显式绑定」在这里合并，工具层不用每次自己传；
              // 工具显式给了值仍以工具为准（例如点名开某个号的入口）。
              resolve: (request) =>
                browserAccountService(this.userDataDir).resolve({
                  ...request,
                  requireExplicitBind:
                    request.requireExplicitBind ?? settings.requireExplicitBind === true,
                }),
              open: (accountId, options) =>
                browserAccountService(this.userDataDir).openById(accountId, options),
              close: (accountId) => browserAccountService(this.userDataDir).closeById(accountId),
              save: (input) => browserAccountService(this.userDataDir).store.upsert(input),
              remove: (id, options) =>
                browserAccountService(this.userDataDir).store.remove(id, options),
              bind: (sessionId, accountId) =>
                browserAccountService(this.userDataDir).store.bind(sessionId, accountId),
              check: (accountId) => browserAccountService(this.userDataDir).checkAuth(accountId),
              acquireLease: (accountId, sessionId, options) =>
                browserAccountService(this.userDataDir).acquireLease(accountId, sessionId, options),
              releaseLease: (accountId, sessionId) =>
                browserAccountService(this.userDataDir).releaseLease(accountId, sessionId),
            }
          : undefined,
        ...(review ? { roots: review.roots } : {}),
        // 远程派活是一笔真实的外发动作（任务文本会到另一台机器上跑），
        // 只读评审会话不给。
        ...(review || !this.remotePilots ? {} : { remotePilots: this.remotePilots }),
        ...(referenceRoots.length > 0 ? { referenceRoots } : {}),
        ...(autonomy.active ? { fullAutonomy: true } : {}),
        ...(privatesOpen ? { privatesOpen: true } : {}),
        ...(selfSourceRoot !== '' ? { selfSourceRoot } : {}),
        sandbox: sandboxEnabled
          ? {
              // 完全自主档要求能联网：学习隔离在这里不再把网络关掉。
              network:
                autonomy.network === 'allow'
                  ? true
                  : sandboxNetworkFor(
                      learning,
                      settings.sandboxNetwork,
                      settings.learningShellIsolation,
                    ),
              // 沙箱默认只给工作区写权限；自身源码在工作区外时要显式加进来。
              ...(sandboxWritableRoots.length > 0
                ? { writableRoots: sandboxWritableRoots }
                : {}),
            }
          : null,
        shellInterpreter: settings.shellInterpreter,
        shellEnabled: settings.shellMode,
        ...(learning
          ? {
              learning: {
                policy: learning,
                research: (url: string) =>
                  fetchLearningSource({ root: workspacePath, url, policy: learning }),
                log: async (entry) => {
                  await appendLearningEntry(workspacePath, entry)
                  return summarizeLearning(await readLearningLedger(workspacePath))
                },
              },
            }
          : {}),
        // 长驻进程的生命周期是 Pilot 的；工具只能读/关本会话启动的那些
        // （归属靠 host.sessionId，已在对象开头给出）。
        ...(review ? {} : { processes }),
        ...(toolRegistry ? { toolRegistry } : {}),
        ...(review
          ? {}
          : {
              screenshotDir: join(this.userDataDir, 'screenshots'),
              listWindows: () => listCapturableWindows(workspacePath),
              screenshot: async (request) => {
                if (ctx.controller.signal.aborted) throw new Error('Run cancelled')
                const shot = await captureScreenshot({
                  window: this.getWindow?.() ?? null,
                  saveDir: join(this.userDataDir, 'screenshots'),
                  request,
                  root: workspacePath,
                })
                // 把坐标换算直接写在结果里：模型不必再去猜缩放比，
                // 这正是「工作日志」那次把 724,700 点进消息区的原因。
                const geometry = shot.windowBounds
                  ? `\nWindow rect: ${shot.windowBounds.width}x${shot.windowBounds.height} at ` +
                    `(${shot.windowBounds.left},${shot.windowBounds.top})` +
                    (shot.scale === 1 ? '' : `; screenshot pixel x${shot.scale} = window pixel`) +
                    (shot.windowBounds.minimized ? '; minimized' : '')
                  : ''
                return {
                  ok: true,
                  output: `Captured ${shot.target} ${shot.width}x${shot.height} (${Math.round(
                    shot.bytes / 1024,
                  )} KB).${shot.path ? `\nSaved: ${shot.path}` : ''}${geometry}`,
                  metadata: {
                    images: [shot.dataUrl],
                    screenshot: {
                      target: shot.target,
                      width: shot.width,
                      height: shot.height,
                      path: shot.path,
                      sourceWidth: shot.sourceWidth,
                      sourceHeight: shot.sourceHeight,
                      scale: shot.scale,
                      ...(shot.windowBounds ? { windowBounds: shot.windowBounds } : {}),
                    },
                  },
                }
              },
            }),
        remember: async (content, reason, scope) => {
          if (scope === 'global') {
            if (!this.userRootDir) throw new Error('Global memory is not available in this run')
            const saved = await globalMemoryService(this.userRootDir).add(content, 'agent', {
              runId: ctx.runId,
              sessionId: ctx.sessionId,
            })
            this.emit({ type: 'memory.changed', workspacePath })
            this.emit({
              type: 'notice',
              level: 'info',
              message: `Saved to global memory (every workspace)${reason ? `: ${reason}` : ''}`,
            })
            return { id: saved.id }
          }
          const entry = await this.store.addMemory(
            workspacePath,
            content,
            'agent',
            ctx.runId,
            undefined,
            ctx.sessionId,
          )
          this.emit({ type: 'memory.changed', workspacePath })
          this.emit({
            type: 'notice',
            level: 'info',
            message: `Saved to project memory${reason ? `: ${reason}` : ''}`,
          })
          return { id: entry.id }
        },
        // 画像写入走与用户原话抽取同一套去重与容量规则；harness 里与 remember
        // 并列，因为两者只差在「这是项目事实还是关于这个人的偏好」。
        ...(userProfiles
          ? {
              rememberPreference: async (input: {
                kind: UserProfileKind
                content: string
                evidence?: string
              }) => {
                const saved = await userProfiles.addFact({ ...input, source: 'agent' })
                if (!saved.fact) throw new Error('Preference was not stored')
                this.emit({ type: 'user-profile.changed' })
                return { id: saved.fact.id, existing: saved.existing }
              },
            }
          : {}),
        updatePlan: (update: PlanUpdate) => {
          planTouched = true
          const plan = { goal: update.goal, items: update.items, updatedAt: now() }
          void this.store
            .setPlan(sessionId, plan)
            .then(() => this.emit({ type: 'session.changed', sessionId, plan }))
            .catch(() => undefined)
        },
        addTodos: async (items) => {
          const pending = new Set(
            this.store
              .todos(sessionId)
              .filter((todo) => todo.status === 'pending')
              .map((todo) => todo.text),
          )
          const created: Array<{ id: string; text: string }> = []
          // addTodo unshifts, so add the last item first to keep the caller's order.
          for (const text of [...items].reverse()) {
            if (pending.has(text)) continue
            const todo = await this.store.addTodo(sessionId, text, 'agent')
            pending.add(todo.text)
            created.unshift({ id: todo.id, text: todo.text })
          }
          if (created.length > 0) {
            this.emit({ type: 'todos.changed', sessionId, todos: this.store.todos(sessionId) })
          }
          return created
        },
        scheduleTasks: scheduleBridge,
        // 任务不必当场干：给 at 就排成一次性定时任务，不给就立即发进命中的专员
        // 会话（或留在本条会话自己干）。与 scheduleTasks 同一个桥，规则不会漂。
        deliverTask: (request) =>
          deliverTask(
            { ...request, sessionId },
            {
              scheduleTask: scheduleBridge,
              sendToSession: async (target, content) => {
                await this.sendMessage(target, content, 'queue')
              },
            },
          ),
        // 分批计划：工具在运行途中建计划，此刻会话一定正忙，所以第一批不在此刻发，
        // 而是交给 settle（本轮正常结束）发现 startOnSettle 后起飞。
        ...(this.batches
          ? {
              planBatches: async (input: BatchPlanInput) => {
                const controller = this.batches
                if (!controller) return { plan: null, started: false }
                const plan = await controller.save(sessionId, {
                  ...input,
                  // 不替调用方默认 true：append 未传 startOnSettle 表示保持计划原标记，
                  // 新建/追加的默认起飞由 runPlanTool 显式给（startNow 缺省视为 true）。
                  ...(input.startOnSettle === undefined
                    ? {}
                    : { startOnSettle: input.startOnSettle }),
                })
                if (!plan) return { plan: null, started: false }
                return { plan, started: false }
              },
            }
          : {}),
        proposeSelfUpdate: createSelfUpdateBridge({
          store: this.store,
          workspacePath,
          onProfileChanged: () => this.emit({ type: 'profile.changed', workspacePath }),
          explainDraft: (scope, path, profileId) => this.explainDraft(scope, path, profileId),
        }),
        explore: async (request, signal) => {
          const result = await runExploreSubagent({
            client: this.makeClient(undefined, sessionId),
            workspacePath,
            task: request.task,
            ...(request.path ? { scope: request.path } : {}),
            ...(request.maxSteps !== undefined ? { maxSteps: request.maxSteps } : {}),
            maxContextTokens: subagentContextTokens(settings.maxContextTokens, settings.model),
            locale: this.store.uiLocale(),
            localePinned: this.store.localePinned(),
            // 完全自主档：只读探索也能读工作区之外（隐私路径仍在权限层被拒）。
            fullAutonomy: autonomy.active,
            signal,
          })
          delegations += 1
          delegatedSteps += result.steps
          delegatedSummaryChars += result.summary.length
          return `[只读探索 · ${result.steps} 步 · 结论 ${result.summary.length} 字符]\n${result.summary}`
        },
        subagent: async (request, signal) => {
          if (request.mode !== 'explore' && ctx.approvalMode !== 'auto') {
            throw new Error(
              '写文件的子智能体只在全部自动模式下可用；其他模式会绕过逐次审批，请直接执行或切换为全部自动。',
            )
          }
          const result = await runSubagent({
            client: this.makeClient(undefined, sessionId),
            workspacePath,
            mode: request.mode,
            task: request.task,
            ...(request.path ? { scope: request.path } : {}),
            ...(request.maxSteps !== undefined ? { maxSteps: request.maxSteps } : {}),
            maxContextTokens: subagentContextTokens(settings.maxContextTokens, settings.model),
            locale: this.store.uiLocale(),
            localePinned: this.store.localePinned(),
            // Same switch as the parent's run_shell: turning the shell off must
            // not leave a whitelisted executor behind in the nested loop.
            shellEnabled: settings.shellMode,
            fullAutonomy: autonomy.active,
            signal,
          })
          const label =
            request.mode === 'general'
              ? '通用子智能体'
              : request.mode === 'toolsmith'
                ? '工具匠子智能体'
                : '只读子智能体'
          delegations += 1
          delegatedSteps += result.steps
          delegatedSummaryChars += result.summary.length
          return `[${label} · ${result.steps} 步 · 结论 ${result.summary.length} 字符]\n${result.summary}`
        },
        useSkill: async (name) => {
          const skill = skills.read(name)
          if (!skill) return null
          const resources =
            skill.resources.length > 0
              ? `\n\nResource files (read them with read_file if needed): ${skill.resources.join(', ')}`
              : ''
          // 全局技能的文件在工作区外，read_file 的相对路径会落到工作区里找不到它，
          // 所以把绝对目录一并给出。
          const where =
            skill.scope === 'global'
              ? `\nGlobal skill (shared by every workspace): ${skill.rootDir}`
              : ''
          return `# Skill: ${skill.name}\n${skill.description}${where}\n\n${skill.body}${resources}`
        },
        createSkill: async (request) => {
          const created = await writeSkill(workspacePath, request)
          // Reload so use_skill can read the new skill in this same run.
          skillList = await skills.reload()
          this.emit({
            type: 'notice',
            level: 'info',
            message: `${created.overwritten ? '已更新' : '已创建'}技能 ${created.name}（${created.path}）`,
          })
          return created
        },
        createMcpServer: async (request) => {
          const saved = await saveMcpServer(workspacePath, request)
          if (request.enable === false) {
            return { ...saved, enabled: false, tools: [] }
          }
          if (!mcp) {
            // Writing the config is useless while MCP is off, so the tool that
            // created the server also turns the switch on and says so.
            if (!settings.mcpEnabled) {
              await this.store.updateSettings({ mcpEnabled: true })
            }
            mcp = new McpService()
          }
          try {
            const added = await mcp.connectServer(workspacePath, saved.name)
            this.emit({
              type: 'notice',
              level: 'info',
              message: `已连接 MCP 服务 ${saved.name}（${added.length} 个工具）`,
            })
            return { ...saved, enabled: true, tools: added.map((tool) => tool.name) }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            this.emit({ type: 'notice', level: 'warn', message: `MCP ${saved.name} 连接失败：${message}` })
            return { ...saved, enabled: true, tools: [], error: message }
          }
        },
      }

      const reviewRuntime: ReviewRuntime | null = review
        ? {
            store: this.store,
            session,
            scope: review,
            model: reviewModel,
            locale: this.store.uiLocale(),
            localePinned: this.store.localePinned(),
            record: async (report) => {
              await this.store.setReviewReport(sessionId, report)
              let memoryCount = 0
              for (const lesson of report.memoryLessons) {
                try {
                  await this.store.addMemory(workspacePath, lesson, 'reflection', ctx.runId)
                  memoryCount += 1
                } catch {
                  // A rejected lesson (secret/empty) must not fail the review.
                }
              }
              let profileVersion: number | undefined
              let summary: ProfileExplanation | undefined
              if (report.profileAddendum && report.profileRationale) {
                try {
                  const draft = await this.store.createProfileDraft(workspacePath, {
                    promptAddendum: report.profileAddendum,
                    rationale: report.profileRationale,
                    source: 'self',
                    evidence: this.store.evidence(workspacePath),
                  })
                  profileVersion = draft.version
                  // The reviewer wrote rule text, not a decision the user can
                  // read; add the plain-language summary while the run is still
                  // open, so the panel never shows a bare draft.
                  const explained = await this.explainDraft('workspace', workspacePath, draft.id)
                  summary = explained.explanation
                } catch {
                  // A rejected draft must not lose the report itself.
                }
              }
              if (memoryCount > 0) this.emit({ type: 'memory.changed', workspacePath })
              if (profileVersion !== undefined) this.emit({ type: 'profile.changed', workspacePath })
              this.emit({ type: 'session.changed', sessionId })
              return {
                memoryCount,
                ...(profileVersion !== undefined ? { profileVersion } : {}),
                ...(summary ? { profileSummary: summary } : {}),
              }
            },
          }
        : null

      // A read-only analysis should stop searching long before the normal
      // ceiling. Change requests keep the full budget.
      //
      // The ceiling is derived from the request itself instead of one global
      // number: an instruction listing five tasks gets room for five tasks, a
      // one-line fix does not. `stepBudget` then extends the allowance while the
      // run keeps producing new evidence and asks for a close-out when it stalls,
      // so a static cap no longer truncates work that is still making progress.
      // 续跑继承上一轮实际用掉的步数。设置里的最大步数是**单轮阀门**，不是任务
      // 总量；用户没喊停就说明他要的是接着做完，而不是每 200 步被切开一次。
      // 只对控制消息续跑（resume / plan / stop-hook）生效：用户主动发一条新
      // 指令时，上一轮碰巧以 max_steps 收尾与他这次的请求无关，不能拿它抬预算。
      const previousRun =
        userStored?.control === true
          ? this.store
              .runs(workspacePath)
              .filter((run) => run.sessionId === sessionId && run.id !== ctx.runId)
              .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0]
          : undefined
      const profileSteps = profile?.strategy.maxSteps
      // 任务档与设置取小：两者都是用户可见的限制，任一更紧就按它算。
      const configuredSteps =
        profileSteps && profileSteps > 0
          ? Math.min(settings.maxSteps > 0 ? settings.maxSteps : profileSteps, profileSteps)
          : settings.maxSteps
      const carrySteps = carriedSteps({
        continuation: userStored?.control === true,
        status: previousRun?.status,
        steps: previousRun?.steps,
        // 继承上限就是设置里的单轮阀门：续跑最多把天花板翻一倍，而不是在上一轮
        // 的额度上再叠一层（200 → 400 → 600 … 的复利会把上一轮漂移掉的步数
        // 当成这一轮的应得额度，最终一路顶到硬天花板）。
        cap: configuredSteps,
      })
      const budget = planStepBudget({
        prompt,
        configured: configuredSteps,
        analysis: analysisRun,
        review: Boolean(review),
        planItems: session.plan?.items.length ?? 0,
        carrySteps,
      })
      // 硬帽只压在命令行给的 `--max-steps` 上（见 `setStepCap`）：ceiling 与
      // initial 一起夹住，延展额度归零，否则循环会沿着原来的 ceiling 一路涨回去。
      const cappedBudget = this.stepCap > 0 ? capStepBudget(budget, this.stepCap) : budget
      const maxSteps = cappedBudget.ceiling
      const temperature = review ? 0.1 : profile?.strategy.temperature ?? settings.temperature
      const client = review
        ? this.makeReviewClient()
        : this.makeClient(undefined, sessionId)
      // 会话模型可能被任务覆盖，分类器必须跟随本次真正使用的端点，
      // 否则会把别的模型名发给这个端点。
      const sessionModelName =
        review
          ? this.store.reviewModelTarget()?.model || settings.model
          : this.store.sessionModelTarget(sessionId)?.model || settings.model
      const classifierModel = sessionModelName
      let classifierClient: DeepSeekClient | null = null
      // The classifier only ever sees the trailing window of the transcript with
      // tool results stripped, so an identical prompt is the same question. A
      // long run re-runs the same test/edit commands many times; memoizing on
      // the exact prompt removes those round trips without changing a verdict.
      const classifier = createClassifierMemo((query) => {
        classifierClient ??= this.makeClassifierClient(query.model, sessionId)
        return classifyToolCall({ ...query, client: classifierClient })
      })
      const classifierTranscript = (): AgentMessage[] => {
        const window = CLASSIFIER_TRANSCRIPT_WINDOW
        if (produced.length >= window) return produced.slice(-window)
        const need = window - produced.length
        const history = session.messages
          .filter(isReplayableMessage)
          .slice(-need)
          .map(toAgentMessage)
        return [...history, ...produced]
      }
      const permissionPolicy = (
        tool: AgentToolDefinition,
        call: ToolCall,
      ): Promise<ToolPolicyResult> =>
        resolveToolPolicy({
          tool,
          call,
          review,
          approvalMode: () => ctx.approvalMode,
          systemAccess: ctx.systemAccess,
          remoteSshApproved: ctx.remoteSshApproved === true,
          workspacePath,
          settings,
          sandboxEnabled,
          learningEnabled,
          classify: classifier.classify,
          classifierModel,
          prompt,
          transcript: classifierTranscript,
          signal: ctx.controller.signal,
          onClassifierAllow: () => this.recordClassifierAllow(sessionId),
          onClassifierBlock: () => this.recordClassifierBlock(sessionId),
          onPauseAllAuto: async () => {
            ctx.approvalMode = 'manual'
            await this.store.updateSession(sessionId, { approvalMode: 'manual' })
            this.emit({ type: 'session.changed', sessionId })
            this.emit({
              type: 'notice',
              level: 'warn',
              message:
                '权限分类器连续拦截了多次操作，已暂停全部自动并切回“只读自动”；后续写入和命令会逐次询问你。',
            })
          },
        })
      const verificationHint = review
        ? ''
        : await detectCheckCommands(workspacePath).catch(() => '')
      // Review must not run workspace hooks: they can execute arbitrary commands
      // and would turn a read-only session into a side-effecting one.
      const hooks = new HookService(workspacePath, settings.hooksEnabled && !review)
      if (!review) await hooks.load().catch(() => undefined)
      const result = await runAgentLoop({
        model: client,
        messages,
        tools: offeredTools(),
        pullTools,
        maxSteps,
        // Start lower than the ceiling and grow with evidence. Review runs keep a
        // fixed allowance (`extension: 0`), analysis keeps its early wrap-up.
        stepBudget: cappedBudget,
        // A budget of 0 means "no cap". Review runs keep their own small step
        // ceiling, so no separate token budget is applied there. 完全自主档下
        // 0 会被 autonomyPolicy 换成一份兜底预算，所以这里用它的值。
        maxTokens: review ? 0 : autonomy.active ? autonomy.tokenBudget : settings.maxTokens,
        maxContextTokens: effectiveContextTokens(
          settings.maxContextTokens,
          review ? reviewModel : sessionModelName,
        ),
        // Older tool output is compacted aggressively. The model usually needs
        // the last few results, not a replayed transcript; keeping 8 large
        // results (up to 48k chars each) dominated the context window. Analysis
        // and review keep one extra result because their conclusions must cite
        // file:line evidence gathered across several reads.
        keepRecentToolResults: review || analysisRun ? 5 : 3,
        maxToolOutputChars: TOOL_OUTPUT_CHARS,
        temperature,
        // 固定了界面语言时，这条规则必须紧贴本轮提问：只写在 system prompt 开头
        // （哪怕末尾再重申一次）都被之前几十条中文历史盖过，实测英文界面下旧会话
        // 依然整段中文回答。
        languageReminder: finalLanguageReminder(this.store.uiLocale(), this.store.localePinned()),
        signal: ctx.controller.signal,
        requirePlan:
          review || analysisRun || BOOKKEEPING_OFF ? false : shouldRequirePlan(prompt),
        hasPlan: Boolean(session.plan && session.plan.items.length > 0),
        // 计划守卫的跨轮基线：拿落库的计划当「上一次提交」。只在轮内比较的话，
        // 每开一轮模型都能静默删一次已完成条目，而真实漂移正是跨五个 run 改出来的。
        ...(review || analysisRun
          ? {}
          : {
              planState:
                session.plan && session.plan.items.length > 0
                  ? {
                      goal: session.plan.goal ?? '',
                      items: session.plan.items.map((item) => ({
                        text: item.text,
                        status: item.status,
                      })),
                    }
                  : null,
              // 缩小范围的锚点是用户原话，不是模型上一版写的 goal：换批次是正常
              // 推进，拿旧 goal 当锚点会把 B02→B03 误判成收窄。
              planGuardContext: { userScale: isLargeRequest(prompt) },
            }),
        // 分批计划从会话体读：它是落盘的事实，不是模型自己写的步骤计划。
        // 分析/评审是只读的，不设分批门。
        ...(review || analysisRun
          ? {}
          : {
              batchToolName: PLAN_BATCHES,
              hasBatchPlan: (this.store.batches(sessionId)?.items.length ?? 0) > 0,
              largeFromPrompt: isLargeRequest(prompt),
              // 分批门数「互不相干的活」而不是条目数：同一函数的多条行为规格归成一件。
              substantiveTasks: countTaskGroups(prompt),
            }),
        planReminderEvery: analysisRun ? 0 : 20,
        ...(analysisRun ? { wrapUpAt: 24 } : {}),
        // Normal runs used to hit the hard cap with no warning and then auto-
        // continue into another full budget. Give the model one turn before the
        // cap to close out with what is done and what is left; the analysis and
        // review paths have their own wrap-up rules.
        budgetWrapUp: !review && !analysisRun && maxSteps >= 20,
        // Independent reads are the cheapest step to batch: one model round
        // trip instead of four. The cap still bounds concurrent disk work.
        maxParallelReadTools: 8,
        screenshotFeedback: settings.screenshotFeedback,
        verificationGate: !review,
        onVerification: (verification) => { latestVerification = verification },
        verificationHint,
        // Names the project's own entry points when a command is not found.
        workspaceRoot: workspacePath,
        toolsmith: !review,
        summarize: (history, previousSummary, onUsage) =>
          summarizeConversation(
            client,
            history,
            ctx.controller.signal,
            previousSummary,
            onUsage,
          ),
        preTool: async (call, tool) => {
          const outcome = await hooks.beforeTool(call, tool, ctx.controller.signal)
          if (outcome.blocked) {
            this.emit({
              type: 'notice',
              level: 'warn',
              message: 'pre_tool hook 阻止了一次工具调用。',
            })
            return { blocked: true, output: outcome.output }
          }
          if (outcome.output) {
            this.emit({
              type: 'notice',
              level: 'info',
              message: `pre_tool hook: ${outcome.output.slice(0, 400)}`,
            })
          }
          return undefined
        },
        postEdit: async (call) => {
          const output = await hooks.afterEdit(call, ctx.controller.signal)
          if (output) {
            this.emit({
              type: 'notice',
              level: 'info',
              message: 'post_edit hook 已运行。',
            })
          }
          return output
        },
        emit: (event: LoopEvent) => {
          this.forwardLoopEvent(ctx, event, reasoningTurns, () => {
            toolCalls += 1
          }, () => {
            toolErrors += 1
          }, auditCall)
        },
        pullMessages: async () => {
          // 用户手动关掉的进程要先于其它消息到达：模型正在等那个端口。
          const notes = ctx.pendingNotes.splice(0, ctx.pendingNotes.length)
          const pending = ctx.pendingSteering.filter((entry) => !entry.consumed)
          for (const entry of pending) entry.consumed = true
          return [
            ...notes.map((content) => ({ role: 'user' as const, content })),
            ...pending.map((entry) => entry.message),
          ]
        },
        policy: permissionPolicy,
        requestApproval: async (request) => {
          const decision = await this.requestApproval(ctx, request)
          // 远程 SSH 一次任务授权一次：用户批准过之后本次运行里后续调用不再询问。
          if (decision.approved && request.tool.name === REMOTE_SSH) {
            ctx.remoteSshApproved = true
            this.remoteSshGrants.add(ctx.sessionId)
          }
          return decision
        },
        executeTool: async ({ call, tool, signal }) => {
          if (review) {
            if (!reviewRuntime || !isReviewToolName(call.name)) {
              return {
                ok: false,
                output: '',
                error: '复盘会话是只读的，只能使用允许的读取与会话检索工具。',
              }
            }
            return executeReviewTool(call.name, call.arguments, host, signal, reviewRuntime)
          }
          // 兜底：专员工位上的系统工具已经从列表里滤掉了，但模型仍可能按习惯
          // 去调一个它记得的名字。这里给出可改正的说明（去派单），而不是让它
          // 拿着 “Unknown tool” 反复重试。
          const refusal = seat?.refusal(call.name) ?? null
          if (refusal) return { ok: false, output: '', error: refusal }
          // 第一个会改动工作区的工具执行前，运行前快照必须已经落定：这段等待通常
          // 已被首轮模型往返覆盖，只有工作区特别大时才会真正等一会儿。
          // 只读工具不等：它不会产生需要回退的改动，而大工作区的首次全量扫描
          // 要几秒到几十秒，让 read_file 卡在那里等于白等。基线仍在后台跑，
          // 第一个写操作前一定已就绪。
          if (toolRisk(tool, call.arguments) !== 'read') await ensureBaseline()
          if (call.name === RUN_SHELL && ctx.approvalMode !== 'plan') {
            const command =
              typeof call.arguments['command'] === 'string'
                ? call.arguments['command'].slice(0, 60)
                : ''
            const checkpointStartedAt = Date.now()
            const shellSnapshot = await this.autoSnapshot(
              ctx,
              `Shell 前：${command.replace(/\s+/g, ' ').trim()}`,
              'shell',
              this.store.session(sessionId)?.messages.length ?? ctx.checkpointMessageCount,
            )
            checkpointMs += Date.now() - checkpointStartedAt
            noteScan(shellSnapshot.scan)
          }
          if (call.name === REQUEST_SYSTEM_ACCESS) {
            return this.grantSystemAccess(ctx, call.arguments ?? {})
          }
          if (call.name === READ_EXECUTION_RECORDS) {
            return this.readExecutionRecords(ctx, call.arguments ?? {})
          }
          if (call.name === READ_SYSTEM_STRATEGY) {
            return this.readSystemStrategy(ctx, call.arguments ?? {}, {
              settings: this.store.settingsView(),
              skills: skillList,
              dynamicTools,
              globalInstructions,
              projectInstructions,
            })
          }
          if (mcp?.has(call.name)) {
            return mcp.call(call.name, call.arguments)
          }
          if (pluginTools?.has(call.name)) {
            return pluginTools.call(call.name, call.arguments ?? {})
          }
          let result: ToolResult
          try {
            result = await executePilotTool(call.name, call.arguments, host, signal)
          } catch (error) {
            result = await this.acquireWorkspaceAccess(ctx, { call, tool, host, signal }, error)
          }
          if (result.ok && tool.risk === 'write') {
            const edited =
              typeof call.arguments['path'] === 'string' ? call.arguments['path'].trim() : ''
            if (edited) landedEdits.add(edited)
          }
          // A write that just created a generated directory registers it before
          // the next snapshot, so that tree never joins a snapshot walk.
          const newDir =
            typeof result.metadata?.['newDir'] === 'string' ? result.metadata['newDir'] : ''
          if (newDir && this.checkpoints) {
            const excluded = this.checkpoints.noteEphemeralDir(ctx.workspacePath, newDir)
            if (excluded) {
              this.emit({
                type: 'notice',
                level: 'info',
                message: `新目录 ${excluded} 像是生成目录，已排除在回退点之外（可在设置→回退点里调整）。`,
              })
            }
          }
          return result
        },
      })
      await mcp?.dispose()
      mcp = null

      produced = result.produced
      steps = result.steps
      totalTokens = result.usage.totalTokens
      promptTokens = result.usage.promptTokens
      completionTokens = result.usage.completionTokens
      // Record the cache split and the serving model so the billing view can
      // price this run without re-reading the settings that may have changed.
      cacheHitTokens = result.usage.cacheHitTokens ?? 0
      cacheMissTokens =
        result.usage.cacheMissTokens ?? Math.max(0, result.usage.promptTokens - cacheHitTokens)
      cacheCreationTokens = result.usage.cacheCreationTokens
      usageModel = review ? reviewModel : sessionModelName
      finalContent = result.content
      if (result.status === 'completed') finalStatus = 'completed'
      else if (result.status === 'cancelled') finalStatus = ctx.paused ? 'paused' : 'cancelled'
      else if (result.status === 'max_steps') finalStatus = 'max_steps'
      else if (result.status === 'token_limit') {
        finalStatus = 'failed'
        finalError = result.error?.message ?? 'Token budget exhausted'
      } else {
        finalStatus = 'failed'
        finalError = result.error?.message ?? 'Agent run failed'
      }

      // A batch instruction is settled conservatively: an item still marked
      // in_progress may be the one the model abandoned when it answered, and
      // inferring done would report work that never happened.
      await this.settleSessionPlan(sessionId, finalStatus, { inferDone: budget.taskCount < 2 })

      // Snapshot after settling so the stored answer shows the terminal state
      // (no lingering spinner) even if a later turn replaces session.plan.
      const turnPlan = planTouched ? this.store.session(sessionId)?.plan ?? null : null
      const storedMessages = toStoredMessages(produced, reasoningTurns, ctx.runId, turnPlan)
      if (storedMessages.length > 0) {
        messagesHandled = true
        await this.store.addMessages(sessionId, storedMessages)
        lastAnswerId = lastAnswerMessageId(storedMessages)
      }
      // Persist the compaction summary for the next run. A run that never
      // compacted has nothing to add, and the stored one is kept: it still
      // describes work that is already out of the prompt.
      if (review === null && result.summary) {
        await this.store
          .setContextSummary(sessionId, result.summary)
          .catch(() => undefined)
      }
      await this.store.finishRun(workspacePath, ctx.runId, {
        status: finalStatus,
        finishedAt: now(),
        steps,
        promptTokens,
        completionTokens,
        totalTokens,
        ...(usageModel ? { model: usageModel } : {}),
        cacheHitTokens,
        cacheMissTokens,
        ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
        ...(result.usageSteps.length > 0 ? { usageSteps: result.usageSteps } : {}),
        ...(delegations > 0 ? { delegations, delegatedSteps, delegatedSummaryChars } : {}),
        modelMs: Math.round(result.timings.modelMs),
        toolMs: Math.round(result.timings.toolMs),
        approvalMs: Math.round(result.timings.approvalMs),
        summarizeMs: Math.round(result.timings.summarizeMs),
        // Latency split. `modelMs` alone cannot tell a slow provider from one
        // that queued before streaming, and a long run's wall time is mostly
        // thinking: record the wait for the first byte and the reasoning span
        // next to it, per call and in aggregate.
        modelCalls: result.calls.calls,
        retries: Math.max(0, result.calls.attempts - result.calls.calls),
        // Written only when a client actually measured them: a test double
        // reporting nothing must leave the field absent, not claim "0 ms",
        // otherwise an average over the history is pulled toward zero.
        ...(result.calls.calls > result.calls.callsWithoutMetrics
          ? {
              reasoningMs: Math.round(result.timings.reasoningMs),
              reasoningChars: result.calls.reasoningChars,
              ...(result.timings.firstTokenMsSum > 0
                ? {
                    // Averaged over the calls that reported a first token, not
                    // over every call: a client without metrics would otherwise
                    // pull the mean toward zero.
                    firstTokenMsAvg: Math.round(
                      result.timings.firstTokenMsSum /
                        Math.max(1, result.calls.calls - result.calls.callsWithoutMetrics),
                    ),
                    firstTokenMsMax: Math.round(result.timings.firstTokenMsMax),
                  }
                : {}),
            }
          : {}),
        // In-run policy events. Each one costs context or steps, so a run that
        // compacted eight times or extended its budget twice explains its own
        // cost profile without re-reading the transcript.
        ...(result.diagnostics.summarizeCalls > 0
          ? { summarizeCalls: result.diagnostics.summarizeCalls }
          : {}),
        ...(result.summarizeFailures > 0 ? { summarizeFailures: result.summarizeFailures } : {}),
        ...(result.diagnostics.contextCompactions > 0
          ? {
              contextCompactions: result.diagnostics.contextCompactions,
              contextDroppedMessages: result.diagnostics.contextDroppedMessages,
            }
          : {}),
        ...(result.diagnostics.stepExtensions > 0
          ? { stepExtensions: result.diagnostics.stepExtensions }
          : {}),
        ...(result.diagnostics.reflections > 0 ? { reflections: result.diagnostics.reflections } : {}),
        ...(result.diagnostics.dedupedReads > 0
          ? { dedupedReads: result.diagnostics.dedupedReads }
          : {}),
        checkpointMs: Math.round(checkpointMs),
        ...(checkpointScans.full + checkpointScans.fast + checkpointScans.reused > 0
          ? { checkpointScans }
          : {}),
        ...(result.codeIntelCalls > 0 ? { codeIntelCalls: result.codeIntelCalls } : {}),
        ...(result.driftPeak > 0 ? { driftPeak: result.driftPeak } : {}),
        toolCalls,
        toolErrors,
        filesChanged: result.filesChanged,
        checked: result.checked,
        ...(result.verification ? { verification: result.verification } : {}),
        ...(finalError ? { error: finalError } : {}),
      })
      // 使用习惯只做累加：每轮写一次，成本固定，不随历史增长而变慢。失败静默——
      // 画像少记一轮不等于这一轮运行失败。
      if (userProfiles) {
        void userProfiles
          .recordRun({
            workspace: basename(workspacePath),
            prompt,
            steps,
            toolCalls,
            newSession: ctx.checkpointMessageCount === 0,
          })
          .catch(() => undefined)
      }
      this.store.setRunning(sessionId, false)
      this.store.setRunInfo(sessionId, null)
      // 暂停请求可能落在收尾窗口里（模型刚答完、还没写盘）：这时 finalStatus
      // 会是 completed，但用户确实按了暂停。暂停态必须保留，否则「继续」入口
      // 直接消失，而队列会被当成“任务已结束”推上来。
      await this.store.setPaused(
        sessionId,
        finalStatus === 'paused' || ctx.paused ? ctx.instruction || prompt : null,
      )
      this.active.delete(sessionId)
      this.closeDeltas(ctx)
      // 结算这一批并按计划决定是否自动起下一批。位置在 active.delete 之后：
      // 此时会话已空闲，startNext 里的 isRunning 判定才不会把这一轮当成「忙」。
      //
      // 必须 await：settle 里的 startNext 要先占住 active，下面的 promoteNext
      // 才看得到「批次已经在跑」而让行。以前这里是 void，两条线并发抢同一个
      // 会话，分批链能不能接上全看谁先跑到——排队任务赢一次，这一批就被写成
      // 「这一轮还在跑，结束后再开始这一批」，之后再也没人推进它。
      await this.batches
        ?.settle(sessionId, ctx.runId, finalStatus)
        .catch(() => undefined)
      await this.attachBatchSnapshot(sessionId, lastAnswerId, ctx.runId)
      this.emit({ type: 'session.changed', sessionId })
      // 派单监控：这条会话若是某条派单的落点，把结果送回专员（每份只报一次）。
      // 放在补位之前：补位可能马上给这条会话发新任务，先报完旧结果再开新活。
      await this.reportDispatches(sessionId, finalStatus, finalContent, finalError)
      // 一条跑完就可能腾出一个槽位：把排队最久的专员派单接到这个空位上。
      // 成败都接（失败同样腾槽），否则队列会停在这一轮之后再也没人推进。
      if (this.dispatchDrainer) await this.dispatchDrainer().catch(() => 0)

      if (finalStatus === 'failed') {
        this.emit({
          type: 'run.failed',
          sessionId,
          runId: ctx.runId,
          code: 'AGENT_ERROR',
          message: withLandedEdits(finalError ?? 'Agent run failed', landedEdits),
        })
        // 自愈提案：失败已完整落盘、事件也发完了，才开始诊断。它只提一份
        // 待确认的提案，不动代码；用户点确认才开修复会话。
        // fatal 必须按同一套判定传进去：密钥 / 余额 / 模型权限这类错误改代码
        // 不会改变结果，真跑里它曾被当作 runtime 提案，弹框让用户「先看日志
        // 定位抛错的那一行」，照做只会白烧一轮。
        void Promise.resolve(
          this.selfHeal?.propose({
            sessionId,
            runId: ctx.runId,
            workspacePath,
            error: finalError ?? 'Agent run failed',
            cancelled: ctx.stoppedByUser === true,
            paused: ctx.paused === true,
            fatal: isFatalProviderError(finalError ?? result.error?.message),
            sessionKind: review ? 'review' : 'coding',
            toolErrors,
            evidence: this.recentToolFailures.slice(-5),
          }),
        ).catch((error) => {
          this.emit({
            type: 'notice',
            level: 'warn',
            message: `自愈提案未生成：${error instanceof Error ? error.message : String(error)}`,
          })
        })
      } else {
        this.emit({
          type: 'run.completed',
          sessionId,
          runId: ctx.runId,
          status:
            finalStatus === 'completed'
              ? 'completed'
              : finalStatus === 'paused'
                ? 'paused'
                : finalStatus === 'cancelled'
                  ? 'cancelled'
                  : finalStatus === 'max_steps'
                    ? 'max_steps'
                    : 'token_limit',
          steps,
          usage: { promptTokens, completionTokens, totalTokens },
          durationMs: Date.now() - new Date(startedAt).getTime(),
        })
      }

      // 修复会话结束时回写自愈结论。服务只认自己跟踪的会话，其它会话是空操作。
      void Promise.resolve(this.selfHeal?.settle(sessionId, finalStatus, finalContent)).catch(
        () => undefined,
      )

      if (!ctx.controller.signal.aborted) {
        // The stop hook sees the final assistant message so rules and hooks can
        // judge the outcome. A `CONTINUE:` line asks for one more turn.
        const stopOutput = await hooks
          .stop(ctx.controller.signal, finalContent)
          .catch(() => null)
        if (stopOutput) {
          this.emit({
            type: 'notice',
            level: 'info',
            message: `stop hook: ${stopOutput.slice(0, 400)}`,
          })
        }
        stopDirective = extractContinueDirective(stopOutput)
      }

      // A user cancellation is not evidence of a bad approach; skip the
      // reflection call so stopping a run never spends more tokens. Review runs
      // already produce structured lessons, so they skip background reflection.
      if (!review && finalStatus !== 'cancelled' && finalStatus !== 'paused') {
        this.autoReflect(workspacePath, ctx.runId, prompt, produced)
      }
      if (!review && settings.autoEvolve && evolutionEnabled()) {
        // 自我进化是纯副线：它要读这个工作区的全部运行记录并生成草稿。
        // 抛出来的错只能记一条日志，不能变成未处理的 rejection 挂在收尾上。
        void this.maybeAutoEvolve(workspacePath).catch((error) => {
          this.emit({
            type: 'notice',
            level: 'warn',
            message: `自我进化跳过：${error instanceof Error ? error.message : String(error)}`,
          })
        })
      }

      const pending = ctx.pendingSteering.filter((entry) => !entry.consumed)
      if (
        finalStatus === 'completed' &&
        pending.length > 0 &&
        this.store.getApiKey() &&
        !this.active.has(sessionId)
      ) {
        const followPrompt = pending.map((entry) => entry.message.content).join('\n\n')
        const fresh = this.store.session(sessionId)
        if (fresh) {
          // 用户中途插入的新指令按新任务处理，远程 SSH 需要重新授权。
          this.remoteSshGrants.delete(sessionId)
          const next = this.newContext(fresh, fresh.approvalMode, followPrompt)
          this.active.set(sessionId, next)
          void this.execute(next, followPrompt, null, { skipUserMessage: true })
          return
        }
      }
      if (pending.length > 0) {
        this.emit({
          type: 'notice',
          level: 'warn',
          message:
            'An inserted message arrived after the task stopped and was not consumed. It is in the transcript; send it again to continue.',
        })
      }
      // 正常完成就是结束：不再因为「计划里还剩几项」自动开下一轮。
      // 判据与理由见 ./auto-continue。
      if (finalStatus === 'completed') {
        this.autoContinueAttempts.delete(sessionId)
        this.clearAutoContinue(sessionId)
      }
      const fatalError =
        finalStatus === 'failed' && isFatalProviderError(result.error?.message ?? result.error)
      // 这一轮属于分批计划里的一批：推进（含步数用完后的同批续跑）由
      // BatchController 负责，auto-continue 必须让路，否则同一批会被两条路
      // 各发一次车——面板说「这一批失败」，会话却还在自动跑同一份内容。
      const batchOwned = this.batches?.owns(sessionId, ctx.runId) ?? false
      const autoEligible =
        !batchOwned &&
        shouldAutoContinue({
          finalStatus,
          analysisRun,
          fatalError,
          aborted: ctx.controller.signal.aborted,
          tokenLimit: result.status === 'token_limit',
        })
      if (fatalError) {
        this.autoContinueAttempts.delete(sessionId)
        this.clearAutoContinue(sessionId)
        this.emit({
          type: 'notice',
          level: 'error',
          message: `模型侧错误，重试不会改变结果，已停止自动继续：${(finalError ?? '').slice(0, 200)} ${FAILURE_ACTION_TEXT[failureAction(finalError) ?? 'config']}`,
        })
      }
      // 错误 key、零余额、模型不可用：重放结果一样，继续只会重花同一笔。
      // 这些判据在 ./auto-continue 里集中处理，这里只负责发车。
      const autoScheduled =
        autoEligible &&
        this.scheduleAutoContinue(
          sessionId,
          finalStatus === 'max_steps'
            ? `达到单轮步数上限（设置里的 ${settings.maxSteps} 步）`
            : '任务执行失败',
          { controlReason: finalStatus === 'max_steps' ? 'step-limit' : 'failure' },
        )
      // A stop hook that printed `CONTINUE: ...` gets one more turn, under the
      // same auto-continue cap, and only when nothing else already scheduled a
      // retry: two continuations on one run would double the token spend.
      const stopScheduled =
        !autoScheduled &&
        stopDirective !== null &&
        finalStatus === 'completed' &&
        !fatalError &&
        !ctx.controller.signal.aborted &&
        this.scheduleAutoContinue(sessionId, 'stop hook 要求继续', {
          instruction: stopDirective,
          controlReason: 'stop-hook',
        })
      const continued = autoScheduled || stopScheduled
      // 暂停/停止由用户发起时队列必须原地等（见 queue-policy）：否则暂停后点
      // 「继续」的那一刻，队列里的任务已经占住了 run。
      if (
        shouldPromoteQueue({
          finalStatus,
          continued,
          pausedByUser: ctx.paused,
          stoppedByUser: ctx.stoppedByUser,
        })
      ) {
        // 推进队列属于收尾的副线：读不到队列只该记一条日志，不能让本轮收尾炸掉。
        void this.promoteNext(sessionId).catch((error) => {
          this.emit({
            type: 'notice',
            level: 'warn',
            message: `队列推进失败：${error instanceof Error ? error.message : String(error)}`,
          })
        })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      finalError = message
      // P0-1 观测：流中断时已经收到了多少内容。这些内容现在全部丢弃（不续写、
      // 不重试），所以先记一行日志把收益量化：`toolCalls > 0` 说明连 tool_call
      // 都生成到一半，`textChars` 大说明只差收尾。看一段时间的分布再决定要不要
      // 保留部分结果，而不是先改行为再猜它有没有用。
      if (error instanceof ModelError && error.partial) {
        writeAppLog({
          area: 'run',
          event: 'model.stream_failed',
          level: 'warn',
          detail: {
            sessionId,
            runId: ctx.runId,
            step: steps,
            textChars: error.partial.textChars,
            reasoningChars: error.partial.reasoningChars,
            toolCalls: error.partial.toolCalls,
            finishReason: error.partial.finishReason ?? 'none',
            attempts: error.partial.attempts,
          },
        })
      }
      // Keep the work the model and tools already completed visible even when
      // the run aborts between steps (network error, provider 5xx, etc.).
      if (!messagesHandled) {
        const storedMessages = toStoredMessages(produced, reasoningTurns, ctx.runId)
        if (storedMessages.length > 0) {
          messagesHandled = true
          try {
            await this.store.addMessages(sessionId, storedMessages)
            lastAnswerId = lastAnswerMessageId(storedMessages)
          } catch {
            // Preserve the original failure; a save retry happens on next write.
          }
        }
      }
      if (runStarted) {
        await this.settleSessionPlan(sessionId, 'failed')
        try {
          await this.store.finishRun(workspacePath, ctx.runId, {
            status: 'failed',
            finishedAt: now(),
            steps,
            promptTokens,
            completionTokens,
            totalTokens,
            ...(usageModel ? { model: usageModel } : {}),
            cacheHitTokens,
            cacheMissTokens,
            ...(delegations > 0 ? { delegations, delegatedSteps, delegatedSummaryChars } : {}),
            ...(checkpointMs > 0 ? { checkpointMs: Math.round(checkpointMs) } : {}),
            ...(checkpointScans.full + checkpointScans.fast + checkpointScans.reused > 0
              ? { checkpointScans }
              : {}),
            toolCalls,
            toolErrors,
            // An exception can happen after checks already ran. Keep those facts
            // without pretending the failed run itself passed verification.
            ...(latestVerification ? { verification: latestVerification } : {}),
            error: message,
          })
        } catch {
          // Persistence failure must not hide the original error.
        }
      }
      this.store.setRunning(sessionId, false)
      this.store.setRunInfo(sessionId, null)
      try {
        await this.store.setPaused(sessionId, ctx.paused ? ctx.instruction || prompt : null)
      } catch {
        // Pause metadata is best-effort; the failure itself must stay visible.
      }
      this.active.delete(sessionId)
      this.closeDeltas(ctx)
      // 异常路径也要结算：不写回的话，这一批会永远停在 running，面板上的
      // 进度条再也不会动。这里按 failed 结算，不自动起下一批。
      await this.batches?.settle(sessionId, ctx.runId, 'failed').catch(() => undefined)
      await this.attachBatchSnapshot(sessionId, lastAnswerId, ctx.runId)
      this.emit({ type: 'session.changed', sessionId })
      // 派单监控：异常结束同样要回报，否则专员永远等不到这条单的结论。
      await this.reportDispatches(sessionId, 'failed', finalContent, message)
      // 异常路径也会腾出槽位：同样接一条排队的派单，否则队列会卡在这一轮之后。
      if (this.dispatchDrainer) await this.dispatchDrainer().catch(() => 0)
      this.emit({
        type: 'run.failed',
        sessionId,
        runId: ctx.runId,
        code: 'AGENT_ERROR',
        message: withLandedEdits(message, landedEdits),
      })
      // Hard failures (provider errors, aborts between steps) still carry
      // evidence worth learning from. The run record now exists, so reflect on
      // it unless the user stopped the run themselves.
      if (
        runStarted &&
        !ctx.controller.signal.aborted &&
        this.store.session(sessionId)?.kind !== 'review'
      ) {
        this.autoReflect(workspacePath, ctx.runId, prompt, produced)
      }
      const fatalError = isFatalProviderError(error)
      const autoScheduled =
        !fatalError &&
        !ctx.paused &&
        !ctx.controller.signal.aborted &&
        !/token/i.test(message) &&
        this.scheduleAutoContinue(sessionId, '运行时出错', { controlReason: 'failure' })
      if (fatalError) {
        this.autoContinueAttempts.delete(sessionId)
        this.clearAutoContinue(sessionId)
        this.emit({
          type: 'notice',
          level: 'error',
          message: `模型侧错误，重试不会改变结果，已停止自动继续：${message.slice(0, 200)} ${FAILURE_ACTION_TEXT[failureAction(message) ?? 'config']}`,
        })
      }
      if (
        shouldPromoteQueue({
          finalStatus: 'failed',
          continued: autoScheduled,
          pausedByUser: ctx.paused,
          stoppedByUser: ctx.stoppedByUser,
        })
      ) {
        void this.promoteNext(sessionId).catch((error) => {
          this.emit({
            type: 'notice',
            level: 'warn',
            message: `队列推进失败：${error instanceof Error ? error.message : String(error)}`,
          })
        })
      }
    } finally {
      if (mcp) await mcp.dispose().catch(() => undefined)
      if (pluginTools) {
        // 插件只收到“这一轮结束了”这一事实；失败原因也可能被它记录下来。
        await pluginTools
          .emit('run.completed', {
            sessionId,
            runId: ctx.runId,
            status: finalStatus,
            error: finalError ?? null,
            steps,
            toolCalls,
          })
          .catch(() => undefined)
        await pluginTools.dispose()
        pluginTools = null
      }
      // 长驻进程不在这里收尾：它们的生命周期是 Pilot 的（见 shutdown），
      // 所以一轮结束/暂停/报错都不会把模型刚启动的服务器关掉。
      for (const callId of [...ctx.pendingApprovals]) {
        this.settleApproval(callId, { approved: false, reason: 'Run ended', decidedBy: 'interrupted' })
      }
      void finalContent
    }
  }

  /**
   * 受托伙伴会话：专员记录里 `autonomy === 'partner'` 才放开隐私路径（私钥、
   * 凭据、浏览器会话、密码库）。用户把这类会话当成信任伙伴，不再逐步审批；
   * 但两件事不变——每次放行写一条 `private-read` 审计，内容仍不得发往域外。
   */
  private privatesOpenFor(sessionId: string): boolean {
    // 走座位而不是直接查 store：专员判断只在一个地方（specialist-seat.ts）。
    return resolveSeat(this.store, sessionId)?.specialist.autonomy === 'partner'
  }

  /**
   * 完全自主档的审计：越界读取、自身配置写入、无人授权、无人值守构建。
   *
   * 只记录元数据（工具名 + 一句摘要 + 当次预算），不记文件内容、命令原文或输出；
   * `app-log.ts` 写盘前还会再按 `SENSITIVE_KEY` 做一次脱敏。
   */
  private auditAutonomy(
    ctx: ActiveRun,
    input: {
      kind: AutonomyAuditKind
      tool: string
      detail: string
      settings: { maxTokens: number; maxSteps: number }
    },
  ): void {
    const entry = autonomyAuditEntry({
      kind: input.kind,
      tool: input.tool,
      detail: input.detail,
      budget: Number(input.settings.maxTokens ?? 0),
      steps: Number(input.settings.maxSteps ?? 0),
    })
    writeAppLog({
      ...entry,
      detail: { ...entry.detail, sessionId: ctx.sessionId, runId: ctx.runId },
    })
  }

  private deltaKey(ctx: ActiveRun): string {
    return `${ctx.sessionId}:${ctx.runId}`
  }

  private queueDelta(ctx: ActiveRun, kind: 'message' | 'reasoning', text: string): void {
    if (!text) return
    const key = this.deltaKey(ctx)
    let coalescer = this.deltaBuffers.get(key)
    if (!coalescer) {
      coalescer = createDeltaCoalescer({
        intervalMs: DELTA_FLUSH_INTERVAL_MS,
        emit: (deltaKind, burst) =>
          this.emit({
            sessionId: ctx.sessionId,
            runId: ctx.runId,
            type: deltaKind === 'message' ? 'message.delta' : 'reasoning.delta',
            text: burst,
          }),
      })
      this.deltaBuffers.set(key, coalescer)
    }
    coalescer.push(kind, text)
  }

  /** Emit whatever text is buffered for this run, in message-then-reasoning order. */
  private flushDeltas(ctx: ActiveRun): void {
    this.deltaBuffers.get(this.deltaKey(ctx))?.flush()
  }

  /** Flush the tail of the stream and forget the buffer for this run. */
  private closeDeltas(ctx: ActiveRun): void {
    const key = this.deltaKey(ctx)
    const coalescer = this.deltaBuffers.get(key)
    if (!coalescer) return
    coalescer.dispose()
    this.deltaBuffers.delete(key)
  }

  /**
   * The model often ends a run with the last plan item still in_progress.
   * Settle it once the run reaches a terminal state so the UI cannot keep
   * showing a spinner for a finished task.
   */
  private async settleSessionPlan(
    sessionId: string,
    status: RunStatus,
    options: { inferDone?: boolean } = {},
  ): Promise<void> {
    const current = this.store.session(sessionId)?.plan
    if (!current) return
    const next = settlePlan(current, status, now(), options)
    if (!next) return
    try {
      await this.store.setPlan(sessionId, next)
      this.emit({ type: 'session.changed', sessionId, plan: next })
    } catch {
      // Plan cleanup is best-effort and must not fail the run itself.
    }
  }

  private forwardLoopEvent(
    ctx: ActiveRun,
    event: LoopEvent,
    reasoningTurns: string[],
    countCall: () => void,
    countError: () => void,
    onCall?: (call: { name: string; arguments: Record<string, unknown> }, risk: string) => void,
  ): void {
    const base = { sessionId: ctx.sessionId, runId: ctx.runId }
    // Anything that is not a raw token must arrive after the text produced so
    // far, so a buffered burst is flushed before it.
    if (event.type !== 'message.delta' && event.type !== 'reasoning.delta') {
      this.flushDeltas(ctx)
    }
    switch (event.type) {
      case 'step.started':
        this.emit({
          ...base,
          type: 'step.started',
          step: event.step,
          ...(event.limit ? { limit: event.limit } : {}),
        })
        return
      case 'message.started':
        this.emit({ ...base, type: 'message.started' })
        return
      case 'message.delta':
        this.queueDelta(ctx, 'message', event.text)
        return
      case 'reasoning.delta':
        this.queueDelta(ctx, 'reasoning', event.text)
        return
      case 'message.completed':
        reasoningTurns.push(event.reasoning)
        return
      case 'tool.call':
        countCall()
        onCall?.(event.call, event.risk)
        this.emit({ ...base, type: 'tool.call', call: event.call, risk: event.risk })
        return
      case 'tool.approval_required': {
        const timeout = this.approvalTimeout()
        this.emit({
          ...base,
          type: 'tool.approval_required',
          call: event.call,
          risk: event.risk,
          ...(event.reason ? { reason: event.reason } : {}),
          ...(event.rule ? { rule: event.rule } : {}),
          ...(timeout.expiresAt ? { expiresAt: timeout.expiresAt } : {}),
        })
        return
      }
      case 'tool.approval_resolved':
        this.emit({
          ...base,
          type: 'tool.approval_resolved',
          callId: event.call.id,
          name: event.call.name,
          approved: event.approved,
          ...(event.reason ? { reason: event.reason } : {}),
          ...(event.decidedBy ? { decidedBy: event.decidedBy } : {}),
        })
        return
      case 'tool.result':
        if (!event.result.ok) {
          countError()
          // 自愈的证据：失败的工具调用只留名称与错误首行，完整输出太长也夹着日志噪声。
          const failureText =
            (typeof event.result.error === 'string' && event.result.error) ||
            (typeof event.result.output === 'string' ? event.result.output.slice(0, 200) : '')
          if (failureText) {
            this.recentToolFailures.push(
              `${event.call.name}: ${String(failureText).replace(/\s+/g, ' ').slice(0, 200)}`,
            )
            if (this.recentToolFailures.length > 5) this.recentToolFailures.shift()
          }
        }
        this.emit({
          ...base,
          type: 'tool.result',
          callId: event.call.id,
          name: event.call.name,
          result: event.result,
        })
        return
      case 'context.compacted':
        this.emit({
          ...base,
          type: 'context.compacted',
          droppedMessages: event.droppedMessages,
          compactedResults: event.compactedResults,
          estimatedTokens: event.estimatedTokens,
        })
        return
      case 'notice':
        this.emit({
          type: 'notice',
          level: event.level,
          message: event.message,
          ...(event.desktopOnly ? { desktopOnly: true } : {}),
        })
        return
      case 'usage':
        return
      default:
        return
    }
  }

  /**
   * Record the user's approval as a run-scoped, expiring, read-only grant.
   * The approval itself already happened in the loop; this only stores the
   * scope so later reads do not prompt again for the same data.
   */
  private grantSystemAccess(ctx: ActiveRun, args: Record<string, unknown>): ToolResult {
    try {
      const request = parseAccessRequest(args)
      const nowMs = Date.now()
      const previous =
        ctx.systemAccess && ctx.systemAccess.expiresAt > nowMs ? ctx.systemAccess : undefined
      const scopes = [...new Set([...(previous?.scopes ?? []), ...request.scopes])]
      const allWorkspaces = Boolean(previous?.allWorkspaces || request.allWorkspaces)
      const expiresAt = nowMs + request.minutes * 60_000
      ctx.systemAccess = {
        id: randomUUID().slice(0, 8),
        scopes,
        allWorkspaces,
        grantedAt: nowMs,
        expiresAt,
      }
      this.emit({
        type: 'notice',
        level: 'info',
        message: `已授权本次运行读取 ${request.scopes.join(' + ')}（${
          request.allWorkspaces ? '全部工作区' : '当前工作区'
        }），有效至 ${new Date(expiresAt).toLocaleTimeString()}。`,
      })
      return {
        ok: true,
        output: [
          `Access granted: grant=${ctx.systemAccess.id}; scopes=${scopes.join(', ')}; workspaces=${
            allWorkspaces ? 'all' : 'current'
          }; expires=${new Date(expiresAt).toISOString()}.`,
          scopes.includes('execution_records')
            ? 'Run records: call read_execution_records (aggregate statistics, failures, slow runs, or one runId).'
            : '',
          scopes.includes('system_strategy')
            ? 'Strategy: call read_system_strategy (limits, approval policy, checkpoints, profiles, evolution, skills, tools, memory).'
            : '',
          `Purpose recorded: ${request.purpose}`,
          'The grant is read-only and ends with this run. To change anything, use propose_self_update (draft) or remember; the user activates drafts.',
        ]
          .filter(Boolean)
          .join('\n'),
      }
    } catch (error) {
      return {
        ok: false,
        output: '',
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private requireSystemGrant(
    ctx: ActiveRun,
    scope: 'execution_records' | 'system_strategy',
    allWorkspaces: boolean,
  ): SystemAccessGrant {
    if (!ctx.systemAccess) {
      throw new Error('没有系统信息授权。请先调用 request_system_access，等用户批准后再读取。')
    }
    if (ctx.systemAccess.expiresAt <= Date.now()) {
      throw new Error('系统信息授权已过期。请重新调用 request_system_access。')
    }
    if (!grantCovers(ctx.systemAccess, [scope], allWorkspaces)) {
      throw new Error(
        allWorkspaces
          ? '当前授权不包含全部工作区。请重新申请并把 workspaces 设为 all。'
          : '当前授权不包含这项数据。请重新申请对应的 scopes。',
      )
    }
    return ctx.systemAccess
  }

  private readExecutionRecords(ctx: ActiveRun, args: Record<string, unknown>): ToolResult {
    try {
      const grant = this.requireSystemGrant(ctx, 'execution_records', args['workspace'] === 'all')
      return {
        ok: true,
        output: buildExecutionRecordsReport(this.store, {
          workspacePath: ctx.workspacePath,
          grant,
          args,
        }),
      }
    } catch (error) {
      return {
        ok: false,
        output: '',
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private readSystemStrategy(
    ctx: ActiveRun,
    args: Record<string, unknown>,
    context: {
      settings: SettingsView
      skills: Array<{ name: string; description: string; whenToUse?: string }>
      dynamicTools: Array<{
        name: string
        description: string
        enabled: boolean
        approved: boolean
        risk: string
      }>
      globalInstructions: Array<{ name: string }>
      projectInstructions: Array<{ name: string }>
    },
  ): ToolResult {
    try {
      this.requireSystemGrant(ctx, 'system_strategy', false)
      return {
        ok: true,
        output: buildSystemStrategyReport(this.store, {
          workspacePath: ctx.workspacePath,
          settings: context.settings,
          skills: context.skills,
          dynamicTools: context.dynamicTools,
          globalInstructions: context.globalInstructions,
          projectInstructions: context.projectInstructions,
          args,
        }),
      }
    } catch (error) {
      return {
        ok: false,
        output: '',
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * 越界工具调用的授权通道：弹一张审批卡片，用户点允许后把那个工作区记进本会话
   * 并重试这一次调用。没批准就按原错误返回，不往工作区边界外迈半步。
   */
  private async acquireWorkspaceAccess(
    ctx: ActiveRun,
    input: { call: ToolCall; tool: AgentToolDefinition; host: ToolHost; signal: AbortSignal },
    error: unknown,
  ): Promise<ToolResult> {
    if (!isWorkspaceBoundaryError(error)) throw error
    const { call, tool, host, signal } = input
    const { workspace } = error
    const timeout = this.approvalTimeout()
    const reason = `跨工作区访问：这次「${call.name}」要访问另一个工作区「${workspace.name}」（${workspace.path}）。允许后本会话在本次运行里可以访问它，拒绝则继续隔离。`
    this.emit({
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      type: 'tool.approval_required',
      call,
      risk: tool.risk,
      reason,
      ...(timeout.expiresAt ? { expiresAt: timeout.expiresAt } : {}),
    })
    const approval = await this.requestApproval(ctx, {
      call,
      tool,
      arguments: call.arguments ?? {},
      reason,
    })
    this.emit({
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      type: 'tool.approval_resolved',
      callId: call.id,
      name: call.name,
      approved: approval.approved,
      ...(approval.reason ? { reason: approval.reason } : {}),
      ...(approval.decidedBy ? { decidedBy: approval.decidedBy } : {}),
    })
    if (!approval.approved) {
      if (approval.decidedBy === 'interrupted') {
        return { ok: false, output: '', error: 'Run cancelled', risk: tool.risk, interrupted: true }
      }
      return {
        ok: false,
        output: '',
        error: `用户没有允许访问另一个工作区「${workspace.name}」，本次调用未执行。`,
        risk: tool.risk,
      }
    }
    addGrant(ctx.sessionId, [workspace.path])
    this.emit({
      type: 'notice',
      level: 'info',
      message: `已授权本会话访问 ${workspace.path}（仅本次运行有效；说一句撤销授权即可收回）。`,
    })
    try {
      return await executePilotTool(call.name, call.arguments, host, signal)
    } catch (retryError) {
      // 一次授权只放行这次点名的那个工作区；重试又越到别的工作区就如实报错，
      // 不再弹第二张卡片。
      if (isWorkspaceBoundaryError(retryError)) {
        return { ok: false, output: '', error: retryError.message, risk: tool.risk }
      }
      throw retryError
    }
  }

  private requestApproval(ctx: ActiveRun, request: ApprovalRequest): Promise<{
    approved: boolean
    reason?: string
    decidedBy?: 'user' | 'timeout' | 'interrupted'
  }> {
    return new Promise((resolve) => {
      const callId = request.call.id
      if (ctx.controller.signal.aborted) {
        resolve({ approved: false, reason: 'Run cancelled', decidedBy: 'interrupted' })
        return
      }
      const timeout = this.approvalTimeout()
      let timer: NodeJS.Timeout | undefined
      if (timeout.ms > 0) {
        timer = setTimeout(() => {
          const settled = this.settleApproval(callId, {
            approved: false,
            reason: `审批超时（${timeout.label}），已自动拒绝；可以继续任务后再试。`,
            decidedBy: 'timeout',
          })
          if (settled) {
            this.emit({
              type: 'notice',
              level: 'warn',
              message: `审批等待超过 ${timeout.label}，本次工具调用已自动拒绝。`,
            })
          }
        }, timeout.ms)
        timer.unref?.()
      }
      this.pendingApprovals.set(callId, {
        resolve,
        run: ctx,
        view: {
          callId,
          runId: ctx.runId,
          sessionId: ctx.sessionId,
          tool: request.tool.name,
          risk: request.tool.risk,
          arguments: request.arguments,
          ...(request.reason ? { reason: request.reason } : {}),
          ...(request.rule ? { rule: request.rule } : {}),
          ...(timeout.expiresAt ? { expiresAt: timeout.expiresAt } : {}),
        },
        ...(timer ? { timer } : {}),
      })
      ctx.pendingApprovals.add(callId)
    })
  }

  private async promoteNext(sessionId: string): Promise<void> {
    const session = this.store.session(sessionId)
    if (!session) return
    // active 检查放在最前面：用户点「继续」拉起的那一轮同样占着 active，
    // 队列必须等它跑完，而不是和续跑抢同一个会话。
    if (
      !canPromoteQueuedTask({
        active: this.active.has(sessionId),
        queued: session.queue.length,
        paused: session.paused,
        autoContinuePending: this.hasPendingAutoContinue(sessionId),
      })
    ) {
      return
    }
    if (!this.store.getApiKey()) {
      this.emit({
        type: 'notice',
        level: 'error',
        message: 'A queued task is waiting, but no API key is configured.',
      })
      return
    }
    // 排队任务给分批链让行：分批子任务全部跑完之前，队列不起队首。否则排队
    // 任务占住 active 后，settle 里的 startNext 会把这一批记成「这一轮还在跑，
    // 结束后再开始这一批」就不再推进——整条链断在用户随手一发的那条消息上。
    //
    // 判据在 BatchController.holdsQueue（内部走 batchHoldsQueue）：失败批、
    // 关掉了自动推进、停住等人手点的计划都不挡，否则队列与批次会一起饿死。
    // armed 必须由控制器给：批次已发出、run 还没 bind 时盘上那一条还是
    // pending，只看计划会被当成「链没在动」。
    if (this.batches?.holdsQueue(sessionId, session.paused) === true) {
      writeAppLog({
        area: 'run',
        event: 'queue.yield_to_batch',
        level: 'info',
        detail: { sessionId, queued: session.queue.length },
      })
      return
    }
    const task = session.queue[0]
    if (!task) return
    // 附件在出队前解析：参照项目的路径可能已经不存在。此时不能把整条消息
    // 丢掉，也不该让它永远卡在队首每次收尾都报错，退成纯文字执行并说清楚。
    let images: string[] = []
    let references: string[] = []
    try {
      images = sanitizeImages(task.images)
      references = await this.resolveReferences(
        session.workspacePath,
        sanitizeReferences(task.references),
      )
    } catch {
      this.emit({
        type: 'notice',
        level: 'warn',
        message: '排队任务的附件已失效，这一条只按文字执行。',
      })
    }
    const instruction = attachmentInstruction(task.content, images, references)
    const queue = session.queue.slice(1)
    await this.store.setQueue(sessionId, queue)
    this.emit({ type: 'queue.changed', sessionId, queue })
    const fresh = this.store.session(sessionId)
    if (!fresh) return
    // 队列里的下一项是另一条任务，不继承上一项得到的远程 SSH 授权。
    this.remoteSshGrants.delete(sessionId)
    const ctx = this.newContext(fresh, fresh.approvalMode, instruction)
    this.active.set(sessionId, ctx)
    try {
      const stored = storedUser(task.content, ctx.runId, false, { images, references })
      await this.store.addMessage(sessionId, stored)
      this.emit({ type: 'session.changed', sessionId })
      void this.execute(ctx, instruction, stored)
    } catch (error) {
      this.active.delete(sessionId)
      this.emit({
        type: 'notice',
        level: 'error',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * Post-run reflection grounded in the actual failure text. Fire-and-forget:
   * a reflection failure must never change the run outcome.
   */
  private autoReflect(
    workspacePath: string,
    runId: string,
    prompt: string,
    produced: AgentMessage[],
  ): void {
    if (!this.store.settings().autoReflect) return
    // 产品版没有进化入口：只隐藏界面、后台仍按历史勾选自动复盘，会让用户多出
    // 自己看不到也关不掉的复盘会话。自动项一律按通道闸门短路。
    if (!evolutionEnabled()) return
    const transcript = reflectionFromProduced(prompt, produced)
    void this.evolution
      .reflect(workspacePath, runId, false, transcript, formatToolFailures(produced))
      .then((entries) => {
        if (entries.length > 0) {
          this.emit({ type: 'memory.changed', workspacePath })
        }
      })
      .catch(() => undefined)
  }

  private async maybeAutoEvolve(workspacePath: string): Promise<void> {
    if (this.evolving.has(workspacePath)) return
    const policy = this.store.evolutionPolicy()
    const detail = this.store.workspaceDetail(workspacePath)
    const completed = detail.runs.filter((run) => run.status !== 'running')
    if (completed.length < policy.minRuns) return
    const lastCycle = detail.evolution.cycles[0]
    const since = lastCycle
      ? completed.filter((run) => run.startedAt.localeCompare(lastCycle.startedAt) > 0).length
      : completed.length
    if (since < policy.cooldownRuns) return
    this.evolving.add(workspacePath)
    try {
      const cycle = await this.evolution.runCycle(workspacePath, 'auto')
      this.emit({ type: 'evolution.changed', workspacePath })
      if (cycle.activated) this.emit({ type: 'profile.changed', workspacePath })
      this.emit({
        type: 'notice',
        level: cycle.status === 'failed' ? 'warn' : 'info',
        message: `Pilot 自我进化：${cycle.summary}`,
      })
    } catch (error) {
      this.emit({
        type: 'notice',
        level: 'warn',
        message: `Automatic self-optimization skipped: ${error instanceof Error ? error.message : String(error)}`,
      })
    } finally {
      this.evolving.delete(workspacePath)
    }
  }

  /**
   * Turn a recorded review report into a normal coding session. The report is
   * passed as a lead to verify, not as proof, and the new session uses the
   * regular approval/path-jail rules for its primary workspace.
   */
  async handoffReview(sessionId: string): Promise<Session> {
    const review = this.store.session(sessionId)
    if (!review || review.kind !== 'review' || !review.review) {
      throw new Error('这不是复盘会话')
    }
    if (!review.reviewReport) {
      throw new Error('复盘还没有生成结构化报告，先完成评估再交接修复。')
    }
    const prompt = buildFixPrompt(review)
    const title = `修复：${review.reviewReport.summary.replace(/\s+/g, ' ').trim().slice(0, 40) || '复盘问题'}`
    const created = await this.store.createSession(review.workspacePath, { title })
    try {
      await this.sendMessage(created.id, prompt, 'queue')
    } catch (error) {
      await this.store.deleteSession(created.id)
      throw error
    }
    return this.store.session(created.id)!
  }

  async shutdown(): Promise<void> {
    for (const timer of this.autoContinueTimers.values()) clearTimeout(timer)
    this.autoContinueTimers.clear()
    this.autoContinueClaims.clear()
    for (const ctx of this.active.values()) {
      ctx.controller.abort()
      for (const callId of [...ctx.pendingApprovals]) {
        this.settleApproval(callId, { approved: false, reason: 'Application closing', decidedBy: 'interrupted' })
      }
    }
    // Pilot 退出就是长驻进程的终点：它们不跟单轮对话走，只能在这里收。
    await this.processes.stopAll().catch(() => undefined)
  }

  /**
   * 退出兜底：只覆盖 `before-quit` 走不到的退出（`app.exit()`、未捕获异常）。
   * `process.on('exit')` 里不能等 Promise，所以它同步终止根进程就返回。
   */
  killProcessesNow(): void {
    this.processes.killNow()
  }

  /** 聊天区上方的进程条：本会话（或全部）仍未退出的进程。 */
  listProcesses(sessionId?: string): RunningProcessSummary[] {
    return this.processes.summaries(sessionId)
  }

  /**
   * 进程详情面板：输出尾部与状态。只读，不改运行集合，所以不广播 `process.changed`。
   */
  processOutput(processId: string, tailLines?: number): RunningProcessOutput {
    return this.processes.outputOf(processId, tailLines)
  }

  /**
   * 用户从界面上关掉一个进程。与模型自己调 stop_process 走同一条终止路径，
   * 区别只在事后要告诉智能体：它在等的那个端口已经不在了。
   *
   * `sessionId` 只用来限定「模型工具」那条路径的归属；界面传来的是进程自己的
   * 会话 id，所以跨会话关一个进程也能通过。返回的清单始终是全量的：界面上的
   * 进程条是一份 Pilot 级清单，按目标会话过滤会让别的会话的进程凭空消失。
   */
  async stopProcess(processId: string, sessionId?: string): Promise<RunningProcessSummary[]> {
    const target = this.processes
      .summaries(sessionId)
      .find((entry) => entry.processId === processId)
    await this.processes.stopById(processId, sessionId)
    if (target) this.announceClosedProcess(target)
    return this.processes.summaries()
  }

  /** 把运行集合广播给所有窗口（桌面端与配对手机共用同一份事件）。 */
  private publishProcesses(): void {
    this.emit({ type: 'process.changed', processes: this.processes.summaries() })
  }

  /**
   * 「用户关掉了你启动的进程」这条事实怎么送到模型手里：
   * 这一轮还在跑就塞进下一步的消息流；已经结束就留给下一轮的开场备注。
   */
  private announceClosedProcess(target: RunningProcessSummary): void {
    const note =
      `用户在界面上手动关闭了你启动的进程 ${target.processId}（${target.label}，${target.command} ${target.args.join(' ')}）。` +
      '它现在已退出；不要继续等它的端口，需要就重新启动。'
    const ctx = target.sessionId ? this.active.get(target.sessionId) : undefined
    if (ctx) {
      ctx.pendingNotes.push(note)
      return
    }
    if (!target.sessionId) return
    const kept = this.closedProcessNotes.get(target.sessionId) ?? []
    kept.push(note)
    this.closedProcessNotes.set(target.sessionId, kept.slice(-3))
  }

  /** 取走并清空该会话的进程备注，供下一轮拼进系统提示。 */
  private takeClosedProcessNote(sessionId: string): string {
    const kept = this.closedProcessNotes.get(sessionId)
    if (!kept || kept.length === 0) return ''
    this.closedProcessNotes.delete(sessionId)
    return `\n\n## Process notices since the last turn\n${kept.map((line) => `- ${line}`).join('\n')}`
  }

  getEstimatedPrompt(sessionId: string): number {
    const session = this.store.session(sessionId)
    if (!session) return 0
    return estimateTokens(session.messages.map((message) => message.content).join('\n'))
  }

  /** Exposed only for diagnostics; no transcript contents are returned. */
  activeRun(sessionId: string): { runId: string; startedAt: string } | null {
    const ctx = this.active.get(sessionId)
    return ctx ? { runId: ctx.runId, startedAt: ctx.startedAt } : null
  }

  /** Pending tool approvals, used by the companion UI to recover after reconnect. */
  pendingApprovalList(sessionId?: string): SharedApprovalRequest[] {
    return [...this.pendingApprovals.values()]
      .filter((entry) => !sessionId || entry.view.sessionId === sessionId)
      .map((entry) => entry.view)
  }
}

export type { ToolCall, ToolResult }

/** One line describing a plugin's `host.emit` payload without dumping it. */
function summarizePluginPayload(payload: unknown): string {
  if (payload === null || payload === undefined) return ''
  try {
    const text = JSON.stringify(payload)
    return text && text !== '{}' ? `：${text.slice(0, 200)}` : ''
  } catch {
    return ''
  }
}
