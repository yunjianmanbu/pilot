import {
  detectEntryPoints,
  isInlineAssertCommand,
  isInlineProbeCommand,
  isVerificationCommand,
  looksLikeTestOutput,
} from './checks'
import {
  COMPACTED_MARKER,
  CURRENT_TASK_HEADER,
  EARLIER_TASK_HEADER,
  EARLIER_WORK_HEADER,
  TOOL_OUTPUT_CHARS,
  contentTokens,
  estimateTokens,
  fitMessages,
  messagesTokens,
  stripSummaryFraming,
  summaryMessageContent,
  truncateMiddle,
} from './context'
import type {
  AgentMessage,
  AgentToolDefinition,
  AgentUsage,
  RunUsageSample,
  ToolCall,
  ToolResult,
} from '../../shared/types'

import { normalizeUsage as normalizeTokenUsage } from '../../shared/usage'

import type {
  ApprovalDecision,
  LoopOptions,
  LoopResult,
  LoopStatus,
  ModelRequest,
  ModelResponse,
  ToolPolicyDecision,
  ToolPolicyResult,
} from './loop/types'
import { MAX_USAGE_SAMPLES } from './loop/types'
import { MODEL_IDLE_REMINDER_MS, startModelIdleWatch } from './model-idle'
import { isReadOnlyShellCommand } from './permissions'
import { unparsedArguments, argumentsParseError, looksTruncatedJson } from './tool-arguments'
import { toolRisk } from './tools/risk'
import {
  APPLY_PATCH,
  CODE_INTEL,
  DOCUMENT_MODEL,
  PLAN_BATCHES,
  RUN_COMMAND,
  RUN_E2E,
  RUN_SHELL,
  START_PROCESS,
  WRITE_FILE,
} from './tools/spec'
import {
  canExtend,
  createProgressState,
  extendLimit,
  needsItemRotation,
  noteStepObservations,
  noteStallStep,
  shouldStallCloseOut,
  type StepBudget,
  type StepEffect,
  type StepObservation,
} from '../../shared/step-budget'
import {
  checkPlanUpdate,
  parsePlanItems,
  removalGapNotice,
  type PlanGuardState,
} from '../../shared/plan-guard'
import { PLAN_ITEM_LIMIT } from '../../shared/plan-limits'

export type {
  AgentTimings,  ApprovalDecision,
  ApprovalRequest,
  LoopEvent,
  LoopOptions,
  LoopResult,
  LoopStatus,
  ModelClient,
  ModelRequest,
  ModelResponse,
  ToolExecution,
  ToolPolicyDecision,
  ToolPolicyResult,
} from './loop/types'

const ZERO_USAGE: AgentUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
/**
 * 整条命令行的文本：`run_shell` 只有一串 `command`，`run_command` 把程序与参数
 * 分开传（`command: "node", args: ["--input-type=module", "-e", ...]`）。判「这条是不是
 * 内联断言探针」时必须看整行，否则同一个探针换个工具写法就漏判：epic/event-replay
 * 第 5 轮用 `run_command` 连发 4 条猜期望值的 assert，探针提示一次也没触发。
 */
function commandText(args: Record<string, unknown>): string {
  const command = typeof args['command'] === 'string' ? args['command'] : ''
  const extra = Array.isArray(args['args']) ? args['args'].map(String).join(' ') : ''
  return extra ? `${command} ${extra}` : command
}
const MAX_OUTPUT_CONTINUATIONS = 3
/**
 * 续写依然被截断时，换一种提示再救几次。
 *
 * 续写指令说的是「从断点接着写」，对把整份额度花在推理上的模型无效：它接着
 * 写的还是推理，下一轮照样顶到上限。实测 epic/reserve-ledger 连续 8 步 8192
 * token 全是推理、0 次工具调用，续写用尽后 loop 直接 completed，19 条隐藏断言
 * 只过了 18 条——「没做完」被伪装成了正常收尾。
 */
const MAX_TRUNCATION_RESCUES = 2
/**
 * 测量阀门：`PILOT_PLAN_COARSE=1` 时按「阶段级计划」量一次单因子——
 * 跳过「计划条目少于指令任务数就请模型补齐分项」的提醒（[分项计划]），
 * 并与 tools/plan.ts 里 3-6 条阶段级的 update_plan 描述配合使用。
 * 默认关闭，产品行为不变。
 */
const PLAN_COARSE = process.env['PILOT_PLAN_COARSE'] === '1'
/**
 * 测量阀门：`PILOT_PLAN_COARSE_DRY=1` 时在阶段级计划之上再去掉两条让计划反复
 * 重写的提醒——砍项交代（[计划条目去向]）与超上限截断告知（[计划条数上限]）。
 * 配合 PLAN_COARSE 用，单独开只关提醒不改描述。默认关闭。
 */
const PLAN_COARSE_DRY = process.env['PILOT_PLAN_COARSE_DRY'] === '1'
/** 测量阀门：`PILOT_NO_REFLECTION=1` 时不注入 [运行反思]。默认关闭。 */
const NO_REFLECTION = process.env['PILOT_NO_REFLECTION'] === '1'
/** 续写用尽后的换招指令：停止长推理，立刻动手。 */
export const TRUNCATION_RESCUE_PROMPT =
  'Your last four messages were each cut off by the model output limit and none called a tool. Stop writing long reasoning. Make one concrete tool call now (write_file, apply_patch or run_command) for the smallest next piece of work, and keep prose under three lines.'
/** 模型输出被长度上限切断后的续写指令；导出给「设置 → 提示词」。 */
export const CONTINUE_OUTPUT_PROMPT =
  'Your previous message was cut off by the model output limit. Continue from the exact character where it stopped. Do not repeat anything you already wrote and do not add a preamble.'
/**
 * 被截断且「只有思考、没有可见文字」时改用这一句。
 *
 * 推理轮的思考不回传到上下文（`answerMessage = null`，`toOpenAIMessage` 也不带
 * reasoning），所以上下文里根本没有可以「逐字续写」的半句话：发 CONTINUE 只会让
 * 模型把整段分析从头重想一遍（epic/reserve-ledger-1 实测连撞 3 次 16,384，49,152
 * 输出全是重来的思考）。这时直接要求它动手。
 */
export const REASONING_CUTOFF_PROMPT =
  'Your previous turn hit the model output limit while it was still reasoning: no visible text and no tool call came out, so nothing from that turn is in the conversation. Do not redo that analysis. Make the next concrete tool call now (write_file, apply_patch or run_command) and keep the reasoning before it to a couple of sentences.'
/** 空回答重试指令；导出给「设置 → 提示词」。 */
export const EMPTY_RESPONSE_PROMPT =
  'Your last turn returned no visible text and no tool call. Reply now with your actual answer, or call the tool you need.'

/** 改了工作区状态的工具：它们的「新结果」才说明任务往前走了。 */
const WRITE_TOOLS = new Set<string>([WRITE_FILE, APPLY_PATCH, DOCUMENT_MODEL])
/** 真实执行过的验证：跑命令、跑 E2E、起服务。 */
const VERIFY_TOOLS = new Set<string>([RUN_COMMAND, RUN_SHELL, RUN_E2E, START_PROCESS])

/**
 * 一次工具调用对「是不是在做事」的意义。
 *
 * 名字判断不了的一律当只读（MCP 工具、子 agent、截图等）：它只影响回显给模型的
 * 「距上次动手多久」，不影响会不会延展或收尾，宁可惜报不可漏报。
 */
function stepEffect(name: string): StepEffect {
  if (WRITE_TOOLS.has(name)) return 'write'
  if (VERIFY_TOOLS.has(name)) return 'verify'
  return 'read'
}

/**
 * 只读 shell 命令不算「修改操作」。
 *
 * `ls`、`grep -rn`、`git status` 这类探测经常发生在第一次动手之前，把它们算成
 * 修改操作，会让软计划门仅因为一次查看就打断模型；而同样的命令在权限层
 * （isReadOnlyShellCommand）本来就被当作自动允许的只读调用。判定沿用同一套：
 * 带管道、重定向、`;`、`&&` 的命令行一律不算只读，所以 `git status && rm -rf x`
 * 仍然会被拦下。
 */
function isReadOnlyShellCall(call: ToolCall): boolean {
  if (call.name !== RUN_SHELL) return false
  const command = typeof call.arguments['command'] === 'string' ? call.arguments['command'] : ''
  return command.trim() !== '' && isReadOnlyShellCommand(command)
}

/**
 * 连续只读多少步后，才在延展时给模型一次「该动手了」的自检提示。
 *
 * 取 6：本仓这种「先读十几个文件才敢改」的排查很常见，阈值太小会变成噪音；
 * 12 步以上又往往已经接近停滞判据，提示来得太晚。
 */
const DRIFT_NUDGE_AT = 6

/**
 * 软目标提醒要求的最小 drift（连续没有写入或验证的步数）。
 *
 * 软目标原本按「这类任务实测多少步」到点就提醒收尾，而那条依据来自 hard 集的
 * 改造题（读几个文件、改几处、跑一次测试）。套到出题、写文档、跑基准这类产出型
 * 任务上就是误判：用户看到的是「计划才走到第一步就被催着交报告」。只有连续几步
 * 既没写文件也没跑验证，才说明真的在自我确认，这时提醒才有意义。
 */
const SOFT_NUDGE_DRIFT = 3

const REPLAYABLE_READS = new Set([
  'read_file',
  'search_files',
  'get_file_info',
  'repo_map',
  'git',
  // 旧名留在集合里：历史会话记录里的调用重放时同样是只读。
  'git_log',
  'git_diff',
  'git_status',
  'git_show',
])

function addUsage(total: AgentUsage, next: AgentUsage | undefined): AgentUsage {
  if (!next) return total
  const cacheHitTokens = Math.max(
    0,
    (total.cacheHitTokens ?? 0) + (next.cacheHitTokens ?? 0),
  )
  const cacheMissTokens = Math.max(
    0,
    (total.cacheMissTokens ?? 0) + (next.cacheMissTokens ?? 0),
  )
  const cacheCreationTokens =
    (total.cacheCreationTokens ?? 0) + (next.cacheCreationTokens ?? 0)
  return {
    promptTokens: total.promptTokens + Math.max(0, next.promptTokens || 0),
    completionTokens: total.completionTokens + Math.max(0, next.completionTokens || 0),
    totalTokens: total.totalTokens + Math.max(0, next.totalTokens || 0),
    ...(cacheHitTokens + cacheMissTokens > 0 ? { cacheHitTokens, cacheMissTokens } : {}),
    ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
  }
}

function normalizeUsage(usage: AgentUsage | undefined): AgentUsage {
  if (!usage) return { ...ZERO_USAGE }
  // Providers disagree about total_tokens; the normalized fields have one meaning.
  return normalizeTokenUsage(usage)
}

function abortError(): Error {
  const error = new Error('This operation was aborted')
  error.name = 'AbortError'
  return error
}

function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return true
  return (
    error instanceof Error &&
    (error.name === 'AbortError' ||
      error.message === 'This operation was aborted' ||
      error.message.toLowerCase().includes('aborted'))
  )
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    )
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

function callKey(call: ToolCall): string {
  return `${call.name}:${stable(call.arguments ?? {})}`
}

/**
 * 一次写调用会碰到的文件（规范化后的小写键）。
 * write_file 看 `path`；apply_patch 看 `path` 与 `files[].path`。
 * 返回 null 表示目标无法确定，此时该调用不进并行批。
 */
function writeTargetKeys(call: ToolCall): string[] | null {
  const args = call.arguments ?? {}
  const raw: unknown[] = []
  if (call.name === WRITE_FILE) raw.push(args['path'])
  else if (call.name === APPLY_PATCH) {
    if (args['path'] !== undefined) raw.push(args['path'])
    if (Array.isArray(args['files'])) {
      for (const entry of args['files']) {
        if (entry && typeof entry === 'object') raw.push((entry as Record<string, unknown>)['path'])
      }
    }
  } else return null
  if (raw.length === 0) return null
  const keys: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) return null
    keys.push(writePathKey(item))
  }
  return keys
}

/** 写目标归一化：去掉 `.`、折叠 `..`、统一小写与 `/`，并带上 abs/rel 前缀。 */
function writePathKey(input: string): string {
  const value = input.trim().replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase()
  const drive = value.match(/^[a-z]:\//)
  const rooted = drive ? drive[0] : value.startsWith('/') ? '/' : ''
  const parts: string[] = []
  for (const segment of value.slice(rooted.length).split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') parts.pop()
    else parts.push(segment)
  }
  return `${rooted ? 'abs' : 'rel'}:${rooted}${parts.join('/')}`
}

/**
 * 参数被输出上限截断时回给模型的错误。
 *
 * 关键在于把归因说对：工具报「缺 items」时，模型会去改字段名与结构，而真正的
 * 问题是它一次写了 7 批计划、参数在输出上限处被切断。同时给出可执行的拆小
 * 办法，并明确禁止原样重试；第二次起升级为强制换写法。
 */
function truncatedArgumentsError(name: string, raw: string, seen: number): string {
  if (!looksTruncatedJson(raw)) {
    // 不是截断，是一个多余的括号/字符：说对归因，否则模型会缩短探针重发并再次写残。
    const reason = argumentsParseError(raw).replace(/\s*\(line \d+ column \d+\)$/, '')
    return (
      `${name} was NOT executed: its arguments are not valid JSON (${reason}) after ${raw.length} characters. ` +
      'Nothing was cut off — the call ended with a stray bracket or character. ' +
      'Re-send the same call with valid JSON: the args array closes with ] and the object with } — no extra } or ) between the last string and the ]. ' +
      'Keep the script free of inner double quotes so the escaping cannot slip. ' +
      (seen >= 2
        ? `This is invalid-JSON call #${seen} for ${name}: do not repeat the same shape - change the approach (write the script to a file and run that file).`
        : 'Do not shrink the call for this reason.')
    )
  }
  const head =
    `${name} was NOT executed: its arguments are not valid JSON. ` +
    `Only ${raw.length} characters were received, because the model's output was cut off at its limit.`
  const advice =
    name === PLAN_BATCHES
      ? 'Submit at most 2-3 batches per call, keep each content under 1200 characters, and add the remaining batches in a later call with append=true (append keeps the batches you already saved); write the long content to a file on disk and reference that path.'
      : 'Send smaller arguments: fewer items, shorter text per field, or write the long part to a file first and reference its path.'
  const escalation =
    seen >= 2
      ? ` This is truncation #${seen} for ${name}: do not repeat the same shape - change the approach (several smaller calls with append=true, or write the content to disk).`
      : ' Do not retry with the same arguments: it will be cut off in exactly the same place.'
  return `${head} ${advice}${escalation}`
}

function toolMessage(
  call: ToolCall,
  result: ToolResult,
  maxChars: number,
  hint?: string,
): AgentMessage {
  // A failed command usually explains itself on stdout/stderr (test failures,
  // compiler errors, stack traces). Dropping that output leaves the model with
  // only "exit code 1" and forces blind retries, so keep both parts.
  const output = result.output?.trim()
  const failure = result.error || 'tool execution failed'
  // 用户暂停/停止打断的调用不是失败：正文不给 `ERROR:` 前缀，否则续跑时模型会
  // 把它当成命令失败而盲目重试。
  const interruptedBody = output
    ? `［已中断］用户暂停或停止了这一轮，「${call.name}」没有执行完。已产生的输出：\n\n${output}`
    : `［已中断］用户暂停或停止了这一轮，「${call.name}」没有执行完，也没有输出；如果还需要结果，请重新调用。`
  const body = result.interrupted
    ? interruptedBody
    : result.ok
      ? result.output || '(no output)'
      : output
        ? `ERROR: ${failure}\n\n${output}`
        : `ERROR: ${failure}`
  const content = truncateMiddle(body, maxChars)
  return {
    role: 'tool',
    toolCallId: call.id,
    name: call.name,
    // Appended after truncation so a long log cannot push the hint out.
    content: hint ? `${content}\n\n${hint}` : content,
    isError: !result.ok && !result.interrupted,
    ...(result.interrupted ? { interrupted: true } : {}),
    // Persisted with the message: the stored `createdAt` is the write time, so
    // the execution box would otherwise have no per-step duration to show when
    // it replays a finished run.
    ...(typeof result.durationMs === 'number' ? { durationMs: result.durationMs } : {}),
  }
}

function decisionOf(
  raw: ToolPolicyDecision | ToolPolicyResult | undefined,
): ToolPolicyDecision {
  if (!raw) return 'ask'
  return typeof raw === 'string' ? raw : raw.decision
}

function policyMeta(
  raw: ToolPolicyDecision | ToolPolicyResult | undefined,
): { reason?: string; rule?: string } {
  if (!raw || typeof raw === 'string') return {}
  return {
    ...(raw.reason ? { reason: raw.reason } : {}),
    ...(raw.rule ? { rule: raw.rule } : {}),
  }
}

/** Run `worker` over `items` with at most `limit` in flight, preserving result order. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const count = Math.max(1, Math.min(limit, items.length))
  const runners = Array.from({ length: count }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      const item = items[index]
      if (item === undefined) return
      results[index] = await worker(item, index)
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * Attach the language reminder to the newest user message of a request copy.
 *
 * `messages` here is the live transcript for this run, so it is copied rather
 * than edited: the stored session must keep the user's own words, and the
 * prompt-cache prefix stays identical from one step to the next. A resumed or
 * retried run reaches this path with the reminder already attached, and adding
 * it twice only spends tokens, so an existing one is left alone.
 */
export function withLanguageReminder(
  messages: AgentMessage[],
  reminder: string | undefined,
): AgentMessage[] {
  if (!reminder) return messages
  // Only a real user turn keeps the rule. The loop pushes its own reminders
  // (运行反思, 分项收口, 续写, 计划…) as role 'user'; landing the rule on one of
  // those moves it off the task message, so between steps the task message
  // changes and the prompt-cache prefix diverges exactly there. Measured on
  // epic (n=16): every cache re-read of 11–17K miss tokens landed on the step
  // right after [运行反思], because the reminder had jumped to that message.
  const anchor = (message: AgentMessage | undefined): boolean =>
    message?.role === 'user' && !message.contextSummary && !message.internal && !message.earlierWork
  let index = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (anchor(messages[i])) {
      index = i
      break
    }
  }
  // A transcript with no real user turn (resumed from a summary only) keeps the
  // old behaviour: the last user-role message that is not a summary.
  if (index < 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]
      if (message && message.role === 'user' && !message.contextSummary) {
        index = i
        break
      }
    }
  }
  if (index < 0) return messages
  const message = messages[index]!
  if (message.content.includes(reminder)) return messages
  const next = messages.slice()
  next[index] = { ...message, content: `${message.content}\n\n${reminder}` }
  return next
}

