import type {
  AgentMessage,
  AgentToolDefinition,
  AgentUsage,
  ApprovalDecidedBy,
  RunUsageSample,
  ToolCall,
  ToolResult,
  ToolRisk,
} from '../../../shared/types'
import type { StepBudget } from '../../../shared/step-budget'

/**
 * Per-step usage samples kept on a run record. Enough to attribute cost to a
 * step, small enough that a 200-run history stays lightweight.
 */
export const MAX_USAGE_SAMPLES = 120

export interface ModelRequest {
  messages: AgentMessage[]
  tools: AgentToolDefinition[]
  signal?: AbortSignal
  temperature?: number
  onTextDelta?: (delta: string) => void | Promise<void>
  onReasoningDelta?: (delta: string) => void | Promise<void>
  /**
   * 流里又到了任意字节（含工具参数增量、注释心跳）：只用来证明上游还活着，
   * 不改变任何解析结果。静默看守（`model-idle.ts`）据此重新计时。
   */
  onActivity?: () => void
}

/**
 * Per-request latency facts a model client can measure itself: only it sees the
 * provider stream, so the loop cannot derive these from outside.
 *
 * Every field is optional: a client that cannot measure (a test double, a judge
 * wrapper) simply omits it and the run record shows no latency instead of a lie.
 */
export interface ModelCallMetrics {
  /** Request start to the first streamed delta of any kind (thinking included). */
  firstTokenMs?: number
  /** Request start to the first visible answer delta. */
  firstTextMs?: number
  /** Span from the first to the last reasoning delta; 0 when only one arrived. */
  reasoningMs?: number
  /** Reasoning characters streamed, used as a provider-agnostic effort proxy. */
  reasoningChars?: number
  /** HTTP attempts this call spent (retries and backoff included). */
  attempts?: number
}

export interface ModelResponse {
  content: string
  toolCalls: ToolCall[]
  reasoning?: string
  usage?: AgentUsage
  finishReason?: string | null
  /** Measured latency of this call, when the client can observe the stream. */
  metrics?: ModelCallMetrics
}

export interface ModelClient {
  complete(request: ModelRequest): Promise<ModelResponse>
}

export type ToolPolicyDecision = 'auto' | 'ask' | 'deny'

export interface ToolPolicyResult {
  decision: ToolPolicyDecision
  reason?: string
  rule?: string
}

export interface ApprovalRequest {
  call: ToolCall
  tool: AgentToolDefinition
  arguments: Record<string, unknown>
  reason?: string
  rule?: string
}

export interface ApprovalDecision {
  approved: boolean
  reason?: string
  /** 谁做的决定：用户点击、审批超时自动拒绝、运行被中断。审计日志靠它归类。 */
  decidedBy?: ApprovalDecidedBy
}

export interface ToolExecution {
  call: ToolCall
  tool: AgentToolDefinition
  signal: AbortSignal
}

export type LoopEvent =
  | { type: 'step.started'; step: number; limit?: number }
  | { type: 'message.started' }
  | { type: 'message.delta'; text: string }
  | { type: 'reasoning.delta'; text: string }
  | {
      type: 'message.completed'
      content: string
      toolCalls: ToolCall[]
      reasoning: string
      usage: AgentUsage
    }
  | { type: 'tool.call'; call: ToolCall; risk: ToolRisk }
  | {
      type: 'tool.approval_required'
      call: ToolCall
      risk: ToolRisk
      reason?: string
      rule?: string
    }
  | {
      type: 'tool.approval_resolved'
      call: ToolCall
      approved: boolean
      reason?: string
      decidedBy?: ApprovalDecidedBy
    }
  | { type: 'tool.result'; call: ToolCall; result: ToolResult }
  | { type: 'context.compacted'; droppedMessages: number; compactedResults: number; estimatedTokens: number }
  | {
      /** 模型调用已静默这么久；界面据此让用户选择继续等待或终止。 */
      type: 'model.waiting'
      waitedMs: number
      intervalMs: number
    }
  | { type: 'usage'; usage: AgentUsage }
  | {
      type: 'notice'
      level: 'info' | 'warn' | 'error'
      message: string
      /** 运行内部的进度提示（如步数预算自动延展）：只给电脑端，不推手机。 */
      desktopOnly?: boolean
    }