/**
 * Runs a complete agent turn: model -> tool calls -> results -> model, until
 * the model answers without tools, a limit is reached, or the user cancels.
 * The loop is transport- and UI-agnostic; callers supply the model and tools.
 */
/**
 * 任务数达到这么多就算「不是小任务」：只用于小任务软门（不拦模型主动新建
 * 分批计划），不再触发分批硬门。
 */
const BATCH_HINT_TASKS = 5
/** 已改动文件数达到这么多也算「不是小任务」，理由同上。 */
const BATCH_GATE_PATHS = 8
/** 同一轮里计划改写最多连拒这么多次，超过则放行并留痕。 */
const MAX_PLAN_GUARD_REJECTS = 3

export async function runAgentLoop(options: LoopOptions): Promise<LoopResult> {
  // A dynamic budget replaces the static cap: `maxSteps` here is the *current*
  // allowance, which grows as the run keeps producing new evidence. `stepCeiling`
  // is the real stop. Without a budget the old fixed behaviour is unchanged.
  let stepBudget: StepBudget | undefined = options.stepBudget
  /**
   * 分批门与分批提示只认「真正要做的事」的件数。
   *
   * stepBudget.taskCount 是为了把步数预算抬够而宁可多算的，拿它当工作量会
   * 把一份需求的规格列表（含「不许改测试」这类约束）当成多件独立任务——
   * `tax-per-line` 就这么被拦了一次。未提供时退回 taskCount，旧行为不变。
   */
  const subtaskCount = options.substantiveTasks ?? stepBudget?.taskCount ?? 1
  let stepCeiling = Math.max(
    1,
    stepBudget ? stepBudget.ceiling : (options.maxSteps ?? 200),
  )
  /** 只读分析预算已因实际写入工作区换成 `budgetAfterWrite`（见下方 for 循环顶部）。 */
  let budgetEscalated = false
  let maxSteps = Math.max(
    1,
    stepBudget ? Math.min(stepBudget.initial, stepCeiling) : stepCeiling,
  )
  const progress = createProgressState()
  let stallCloseOutSent = false
  let stepObservations: StepObservation[] = []
  const maxTokens = options.maxTokens ?? 0
  const maxToolOutputChars = Math.max(1_000, options.maxToolOutputChars ?? TOOL_OUTPUT_CHARS)
  const emit = options.emit ?? (() => undefined)
  const signal = options.signal
  const toolSignal = signal ?? new AbortController().signal
  // 模型静默提醒：调用模型期间没有任何增量回来，就每静默满一个阈值发一次
  // `model.waiting`，界面据此让用户选择继续等待或终止。工具执行阶段不算静默。
  const idleReminderMs = options.modelIdleReminderMs ?? MODEL_IDLE_REMINDER_MS
  const callModel = async (request: ModelRequest): Promise<ModelResponse> => {
    const watch = startModelIdleWatch({
      intervalMs: idleReminderMs,
      onIdle: ({ waitedMs, intervalMs }) => {
        if (signal?.aborted) return
        void emit({ type: 'model.waiting', waitedMs, intervalMs })
      },
    })
    try {
      return await options.model.complete({
        ...request,
        onTextDelta: async (delta) => {
          watch.touch()
          await request.onTextDelta?.(delta)
        },
        onReasoningDelta: async (delta) => {
          watch.touch()
          await request.onReasoningDelta?.(delta)
        },
        // 任何字节到达都算「上游还在说话」：长工具参数增量、SSE 心跳不会走
        // 文本/思考增量回调，只看那两者会把正常的慢流误报成静默。
        onActivity: () => watch.touch(),
      })
    } finally {
      watch.stop()
    }
  }
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]))
  let toolDefs = options.tools
  const maxContextTokens = Math.max(0, options.maxContextTokens ?? 0)
  const keepRecentToolResults = Math.max(2, options.keepRecentToolResults ?? 8)
  let toolsTokens = options.tools.length ? estimateTokens(JSON.stringify(options.tools)) : 0
  let messageBudget = maxContextTokens > 0 ? Math.max(500, maxContextTokens - toolsTokens) : 0
  const planTool = options.planToolName ?? 'update_plan'
  // 分批计划存在另一个工具里：update_plan 只管本轮步骤，plan_batches 把工作切成
  // 多条独立运行。门只在工具真的被提供时才启用，否则会提醒一个无法调用的工具。
  const batchTool = options.batchToolName ?? 'plan_batches'
  const batchToolOffered = tools.has(batchTool)
  /**
   * 分批门（硬门：要求先建批次计划）只在用户原话明确要「整摊落地」时武装。
   * 「任务数 ≥ 5」「已改文件 ≥ 8」两支已去掉：长任务对比（currency-settle /
   * event-replay / refund-audit）里，event-replay 与 refund-audit 各被这两支
   * 拦掉一次正常写文件，拦截后模型都没有建批次计划，只多花 1 步重试；refund-audit
   * 还因此去写 plan_batches，参数撑到 16,384 输出上限被截断又浪费 1 步。
   * 量化见 tmp/bench/summary-longcmp.md。
   */
  const batchGateArmed = batchToolOffered && options.largeFromPrompt === true
  const maxParallelReadTools = Math.max(
    1,
    Math.min(8, Math.round(options.maxParallelReadTools ?? 8)),
  )
  // Above this share of the *whole* window the transcript is folded by a model
  // summary. The denominator differs from the compactor's: this one includes
  // the tool schemas (`maxContextTokens`), while `fitMessages` is handed
  // `messageBudget = maxContextTokens - toolsTokens`. With 96K configured and
  // ~7.5K of schemas, the old 0.75 put summarising at ~64.5K — only 2.5K above
  // the compactor's 0.7 gate (~62K) — so a run that had just been compacted
  // reached a second, model-priced rewrite almost immediately; 392 of them in a
  // week cost 8.6M miss tokens with no usable cache prefix. 0.85 moves it to
  // ~74K: still ~14K below the hard budget (the pass that actually drops
  // content), far enough from the compactor that the two passes no longer
  // overlap, and the share of runs that ever need a summary drops from 60% to
  // 35%.
  const summaryThreshold = Math.min(
    0.95,
    Math.max(0.5, options.contextSummaryThreshold ?? 0.85),
  )

  let messages: AgentMessage[] = [...options.messages]
  /**
   * 内部提醒的落点：能贴就贴在本步最后一条 tool 结果末尾，而不是新起一条 user 消息。
   *
   * 实测（tmp/bench/probe-cache2.mjs，同一前缀只换结尾）：末尾是 tool 结果时
   * prompt 30,236 / 缓存命中 30,080（miss 156）；末尾换成一条 user 消息时 prompt
   * 掉到 22,841 且整段对话的缓存前缀失配（live 日志里 cached 从 29,568 掉到 9,728，
   * 一次注入多花约 13k miss token ≈ 0.013 元，相当于一次 epic 运行的 1/4 成本）。
   * 所以只有末尾不是 tool（例如刚续写过一次回答）时才退回新起 user 消息。
   */
  const pushNote = (note: AgentMessage): void => {
    const last = messages[messages.length - 1]
    if (last && last.role === 'tool') {
      const body = typeof last.content === 'string' ? last.content : ''
      messages[messages.length - 1] = { ...last, content: `${body}\n\n${note.content}` }
      return
    }
    messages.push({ ...note, role: 'user', internal: true })
  }
  // A multi-task instruction gets the discipline that splitting it into several
  // turns would have imposed: one item at a time, each closed out with its own
  // evidence before the next starts. Without this, a five-task prompt tends to
  // be worked on in five interleaved threads, and none of them finishes.
  if (stepBudget && stepBudget.taskCount >= 2) {
    messages.push({
      role: 'user',
      internal: true,
      content:
        `[分批执行] 本轮指令包含约 ${stepBudget.taskCount} 个独立任务。按拆分执行的同一套纪律处理：` +
        // 计划工具在 `plan` 延迟组里，本轮默认不下发。此时再写「用 update_plan 为每一项列一条」
        // 等于逼模型先去 enable_tools 解锁，实测三个长任务全部在第 1 步就解锁，延迟组形同虚设
        // （deferred 臂 64 步 / 0.508 元，回到 control 水平）。解锁与否只能由用户诉求决定。
        (options.planningToolsOff === true
          ? '不必列清单，也不要为了列清单去解锁计划工具；逐项推进即可：'
          : '用 update_plan 为每一项列一条（不要合并，也不要额外扩张）；') +
        // 一次发给五条时，顺序是模型自己定的：拆分执行时这份顺序由用户在每一轮里
        // 给出，单轮批量没有这个输入。不写这一条，模型会按收到的编号排（实测见
        // tests/plan-order.test.ts 注释），于是「先改依赖、再改被它影响的」这种
        // 真实前置关系被忽略。默认保序是故意的：用户编号常自带优先级，重排只在
        // 依赖确定时发生，且必须说明原因。
        '顺序按依赖而不是按收到的编号：别的项要等它的放前面，互不依赖的保持原顺序，顺序与指令不同就在 goal 里说明原因；' +
        '一次只推进一项，当前项验证通过就标记 done 再进入下一项；' +
        '不要在不同任务之间来回切换上下文。' +
        // 这里不再按任务数提示「先用 plan_batches」：分批门收窄到只认用户原话的
        // 整摊活之后，数量多只要求逐项推进，不把模型引去多调一轮批次计划。
        '全部任务都处理完后，收尾报告里逐项给出「已完成（怎么验证的）/ 未完成（缺什么）」。',
    })
  }
  // 任务数是结构数（编号/项目符号），而「按原型 1:1 落地整个项目」结构上没有编号，
  // 数出来只有 1 项，却明显是一轮做不完的活。这一块只由规模决定，与任务数无关。
  if (batchToolOffered && options.largeFromPrompt === true) {
    messages.push({
      role: 'user',
      internal: true,
      content:
        '[分批] 本轮要交付的是整摊工作（用户原话就是这么说的），不是一轮能做完的量。' +
        `先用 ${batchTool} 把它拆成有序批次：每条批次写成一条能独立执行的完整指令，` +
        '因为后续批次只能通过磁盘上的文件看到前面的成果，看不到本轮对话。' +
        '批次计划建立后再开始第一批；中途不要用 update_plan 把整体目标改小。',
    })
  }
  const produced: AgentMessage[] = []
  const priorReads = new Map<string, { callId: string; mutationSeq: number }>()
  const decisionCache = new Map<string, ToolPolicyDecision | ToolPolicyResult>()
  // A denial silently stops one call; without a notice the user only sees a tool
  // error in the process box and cannot tell why nothing asked for approval.
  let denyNoticeSent = false
  let mutationSeq = 0
  // 上一条 exec 调用（run_shell / run_command）的命令键与输出：紧接着原样重发同一条
  // 命令时中间没有任何改动，输出必然一样。弱模型会在这里空转：epic/event-replay 在
  // reasoningEffort=off 下把同一条 5 KB 内联断言连发了 23 次（29 步、成本 0.2255），
  // 每步都在重传整段命令和整段报错。相同命令的直接重发不再执行，回上次结果加提示；
  // 写文件或跑别的调用后清空，所以「改了代码再跑同一条命令」不受影响。
  let lastExec: {
    key: string
    callId: string
    ok: boolean
    output: string
    error?: string
    metadata?: ToolResult['metadata']
  } | null = null

  // Reads from earlier user turns remain in the transcript. Remember them so a
  // new run can re-read the file, compare the result, and reuse the earlier
  // output when nothing changed instead of paying for the same content twice.
  // The comparison is against the file system, so shell mutations between runs
  // do not invalidate a genuinely unchanged read.
  const historicalReads = new Map<string, { callId: string; messageIndex: number }>()
  {
    const readCalls = new Map<string, ToolCall>()
    for (const message of messages) {
      if (message.role !== 'assistant') continue
      for (const call of message.toolCalls ?? []) {
        if (REPLAYABLE_READS.has(call.name)) readCalls.set(call.id, call)
      }
    }
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]!
      if (message.role !== 'tool' || message.isError || !message.toolCallId) continue
      const call = readCalls.get(message.toolCallId)
      if (!call) continue
      const content = message.content ?? ''
      if (!content || content.startsWith(COMPACTED_MARKER) || content.startsWith('[重复读取已省略]')) {
        continue
      }
      historicalReads.set(callKey(call), { callId: call.id, messageIndex: index })
    }
  }
  let usage: AgentUsage = { ...ZERO_USAGE }
  let lastContent = ''
  let answer = ''
  let answerReasoning = ''
  let answerMessage: AgentMessage | null = null
  const recordVerification = (
    call: ToolCall,
    tool: AgentToolDefinition,
    result: ToolResult,
    atStep: number,
  ): void => {
    if (result.interrupted) return
    const command = typeof call.arguments['command'] === 'string' ? call.arguments['command'] : ''
    const extra = Array.isArray(call.arguments['args'])
      ? call.arguments['args'].map(String).join(' ')
      : ''
    const verified = tool.risk === 'exec' && (
      isVerificationCommand(`${command} ${extra}`)
      || result.metadata?.['verification'] === true
      || looksLikeTestOutput(result.output)
    )
    if (!verified) return
    verification.attempted += 1
    if (result.ok) verification.passed += 1
    else verification.failed += 1
    verification.lastOutcome = result.ok ? 'passed' : 'failed'
    verification.lastTool = call.name.slice(0, 40)
    verification.lastStep = atStep
    if (changedPaths.size > 0) verification.checkedAfterLastEdit = result.ok
    options.onVerification?.({ ...verification, filesChanged: changedPaths.size > 0 })
  }
  let continuations = 0
  let step = 0
  let planSeen = options.hasPlan === true
  let planGateUsed = false
  let mutationsSeen = 0
  // 计划提醒只在第二次及以后才出现：最常见的单步任务（改一个文件、跑一次构建）
  // 本来就不需要计划；真正的多步任务到第二个改动时会被提醒。附在工具结果后的
  // 那句文字，由 appendResult 消费后清空。
  let pendingPlanReminder = ''
  // 分批门的两个状态：batchPlanSeen 见到成功建立的批次计划就永久放行；
  // batchGateUsed 保证这道门每轮最多拦一次，模型不建计划时也不会被卡死。
  let batchPlanSeen = options.hasBatchPlan === true
  let batchGateUsed = false
  // 小任务软门：规模不足时新建分批计划被拒一次，重试即放行（每轮一次）。
  let smallBatchGateUsed = false
  let lastPlanStep = 1
  let lastPlanReminderStep = 0
  // 上一次发出 [收尾] 时的上限（0 = 还没提醒过）。上限延展后这个数字比当前
  // 上限小，提醒点就跟着走到新上限前 2 步，而不是守着初始的数字。
  let wrapUpSentFor = 0
  let closeOutSent = false
  let softWrapSent = false
  let dirty = false
  let checkRan = false
  const verification: NonNullable<LoopResult['verification']> = {
    attempted: 0,
    passed: 0,
    failed: 0,
    filesChanged: false,
    checkedAfterLastEdit: false,
  }
  // A multi-task instruction relies on the plan having one item per task: the
  // close-out checks below count plan items. Track the plan the model actually
  // submitted instead of trusting the first "list every task" instruction to
  // have been followed.
  // Count starts from the instruction's requested tasks, but a single-task-looking
  // instruction can still turn into a multi-item plan: the model writes several
  // items itself, then stops after some of them with the rest still open. The
  // plan it submitted is the only evidence of that, so the count is raised from
  // the accepted plan below and every gate keyed on it follows. Without this a
  // long unnumbered instruction stayed at taskCount=1 forever and no close-out
  // was ever asked (real run: 7-item plan, 4 items left open, status=completed).
  let batchTaskCount =
    options.planningToolsOff === true
      ? 0
      : stepBudget && stepBudget.taskCount >= 2
        ? stepBudget.taskCount
        : 0
  // A split batch produces one final answer per task, so a single run is allowed
  // the same number of close-out attempts instead of one. Capped at three: a
  // model that refuses to update its plan gets a few chances, not a loop.
  let itemCloseOutLimit = Math.min(batchTaskCount, 3)
  let plannedItems: { text: string; status: string }[] = options.planState?.items ?? []
  // 上一次被接受的计划目标，只用于计划守卫比较（模型看到的是自己写的版本）。
  // 跨轮基线来自落库的计划：只在轮内比较的话，模型每开一轮就能把 done 条目
  // 静默删一次，而真实的漂移正是跨五个 run 一点点改出来的。
  let plannedGoal = options.planState?.goal ?? ''
  // 计划守卫的拒绝次数：理由里给了全文，通常一次就能改对；模型顽固不改时
  // 不能让它把整轮步数烧在同一个改写上（真实会话被拒三次后放弃面板）。
  let planGuardRejects = 0
  // 计划缺口闭环：上一版还没开始的条目被砍掉时，这条信息原先只发给用户，模型自己
  // 看不到「这一版少了什么」，于是否掉剩余工作完全是静默的。收集到 step 末再推给
  // 模型（此时工具结果已经入列，消息顺序合法），并按条目原文去重，同一项只问一次。
  const announcedRemovals = new Set<string>()
  let pendingRemovalGaps: string[] = []
  let removalGapCount = 0
  // 条目上限截断发生在 parsePlanItems 内部（守卫与工具层共用同一口径），所以
  // 「提交了 15 条、只保留 12 条」在守卫看来是一次完全正常的提交：`repair.dropped`
  // 恒为 0，工具层拿到的也已是切好的列表。模型自己无从得知尾部条目没进面板，
  // 于是那几条在后续步骤里再也不会被提起。这里在本层比对原始提交与解析结果，
  // 只在真正超过上限时提醒一次。
  let pendingPlanTrim: { submitted: number; kept: number } | null = null
  let planCoverageAsked = false
  // Nudging for rotation is not a one-shot: with five tasks the third can still
  // eat the pool after the second was rotated to. The allowance matches the
  // close-out asks, and a repeat is only allowed once the open-item count has
  // actually dropped — otherwise the notice would fire on every step.
  let itemRotationLimit = Math.min(batchTaskCount, 3)
  let itemRotationAsks = 0
  let itemRotationOpenAtAsk = Number.POSITIVE_INFINITY
  let itemCloseOutAsks = 0
  let lastSummaryStep = 0
  let lastSummaryLength = 0
  let lastSummaryText: string | undefined
  let summarizeFailures = 0
  const changedPaths = new Set<string>()
  /** 本次运行里 code_intel 的真实执行次数（不含参数被截断而未执行）。 */
  let codeIntelCalls = 0
  let modelMs = 0
  let toolMs = 0
  let approvalMs = 0
  let summarizeMs = 0
  // Latency and volume counters taken from the model client itself. Kept apart
  // from `modelMs` because that one number hides the split between "the
  // provider thought for a while" and "the provider queued before it streamed".
  let reasoningMs = 0
  let reasoningChars = 0
  let firstTokenMsSum = 0
  let firstTokenMsMax = 0
  let modelCalls = 0
  let callAttempts = 0
  let callsWithoutMetrics = 0
  // Compaction and budget events: each costs context or steps, so they explain
  // why a run took its shape when the numbers are read months later.
  let summarizeCalls = 0
  let contextCompactions = 0
  let contextDroppedMessages = 0
  /** Per-call usage samples, so a run's cost can be attributed to its steps. */
  const usageSamples: RunUsageSample[] = []

  // Failure tracking powers the in-run reflection prompt and the repeated-call
  // guard. Both are feedback signals for the model, never a reason to weaken
  // policy, approval or sandbox checks.
  const reflectionAfterFailures = Math.max(0, Math.round(options.reflectionAfterFailures ?? 2))
  const maxReflections = Math.max(0, Math.round(options.maxReflections ?? 2))
  const maxRepeatedFailures = Math.max(0, Math.round(options.maxRepeatedFailures ?? 2))
  const failureCounts = new Map<string, number>()
  /**
   * 每个工具的参数被模型输出上限截断过几次。第一次只需告知归因，第二次起
   * 就必须要求换写法：否则模型会一遍遍写同样超长的参数，直到步数耗尽。
   */
  const truncatedArguments = new Map<string, number>()
  const failureLog: string[] = []
  let failureTotal = 0
  let stepFailures = 0
  // 连续失败的内联断言探针（`node -e "assert …"`）计数：成功一次就清零。
  // 内联断言探针失败时提醒：模型通常是在猜期望值，再发一条改过期望的 assert
  // 只是再猜一次（loop-reflection.test.ts 的两处断言依赖这里只提醒一次）。
  let assertProbeFailures = 0
  let assertProbeNotes = 0
  // 打印式探针以非 0 退出（领域异常没包进 try/catch、导入名写错）：
  // 实测（cov8+cov9 的 6 次探针报错，其中 epic/reserve-ledger 一轮连抛 3 次）
  // 这种失败从来不进 assertProbeFailures，模型一次提醒也拿不到。
  let throwProbeFailures = 0
  let throwProbeNotes = 0
  let emptyResponses = 0
  /** 续写用尽后换招重试的次数，见 MAX_TRUNCATION_RESCUES。 */
  let truncationRescues = 0
  let reflections = 0
  // Counted where the placeholder is substituted, so the number matches what the
  // transcript shows rather than what the dedupe bookkeeping believes.
  let dedupedReads = 0
  let reflectedAtFailure = 0

  const finish = (
    status: LoopStatus,
    error?: { code: string; message: string },
  ): LoopResult => ({
    status,
    content: lastContent,
    steps: step,
    usage,
    usageSteps: usageSamples,
    produced,
    filesChanged: changedPaths.size,
    checked: checkRan,
    ...(verification.attempted > 0
      ? { verification: { ...verification, filesChanged: dirty } }
      : {}),
    timings: {
      modelMs,
      toolMs,
      approvalMs,
      summarizeMs,
      reasoningMs,
      firstTokenMsSum,
      firstTokenMsMax,
    },
    calls: { calls: modelCalls, attempts: callAttempts, reasoningChars, callsWithoutMetrics },
    codeIntelCalls,
    driftPeak: progress.driftPeak,
    diagnostics: {
      summarizeCalls,
      contextCompactions,
      contextDroppedMessages,
      // The step-budget extension is mutated in the progress state, so the
      // counter is read from there instead of duplicated here.
      stepExtensions: progress.extensions,
      reflections,
      dedupedReads,
    },
    ...(budgetEscalated ? { budgetEscalated } : {}),
    summarizeFailures,
    ...(lastSummaryText ? { summary: lastSummaryText } : {}),
    ...(error ? { error } : {}),
  })

  /**
   * Screenshot images cannot live in a tool-role message, so they are attached
   * as a user observation right after the tool result. Only the two most recent
   * observations stay in the model context; older ones remain on disk and in
   * the tool output. They are not persisted to the transcript.
   */
  const attachScreenshots = (result: ToolResult): void => {
    if (options.screenshotFeedback === false) return
    const raw = result.metadata?.['images']
    if (!Array.isArray(raw)) return
    const images = raw
      .filter((item): item is string => typeof item === 'string' && item.startsWith('data:image/'))
      .slice(0, 3)
    if (images.length === 0) return
    const shot = result.metadata?.['screenshot']
    const detail =
      shot && typeof shot === 'object'
        ? (shot as Record<string, unknown>)
        : ({} as Record<string, unknown>)
    const target = typeof detail['target'] === 'string' ? detail['target'] : 'window'
    const width = typeof detail['width'] === 'number' ? detail['width'] : null
    const height = typeof detail['height'] === 'number' ? detail['height'] : null
    const size = width && height ? ` ${width}x${height}` : ''
    const path = typeof detail['path'] === 'string' ? ` Saved at ${detail['path']}.` : ''
    const note: AgentMessage = {
      role: 'user',
      content: `[screenshot observation] ${target}${size}. This is the current rendered state of the target you captured; use it to check layout, colors, text and visible errors.${path}`,
      images,
      internal: true,
    }
    messages.push(note)
    const prior = messages.filter(
      (message) =>
        message.role === 'user' &&
        message.images !== undefined &&
        message.images.length > 0 &&
        message.content.startsWith('[screenshot observation]'),
    )
    while (prior.length > 2) {
      const oldest = prior.shift()
      const index = oldest ? messages.lastIndexOf(oldest) : -1
      if (index !== -1) messages.splice(index, 1)
    }
  }

  // A command that is "not found" (127 / Windows 9009, or spawn ENOENT) means
  // the toolchain the model assumed is not on this machine. The project usually
  // ships its own entry point; naming it costs one line and saves the probing
  // loop (find /, ls /usr/bin, retries with node/python/py). Detection is lazy
  // and cached per run: nothing touches the disk until a command really fails
  // this way, and the failure text itself is never modified.
  let entryPoints: Promise<string[]> | null = null
  let notFoundFailures = 0
  const entryPointHint = async (result: ToolResult): Promise<string | undefined> => {
    const root = options.workspaceRoot
    if (!root || result.ok) return undefined
    const exitCode = result.metadata?.['exitCode']
    const missing =
      exitCode === 127 ||
      exitCode === 9009 ||
      // spawn() reports a missing executable as an error event, not an exit code.
      (exitCode === null && /ENOENT/.test(result.error ?? ''))
    if (!missing) return undefined
    entryPoints ??= detectEntryPoints(root).catch(() => [])
    const found = await entryPoints
    if (found.length === 0) return undefined
    notFoundFailures += 1
    const lines = [`本项目可用入口：${found.join('、')}`]
    if (notFoundFailures >= 2) {
      lines.push('工具链不在 PATH，改用入口脚本：不要再试 node/python/py 等解释器，也不要扫描磁盘找二进制。')
    }
    return lines.join('\n')
  }

  /**
   * Announce one tool outcome that is already final. The parallel path calls this
   * from its worker, so a caller that finishes early turns green at once instead
   * of waiting for the slowest sibling in the same batch; the sequential path
   * reaches it through `appendResult`.
   */
  const publishResult = async (call: ToolCall, result: ToolResult): Promise<void> => {
    await emit({ type: 'tool.result', call, result })
  }

  const appendResult = async (
    call: ToolCall,
    result: ToolResult,
    publish = true,
  ): Promise<void> => {
    if (pendingPlanReminder) {
      const reminder = pendingPlanReminder
      pendingPlanReminder = ''
      result.output = result.output ? `${result.output}\n\n${reminder}` : reminder
      result.metadata = { ...(result.metadata ?? {}), planReminder: true }
    }
    if (result.ok && isInlineAssertCommand(commandText(call.arguments))) {
      assertProbeFailures = 0
    }
    if (result.ok && isInlineProbeCommand(commandText(call.arguments))) {
      throwProbeFailures = 0
    }
    const message = toolMessage(call, result, maxToolOutputChars, await entryPointHint(result))
    messages.push(message)
    produced.push(message)
    if (publish) await publishResult(call, result)
    attachScreenshots(result)
  }

  const recordFailure = (call: ToolCall, result: ToolResult): void => {
    // 用户暂停/停止打断的调用不算失败：它会被计入重复失败次数与收尾提示，
    // 让续跑把「刚才被暂停」误读成「这条命令一直失败」。
    if (result.ok || result.interrupted) return
    const key = callKey(call)
    if (isInlineAssertCommand(commandText(call.arguments))) assertProbeFailures += 1
    else if (isInlineProbeCommand(commandText(call.arguments))) throwProbeFailures += 1
    failureCounts.set(key, (failureCounts.get(key) ?? 0) + 1)
    failureTotal += 1
    stepFailures += 1
    const detail = (result.error || result.output || 'tool failed').replace(/\s+/g, ' ').trim()
    failureLog.push(
      `${call.name}(${truncateMiddle(JSON.stringify(call.arguments ?? {}), 160)}) → ${truncateMiddle(detail || 'no detail', 240)}`,
    )
    if (failureLog.length > 12) failureLog.shift()
  }

  const appendFailure = async (call: ToolCall, result: ToolResult): Promise<void> => {
    recordFailure(call, result)
    await appendResult(call, result)
  }

  const repeatedFailureError = (call: ToolCall, tool: AgentToolDefinition): ToolResult => ({
    ok: false,
    output: '',
    error: `[运行反思] ${call.name} 以相同参数已连续失败 ${failureCounts.get(callKey(call)) ?? 0} 次，本次不再重复执行。请先分析报错原因，改变参数、路径或方案后再试。`,
    risk: tool.risk,
    metadata: { repeatedFailureBlocked: true },
  })

  // The prior read result is only a safe substitute while it is still sent to
  // the model verbatim. Old tool results get compacted to head/tail once newer
  // results push them out of the working set (or when the prompt is over
  // budget), and then the model must see the real content again.
  /**
   * Compaction and trimming rewrite the transcript, so a remembered index can
   * point at a different message afterwards. Re-resolve every remembered prior
   * read by tool call id (and forget the ones whose result is gone): a stale
   * index would compare a fresh read against unrelated content and report it
   * as unchanged.
   */
  const reindexHistoricalReads = (): void => {
    if (historicalReads.size === 0) return
    for (const [key, seeded] of [...historicalReads]) {
      const index = messages.findIndex(
        (message) => message.role === 'tool' && message.toolCallId === seeded.callId,
      )
      if (index < 0) historicalReads.delete(key)
      else historicalReads.set(key, { callId: seeded.callId, messageIndex: index })
    }
  }

  const seededReadStillVisible = (messageIndex: number): boolean => {
    const seeded = messages[messageIndex]
    if (!seeded || seeded.role !== 'tool') return false
    // A compacted result keeps only head/tail; "use the result above" would then
    // point at content the model can no longer read.
    if (seeded.content.startsWith(COMPACTED_MARKER)) return false
    let newerToolResults = 0
    for (let index = messageIndex + 1; index < messages.length; index += 1) {
      if (messages[index]?.role === 'tool') newerToolResults += 1
    }
    if (newerToolResults >= keepRecentToolResults) return false
    if (messageBudget > 0 && messagesTokens(messages) > messageBudget) return false
    return true
  }

  /**
   * Same-run dedupe asks the model to reuse the result of an earlier call in
   * this run, so that result has to still be in the prompt verbatim. The
   * cross-run path checks this; without the same check here a read that was
   * compacted or pushed out of the working set was replaced by a pointer to
   * content the model could not see any more.
   */
  const readResultStillVisible = (callId: string): boolean => {
    const index = messages.findIndex(
      (message) => message.role === 'tool' && message.toolCallId === callId,
    )
    return index >= 0 && seededReadStillVisible(index)
  }

  const reusedReadResult = (
    call: ToolCall,
    priorCallId: string,
    tool: AgentToolDefinition,
  ): ToolResult => ({
    ok: true,
    output: `[重复读取已省略] 上次运行已用相同参数成功执行过 ${call.name}（调用 ${priorCallId}），结果没有变化。请直接使用上下文中的已有结果；如需不同内容，请缩小路径/范围或换参数。`,
    risk: tool.risk,
    metadata: { cached: true, reused: true },
  })

  /**
   * Pick up tools that appeared during the run. Called once per step so a tool
   * the model just gained (for example an MCP tool from a server created in
   * this same run) is offered from the next step on.
   *
   * The tool list is the first block of the provider payload, so touching it
   * invalidates the prompt cache from there on. Compare the tool name sets, not
   * the length: one MCP server leaving while another arrives keeps the count
   * identical, and an equal count with different names used to go unnoticed.
   */
  const refreshTools = async (): Promise<void> => {
    if (!options.pullTools) return
    const next = await Promise.resolve()
      .then(() => options.pullTools!())
      .catch(() => null)
    if (!next) return
    const offered = new Set(tools.keys())
    const nextNames = new Set(next.map((tool) => tool.name))
    let added = 0
    for (const name of nextNames) if (!offered.has(name)) added += 1
    let removed = 0
    for (const name of offered) if (!nextNames.has(name)) removed += 1
    // Same set: keep the very same array so the sent prefix stays identical and
    // the cache keeps hitting. A description-only change cannot happen here —
    // pullTools re-derives the builtins from the same objects every step.
    if (added === 0 && removed === 0) return
    tools.clear()
    for (const tool of next) tools.set(tool.name, tool)
    // Pure append keeps every already-offered definition at the same index, so
    // only the new tools at the tail miss the cache. A removal or a swap moves
    // or drops entries mid-list: nothing in the loop can repair that prefix, so
    // take the new array as-is and accept the one-time miss.
    toolDefs =
      removed === 0 ? [...toolDefs, ...next.filter((tool) => !offered.has(tool.name))] : next
    toolsTokens = toolDefs.length > 0 ? estimateTokens(JSON.stringify(toolDefs)) : 0
    messageBudget = maxContextTokens > 0 ? Math.max(500, maxContextTokens - toolsTokens) : 0
  }

  const noteResult = (call: ToolCall, result: ToolResult): void => {
    // Every tool outcome is evidence for the progress detector: a repeated read
    // of an unchanged file yields the same signature, while a retry that fails
    // differently does not. Collected per step and folded in once, so one step
    // with eight parallel reads counts as one step, not eight stalls.
    if (!result.interrupted) {
      let args = ''
      try {
        args = JSON.stringify(call.arguments ?? {})
      } catch {
        args = ''
      }
      stepObservations.push({
        name: call.name,
        args,
        output: result.ok ? result.output : (result.error ?? ''),
        effect: stepEffect(call.name),
      })
    }
    if (!result.ok) return
    if (call.name === planTool) {
      planSeen = true
      lastPlanStep = step
      const rawGoal = call.arguments['goal']
      if (typeof rawGoal === 'string' && rawGoal.trim()) plannedGoal = rawGoal.trim()
      const parsed = parsePlanItems(call.arguments['items'])
      if (parsed.length > 0) {
        plannedItems = parsed
        // The model listed more items than the instruction looked like it asked
        // for: the plan itself is now the task count. Raise it (never lower) so
        // the per-item close-out and rotation gates below actually run.
        if (parsed.length > batchTaskCount) {
          batchTaskCount = parsed.length
          itemCloseOutLimit = Math.min(batchTaskCount, 3)
          itemRotationLimit = Math.min(batchTaskCount, 3)
        }
      }
    }
    if (call.name === batchTool) batchPlanSeen = true
    if (result.risk === 'write' || result.risk === 'exec') {
      const path = call.arguments['path']
      if (typeof path === 'string' && path.trim()) changedPaths.add(path.trim())
    }
    if (result.risk === 'write') {
      // Documentation-only writes (a skill, an MCP config entry) add no code to
      // verify, so they do not count as a change that still needs a check.
      if (tools.get(call.name)?.noVerification === true) return
      dirty = true
      checkRan = false
      verification.checkedAfterLastEdit = false
    } else if (result.risk === 'exec' && dirty && !checkRan) {
      if (result.metadata?.['verification'] === true) {
        checkRan = true
        return
      }
      const command = typeof call.arguments['command'] === 'string' ? call.arguments['command'] : ''
      const extra = Array.isArray(call.arguments['args'])
        ? call.arguments['args'].map(String).join(' ')
        : ''
      // A runner summary in the output is proof the suite really executed, even
      // when the command is a wrapper (`docker exec …`, a Makefile target, a
      // project script) that no pattern can recognise from its name alone.
      checkRan =
        isVerificationCommand(`${command} ${extra}`) || looksLikeTestOutput(result.output)
    }
  }

  const resolvePolicy = async (
    tool: AgentToolDefinition,
    call: ToolCall,
  ): Promise<ToolPolicyDecision | ToolPolicyResult> => {
    const cached = decisionCache.get(call.id)
    if (cached) return cached
    const raw = options.policy
      ? await options.policy(tool, call)
      : tool.alwaysAsk
        ? 'ask'
        : toolRisk(tool, call.arguments ?? {}) === 'read' ||
            toolRisk(tool, call.arguments ?? {}) === 'control'
          ? 'auto'
          : 'ask'
    decisionCache.set(call.id, raw)
    return raw
  }

  const cancelRemaining = async (calls: ToolCall[]): Promise<void> => {
    for (const call of calls) {
      const result: ToolResult = {
        ok: false,
        output: '',
        error: 'Run cancelled',
        risk: tools.get(call.name)?.risk,
        interrupted: true,
      }
      await appendResult(call, result)
    }
  }

  /** Execute one tool call through policy, approval, dedupe and execution. */
  const runOne = async (call: ToolCall): Promise<void> => {
    const tool = tools.get(call.name)
    if (!tool) {
      const result: ToolResult = {
        ok: false,
        output: '',
        error: `Unknown tool: ${call.name}`,
      }
      await emit({ type: 'tool.call', call, risk: 'read' })
      await appendFailure(call, result)
      return
    }

    // 一次调用的实际风险：同一工具里 list/check 这类只读 action 不该每次都弹审批。
    const risk = toolRisk(tool, call.arguments ?? {})
    await emit({ type: 'tool.call', call, risk })

    // 参数 JSON 没解析出来 = 这次输出在模型输出上限处被截断（或本身不是合法
    // JSON）。交给工具执行只会得到「items 至少一条」这类假错误，模型据此以为
    // 自己字段名写错，于是写一份同样超长的参数重试：2026-12-09 江南金租
    // 「系统优化02」连续 6 次这样重试，40 步全部烧在 plan_batches 上，一个字
    // 都没落地。这里不执行，把真正的归因与拆小办法回给模型，并把这一步计进
    // 停滞，让它更早被要求收尾而不是默默撞到步数上限。
    const truncated = unparsedArguments(call.arguments)
    if (truncated !== null) {
      const seen = (truncatedArguments.get(call.name) ?? 0) + 1
      truncatedArguments.set(call.name, seen)
      if (stepBudget) noteStallStep(progress)
      const result: ToolResult = {
        ok: false,
        output: '',
        error: truncatedArgumentsError(call.name, truncated, seen),
        risk,
      }
      await appendFailure(call, result)
      if (seen === 1) {
        await emit({
          type: 'notice',
          level: 'warn',
          message: looksTruncatedJson(truncated)
            ? `「${call.name}」的参数被模型输出上限截断，本次没有执行；已要求它把参数拆小后重试。`
            : `「${call.name}」的参数不是合法 JSON（多了一个括号或字符），本次没有执行；已要求它改正后重发。`,
        })
      }
      return
    }

    // 分批门：只由用户原话的「整摊活」武装（见 batchGateArmed），不依赖模型自己
    // 写的计划条目数——那正是它能改小的东西。同样是软门：每轮最多拦一次，模型据此
    // 建批次计划，或说明为什么不需要。
    const largeScale =
      options.largeFromPrompt === true ||
      (subtaskCount ?? 0) >= BATCH_HINT_TASKS ||
      changedPaths.size >= BATCH_GATE_PATHS
    if (
      batchGateArmed &&
      !batchPlanSeen &&
      !batchGateUsed &&
      (risk === 'write' || risk === 'exec') &&
      !isReadOnlyShellCall(call)
    ) {
      batchGateUsed = true
      const result: ToolResult = {
        ok: false,
        output: '',
        error:
          '分批门：这轮的工作量（用户原话要求整摊落地）超出单轮能交付的范围。' +
          `请先调用 ${batchTool} 建立有序批次计划（每条批次是能独立执行的完整指令），` +
          '再回来做第一批。如果这项工作确实一轮能做完，请直接说明理由后重试本操作。',
        risk,
      }
      await appendResult(call, result)
      await emit({
        type: 'notice',
        level: 'info',
        message: `已提醒模型先用 ${batchTool} 拆分工作量。`,
      })
      return
    }

    // 小任务软门：`plan_batches` 默认下发后，模型能对小任务也新建分批计划。
    // 规模判据仍用上面的 largeScale（含任务数与已改文件数）：数量多时模型主动
    // 建批次计划不被拦；没有任何规模信号却要新建计划时拒一次，让它直接用
    // update_plan 或说明理由后重试（每轮最多拦一次，append 补批次与已有计划的
    // 会话不受限）。
    if (
      call.name === batchTool &&
      batchToolOffered &&
      !largeScale &&
      !batchPlanSeen &&
      !smallBatchGateUsed &&
      call.arguments['append'] !== true
    ) {
      smallBatchGateUsed = true
      const result: ToolResult = {
        ok: false,
        output: '',
        error:
          '分批门：这轮的工作量还没到需要分批的程度（用户原话没有要求整摊落地、任务数与已改文件数都不足）。' +
          `小任务直接用 ${planTool} 列步骤并动手，不要新建分批计划。` +
          '如果确实要跨多轮拆分交付，请说明理由后原样重试本调用；往已有计划补批次用 append=true。',
        risk,
      }
      await appendResult(call, result)
      await emit({
        type: 'notice',
        level: 'info',
        message: '已提醒模型小任务直接用 update_plan，不要新建分批计划。',
      })
      return
    }

    // 计划守卫：update_plan 的内容由模型自己填，代码这一侧原先没有任何校验，
    // 于是目标能被一轮轮改小、已完成的条目能被删掉。拒绝时把具体理由回给模型，
    // 它下一次提交能看到要求；不静默改写它提交的计划。
    if (call.name === planTool) {
      const previous: PlanGuardState | null =
        plannedGoal || plannedItems.length > 0 ? { goal: plannedGoal, items: plannedItems } : null
      const rawItems = Array.isArray(call.arguments['items']) ? call.arguments['items'] : []
      const nextItems = parsePlanItems(call.arguments['items'])
      // 只有「因为条数上限」被切掉的才算：空文本条目本来就会被丢弃，那属于
      // 模型自己交了无效条目，不该冒充成上限截断。
      if (rawItems.length > PLAN_ITEM_LIMIT) {
        const previousTrim = pendingPlanTrim
        pendingPlanTrim = {
          submitted: Math.max(rawItems.length, previousTrim?.submitted ?? 0),
          kept: Math.min(nextItems.length, PLAN_ITEM_LIMIT),
        }
      }
      const verdict = checkPlanUpdate(
        previous,
        {
          goal:
            typeof call.arguments['goal'] === 'string' ? String(call.arguments['goal']).trim() : '',
          items: nextItems,
        },
        options.planGuardContext,
      )
      if (!verdict.ok) {
        planGuardRejects += 1
        if (planGuardRejects > MAX_PLAN_GUARD_REJECTS) {
          // 兜底：同一轮里已经拒过足够多次，再拦下去只会把整轮步数耗在改写计划上。
          // 放行但留痕，别让这次改写静默过去。
          await emit({
            type: 'notice',
            level: 'warn',
            message: `计划守卫已连续拒绝 ${MAX_PLAN_GUARD_REJECTS} 次，本次改写放行以免整轮卡死；请核对计划面板是否丢了已完成条目。`,
          })
        } else {
          const result: ToolResult = { ok: false, output: '', error: verdict.reason, risk }
          await appendResult(call, result)
          await emit({
            type: 'notice',
            level: 'warn',
            message: '已拒绝一次计划改写：目标被缩小或已完成条目被删除。理由里给了需要保留的条目原文。',
          })
          return
        }
      } else {
        if (verdict.repair) {
          // 修补由代码完成，不要求模型复述旧条目：把补齐/改回 done 的结果直接写回这次
          // 提交，工具落库时看到的就是修补后的列表（否则守卫放行了、面板上仍然丢了条目）。
          const repair = verdict.repair
          call.arguments['items'] = repair.items.map((item) => ({ text: item.text, status: item.status }))
          const done: string[] = []
          if (repair.restored.length > 0) done.push(`补回 ${repair.restored.length} 条已完成条目`)
          if (repair.revertedToDone > 0) done.push(`把 ${repair.revertedToDone} 条改回 done`)
          if (repair.mergedRestored > 0)
            done.push(`${repair.mergedRestored} 条补回项按原文并成一条以守住条数上限`)
          if (repair.dropped > 0)
            done.push(`为守住 ${repair.items.length} 条上限挤掉 ${repair.dropped} 条末尾未开始项`)
          if (repair.removedPending.length > 0)
            done.push(
              `未开始条目中 ${repair.removedPending.length} 条没再出现（换批次属正常）：${repair.removedPending
                .map((text) => `「${text}」`)
                .join('、')}`,
            )
          const gap = removalGapNotice(repair.removedPending, announcedRemovals)
          if (gap) {
            for (const key of gap.keys) announcedRemovals.add(key)
            removalGapCount += gap.added.length
            pendingRemovalGaps = [...pendingRemovalGaps, gap.text]
          }
          await emit({
            type: 'notice',
            level: 'info',
            message: `计划改写已放行：${done.join('；')}。`,
          })
        }
        if (verdict.note) {
          await emit({ type: 'notice', level: 'info', message: verdict.note })
        }
      }
    }

    // 计划提示（原计划门）：第一次改动放行并发 notice；第二次改动仍无计划时
    // 不再用 ok:false 拒绝——拒一次等于多一个完整往返（长任务对比里计划门 0 次
    // 硬拦、12 步只做 update_plan），改成在该调用的工具结果后附一句提醒，每轮
    // 只附一次，模型下一次响应就能看到。
    const mutating = (risk === 'write' || risk === 'exec') && !isReadOnlyShellCall(call)
    if (mutating) mutationsSeen += 1
    if (options.requirePlan && !planSeen && !planGateUsed && mutating && mutationsSeen >= 2) {
      planGateUsed = true
      pendingPlanReminder =
        '计划门提醒：本轮已执行两次改动但仍没有任务计划。若这项任务不止一步，' +
        '请先调用 update_plan 列出 3-6 个步骤（包含验证步骤）再继续。'
      await emit({
        type: 'notice',
        level: 'info',
        message: '已提醒模型先建立任务计划（不阻塞本次操作）。',
      })
    }
    if (options.requirePlan && mutating && mutationsSeen === 1 && !planSeen) {
      // 放行但让人看得见：否则没有计划的运行在界面上与有计划的长得一样。
      await emit({
        type: 'notice',
        level: 'info',
        message: '本轮尚未建立任务计划，先执行第一次改动；再有改动时会提醒规划。',
      })
    }

    const rawDecision = await resolvePolicy(tool, call)
    const decision = decisionOf(rawDecision)
    const meta = policyMeta(rawDecision)

    if (decision === 'deny') {
      const result: ToolResult = {
        ok: false,
        output: '',
        error: meta.reason
          ? `Tool call denied by policy: ${meta.reason}`
          : 'Tool call denied by policy',
        risk,
      }
      await appendFailure(call, result)
      if (!denyNoticeSent && meta.reason) {
        denyNoticeSent = true
        await emit({
          type: 'notice',
          level: 'warn',
          message: `已按策略拒绝一次「${call.name}」：${meta.reason}`,
        })
      }
      return
    }

    if (decision === 'ask') {
      if (!options.requestApproval) {
        const result: ToolResult = {
          ok: false,
          output: '',
          error: 'Approval is required, but no approval handler is connected',
          risk,
        }
        await appendFailure(call, result)
        return
      }
      await emit({
        type: 'tool.approval_required',
        call,
        risk,
        ...meta,
      })
      const approvalStartedAt = Date.now()
      let approval: ApprovalDecision
      try {
        approval = await options.requestApproval({
          call,
          tool,
          arguments: call.arguments ?? {},
          ...meta,
        })
      } finally {
        approvalMs += Date.now() - approvalStartedAt
      }
      await emit({
        type: 'tool.approval_resolved',
        call,
        approved: approval.approved,
        reason: approval.reason,
        decidedBy: approval.decidedBy,
      })
      if (!approval.approved) {
        // 暂停/停止会把挂着的审批一起结束，这不是用户拒绝了这次调用。
        const paused = approval.decidedBy === 'interrupted'
        const result: ToolResult = {
          ok: false,
          output: '',
          error: paused
            ? 'Run cancelled'
            : approval.reason
              ? `User denied: ${approval.reason}`
              : 'User denied this tool call',
          risk,
          ...(paused ? { interrupted: true } : {}),
        }
        await appendFailure(call, result)
        return
      }
    }

    const key = callKey(call)
    const prior = priorReads.get(key)
    if (
      REPLAYABLE_READS.has(call.name) &&
      prior &&
      prior.mutationSeq === mutationSeq &&
      readResultStillVisible(prior.callId)
    ) {
      const result: ToolResult = {
        ok: true,
        output: `[重复读取已省略] 本次运行已用相同参数成功执行过 ${call.name}（调用 ${prior.callId}）。请使用已有结果；如需不同内容，请缩小路径/范围或换参数。`,
        risk,
        metadata: { cached: true },
      }
      // The tool was deduplicated, so it never reaches `noteResult`: count the
      // repeat as a stall step explicitly, or the progress detector sees a run
      // that reads the same path forever as one with no information at all.
      if (stepBudget) noteStallStep(progress)
      dedupedReads += 1
      await appendResult(call, result)
      return
    }

    if (
      lastExec &&
      lastExec.key === key &&
      (call.name === RUN_SHELL || call.name === RUN_COMMAND)
    ) {
      const result: ToolResult = {
        ok: lastExec.ok,
        output: `${lastExec.output}\n\n[重复命令已省略] 这条命令在调用 ${lastExec.callId} 刚跑过，期间没有任何改动，再跑一遍输出不会变。先改源码或改断言，再换一条命令；不要原样重发。`,
        ...(lastExec.error ? { error: lastExec.error } : {}),
        risk,
        metadata: { ...(lastExec.metadata ?? {}), cached: true },
      }
      if (stepBudget) noteStallStep(progress)
      dedupedReads += 1
      if (result.ok) await appendResult(call, result)
      else await appendFailure(call, result)
      return
    }

    // A model can loop on an identical failing read. Let it retry once (the
    // failure may be transient), then refuse to re-execute the same call and
    // force a different approach or a user question. Exec and write calls are
    // intentionally exempt: the same test command legitimately fails again
    // after an edit, and blocking it would remove real capability.
    if (
      maxRepeatedFailures > 0 &&
      risk === 'read' &&
      (failureCounts.get(key) ?? 0) >= maxRepeatedFailures
    ) {
      // Same argument, same failure, no execution: a stall step like the dedupe
      // branch above.
      if (stepBudget) noteStallStep(progress)
      await appendResult(call, repeatedFailureError(call, tool))
      return
    }

    if (options.preTool) {
      const hook = await options.preTool(call, tool).catch(() => null)
      if (hook?.blocked) {
        const result: ToolResult = {
          ok: false,
          output: '',
          error: hook.output || 'Blocked by a pre_tool hook',
          risk,
        }
        await appendFailure(call, result)
        return
      }
    }

    const startedAt = Date.now()
    let result: ToolResult
    try {
      result = await options.executeTool({ call, tool, signal: toolSignal })
    } catch (error) {
      const cancelled = isAbort(error, signal)
      result = {
        ok: false,
        output: '',
        error: cancelled
          ? 'Run cancelled'
          : error instanceof Error
            ? error.message
            : String(error),
        risk,
        ...(cancelled ? { interrupted: true } : {}),
      }
    }
    result.risk = risk
    result.durationMs ??= Date.now() - startedAt
    // 按名字计一次 code_intel：它是唯一按符号解析而不是按文本搜索的工具，
    // 命中率与重复调用量是判断「弱模型会不会用精确工具」的唯一数据源。
    if (call.name === CODE_INTEL) codeIntelCalls += 1
    // 暂停/停止后工具报的失败按中断处理（与并行路径一致）。
    if (signal?.aborted && !result.ok) result.interrupted = true
    toolMs += result.durationMs

    const seeded = historicalReads.get(key)
    if (seeded) {
      historicalReads.delete(key)
      const priorContent = messages[seeded.messageIndex]?.content ?? ''
      const rendered = truncateMiddle(result.output || '(no output)', maxToolOutputChars)
      if (
        result.ok &&
        !result.metadata?.['truncated'] &&
        priorContent &&
        rendered === priorContent &&
        seededReadStillVisible(seeded.messageIndex)
      ) {
        dedupedReads += 1
        await appendResult(call, reusedReadResult(call, seeded.callId, tool))
        return
      }
    }

    if (result.ok && risk === 'write' && options.postEdit) {
      const hookOutput = await options.postEdit(call, tool, result).catch(() => null)
      if (hookOutput) {
        result.output = `${result.output}\n\n${hookOutput}`
        result.metadata = { ...(result.metadata ?? {}), hookOutput: true }
      }
    }

    if (REPLAYABLE_READS.has(call.name) && result.ok && !result.metadata?.['truncated']) {
      priorReads.set(key, { callId: call.id, mutationSeq })
    }
    if (call.name === RUN_SHELL || call.name === RUN_COMMAND) {
      lastExec = {
        key,
        callId: call.id,
        ok: result.ok,
        output: result.output,
        ...(result.error ? { error: result.error } : {}),
        ...(result.metadata ? { metadata: result.metadata } : {}),
      }
    } else if (!REPLAYABLE_READS.has(call.name)) {
      lastExec = null
    }
    if (!REPLAYABLE_READS.has(call.name)) mutationSeq += 1
    noteResult(call, result)
    recordVerification(call, tool, result, step)
    if (result.ok) await appendResult(call, result)
    else await appendFailure(call, result)
    if (signal?.aborted) throw abortError()
  }

  /**
   * The longest auto-approved prefix of the remaining calls, capped at
   * `maxParallelReadTools`. Two or more are executed concurrently; policy verdicts
   * are cached so a fallback to the sequential path does not re-classify.
   *
   * Two kinds of batch, never mixed:
   * - reads: a read that follows a write in the same block must still observe the
   *   written file, so a mutating call ends the prefix;
   * - writes (write_file / apply_patch): only when every call targets a disjoint
   *   file and no gate is pending (plan seen, batch gate not armed). The plan and
   *   batch gates live in the sequential path, so a write batch must not bypass
   *   them; `mutationSeq` still advances once per write after the batch.
   */
  const takeParallelPrefix = async (
    calls: ToolCall[],
  ): Promise<Array<{ call: ToolCall; tool: AgentToolDefinition }>> => {
    if (maxParallelReadTools < 2) return []
    const first = calls[0]
    const firstTool = first ? tools.get(first.name) : undefined
    if (!first || !firstTool) return []
    const writing = firstTool.risk === 'write' && WRITE_TOOLS.has(first.name)
    if (writing) {
      // 未建计划时，第二次写本该被计划门拦下；未建批次计划且规模已到分批门时
      // 第一写本该被分批门拦下。两种情况都退回串行，让门有机会说话。
      if (options.requirePlan && !planSeen) return []
      if (batchGateArmed && !batchPlanSeen && !batchGateUsed) return []
    } else if (firstTool.risk !== 'read') return []
    const prefix: Array<{ call: ToolCall; tool: AgentToolDefinition }> = []
    const claimed = new Set<string>()
    let style = ''
    for (const call of calls) {
      const tool = tools.get(call.name)
      if (!tool) break
      if (writing) {
        if (tool.risk !== 'write' || !WRITE_TOOLS.has(call.name)) break
        const targets = writeTargetKeys(call)
        if (!targets) break
        const marker = targets[0]!.slice(0, targets[0]!.indexOf(':'))
        // 绝对路径与相对路径混在一批里无法判断是否指向同一文件，退回串行。
        if (style !== '' && marker !== style) break
        if (targets.some((key) => claimed.has(key))) break
        const raw = await resolvePolicy(tool, call)
        if (decisionOf(raw) !== 'auto') break
        style = marker
        for (const key of targets) claimed.add(key)
        prefix.push({ call, tool })
      } else {
        if (tool.risk !== 'read') break
        const raw = await resolvePolicy(tool, call)
        if (decisionOf(raw) !== 'auto') break
        prefix.push({ call, tool })
      }
      if (prefix.length >= maxParallelReadTools) break
    }
    return prefix.length >= 2 ? prefix : []
  }

  const runParallel = async (
    entries: Array<{ call: ToolCall; tool: AgentToolDefinition }>,
  ): Promise<void> => {
    const prepared: Array<{
      call: ToolCall
      tool: AgentToolDefinition
      result?: ToolResult
      deduped?: boolean
      /** Cross-run read seed this call may reuse, claimed before the batch runs. */
      seeded?: { callId: string; messageIndex: number }
      /** Its tool.result event is already out; the ordered append must not repeat it. */
      emitted?: boolean
      /** Wall time of the call itself. Kept apart from `result` because a reused
       *  read replaces the result with a pointer that carries no duration. */
      elapsedMs?: number
    }> = []
    for (const entry of entries) {
      await emit({ type: 'tool.call', call: entry.call, risk: entry.tool.risk })
      const key = callKey(entry.call)
      const prior = priorReads.get(key)
      if (
        REPLAYABLE_READS.has(entry.call.name) &&
        prior &&
        prior.mutationSeq === mutationSeq &&
        readResultStillVisible(prior.callId)
      ) {
        prepared.push({
          ...entry,
          deduped: true,
          result: {
            ok: true,
            output: `[重复读取已省略] 本次运行已用相同参数成功执行过 ${entry.call.name}（调用 ${prior.callId}）。请使用已有结果；如需不同内容，请缩小路径/范围或换参数。`,
            risk: entry.tool.risk,
            metadata: { cached: true },
          },
        })
        dedupedReads += 1
      } else if (
        maxRepeatedFailures > 0 &&
        (failureCounts.get(key) ?? 0) >= maxRepeatedFailures
      ) {
        prepared.push({ ...entry, result: repeatedFailureError(entry.call, entry.tool) })
      } else {
        prepared.push(entry)
      }
    }

    // Outcomes that need no execution (repeated read, repeated failure) are final
    // right now, so they stop showing as running before the batch even starts.
    for (const entry of prepared) {
      if (!entry.result) continue
      entry.emitted = true
      await publishResult(entry.call, entry.result)
    }

    // Claim the cross-run read seeds up front, in call order: two calls for the
    // same file must not race for one seed from inside a worker. Whether the seed
    // really applies is decided in the worker, once the read has come back.
    for (const entry of prepared) {
      const key = callKey(entry.call)
      const seeded = historicalReads.get(key)
      if (!seeded) continue
      historicalReads.delete(key)
      if (entry.deduped || entry.result) continue
      entry.seeded = seeded
    }

    const runnable = prepared.filter((entry) => !entry.result)
    await mapLimit(runnable, maxParallelReadTools, async (entry) => {
      // Publish as soon as this call is final, not at the end of the batch: with
      // four reads in flight the finished ones used to sit in "running" until
      // the slowest came back, which made every call look equally slow.
      const settle = async (): Promise<ToolResult> => {
        const seeded = entry.seeded
        const executed = entry.result!
        if (seeded && executed.ok && !executed.metadata?.['truncated']) {
          const priorContent = messages[seeded.messageIndex]?.content ?? ''
          const rendered = truncateMiddle(executed.output || '(no output)', maxToolOutputChars)
          if (
            priorContent &&
            rendered === priorContent &&
            seededReadStillVisible(seeded.messageIndex)
          ) {
            entry.result = reusedReadResult(entry.call, seeded.callId, entry.tool)
            entry.deduped = true
            dedupedReads += 1
          }
        }
        entry.emitted = true
        await publishResult(entry.call, entry.result!)
        return entry.result!
      }
      if (options.preTool) {
        const hook = await options.preTool(entry.call, entry.tool).catch(() => null)
        if (hook?.blocked) {
          entry.result = {
            ok: false,
            output: '',
            error: hook.output || 'Blocked by a pre_tool hook',
            risk: entry.tool.risk,
          }
          recordFailure(entry.call, entry.result)
          return settle()
        }
      }
      const startedAt = Date.now()
      try {
        const result = await options.executeTool({
          call: entry.call,
          tool: entry.tool,
          signal: toolSignal,
        })
        result.risk = entry.tool.risk
        result.durationMs ??= Date.now() - startedAt
        // 暂停/停止后工具报的失败按中断处理：用户要的是「停」，不是红色报错。
        if (signal?.aborted && !result.ok) result.interrupted = true
        // 写批同样要跑保存后钩子，与串行路径保持一致（否则并行写会跳过格式化）。
        if (result.ok && result.risk === 'write' && options.postEdit) {
          const hookOutput = await options.postEdit(entry.call, entry.tool, result).catch(() => null)
          if (hookOutput) {
            result.output = `${result.output}\n\n${hookOutput}`
            result.metadata = { ...(result.metadata ?? {}), hookOutput: true }
          }
        }
        // Cancellation is not a failed test and must not erase the last completed check.
        recordVerification(entry.call, entry.tool, result, step)
        entry.result = result
        entry.elapsedMs = result.durationMs
        recordFailure(entry.call, result)
      } catch (error) {
        const cancelled = isAbort(error, signal)
        entry.result = {
          ok: false,
          output: '',
          error: cancelled
            ? 'Run cancelled'
            : error instanceof Error
              ? error.message
              : String(error),
          risk: entry.tool.risk,
          durationMs: Date.now() - startedAt,
          ...(cancelled ? { interrupted: true } : {}),
        }
        entry.elapsedMs = entry.result.durationMs
        recordFailure(entry.call, entry.result)
      }
      return settle()
    })
    for (const entry of runnable) toolMs += entry.elapsedMs ?? entry.result?.durationMs ?? 0

    for (const entry of prepared) {
      const result =
        entry.result ??
        ({ ok: false, output: '', error: 'Tool did not return a result', risk: entry.tool.risk } satisfies ToolResult)
      entry.result = result
      if (
        !entry.deduped &&
        REPLAYABLE_READS.has(entry.call.name) &&
        result.ok &&
        !result.metadata?.['truncated']
      ) {
        priorReads.set(callKey(entry.call), {
          callId: entry.call.id,
          mutationSeq,
        })
      }
      noteResult(entry.call, result)
      // 串行路径每写一次都推进 mutationSeq；并行写批同样要推进，否则批后的读会
      // 被当成「其间没有变更」而命中重复读取的捷径。
      if (!REPLAYABLE_READS.has(entry.call.name)) {
        mutationSeq += 1
        lastExec = null
      }
    }

    // Append in the original call order, even though execution completed out of
    // order. The events are already out (see the worker above), so this only puts
    // the messages into the transcript in call order; issuing the event here again
    // would send the card back to running after it had already turned green.
    for (const entry of prepared) {
      await appendResult(entry.call, entry.result!, entry.emitted !== true)
    }
  }

  try {
    for (step = 1; step <= maxSteps; step += 1) {
      stepFailures = 0
      await refreshTools()
      if (signal?.aborted) throw abortError()
      // 只读分析这一轮只要真的写了工作区，它就不再是只读分析：意图判定把
      // 「有个问题：…」这类报障读成「只需排查」时，这一轮原本只有 34 步分析额度，
      // 修到一半就被切断（2026-12-24 那一轮改了 6 个文件、给出完整结论，界面仍停在
      // 「达到步数上限」）。写文件是比意图判定更硬的事实：第一次写入就换成普通任务
      // 预算，关掉只读分析的按步收尾，并告诉模型按普通任务继续。
      if (!budgetEscalated && options.budgetAfterWrite && (dirty || changedPaths.size > 0)) {
        budgetEscalated = true
        stepBudget = options.budgetAfterWrite
        stepCeiling = Math.max(stepCeiling, stepBudget.ceiling)
        maxSteps = Math.max(maxSteps, Math.min(stepCeiling, step + stepBudget.initial))
        pushNote({
          role: 'user',
          internal: true,
          content:
            '[预算调整] 这一轮已经改动了工作区，不再按只读分析处理：系统提示里的只读分析规则（不编辑文件、约 20 次工具调用上限）不再适用，' +
            '按普通任务继续——可以修改文件、跑验证并更新计划。' +
            `当前上限 ${maxSteps} 步（最高 ${stepCeiling} 步，有进展会继续延展）。`,
        })
        await emit({
          type: 'notice',
          level: 'info',
          message: `已改动工作区，不再按只读分析处理：步数预算换成普通任务额度（${maxSteps}/${stepCeiling} 步）。`,
        })
      }
      if (maxTokens > 0 && usage.totalTokens >= maxTokens) {
        await emit({
          type: 'notice',
          level: 'warn',
          message: `Token budget of ${maxTokens} exhausted`,
        })
        return finish('token_limit', {
          code: 'AGENT_TOKEN_LIMIT',
          message: 'Token budget exhausted',
        })
      }

      // Token budget close-out. Running out of tokens is a budget event like
      // running out of steps, and the recording showed runs where the token cap
      // arrived first and cut the answer off mid-sentence. One warning at 85%
      // lets the final turns say what is done and what is left instead of the
      // run ending with a bare `AGENT_TOKEN_LIMIT`. Shares `closeOutSent` with
      // the step reminder below so a run that is short on both pays for one
      // extra message, not two.
      const tokenWrapAt = maxTokens > 0 ? maxTokens * 0.85 : 0
      if (
        (options.budgetWrapUp || budgetEscalated) &&
        !closeOutSent &&
        tokenWrapAt > 0 &&
        usage.totalTokens >= tokenWrapAt
      ) {
        closeOutSent = true
        pushNote({
          role: 'user',
          internal: true,
          content:
            `[额度预算] 本轮已用 ${usage.totalTokens} / ${maxTokens} token，剩余约 ${maxTokens - usage.totalTokens}。` +
            '不要再开启新的调查或大改：先把当前这一步的验证跑完，然后给出收尾报告：' +
            '1) 已完成（含怎么验证的）；2) 未完成与原因；3) 下一步要做的第一条具体动作。',
        })
        await emit({
          type: 'notice',
          level: 'warn',
          message: `已用 ${usage.totalTokens}/${maxTokens} token，已提醒模型收尾并列出剩余项。`,
        })
      }

      // `limit` 是当前允许的上限（动态预算会边跑边涨），随事件带出去：手机端
      // 没有别的渠道知道本轮还剩多少步，只能把它转成「第 12 / 300 步」。
      await emit({ type: 'step.started', step, limit: maxSteps })
      // The dynamic budget is settled at the start of a step, not at the end of
      // the previous one. Several branches below `continue` before the tail
      // (output continuation, empty response, verification gate, per-item
      // close-out), so tail-only accounting let those steps burn the allowance
      // without ever asking whether it could be extended — and the run then died
      // on `max_steps` with no close-out at all.
      // Collected once and cleared for every run, including the fixed-cap one,
      // so the array cannot grow across a long run that has no budget.
      const observedResults = stepObservations
      stepObservations = []
      // 进度与 drift 始终统计，不再只给动态预算用：软目标的门控（见下方
      // `SOFT_NUDGE_DRIFT`）需要「究竟多久没写没验」这个证据，而 benchmark 这类
      // 固定 maxSteps 的运行没有 stepBudget，以前 drift 在这类运行里恒为 0。
      // A step that ran no tool says nothing about progress. Counting it as a
      // stall step turned "the answer was cut off and continued" into
      // "evidence stopped arriving".
      const notedProgress =
        observedResults.length > 0
          ? noteStepObservations(progress, observedResults)
          : { progress: false, streak: progress.streak, fresh: 0, drift: progress.drift }
      if (stepBudget) {
        if (notedProgress.progress) stallCloseOutSent = false
        if (
          !stallCloseOutSent &&
          shouldStallCloseOut(progress, stepBudget) &&
          step < maxSteps
        ) {
          stallCloseOutSent = true
          pushNote({
            role: 'user',
            internal: true,
            content:
              `[停滞检测] 最近 ${notedProgress.streak} 步没有产生新证据（反复读到相同内容或重复执行同一动作）。` +
              '拆分执行时，这种时候你会换一轮重新提问；这里改用同一条规则：' +
              '1) 立刻给出当前子任务的结论（含已确认的事实与证据位置）；' +
              '2) 明确这一项是完成、被阻塞、还是需要你先回答一个问题；' +
              '3) 若还有未开始的任务项，直接进入下一项，不要留在原地重试。' +
              `（已连续 ${notedProgress.drift} 步没有写入或验证：如果还需要改代码，现在就动手，不要继续扩大阅读范围。）`,
          })
          await emit({
            type: 'notice',
            level: 'warn',
            message: `连续 ${notedProgress.streak} 步没有新证据，已请模型收尾并推进下一项。`,
          })
        }
        // Extend before the cap arrives, not on the step that hits it. The last
        // step of a run is often a `continue` branch or a repeated verification
        // command, so asking for fresh evidence exactly there is what ended long
        // tasks one step short. A run that is still moving gets its allowance
        // raised while there is still room to use it.
        const extensionLead = Math.max(1, Math.min(3, Math.round(stepBudget.extension / 2)))
        if (step >= maxSteps - extensionLead && canExtend(progress, stepBudget, maxSteps)) {
          const next = extendLimit(maxSteps, stepBudget)
          if (next > maxSteps) {
            progress.extensions += 1
            maxSteps = next
            await emit({
              type: 'notice',
              level: 'info',
              // 内部进度提示：只在电脑端留痕，手机端不弹（见 shared/types.ts 的 desktopOnly）。
              desktopOnly: true,
              message:
                `步数预算自动延展到 ${next}/${stepCeiling} 步（接近原上限，且这次运行仍在推进）。` +
                (progress.drift > 0 ? `最近 ${progress.drift} 步没有写入或验证。` : ''),
            })
            // 模型看不到 notice，只能靠消息：连续只读一段后就把它自己的“漂移时长”
            // 摆出来，但不因此扣额度或强制收尾——这是提示，不是新的终止条件。
            if (progress.drift >= DRIFT_NUDGE_AT) {
              pushNote({
                role: 'user',
                internal: true,
                content:
                  `[进度自检] 当前档位已延展到 ${next} 步——这是本步的可用额度，不是本次运行的总预算（最高可到 ${stepCeiling} 步，仍有进展时会继续延展），` +
                  `但最近 ${progress.drift} 步没有产生任何写入或验证。` +
                  '调查已经足够就直接动手改并跑验证；还缺关键事实就只补那一个缺口，不要横向扩大阅读面。',
              })
            }
          }
        }
      }
      if (options.pullMessages) {
        try {
          for (const message of await options.pullMessages()) messages.push(message)
        } catch {
          // Steering is best-effort and must never end a run.
        }
      }

      await emit({ type: 'message.started' })
      if (continuations > 0 && answer) {
        // Re-render the partial answer in the live view before continuing it.
        await emit({ type: 'message.delta', text: answer })
      }

      // Model-written compaction runs before the mechanical fitter. It is
      // attempted once per growth burst so a long run does not pay for a
      // summary on every step.
      if (
        options.summarize &&
        maxContextTokens > 0 &&
        messages.length > 8 &&
        messages.length >= lastSummaryLength + 4 &&
        (lastSummaryStep === 0 || step - lastSummaryStep >= 4) &&
        // Same unit the fitter budgets against: per-message overhead, tool-call
        // arguments and inline images included, tool schemas charged on top.
        // contentTokens ignored all of those, so the trigger stayed quiet in
        // exactly the runs that were already over the window.
        messagesTokens(messages) + toolsTokens > maxContextTokens * summaryThreshold
      ) {
        const summarizeStartedAt = Date.now()
        summarizeCalls += 1
        const priorSummaryMessage = messages.find((message) => message.contextSummary)
        const priorSummary = priorSummaryMessage
          ? stripSummaryFraming(priorSummaryMessage.content) || undefined
          : undefined
        // The summarizer is a full model call over the whole excerpt. Its cost
        // is real even though it never shows up as a step, so it is folded into
        // the run usage and sample list instead of being free.
        const summaryUsage: AgentUsage[] = []
        const nextSummary = await options
          .summarize(messages, priorSummary || undefined, (sample) => {
            summaryUsage.push(normalizeUsage(sample))
          })
          .catch(() => null)
        for (const sample of summaryUsage) {
          usage = addUsage(usage, sample)
          if (usageSamples.length < MAX_USAGE_SAMPLES) {
            usageSamples.push({
              step,
              promptTokens: sample.promptTokens,
              cacheHitTokens: sample.cacheHitTokens ?? 0,
              cacheMissTokens: sample.cacheMissTokens ?? 0,
              cacheCreationTokens: sample.cacheCreationTokens,
              completionTokens: sample.completionTokens,
              contextTokens: 0,
            })
          }
        }
        if (summaryUsage.length > 0) await emit({ type: 'usage', usage })
        summarizeMs += Date.now() - summarizeStartedAt
        // A failed summary must not advance the throttle: the next step gets to
        // try again instead of waiting another 4 steps behind a shrinking
        // window. It is also reported, because a silent fallback leaves the
        // model with mechanical compaction it cannot tell apart from a summary.
        if (!nextSummary) {
          summarizeFailures += 1
          await emit({
            type: 'notice',
            level: 'warn',
            message: `上下文摘要失败（第 ${summarizeFailures} 次），已改用机械压缩并将在下一步重试`,
          })
        } else {
          lastSummaryStep = step
          lastSummaryLength = messages.length
        }
        if (nextSummary) {
          const system = messages.filter((message) => message.role === 'system')
          const conversation = messages.filter((message) => message.role !== 'system')
          // Internal blocks (the earlier summary, the folded-turns digest) are
          // not user turns: picking one as `firstUser` would let a summary or a
          // closed-work digest be framed as the task the run is working on. The
          // same goes for the reminders the loop injects itself: they are role
          // 'user' but the system wrote them, so they do not close this task.
          const isTaskTurn = (message: AgentMessage): boolean =>
            message.role === 'user' &&
            !message.contextSummary &&
            !message.earlierWork &&
            !message.internal
          const firstUser = conversation.findIndex(isTaskTurn)
          // The instruction this run is working on is the newest real user
          // message anywhere in the conversation, not merely in the retained
          // tail. A long turn is assistant and tool traffic, so the last eight
          // messages routinely hold no user message at all; asking the tail
          // "did something newer survive?" then answered no, and the session's
          // first instruction stayed bare directly above the summary. The rules
          // make the newest user message the task, so the model went back to it
          // — which is how a one-word "修复" turn turned into a theme plan.
          let lastTask = conversation.length - 1
          while (lastTask >= 0 && !isTaskTurn(conversation[lastTask]!)) lastTask -= 1
          const currentTask = lastTask >= 0 ? conversation[lastTask] : undefined
          const digests = conversation.filter((message) => message.earlierWork)
          const keepFrom = findSummaryBoundary(conversation, 8)
          const tailStart = Math.max(keepFrom, firstUser + 1, 0)
          // The earlier summary is already merged into `nextSummary` by the
          // model; keeping a copy in the tail would duplicate it and inflate the
          // prompt it was meant to shrink.
          const tail = (
            tailStart > 0 ? conversation.slice(tailStart) : conversation.slice(-8)
          ).filter((message) => !message.contextSummary && !message.earlierWork)
          // The session's first message is kept for the record (a summary can
          // omit a detail). It is only *background* when a newer user turn
          // exists anywhere in the conversation: an unlabelled "分析项目" above
          // the summary reads like a live instruction and pulled long sessions
          // back to a task that ended days ago. In a single-task run nothing
          // newer exists, so the same message is the task being worked on and
          // must not be labelled as finished work.
          const head =
            firstUser >= 0
              ? [
                  {
                    ...conversation[firstUser]!,
                    content: frameFirstUserTurn(
                      conversation[firstUser]!,
                      lastTask > firstUser,
                    ),
                  },
                ]
              : []
          const summaryMessage: AgentMessage = {
            role: 'user',
            content: summaryMessageContent(nextSummary),
            contextSummary: true,
          }
          // A closed-work digest survives compaction: it is the only trace of
          // turns that were folded away, and unlike the first user message it
          // cannot be rebuilt from the stored session. The live instruction is
          // restated last when the retained tail no longer holds it: the newest
          // user message in the request is then the one this run is working on,
          // instead of the summary (and a labelled first turn) being all the
          // model can see.
          const pinnedTask: AgentMessage[] =
            currentTask && lastTask > firstUser && !tail.some(isTaskTurn)
              ? [{ ...currentTask, content: `${CURRENT_TASK_HEADER}\n${currentTask.content}` }]
              : []
          const nextMessages = [
            ...system,
            ...digests,
            ...head,
            summaryMessage,
            ...tail,
            ...pinnedTask,
          ]
          const before = contentTokens(messages)
          const after = contentTokens(nextMessages)
          // Never let a summary that is larger than what it replaces grow the
          // context; mechanical trimming would only drop more of the tail.
          if (after < before) {
            messages = nextMessages
            // The rewritten transcript invalidates remembered message indexes,
            // and the next summary should be allowed once the new tail grows,
            // not only after the previous summary length is reached again.
            lastSummaryLength = messages.length
            // Kept so the caller can persist it: the summary is the only
            // compact form of the turns that were just folded away, and
            // rebuilding it needs a model call.
            lastSummaryText = nextSummary
            reindexHistoricalReads()
            // 压缩属于后台优化，不再额外 emit notice：notice 在桌面端和手机端都会
            // 弹 toast，打断正在进行的操作。裁剪结果由下面的 context.compacted 上报。
          }
        }
      }

      if (messageBudget > 0) {
        // fitMessages gates the opportunistic compaction pass on real pressure
        // (see FitOptions.compactAbove): rewriting history every step would
        // invalidate the provider's prompt cache from the rewrite point on.
        const fit = fitMessages(messages, messageBudget, { keepRecentToolResults })
        if (fit.compacted > 0 || fit.droppedMessages > 0) {
          messages = fit.messages
          contextCompactions += 1
          contextDroppedMessages += fit.droppedMessages
          reindexHistoricalReads()
          await emit({
            type: 'context.compacted',
            droppedMessages: fit.droppedMessages,
            compactedResults: fit.compacted,
            estimatedTokens: fit.estimatedTokens,
          })
        }
      }

      // The pinned answer language is re-stated inside the newest user message,
      // not only at the end of the system prompt: with the app pinned to English
      // a session that already carried a long Chinese history still answered in
      // Chinese, because everything after the system prompt was Chinese again.
      const requestMessages = withLanguageReminder(messages, options.languageReminder)

      // Prompt footprint actually sent with this call: what the provider bills
      // and what the cache can hit on.
      const stepContextTokens = contentTokens(requestMessages)
      let stepReasoning = ''
      const modelStartedAt = Date.now()
      let stepModelMs = 0
      let response: ModelResponse
      try {
        response = await callModel({
          messages: requestMessages,
          tools: toolDefs,
          signal,
          temperature: options.temperature,
          onTextDelta: async (delta) => {
            if (signal?.aborted) return
            await emit({ type: 'message.delta', text: delta })
          },
          onReasoningDelta: async (delta) => {
            if (signal?.aborted) return
            stepReasoning += delta
            await emit({ type: 'reasoning.delta', text: delta })
          },
        })
      } finally {
        stepModelMs = Date.now() - modelStartedAt
        modelMs += stepModelMs
      }
      if (signal?.aborted) throw abortError()

      const metrics = response.metrics
      modelCalls += 1
      // A client that reports nothing still consumed an attempt: counting it as
      // one keeps `attempts - calls` a truthful retry count for every client.
      callAttempts += metrics?.attempts ?? 1
      if (metrics) {
        reasoningMs += metrics.reasoningMs ?? 0
        reasoningChars += metrics.reasoningChars ?? 0
        if (metrics.firstTokenMs !== undefined) {
          firstTokenMsSum += metrics.firstTokenMs
          firstTokenMsMax = Math.max(firstTokenMsMax, metrics.firstTokenMs)
        }
      } else {
        callsWithoutMetrics += 1
      }

      const stepUsage = normalizeUsage(response.usage)
      usage = addUsage(usage, stepUsage)
      let sample: RunUsageSample | undefined
      if (usageSamples.length < MAX_USAGE_SAMPLES) {
        sample = {
          step,
          promptTokens: stepUsage.promptTokens,
          cacheHitTokens: stepUsage.cacheHitTokens ?? 0,
          cacheMissTokens: stepUsage.cacheMissTokens ?? 0,
          cacheCreationTokens: stepUsage.cacheCreationTokens,
          completionTokens: stepUsage.completionTokens,
          contextTokens: stepContextTokens,
          modelMs: stepModelMs,
          ...(metrics?.firstTokenMs === undefined ? {} : { firstTokenMs: metrics.firstTokenMs }),
          ...(metrics?.reasoningMs === undefined ? {} : { reasoningMs: metrics.reasoningMs }),
          ...(metrics
            ? { reasoningChars: metrics.reasoningChars, attempts: metrics.attempts }
            : {}),
          ...(response.finishReason ? { finishReason: response.finishReason } : {}),
          ...(response.toolCalls && response.toolCalls.length > 0
            ? { toolCalls: response.toolCalls.length }
            : {}),
        }
        usageSamples.push(sample)
      }
      const content = response.content ?? ''
      const toolCalls = response.toolCalls ?? []
      const reasoning = response.reasoning || stepReasoning

      const continuing = toolCalls.length === 0 && continuations > 0 && answerMessage !== null
      if (toolCalls.length > 0) {
        answer = ''
        answerReasoning = ''
        answerMessage = null
        continuations = 0
        lastContent = content
        const assistantMessage: AgentMessage = { role: 'assistant', content, toolCalls }
        messages.push(assistantMessage)
        produced.push(assistantMessage)
      } else {
        answer = continuing ? answer + content : content
        answerReasoning = continuing ? answerReasoning + reasoning : reasoning
        lastContent = answer
        if (continuing && answerMessage) answerMessage.content = answer
        else if (answer.trim()) {
          answerMessage = { role: 'assistant', content: answer }
          messages.push(answerMessage)
          produced.push(answerMessage)
        } else {
          // Reasoning-only turn. It carries nothing the provider will accept, so
          // it must not become an assistant message: an empty one poisons every
          // later turn of the session (DeepSeek: "Invalid assistant message").
          answerMessage = null
        }
      }


      const willContinue =
        toolCalls.length === 0 &&
        response.finishReason === 'length' &&
        continuations < MAX_OUTPUT_CONTINUATIONS &&
        step < maxSteps &&
        !(maxTokens > 0 && usage.totalTokens >= maxTokens)

      if (!willContinue && (toolCalls.length > 0 || answerMessage !== null)) {
        await emit({
          type: 'message.completed',
          content: toolCalls.length > 0 ? content : answer,
          toolCalls,
          reasoning: toolCalls.length > 0 ? reasoning : answerReasoning,
          usage: stepUsage,
        })
      }
      await emit({ type: 'usage', usage })

      if (maxTokens > 0 && usage.totalTokens > maxTokens) {
        return finish('token_limit', {
          code: 'AGENT_TOKEN_LIMIT',
          message: 'Token budget exceeded',
        })
      }

      if (toolCalls.length === 0) {
        if (willContinue) {
          continuations += 1
          // 上下文里有半句话才谈得上续写；纯推理的截断没有任何可续的内容，改发「立刻动手」。
          const resumable = answer.trim().length > 0
          pushNote({
            role: 'user',
            content: resumable ? CONTINUE_OUTPUT_PROMPT : REASONING_CUTOFF_PROMPT,
            internal: true,
          })
          continue
        }
        // 续写用尽却仍被长度切断：这不是正常收尾，是输出预算耗尽。接着写没用
        // （省下的额度照样被推理吃掉），换成「立刻动手」；限次让死循环变成两
        // 次有方向的重试。
        if (
          response.finishReason === 'length' &&
          truncationRescues < MAX_TRUNCATION_RESCUES &&
          step < maxSteps
        ) {
          truncationRescues += 1
          pushNote({ role: 'user', content: TRUNCATION_RESCUE_PROMPT, internal: true })
          await emit({
            type: 'notice',
            level: 'warn',
            message:
              '模型连续几步把输出额度花在推理上、没有调用工具，已要求它停止长推理、立刻动手。',
          })
          continue
        }
        // A turn with reasoning but no visible text and no tool call leaves
        // nothing to store. Ask once for a real answer instead of ending the
        // run silently with an empty result.
        if (answerMessage === null && emptyResponses < 1 && step < maxSteps) {
          emptyResponses += 1
          pushNote({ role: 'user', content: EMPTY_RESPONSE_PROMPT, internal: true })
          await emit({
            type: 'notice',
            level: 'info',
            message: '模型本轮没有返回内容，已提醒它给出结论。',
          })
          continue
        }
        // Batch close-out. Splitting a five-task instruction into five turns
        // gives every item its own final answer; a single batch run must not
        // report once at the end and silently drop the rest. When the plan
        // still shows unfinished items — or no per-item plan exists at all —
        // ask for a per-item close-out before the run can finish. Several asks
        // are allowed (one per task, capped) because splitting into turns gives
        // every task its own chance to be reported.
        if (batchTaskCount >= 2 && itemCloseOutAsks < itemCloseOutLimit && step < maxSteps) {
          const open = plannedItems.filter((item) => item.status !== 'done')
          const missingPlan = plannedItems.length === 0
          if (missingPlan || open.length > 0) {
            itemCloseOutAsks += 1
            // Name both counts, not just the open ones: a plan that listed two
            // of five tasks also has three items nobody is tracking, and that
            // gap used to stay invisible.
            const listed = missingPlan
              ? `本轮指令包含 ${batchTaskCount} 个独立任务，但还没有用 update_plan 逐项列出（当前计划 0/${batchTaskCount} 项）。`
              : `本轮共 ${batchTaskCount} 项任务，计划列了 ${plannedItems.length} 项，其中 ${open.length} 项没有标记 done：${open
                  .map((item) => item.text)
                  .slice(0, 6)
                  .join('；')}。`
            pushNote({
              role: 'user',
              internal: true,
              content:
                `[分项收口] ${listed}` +
                '按拆分执行的同一套标准收尾：' +
                '1) 先用 update_plan 把每一项的真实状态写出来（已完成 done / 仍在做 in_progress / 没开始 pending），不要把没有验证过的项标成 done；' +
                '2) 对每一项各给一句结论——已完成的写清怎么验证的，未完成的写清缺什么、卡在哪；' +
                '3) 某一项如果还能在当前这一轮内做完并验证，先做完它再回答，不要先回答再补。',
            })
            await emit({
              type: 'notice',
              level: 'warn',
              message: missingPlan
                ? '批量任务还没有分项计划，已请模型先逐项列出并交代进度。'
                : `批量任务还有 ${open.length} 项未收口，已请模型逐项交代后再结束。`,
            })
            continue
          }
        }
        // Out of close-out asks and items are still open. A split run would have
        // a separate answer for each of them; here the gap must at least be
        // visible instead of the run ending as if everything were done.
        if (batchTaskCount >= 2) {
          const stillOpen = plannedItems.filter((item) => item.status !== 'done')
          if (stillOpen.length > 0) {
            await emit({
              type: 'notice',
              level: 'warn',
              message:
                `批量任务的 ${stillOpen.length} 项仍未收口：${stillOpen
                  .map((item) => item.text)
                  .slice(0, 6)
                  .join('；')}——最终回答可能只覆盖已完成部分。`,
            })
          }
        }
        return finish('completed')
      }

      continuations = 0
      const stepToolStartMs = toolMs
      for (let index = 0; index < toolCalls.length; ) {
        if (signal?.aborted) {
          await cancelRemaining(toolCalls.slice(index))
          throw abortError()
        }
        const remaining = toolCalls.slice(index)
        const parallel = await takeParallelPrefix(remaining)
        if (parallel.length >= 2) {
          await runParallel(parallel)
          index += parallel.length
          continue
        }
        const call = toolCalls[index]
        if (!call) {
          index += 1
          continue
        }
        await runOne(call)
        index += 1
      }
      if (sample) {
        // Filled in after execution: the model call and its tools belong to the
        // same step, but the sample is created before the tools run.
        sample.toolMs = Math.max(0, toolMs - stepToolStartMs)
        sample.toolErrors = stepFailures
      }

      // Failures are the strongest in-run signal that the current approach is
      // wrong. After a couple of failures, ask the model to diagnose the error
      // before continuing instead of silently retrying. The prompt is capped so
      // a broken tool cannot turn the run into an expensive reflection loop.
      if (
        !NO_REFLECTION &&
        reflectionAfterFailures > 0 &&
        maxReflections > 0 &&
        reflections < maxReflections &&
        stepFailures > 0 &&
        failureTotal >= reflectionAfterFailures &&
        failureTotal > reflectedAtFailure &&
        step < maxSteps
      ) {
        reflections += 1
        reflectedAtFailure = failureTotal
        const digest = failureLog.slice(-6).join('\n')
        pushNote({
          role: 'user',
          internal: true,
          content:
            '[运行反思] 本次运行已经出现工具报错。先暂停执行，用几句话复盘，再继续：\n' +
            '1) 直接原因是什么（具体报错）？\n' +
            '2) 根因假设是什么（路径、参数、环境、权限或依赖）？\n' +
            '3) 下一步要改变什么（换命令、换参数或换方案）？\n' +
            '不要重复同一个失败的调用；如果缺少关键信息或权限，直接说明并停下等待用户。\n\n' +
            `最近的失败：\n${digest}`,
        })
        await emit({
          type: 'notice',
          level: 'info',
          message: `检测到工具报错，已触发第 ${reflections} 次运行内反思。`,
        })
      }

      // 内联断言探针失败一次就提醒：模型通常是在猜期望值，再发一条改过期望的 assert
      // 只是第二次猜。让它先拿真实输出，对照需求再判断是源码错还是期望错。
      // 只提醒一次，贴在本步最后一条 tool 结果尾巴上（不改前缀，缓存还能命中）。
      // 仍在连续失败时再补一条短提醒：真实轨迹里提醒之后模型还会连发 2–3 条
      // 改过期望的断言（cov4+cov5 中 26 次探针失败里有 17 次下一步还是探针）。
      if (assertProbeNotes === 0 && assertProbeFailures >= 1 && step < maxSteps) {
        assertProbeNotes = 1
        pushNote({
          role: 'user',
          internal: true,
          content:
            '[探针失败] 你写的内联 assert 失败了。先别改期望值再发一条断言——那只是再猜一次：\n' +
            '1) 把断言换成打印——只跑 `console.log(JSON.stringify(实际返回值))`，拿到真实输出；\n' +
            '2) 拿真实输出对照需求原文逐行判断：是源码写错，还是你猜的期望写错；\n' +
            '3) 源码错就改源码一次，期望错就直接把期望改成需求原文写明的值（需求没写错误类型就不要断言类型）；\n' +
            '4) 一个探针里串了多条断言时，第一条失败就停下，后面的检查根本没跑——按需求逐条拆成小探针，不要再整串重跑。',
        })
        await emit({
          type: 'notice',
          level: 'info',
          message: '内联断言失败，已提示改用打印式探针。',
        })
      } else if (assertProbeNotes === 1 && assertProbeFailures >= 2 && step < maxSteps) {
        assertProbeNotes = 2
        pushNote({
          role: 'user',
          internal: true,
          content:
            '[探针又失败] 连续两条自写断言失败了。下一条命令只打印、不 assert：\n' +
            '`node --input-type=module -e "import { x } from \'./src/x.js\'; console.log(JSON.stringify(x()))"`；\n' +
            '一次只验证一个场景，不要改仓库里的测试文件，也不要重跑刚才那串断言。',
        })
        await emit({
          type: 'notice',
          level: 'info',
          message: '内联断言再次失败，已提示改为打印式探针。',
        })
      }

      // 打印式探针抛异常（不是 assert 猜错）：整条命令变成报错，模型却拿不到提示。
      if (throwProbeNotes === 0 && throwProbeFailures >= 1 && step < maxSteps) {
        throwProbeNotes = 1
        pushNote({
          role: 'user',
          internal: true,
          content:
            '[探针抛错] 这条打印式探针以非 0 退出：脚本里某一次调用直接抛了异常，整条命令就变成了报错。下一条探针：\n' +
            '1) 用命名空间导入（`import * as m from \'./src/x.js\'` 再取 `m.foo`）——导入名猜错时在探针里表现为 undefined，而不是加载器报错；\n' +
            '2) import 留在顶层（`import` 写进 try 里是 SyntaxError），import 之后的全部语句包进一层 try/catch：`try { ...调用与打印... } catch (e) { console.log(\'THREW\', e.constructor.name, e.message) }`——任何一次调用（包括你以为会成功的那个）都可能抛，逐调用包助手总会漏掉一个；输出是 SyntaxError（Unexpected end of input）则说明括号没闭合；\n' +
            '3) 读 e.message（RangeError / Error 等）对照需求：领域异常说明你的调用数据违反了模块校验，判断该改源码还是改数据。',
        })
        await emit({
          type: 'notice',
          level: 'info',
          message: '打印式探针抛错，已提示把每次调用包进 try/catch。',
        })
      } else if (throwProbeNotes === 1 && throwProbeFailures >= 2 && step < maxSteps) {
        throwProbeNotes = 2
        pushNote({
          role: 'user',
          internal: true,
          content:
            '[探针又抛错] 连续两条探针抛异常了。下一条只验证一个场景，整个脚本包一层顶层 try/catch：\n' +
            '`node --input-type=module -e "import * as m from \'./src/x.js\'; try { console.log(JSON.stringify(m.foo(1))) } catch (e) { console.log(\'THREW\', e.constructor.name, e.message) }"`',
        })
        await emit({
          type: 'notice',
          level: 'info',
          message: '打印式探针再次抛错，已提示单场景打印。',
        })
      }

      // A read-only analysis that keeps searching past this point is usually
      // avoiding the answer. Ask once for a conclusion and the remaining gaps.
      // 换过普通预算之后，只读分析的「停止扩展调查」提醒不再适用。
      const wrapUpAt = budgetEscalated ? 0 : Math.max(0, Math.round(options.wrapUpAt ?? 0))
      // 收尾提醒点：初始上限前 2 步提醒一次；上限被延展之后，在新的上限前 2 步
      // 再提醒一次。不能守着初始数字不放（延展后它在半途就催收尾，抵消刚拿到的
      // 额度），也不能延展之后再也不提醒（`!canExtend` 只在到达上限时才为真，
      // 等于把强制收尾推到了最后一刻）。
      const wrapUpDue =
        wrapUpAt > 0 &&
        step < maxSteps &&
        (wrapUpSentFor === 0
          ? step >= wrapUpAt
          : stepBudget !== undefined && maxSteps > wrapUpSentFor && step >= maxSteps - 2)
      if (wrapUpDue) {
        wrapUpSentFor = maxSteps
        pushNote({
          role: 'user',
          internal: true,
          content:
            `[收尾] 已用 ${step}/${maxSteps} 步。停止扩展调查：如果关键问题已有证据，现在直接给出结论；只允许再为某个具体缺口做一次读取。` +
            '答案先给结论，再给带路径/行号的证据；区分已验证与推断，并列出未验证项。',
        })
        await emit({
          type: 'notice',
          level: 'info',
          message: '分析已进行多步，已提醒模型收尾作答。',
        })
      }

      // Soft target: the measured number of steps a task of this size normally
      // needs. Unlike the budget reminder below it fires while there is still
      // plenty of allowance left, because the waste it removes is *not* running
      // out of steps — it is the extra self-confirmation after the work is done.
      // The step-limit experiment (hard set, cap 12) finished all 7 tasks and
      // every assertion in 64 steps, while the same tasks cost 108–151 steps
      // unconstrained. Nudging is not cutting: the ceiling is unchanged and a
      // model that genuinely still misses evidence keeps its remaining steps.
      // `budgetWrapUp === false` runs (review sessions) have their own wrap-up
      // and must not get an extra nudge.
      if (
        !softWrapSent &&
        (options.budgetWrapUp !== false || budgetEscalated) &&
        progress.drift >= SOFT_NUDGE_DRIFT
      ) {
        const softAt =
          stepBudget?.soft !== undefined
            ? Math.min(stepBudget.soft, maxSteps)
            : Math.max(6, Math.round(maxSteps * 0.6))
        if (softAt >= 2 && step >= softAt && step < maxSteps) {
          softWrapSent = true
          pushNote({
            role: 'user',
            internal: true,
            content:
              `[收尾检查点] 已用 ${step} 步（当前档位 ${maxSteps} 步，本次运行最高可到 ${stepCeiling} 步，有进展还会继续延展），最近 ${progress.drift} 步没有写入也没有验证。` +
              '如果这轮已经做完，现在就给出最终结果，不要再做重复的确认性检查或复述；' +
              '如果还在推进，说明当前卡在哪一步、下一步做什么，然后继续——额度没有用完。',
          })
          await emit({
            type: 'notice',
            level: 'info',
            message: `已用 ${step}/${maxSteps} 步（软目标 ${softAt}），已提醒模型确认是否可以直接收尾。`,
          })
        }
      }

      // Running out of steps is a budget event, not a crash. One turn before the
      // cap, ask for a normal-work close-out so the run ends with 已完成/未完成/
      // 下一步 instead of a bare step-limit error, and the auto-continue that
      // follows has a concrete first action to resume from. Separate from the
      // analysis `wrapUpAt` above: that one says "stop searching", this one says
      // "finish what you are verifying and report".
      const budgetMargin = options.budgetWrapUp || budgetEscalated
        ? stepBudget
          ? // With a dynamic budget the reminder is only worth sending once the
            // allowance really cannot grow: extending is the preferred outcome,
            // and nagging the model to wrap up while it still can is exactly the
            // "finished halfway" behaviour this budget exists to remove. Two
            // steps of margin so the next request still happens after the hint.
            canExtend(progress, stepBudget, maxSteps)
            ? 0
            : Math.max(2, Math.min(4, Math.round(stepBudget.extension / 2)))
          : Math.max(1, Math.min(10, Math.round(maxSteps * 0.08)))
        : 0
      const budgetWrapAt = budgetMargin > 0 ? maxSteps - budgetMargin : 0
      if (
        budgetWrapAt >= 2 &&
        !closeOutSent &&
        wrapUpAt === 0 &&
        step >= budgetWrapAt &&
        (step < maxSteps || stepBudget !== undefined)
      ) {
        closeOutSent = true
        pushNote({
          role: 'user',
          internal: true,
          content:
            `[步数预算] 已用 ${step}/${maxSteps} 步，剩余约 ${maxSteps - step} 步。不要再开启新的调查或大改：` +
            '先把当前这一步的验证跑完，然后给出收尾报告：1) 已完成（含怎么验证的）；2) 未完成与原因；3) 下一步要做的第一条具体动作。' +
            '如果确实还需要很多步，就在报告里说清楚还缺什么、建议怎么拆。',
        })
        await emit({
          type: 'notice',
          level: 'warn',
          message: `已用 ${step}/${maxSteps} 步，已提醒模型收尾并列出剩余项。`,
        })
      }

      // Plan gap. `removedPending` used to be reported to the user only, so a plan
      // rewrite that dropped untouched work left the model itself unaware of what
      // it had cut. One message per new removal, after the tool result for this
      // step is already in the transcript, and never the same item twice.
      if (pendingRemovalGaps.length > 0 && !PLAN_COARSE_DRY) {
        pushNote({ role: 'user', internal: true, content: pendingRemovalGaps.join('\n\n') })
        await emit({
          type: 'notice',
          level: 'info',
          message: `计划里有 ${removalGapCount} 条未开始条目被砍掉，已请模型交代去向（做完/放弃/留到后续）。`,
        })
        pendingRemovalGaps = []
      }

      // 条目上限截断的告知。与上一条同一个位置：此时本步的工具结果已经入列，
      // 追加一条 user 消息不会打断 assistant→tool→assistant 的顺序。
      if (pendingPlanTrim && !PLAN_COARSE_DRY) {
        const trim = pendingPlanTrim
        pendingPlanTrim = null
        const lost = trim.submitted - trim.kept
        pushNote({
          role: 'user',
          internal: true,
          content:
            `[计划条数上限] 这次 update_plan 提交了 ${trim.submitted} 条，超过上限 ${PLAN_ITEM_LIMIT} 条，` +
            `末尾 ${lost} 条没有进计划面板。\n` +
            '请在同一步里把它们合并后重新提交（例如「A + B」合为一条），或明确放弃并在最终回答里写出条目原文与理由；' +
            '不要让它们只存在于你的意图里——面板与后续步骤都不会再带着它们。',
        })
        await emit({
          type: 'notice',
          level: 'warn',
          message: `本次计划提交 ${trim.submitted} 条超过 ${PLAN_ITEM_LIMIT} 条上限，已提醒模型合并后重提（面板只保留 ${trim.kept} 条）。`,
        })
      }

      // Keep a visible plan fresh on long runs without forcing a model turn
      // every step. One reminder per interval at most.
      const reminderEvery = Math.max(0, Math.round(options.planReminderEvery ?? 20))
      if (
        planSeen &&
        reminderEvery > 0 &&
        step - lastPlanStep >= reminderEvery &&
        step - lastPlanReminderStep >= reminderEvery
      ) {
        lastPlanReminderStep = step
        pushNote({
          role: 'user',
          internal: true,
          content:
            '[计划检查] 任务已执行多步。请确认 update_plan 中的条目是否仍然准确，把已完成项标记为 done、当前项标记为 in_progress；如计划已不适用，请更新它。',
        })
      }

      // Plan coverage. Batching only stands in for splitting when the plan has
      // one item per task: a three-item plan for a five-task instruction makes
      // every per-item mechanism (verification reminders, close-out) undercount
      // and lets two tasks finish without ever being reported.
      if (batchTaskCount >= 2 && !PLAN_COARSE && !planCoverageAsked && plannedItems.length > 0 && step < maxSteps) {
        planCoverageAsked = true
        if (plannedItems.length < batchTaskCount) {
          const shown = plannedItems
            .map((item, index) => `${index + 1}. ${item.text}（${item.status}）`)
            .join('\n')
          pushNote({
            role: 'user',
            internal: true,
            content:
              `[分项计划] 本轮指令包含 ${batchTaskCount} 个独立任务，但计划里只有 ${plannedItems.length} 条：\n${shown}\n` +
              '请补齐为每一项一条（不要合并两项为一条，也不要为了凑数拆出子步骤）；' +
              '已经完成的保持 done，正在做的标 in_progress，其余 pending。',
          })
          await emit({
            type: 'notice',
            level: 'warn',
            message: `计划条目（${plannedItems.length}）少于指令里的任务数（${batchTaskCount}），已请模型补齐分项。`,
          })
        }
      }
      // Item rotation. Splitting a five-task instruction into five turns gives
      // every task its own allowance; one run has a single pool, so the first
      // task can consume all of it and leave the rest untouched. When the rest
      // of the ceiling no longer covers one floor per unfinished item, say so —
      // early enough to act on, late enough not to nag, and again after each
      // item that really did finish, because the remaining pool then has to
      // cover one fewer item but a still-untouched one.
      if (
        batchTaskCount >= 2 &&
        itemRotationAsks < itemRotationLimit &&
        plannedItems.length >= 2 &&
        step < maxSteps
      ) {
        const open = plannedItems.filter((item) => item.status !== 'done')
        const progressed = open.length < itemRotationOpenAtAsk
        // 按「最高可到的额度」判断，不按当前档位：当前档位只是可延展的起点，
        // 拿它算「剩余步数不够」会在有进展、还能延展时误发轮转提醒。
        if (progressed && needsItemRotation({ openItems: open.length, stepsLeft: stepCeiling - step })) {
          itemRotationAsks += 1
          itemRotationOpenAtAsk = open.length
          const listed = open
            .map((item, index) => `${index + 1}. ${item.text}（${item.status}）`)
            .join('\n')
          pushNote({
            role: 'user',
            internal: true,
            content:
              `[分项轮转] 计划里还有 ${open.length} 项未完成，而剩余步数已不够每一项都做完并验证：\n${listed}\n` +
              '拆分执行时每一项都有自己的一份预算，单轮只能共用同一份，所以要主动分配：\n' +
              '1) 不要再在已经做完的那一项上追加打磨；\n' +
              '2) 把当前正在做的那一项做到可验证的状态就停手，先把它的结论与证据写下来；\n' +
              '3) 立即转向下一项，哪怕只能在剩余步数里完成一部分，也比一步不动强；\n' +
              '4) 确实做不完的项，在最终回答里写清「没开始 / 做到哪一步 / 还差什么」。',
          })
          await emit({
            type: 'notice',
            level: 'warn',
            message: `还有 ${open.length} 项未完成，剩余步数不足每项做完，已请模型立即轮转到下一项。`,
          })
        }
      }
      // Dynamic budget: extension itself happens at the start of a step (see
      // above), so every `continue` branch is accounted for.
    }

    // 步数用尽时强制一次「无工具收尾」。历史数据里 22 次子智能体触顶，21 次
    // 没有任何结论，父级只拿到一句「达到步数上限」。这里不再给第二次调查的
    // 机会：把工具全部拿掉再问一次模型，让它用已有观察写出结论。
    // 预算已经烧完（不能再调模型）时跳过；服务端报错或超时也不能把本次运行
    // 变成 failed，仍以 max_steps 结束并保留此前已有的结论。
    if (
      options.closeOutOnStepLimit !== false &&
      !signal?.aborted &&
      !(maxTokens > 0 && usage.totalTokens >= maxTokens)
    ) {
      pushNote({
        role: 'user',
        internal: true,
        content:
          `[步数上限] 已用满 ${maxSteps} 步，不能再调用任何工具。停止调查，只用已有观察写结论：` +
          '先给结论本身，再给证据（文件路径与行号），并列出仍未确认的项与建议的下一步。',
      })
      await emit({
        type: 'notice',
        level: 'warn',
        message: `步数已用满（${maxSteps} 步），已要求模型在不调用工具的情况下写出结论。`,
      })
      await emit({ type: 'message.started' })
      const startedAt = Date.now()
      try {
        const response = await callModel({
          messages: withLanguageReminder(messages, options.languageReminder),
          tools: [],
          signal,
          temperature: options.temperature,
          onTextDelta: async (delta) => {
            if (signal?.aborted) return
            await emit({ type: 'message.delta', text: delta })
          },
        })
        const stepUsage = normalizeUsage(response.usage)
        usage = addUsage(usage, stepUsage)
        modelCalls += 1
        callAttempts += response.metrics?.attempts ?? 1
        if (!response.metrics) callsWithoutMetrics += 1
        modelMs += Date.now() - startedAt
        const text = (response.content ?? '').trim()
        if (text) {
          lastContent = text
          // 和普通回答一样进入会话历史：结论要落盘，续跑时也看得到。
          const closeOutMessage: AgentMessage = { role: 'assistant', content: text }
          messages.push(closeOutMessage)
          produced.push(closeOutMessage)
          await emit({
            type: 'message.completed',
            content: text,
            toolCalls: [],
            reasoning: response.reasoning ?? '',
            usage: stepUsage,
          })
        }
        await emit({ type: 'usage', usage })
      } catch (error) {
        // 中止让外层 catch 走 cancelled；其它错误只当收尾没拿到结论，仍按 max_steps 结束。
        if (isAbort(error, signal)) throw error
      }
    }

    await emit({
      type: 'notice',
      level: 'warn',
      message: `Reached the step limit (${maxSteps}).`,
    })
    return finish('max_steps', {
      code: 'AGENT_MAX_STEPS',
      message: `Step limit of ${maxSteps} reached`,
    })
  } catch (error) {
    if (isAbort(error, signal)) return finish('cancelled')
    const message = error instanceof Error ? error.message : String(error)
    return finish('failed', { code: 'AGENT_ERROR', message })
  }
}