export type LoopStatus = 'completed' | 'cancelled' | 'max_steps' | 'token_limit' | 'failed'

export interface LoopOptions {
  model: ModelClient
  messages: AgentMessage[]
  tools: AgentToolDefinition[]
  maxSteps?: number
  /** Cumulative prompt+completion token budget; 0 disables. */
  maxTokens?: number
  /** Per-call prompt budget; 0 disables context fitting. */
  maxContextTokens?: number
  keepRecentToolResults?: number
  maxToolOutputChars?: number
  temperature?: number
  /** 模型调用静默多久发一次 `model.waiting` 提醒（默认 120 秒，0 关闭）。 */
  modelIdleReminderMs?: number
  /**
   * One-line language rule re-stated in the newest user message before every
   * model call (see `withLanguageReminder`). The same rule already sits at the
   * end of the system prompt, which was not enough once the session had a long
   * history in another language.
   */
  languageReminder?: string
  signal?: AbortSignal
  emit?: (event: LoopEvent) => void | Promise<void>
  pullMessages?: () => Promise<AgentMessage[]>
  /** Latest observed verification facts, including when the model throws before loop return. */
  onVerification?: (verification: NonNullable<LoopResult['verification']>) => void
  policy?: (
    tool: AgentToolDefinition,
    call: ToolCall,
  ) => ToolPolicyDecision | ToolPolicyResult | Promise<ToolPolicyDecision | ToolPolicyResult>
  requestApproval?: (request: ApprovalRequest) => Promise<ApprovalDecision>
  executeTool: (execution: ToolExecution) => Promise<ToolResult>
  /**
   * Require a plan before the first mutating call. The gate is soft: it blocks
   * at most one call and tells the model to call update_plan, then retries are
   * allowed even if the model decides a plan is unnecessary.
   */
  requirePlan?: boolean
  /** Tool name that creates/updates the plan. Defaults to `update_plan`. */
  planToolName?: string
  /**
   * 测量阀门：本轮没有下发 update_plan / plan_batches（PILOT_NO_BOOKKEEPING=1）。
   * 依赖计划条目的分项收口与轮换提醒随之关掉，否则会反复向模型要一个不存在的工具。
   */
  planningToolsOff?: boolean
  /** A plan carried over from an earlier run counts as already planned. */
  hasPlan?: boolean
  /**
   * Late-bound tool list, called at the start of every step. Used when a run
   * can gain tools while it is in progress (for example MCP tools after the
   * agent adds a server); the model sees the new definitions on its next step.
   */
  pullTools?: () => AgentToolDefinition[] | Promise<AgentToolDefinition[]>
  /** Inject a plan-check reminder after this many steps without a plan update. 0 disables. */
  planReminderEvery?: number
  /** Tool name that saves a multi-run batch plan. Defaults to `plan_batches`. */
  batchToolName?: string
  /**
   * A batch plan saved for this session counts as already split, so the batch
   * gate stays silent. Read from the session body, not from the model's own
   * step plan: the step plan is exactly what a drifting run rewrites.
   */
  hasBatchPlan?: boolean
  /**
   * The user's own wording says the work is not a single run (whole project,
   * 1:1, all pages). Set from the prompt, never from the plan.
   */
  largeFromPrompt?: boolean
  /**
   * 用户原话里「真正要做的事」有几件（约束/验收条款不计）。
   *
   * 与 stepBudget.taskCount 分开：那个数宁可多算以抬高步数预算，而分批门用它
   * 会把一份需求的规格列表当成多件独立任务（`tax-per-line` 的 5 条编号就这么
   * 被拦了一次）。不传时退回 taskCount，保持旧行为。
   */
  substantiveTasks?: number
  /**
   * The step plan saved for this session before this run started.
   *
   * Passed so the plan guard compares against the persisted plan instead of
   * starting blank every run: a run that starts blank lets the model delete a
   * finished item once per run and still look monotonic inside that run.
   */
  planState?: { goal: string; items: { text: string; status: string }[] } | null
  /**
   * Anchor for `checkPlanUpdate`. Present only when the caller can say whether
   * the user's own wording asked for the whole job; absent means the guard falls
   * back to the previous plan's goal (in-run comparison only).
   */
  planGuardContext?: { userScale?: boolean }
  /**
   * Step at which to ask the model to stop investigating and answer with what
   * it has. Used for read-only analysis, where an over-long search is worse
   * than an honest answer with explicit gaps. 0 disables.
   */
  wrapUpAt?: number
  /**
   * Ask once for a budget wrap-up shortly before the step cap: finish the
   * current verification, then report 已完成 / 未完成 / 下一步. Unlike `wrapUpAt`
   * (read-only analysis: stop searching and answer), this is for normal work and
   * turns a hard `max_steps` stop into a planned close. Default off.
   * With `stepBudget`, the reminder is only sent when the allowance can no longer
   * grow (ceiling reached or the run is stalled) — while it can still extend,
   * extending is the better answer. The stall detector's own notice is separate.
   */
  budgetWrapUp?: boolean
  /**
   * 只读分析这一轮一旦真的写了工作区，改用这份普通任务预算继续跑。
   *
   * 意图判定把「有个问题：…」这类报障读成「只需排查」时，这一轮只剩 34 步的
   * 分析额度，模型却已经在改文件：2026-12-24 那一轮改了 6 个文件、给出完整结论，
   * 仍被 34 步切断，界面停在「达到步数上限」。写文件是比意图判定更硬的事实——
   * 第一次写入就换成普通任务预算并关掉只读分析的按步收尾。未写入时原预算不变。
   */
  budgetAfterWrite?: StepBudget
  /**
   * 步数耗尽时再调用一次禁用了工具的模型，让它把已有观察写成结论，而不是
   * 让一次完整的调查以空结果收场（历史数据里 22 次子智能体触顶，21 次没有
   * 任何结论）。默认开启；预算已经用完时不会调用。设为 false 关闭。
   */
  closeOutOnStepLimit?: boolean
  /**
   * Dynamic step budget (see `shared/step-budget.ts`). When present the loop
   * starts at `initial`, extends by `extension` after every step that produced
   * new evidence, and only stops early when the run stalls for `stallAfter`
   * consecutive steps. The hard stop moves to `ceiling`, so a static number no
   * longer truncates long multi-task work. `maxSteps` becomes a fallback that
   * is ignored in favour of `ceiling`.
   */
  stepBudget?: StepBudget
  /** Run independent read-only calls concurrently, capped at this size (default 4). */
  maxParallelReadTools?: number
  /**
   * Attach screenshots returned by a tool to the model as image observations.
   * Default true; off for endpoints that reject image content parts.
   */
  screenshotFeedback?: boolean
  /**
   * Workspace root, used to name the project's own entry points when a command
   * fails with "not found". Without it the hint stays off; the failure itself
   * is never altered either way.
   */
  workspaceRoot?: string
  /**
   * Inject an in-run reflection prompt after this many failed tool calls
   * (default 2). 0 disables it.
   */
  reflectionAfterFailures?: number
  /** Maximum in-run reflection prompts per run (default 2). */
  maxReflections?: number
  /**
   * Stop re-executing a read-only tool call that already failed this many
   * times with the same name and arguments (default 2). 0 disables the guard.
   * Exec and write calls are exempt so legitimate re-runs still work.
   */
  maxRepeatedFailures?: number
  /**
   * Optional summary callback used by higher layers for model-written
   * compaction. Receives the transcript plus the previous summary (if this run
   * already compacted once) so the new summary can merge instead of replacing.
   * The third argument is how the callback reports what the summarizer itself
   * billed: that request is a real model call and must count against the run's
   * token budget instead of being invisible.
   */
  summarize?: (
    messages: AgentMessage[],
    previousSummary?: string,
    onUsage?: (usage: AgentUsage) => void,
  ) => Promise<string | null>
  /** Fraction of the context budget that triggers summarization (default 0.75). */
  contextSummaryThreshold?: number
  /** Optional pre-tool hook. A blocked outcome prevents execution. */
  preTool?: (
    call: ToolCall,
    tool: AgentToolDefinition,
  ) => Promise<{ blocked?: boolean; output?: string } | void>
  /** Optional post-edit hook; output is appended to the tool result. */
  postEdit?: (
    call: ToolCall,
    tool: AgentToolDefinition,
    result: ToolResult,
  ) => Promise<string | null | void>
}

export interface AgentTimings {
  /** Time spent inside model requests, including retries. */
  modelMs: number
  /** Sum of tool execution durations (parallel calls overlap in wall time). */
  toolMs: number
  /** Time the run waited for a human approval decision. */
  approvalMs: number
  /** Time spent writing a context summary. */
  summarizeMs: number
  /** Subset of `modelMs` the provider spent streaming reasoning only. */
  reasoningMs: number
  /**
   * Sum and worst of request-start-to-first-delta over model calls. A rising
   * mean with a flat `modelMs` means the provider queues before it streams,
   * which is an endpoint problem rather than a prompt-size one.
   */
  firstTokenMsSum: number
  firstTokenMsMax: number
}

/** Model-call counters kept apart from timings because they scale with calls. */
export interface AgentCallStats {
  /** Model requests issued (one per step, plus output continuations). */
  calls: number
  /** HTTP attempts summed over those requests; `attempts - calls` is retries. */
  attempts: number
  /** Reasoning characters streamed. */
  reasoningChars: number
  /** Calls whose client reported no metrics (test doubles, judge wrappers). */
  callsWithoutMetrics: number
}

/**
 * In-run policy events that explain why a run took the shape it did. Each one
 * costs context or steps, so they are the first thing to look at when tuning
 * compaction thresholds or the step budget.
 */