/**
 * Keep roughly the newest `keep` messages, but never start the retained tail
 * on a tool result: a tool result without its assistant tool call is rejected
 * by the providers. Walking back to the assistant keeps the pair together.
 * This also works for long single-task runs that never see a second user turn.
 */
function findSummaryBoundary(messages: AgentMessage[], keep: number): number {
  let start = Math.max(0, messages.length - keep)
  while (start > 0 && messages[start]?.role === 'tool') start -= 1
  return start
}

/**
 * Label a carried-forward first turn without stacking the header on repeated
 * summary passes, and strip it again when that turn becomes the live task (a
 * later user message no longer survives the cut).
 *
 * Content that already declares itself closed work — a folded-turns digest or a
 * model summary — is passed through untouched: stripping its header would hand
 * the old task back to the model as the live instruction, which is exactly the
 * drift this framing exists to prevent.
 */
function frameFirstUserTurn(message: AgentMessage, background: boolean): string {
  const content = message.content
  // A folded-turns digest or a model summary is closed work on its own terms.
  // Re-labelling it (or stripping its label when it stops being background)
  // would hand an old task back to the model as the live instruction, which is
  // exactly the drift this framing exists to prevent.
  if (message.earlierWork || content.startsWith(EARLIER_WORK_HEADER)) return content
  const bare = content.startsWith(`${EARLIER_TASK_HEADER}\n`)
    ? content.slice(EARLIER_TASK_HEADER.length + 1)
    : content === EARLIER_TASK_HEADER
      ? ''
      : content
  return background ? `${EARLIER_TASK_HEADER}\n${bare}` : bare
}