export interface LoopDiagnostics {
  /** Model-written compaction summaries attempted. */
  summarizeCalls: number
  /** Mechanical transcript rewrites (dropped or compacted messages). */
  contextCompactions: number
  /** Messages dropped outright by those rewrites. */
  contextDroppedMessages: number
  /** Dynamic step-budget extensions granted. */
  stepExtensions: number
  /** In-run reflection prompts injected after tool failures. */
  reflections: number
  /**
   * Tool calls whose result was replaced by a "重复读取已省略" placeholder because
   * the same call with the same arguments had already succeeded.
   *
   * It is the one number that separates "the model needed 19 steps" from "the
   * model spent 9 of them re-reading the same file": both leave the same step
   * count in the run record, so without this a step-heavy run cannot be told
   * apart from a wasteful one.
   */
  dedupedReads: number
}

export interface LoopResult {
  status: LoopStatus
  content: string
  steps: number
  usage: AgentUsage
  /** One sample per model call, oldest first; capped at MAX_USAGE_SAMPLES. */
  usageSteps: RunUsageSample[]
  produced: AgentMessage[]
  /** Files changed through write tools, as reported by their arguments. */
  filesChanged: number
  /** True when a verification-like command succeeded after the last change. */
  checked: boolean
  /** Tool-observed checks, including failures and checks made before an edit. Absent when none ran. */
  verification?: {
    attempted: number
    passed: number
    failed: number
    filesChanged: boolean
    checkedAfterLastEdit: boolean
    lastOutcome?: 'passed' | 'failed'
    lastTool?: string
    lastStep?: number
  }
  timings: AgentTimings
  /** Model-call counters (calls, attempts, reasoning volume). */
  calls: AgentCallStats
  /**
   * `code_intel` executions this run. Recorded separately because it is the one
   * tool that resolves symbols instead of matching text: its count is what tells
   * a cheap model's precise-tool usage apart from blind grepping.
   */
  codeIntelCalls: number
  /**
   * Longest run of steps with no write or verification. `drift` returns to zero
   * on every write, so only the peak survives to the run record; it is the
   * number that decides later whether a drifty run deserves a smaller budget
   * extension, and there is no other place to learn it from.
   */
  driftPeak: number
  /** In-run compaction and budget events worth attributing after the fact. */
  diagnostics: LoopDiagnostics
  /**
   * 这一轮因实际写入工作区，从只读分析预算换成了 `budgetAfterWrite`。调用方据此
   * 不再把它当只读分析（例如撞上限时允许自动续跑）。
   */
  budgetEscalated?: boolean
  /**
   * Last model-written compaction summary, so the caller can persist it and
   * the next run does not have to re-derive the same conclusions from a
   * transcript whose detail is already folded away.
   */
  summary?: string
  /** Summarizer calls that returned nothing usable this run. */
  summarizeFailures: number
  error?: { code: string; message: string }
}

