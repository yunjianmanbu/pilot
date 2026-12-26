import type {
  BatchPlan,
  Plan,
  SessionProcessSummary,
  StoredMessage,
  ToolCall,
  ToolResult,
  ToolRisk,
} from '../../shared/types'
import { t } from './i18n'

export type MainView =
  | 'chat'
  | 'todos'
  | 'scheduled'
  | 'memory'
  | 'tools'
  /** 技能：工作区 `.pilot/skills` 里可复用的多步流程，模型侧通过 use_skill 加载。 */
  | 'skills'
  | 'models'
  | 'plugins'
  /** 应用：独立业务，装在工作区 `.pilot/apps`，页面由手机端渲染。 */
  | 'apps'
  /** 左下角三个全局资源页：会话（消息检索）、链接、办公文档。 */
  | 'knowledge'
  | 'links'
  | 'documents'
  /** 收藏：用户自己标星的文件，跨工作区、跨会话、跨重启都在。 */
  | 'favorites'
  /** 浏览器多账号登录态：每个账号一份独立 profile 加一个固定调试端口。 */
  | 'accounts'
  /** 远程 Pilot 管理：接入、连接、反控开关与远程会话入口。 */
  | 'remote'

/**
 * 除会话页之外，左下角入口打开的每一页都隐藏会话顶栏。
 *
 * 顶栏那一排（工作区、会话标题、会话模型、执行模式、会话操作）说的都是「当前
 * 这一轮会话」：待办、定时任务、记忆、用户画像、工具、插件、模型、偏好，以及会话 /
 * 链接 / 办公文档三个全局资源页，都自带 `page-head` 标题、统计与筛选，顶栏对它们没有
 * 意义——一在就把内容顶下去 55px，列表少显示一行，而且空着的那排控件会让人以为
 * 还在会话里。所以只给 `chat` 留顶栏，其余一律整条不渲染。
 *
 * 隐藏不会丢掉「我在哪一页」：每一页自己的 `.page-eyebrow` + `<h1>` 就是标题，
 * 左侧边栏底部入口同步高亮（`footer-nav-item.is-active`）。
 */
export function hidesSessionTopbar(view: MainView): boolean {
  return view !== 'chat'
}

export interface ToolView {
  id: string
  name: string
  args: Record<string, unknown>
  risk: ToolRisk
  status: 'running' | 'waiting' | 'ok' | 'error' | 'denied' | 'interrupted'
  result?: ToolResult
  durationMs?: number
  /**
   * `durationMs` 是拿消息时间差估算出来的，不是工具自己报的。
   *
   * 旧会话的 tool 消息没有存耗时（这个字段是后加的），重放时只剩名字和状态；
   * 用「发出这批调用的 assistant 消息时间 → 结果写入时间」能补出一个近似值，
   * 但必须标出来，不能让读者把它当成真实耗时。
   */
  durationEstimated?: boolean
  approvalReason?: string
  /**
   * Wall-clock moment the call was issued. Live runs stamp the event arrival,
   * replayed history uses the stored message time, so the expanded card can
   * say when the step actually ran.
   */
  at?: string
}

/**
 * One ordered step inside the execution process box. Reasoning, interim notes
 * and tool calls share a single sequence so the collapsed view can show only
 * the newest steps regardless of their type.
 */
export type ProcessPart =
  | { kind: 'reasoning'; key: string; text: string; at?: string }
  | { kind: 'note'; key: string; text: string; at?: string }
  | { kind: 'tool'; key: string; toolId: string }

export type UIMessage =
  | {
      kind: 'user'
      id: string
      content: string
      createdAt: string
      /** Internal continuation prompt; rendered as a compact marker. */
      control?: boolean
      images?: string[]
      references?: string[]
    }
  | {
      kind: 'assistant'
      id: string
      content: string
      reasoning?: string
      runId?: string
      createdAt: string
      /** Plan snapshot produced by this turn, if any. */
      plan?: Plan
      /** 分批计划终态快照：只挂在分批链最后一批的结果上。 */
      batches?: BatchPlan
    }
  | {
      kind: 'process'
      id: string
      runId?: string
      text: string[]
      reasoning: string[]
      tools: ToolView[]
      /** Chronological order of `text`/`reasoning`/`tools`; derived when absent. */
      parts?: ProcessPart[]
      compacted?: string
      error?: string
      live?: boolean
      /** Run start, so a live box can count how long it has been working. */
      startedAt?: number
      /** Steps this box has not loaded yet; expanding it fetches them. */
      pending?: { stepCount: number; toolCount: number; failed: number }
    }

export interface LiveRun {
  runId: string
  sessionId: string
  content: string
  /**
   * The run's answer, once it has been recognised as one. Text that arrives
   * afterwards belongs to the process: a model that writes its report and then
   * appends a verification recap used to replace the answer on screen, so the
   * reader ended up looking at the recap and calling it the conclusion. The
   * answer is frozen here and the late text goes to the step box instead.
   */
  answer?: string
  /**
   * Tool calls seen since the answer was frozen. A report followed by more than
   * one further call is a mid-run checkpoint, not the conclusion, so the frozen
   * text goes back into the process and the run may pick a later answer.
   */
  answerCalls?: number
  /** Where a released answer belongs in `parts`, so it stays in reading order. */
  answerAt?: number
  reasoning: string
  processText: string[]
  processReasoning: string[]
  tools: ToolView[]
  /** Chronological order of the live process entries. */
  parts?: ProcessPart[]
  compacted?: string
  error?: string
  step: number
  startedAt: number
  status: 'running' | 'done'
}

const READ_TOOLS = new Set([
  'read_file',
  'get_file_info',
  'search_files',
  'git',
  // 旧名保留：历史会话记录里的 git_status / git_diff / git_log 仍按只读展示。
  'git_status',
  'git_diff',
  'git_log',
  'explore',
])

const CONTROL_TOOLS = new Set([
  'remember',
  'update_plan',
  'add_todo',
  'schedule_task',
  'propose_self_update',
])

export function inferRisk(name: string): ToolRisk {
  if (READ_TOOLS.has(name)) return 'read'
  if (name === 'run_command') return 'exec'
  if (CONTROL_TOOLS.has(name)) return 'control'
  return 'write'
}

export function createToolView(call: ToolCall, risk?: ToolRisk, at?: string): ToolView {
  return {
    id: call.id,
    name: call.name,
    args: call.arguments ?? {},
    risk: risk ?? inferRisk(call.name),
    status: 'running',
    at: at ?? new Date().toISOString(),
  }
}

export function summarizeTool(tool: ToolView): string {
  const args = tool.args
  const text = (value: unknown): string =>
    typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)
  // argv 形式的工具：command + args 拼成一行完整命令行，否则只显示可执行名。
  const commandLine = (): string => {
    const base = text(args['command'])
    const extra = Array.isArray(args['args']) ? args['args'].map((one) => String(one)) : []
    return [base, ...extra].filter(Boolean).join(' ')
  }
  switch (tool.name) {
    case 'read_file': {
      const batch = Array.isArray(args['paths'])
        ? (args['paths'] as unknown[]).filter((one): one is string => typeof one === 'string')
        : []
      if (batch.length > 0) return t("{v1} 个文件", { v1: batch.length })
      return text(args['path'])
    }
    case 'write_file':
      return text(args['path'])
    case 'apply_patch': {
      const edits = Array.isArray(args['edits']) ? args['edits'].length : 0
      return t("{v1}{v2}", { v1: text(args['path']), v2: edits ? t(" · {v1} 处修改", { v1: edits }) : '' })
    }
    case 'search_files':
      return `"${text(args['pattern'])}"${args['path'] ? ` · ${text(args['path'])}` : ''}`
    case 'explore':
      return t("只读探索：{v1}", { v1: text(args['task']) })
    case 'run_command':
      return commandLine()
    case 'run_shell':
      return text(args['command'])
    case 'start_process': {
      // 命令本身就是读者要看的摘要：拼成一行命令行，别把参数表 JSON 化。
      const command = commandLine()
      const label = text(args['label'])
      return label && command ? `${label} · ${command}` : label || command
    }
    case 'remote_ssh': {
      const host = text(args['hostId'])
      const command = text(args['command'])
      return host && command ? t("远程终端 {v1} · {v2}", { v1: host, v2: command }) : command || host
    }
    case 'run_e2e': {
      const file = text(args['file'])
      const grep = text(args['grep'])
      const target = [file, grep ? `"${grep}"` : ''].filter(Boolean).join(' · ')
      return target ? t("端到端测试 · {v1}", { v1: target }) : t("端到端测试")
    }
    case 'drive_run': {
      const recipe = text(args['recipe'])
      if (recipe) return recipe
      const steps = Array.isArray(args['steps']) ? args['steps'].length : 0
      return steps > 0 ? t("{v1} 项步骤", { v1: steps }) : commandLine() || t("调用工具")
    }
    case 'drive_probe': {
      const target =
        text(args['url']) ||
        text(args['command']) ||
        text(args['processName']) ||
        (args['port'] !== undefined ? `:${text(args['port'])}` : '')
      return target || t("调用工具")
    }
    case 'read_process_output':
      return t("读取进程输出 · {v1}", { v1: text(args['id']) })
    case 'stop_process':
      return t("停止进程 · {v1}", { v1: text(args['id']) })
    case 'list_processes':
      return t("列出长驻进程")
    case 'git': {
      const action = text(args['action']) || 'status'
      if (action === 'diff') {
        return text(args['path']) || (args['staged'] ? t("已暂存改动") : t("未暂存改动"))
      }
      if (action === 'log') return t("最近 {v1} 条提交", { v1: text(args['limit']) || 10 })
      return t("工作区状态")
    }
    case 'git_status':
      return t("工作区状态")
    case 'git_diff':
      return text(args['path']) || (args['staged'] ? t("已暂存改动") : t("未暂存改动"))
    case 'git_log':
      return t("最近 {v1} 条提交", { v1: text(args['limit']) || 10 })
    case 'remember':
      return text(args['content'])
    case 'update_plan':
      return text(args['goal'])
    case 'add_todo': {
      const items = Array.isArray(args['items']) ? args['items'] : []
      const first = text(items[0])
      return items.length > 1 ? `${first} +${items.length - 1}` : first
    }
    case 'schedule_task': {
      const action = text(args['action'])
      const when =
        args['kind'] === 'interval'
          ? t('每 {v1} 分钟', { v1: text(args['intervalMinutes']) || 60 })
          : args['kind'] === 'daily'
            ? t('每天 {v1}', { v1: text(args['timeOfDay']) })
            : args['delayMinutes'] !== undefined
              ? t('{v1} 分钟后', { v1: text(args['delayMinutes']) })
              : ''
      return [
        action === 'add' ? t('定时任务') : '',
        when,
        text(args['content']) || text(args['taskId']),
      ]
        .filter(Boolean)
        .join(' · ')
    }
    case 'propose_self_update':
      return text(args['title'])
    case 'pilot_app': {
      const action = text(args['action'])
      const target = text(args['workspacePath']) || text(args['targetPath'])
      if (action === 'delete-workspace') {
        return t("移除工作区 {v1}{v2}", {
          v1: target || '—',
          v2: args['deleteFiles'] === true ? t("（并删除磁盘目录）") : t("（只移除登记，不删磁盘文件）"),
        })
      }
      return target ? `${action} ${target}` : action
    }
    case 'get_file_info':
      return text(args['path'])
    default:
      return Object.keys(args).length > 0 ? JSON.stringify(args) : t("调用工具")
  }
}

function attachToolResult(
  tool: ToolView,
  result: ToolResult,
  isError?: boolean,
): void {
  tool.result = result
  // 用户暂停/停止打断的调用不是失败：红色报错会让人以为任务出了故障。
  tool.status = result.interrupted
    ? 'interrupted'
    : isError || !result.ok
      ? 'error'
      : 'ok'
  // 结果自带耗时优先；已存的（含估算值）不被一次没带耗时的结果抹掉。
  if (result.durationMs != null) {
    tool.durationMs = result.durationMs
    tool.durationEstimated = false
  }
}

/**
 * 旧记录里每步耗时的下限与上限。低于下限的估算值不显示：本地工具常常几毫秒
 * 就完事，给一整列 `≈0ms` 只会添乱；上限防的是跨天记录算出几十小时。
 */
const ESTIMATE_MIN_MS = 200
const ESTIMATE_MAX_MS = 30 * 60_000

function estimateStepMs(issuedAt: number, doneAt: string): number | undefined {
  if (!Number.isFinite(issuedAt) || issuedAt <= 0) return undefined
  const done = new Date(doneAt).getTime()
  if (Number.isNaN(done)) return undefined
  const elapsed = done - issuedAt
  if (elapsed < ESTIMATE_MIN_MS || elapsed > ESTIMATE_MAX_MS) return undefined
  return elapsed
}

// Shared with the loop: the renderer decides which chunk to show as the answer,
// the loop decides whether a run has already delivered one. Imported for local
// use and re-exported so existing imports keep working.
import { isDeliverableText } from '../../shared/deliverable'

export { isDeliverableText }

/** Where each run's last step sits (a tool result or a tool-calling turn). */
function lastStepIndexes(messages: StoredMessage[]): Map<string, number> {
  const out = new Map<string, number>()
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (!message.runId) continue
    const isStep =
      message.role === 'tool' ||
      (message.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0)
    if (isStep) out.set(message.runId, index)
  }
  return out
}

/**
 * How many further tool calls a report may still have ahead of it in its run
 * before it counts as a mid-run checkpoint instead of the conclusion.
 *
 * A few calls are ordinary close-out work - verify a number with one more
 * read, update the plan, delete a temporary script - and the report above them
 * is still the answer. The bar used to be two calls, and a real run that wrote
 * its `## 结果` report and then spent three closing calls checking it lost the
 * answer slot: the report became a folded note and a later `## 逐项收尾` recap
 * was shown as the conclusion. A checkpoint that really was written mid-run is
 * followed by a long stretch of work (the case behind this rule had 100+ calls
 * after it), so eight further calls - the stall threshold the loop already uses
 * in `step-budget.ts` - separate the two without demoting a closing check.
 *
 * A run can also write several report-shaped blocks inside that stretch - four
 * `## 结果` rewrites in a row, the last one shorter than the first. The newest
 * outcome report is the final answer; only a closing/recap heading (see
 * `isConclusionReport`) stays in the process.
 */
const REPORT_CHECKPOINT_CALLS = 8

/**
 * Whether a report-shaped block announces itself as the run's outcome.
 *
 * A run often writes several report-shaped blocks: an intermediate `## 复盘`,
 * the `## 逐项收尾` that only adds validation detail to the answer above it,
 * and a final `## 结果` that rewrites the whole conclusion. The heading decides
 * which one may take the answer slot: a closing, recap or status heading stays
 * in the process; any other heading (结果、结论、验证结果、逐项结论 …) points at an
 * outcome. A block without a markdown heading does not qualify on its own.
 */
const SUPPLEMENT_REPORT_HEADING =
  /收尾|收口|补充|复盘|复查|复核|核对|校验|状态|清单|待办|未验证|进度|修正|更新|记录|后续|下一步/
export function isConclusionReport(text: string): boolean {
  const heading = /^#{1,6}\s+(.+)$/m.exec(text)
  if (!heading) return false
  return !SUPPLEMENT_REPORT_HEADING.test(heading[1]!.trim())
}

/** Tool calls of the same run that still come after each message. */
function callsAfterEach(messages: StoredMessage[]): number[] {
  const after = new Array<number>(messages.length).fill(0)
  const ahead = new Map<string, number>()
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    const runId = message.runId
    if (!runId) continue
    after[index] = ahead.get(runId) ?? 0
    const calls = message.role === 'assistant' ? (message.toolCalls?.length ?? 0) : 0
    if (calls > 0) ahead.set(runId, (ahead.get(runId) ?? 0) + calls)
  }
  return after
}

/**
 * The assistant messages that are this turn's outcome rather than its process.
 *
 * Position covers the common case: text after the run's last step is the answer.
 * Position alone is not enough, because a model often writes the whole report and
 * *then* removes its temporary scripts or closes a process. Judging by position
 * alone pushed that report into the collapsed execution box and left the reader
 * with only the closing sentence, so a report-shaped chunk counts as an answer
 * wherever it sits in the run.
 *
 * Only the *first* such chunk of a run is its answer, and once a run has an answer
 * nothing it says afterwards is one. The live view follows the same rule
 * (`appendLiveProcessText`), so a run shows one conclusion while it streams and
 * one conclusion after a reload; before this, a short closing sentence was an
 * answer block in the transcript but extra text under the answer while streaming.
 *
 * A report that the run keeps working after is the exception: a 782-character
 * `## 复盘` written before 100 more tool calls locked the answer slot, and the
 * run's real conclusion (2305 characters, table included) was demoted to a note
 * inside the collapsed box - the reader saw the whole result as one line of
 * process. So a report with a long stretch of work after it (`REPORT_CHECKPOINT_CALLS`)
 * does not claim the slot, and a later report can. A few closing calls - verify
 * one number, update the plan, delete a temporary script - are still allowed to
 * sit under the report, which is the common case.
 */
export function answerMessageIds(messages: StoredMessage[]): Set<string> {
  const lastStep = lastStepIndexes(messages)
  const workAfter = callsAfterEach(messages)
  const out = new Set<string>()
  // The report that owns the answer slot of each run, decided up front so that
  // a rewritten conclusion replaces the earlier one and a closing recap never
  // does. First pass: every run's last outcome report, or its first report when
  // none of them announces an outcome.
  const reportAt = new Map<string, number>()
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.role !== 'assistant') continue
    const body = message.content ?? ''
    if (!body.trim() || !isDeliverableText(body)) continue
    const runId = message.runId
    if (!runId) {
      out.add(message.id)
      continue
    }
    if ((workAfter[index] ?? 0) >= REPORT_CHECKPOINT_CALLS) continue
    const current = reportAt.get(runId)
    if (current === undefined || isConclusionReport(body)) reportAt.set(runId, index)
  }
  // Second pass: everything else - a short closing line, or a report that is
  // not this run's answer - stays part of the process.
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.role !== 'assistant') continue
    const body = message.content ?? ''
    if (!body.trim()) continue
    const calls = message.toolCalls?.length ?? 0
    const runId = message.runId
    if (isDeliverableText(body)) {
      if (runId && reportAt.get(runId) === index) out.add(message.id)
      continue
    }
    const midRun = Boolean(runId) && (lastStep.get(runId!) ?? -1) > index
    if (!calls && !midRun && !(runId && reportAt.has(runId))) out.add(message.id)
  }
  return out
}

/**
 * Convert persisted messages into display blocks. Consecutive tool activity for
 * a run collapses into a single process block.
 */
export function buildTranscript(messages: StoredMessage[]): UIMessage[] {
  const out: UIMessage[] = []
  let process: Extract<UIMessage, { kind: 'process' }> | null = null
  let tools = new Map<string, ToolView>()
  let partSeq = 0
  // 记录「本批调用是什么时候发出去的」，给没有存耗时的旧记录做估算用。
  let issuedAt = 0
  let issuedRunId: string | undefined

  // A note written in the middle of a run (before another tool call of the same
  // run) is part of the process; a note after the last step is the answer.
  // Without this an assistant note split one run into one collapsed box per
  // note, so a 24-turn conversation showed dozens of execution boxes instead of
  // 24. `answerMessageIds` also lifts a report-shaped chunk that was written
  // before the run's closing cleanup.
  const answers = answerMessageIds(messages)

  const startProcess = (runId?: string): Extract<UIMessage, { kind: 'process' }> => {
    const block: Extract<UIMessage, { kind: 'process' }> = {
      kind: 'process',
      id: `process-${runId ?? 'run'}-${out.length}`,
      runId,
      text: [],
      reasoning: [],
      tools: [],
      parts: [],
    }
    out.push(block)
    process = block
    tools = new Map()
    return block
  }

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.role === 'user') {
      process = null
      tools = new Map()
      const images = message.images ?? []
      const references = message.references ?? []
      // 只发了文件、正文为空的指令也是用户说过的一句话：带 references 的就要显示，
      // 否则会在会话里整条消失。
      if (message.content.trim() || images.length > 0 || references.length > 0) {
        out.push({
          kind: 'user',
          id: message.id,
          content: message.content,
          createdAt: message.createdAt,
          ...(message.control ? { control: true } : {}),
          ...(images.length > 0 ? { images } : {}),
          ...(references.length > 0 ? { references } : {}),
        })
      }
      continue
    }

    if (message.role === 'assistant') {
      const calls = message.toolCalls ?? []
      const reasoning = message.reasoning ?? ''

      // This message is the turn's outcome: show it in the dialogue and end the
      // execution box here. Its own tool calls (a report written in the same
      // message as its closing cleanup) go into a fresh box after the answer.
      if (answers.has(message.id)) {
        process = null
        tools = new Map()
        if (message.content.trim() || reasoning.trim()) {
          out.push({
            kind: 'assistant',
            id: message.id,
            content: message.content,
            ...(message.reasoning ? { reasoning: message.reasoning } : {}),
            ...(message.runId ? { runId: message.runId } : {}),
            ...(message.plan ? { plan: message.plan } : {}),
            ...(message.batches ? { batches: message.batches } : {}),
            createdAt: message.createdAt,
          })
        }
        if (calls.length === 0) continue
        issuedAt = new Date(message.createdAt).getTime()
        issuedRunId = message.runId
        process = startProcess(message.runId)
        for (const call of calls) {
          const tool = createToolView(call, undefined, message.createdAt)
          process.tools.push(tool)
          process.parts!.push({ kind: 'tool', key: tool.id, toolId: tool.id })
          tools.set(call.id, tool)
        }
        continue
      }

      // Everything below is narration: a step that calls tools, or a sentence
      // written before the run's last step.
      if (!process || (message.runId && process.runId && message.runId !== process.runId)) {
        process = startProcess(message.runId)
      }
      if (reasoning.trim()) {
        process.reasoning.push(reasoning)
        process.parts!.push({
          kind: 'reasoning',
          key: `r-${partSeq++}`,
          text: reasoning,
          at: message.createdAt,
        })
      }
      if (message.content.trim()) {
        process.text.push(message.content)
        process.parts!.push({
          kind: 'note',
          key: `n-${partSeq++}`,
          text: message.content,
          at: message.createdAt,
        })
      }
      if (calls.length > 0) {
        issuedAt = new Date(message.createdAt).getTime()
        issuedRunId = message.runId
      }
      for (const call of calls) {
        const tool = createToolView(call, undefined, message.createdAt)
        process.tools.push(tool)
        process.parts!.push({ kind: 'tool', key: tool.id, toolId: tool.id })
        tools.set(call.id, tool)
      }
      continue
    }

    if (message.role === 'tool') {
      const tool = message.toolCallId ? tools.get(message.toolCallId) : undefined
      // 旧记录：中断标记是后来才加的，之前落盘的是 `ERROR: Run cancelled`。
      // 不认这种写法的话，翻看历史会话依然是一片红色报错。
      const legacyCancelled = /^ERROR: Run cancelled\b/.test(message.content)
      const interrupted = message.interrupted === true || legacyCancelled
      const legacyOutput = legacyCancelled
        ? message.content
            .trim()
            .replace(/^ERROR: Run cancelled\b/, '')
            .trim()
            .replace(/^\(no output\)$/, '')
            .trim()
        : ''
      const result: ToolResult = {
        ok: !message.isError,
        output: legacyCancelled ? legacyOutput : message.content,
        ...(message.isError && !interrupted ? { error: message.content } : {}),
        ...(interrupted ? { interrupted: true } : {}),
        // Saved with the message by the loop; without it a replayed step would
        // show a name and an outcome but no duration.
        ...(typeof message.durationMs === 'number' ? { durationMs: message.durationMs } : {}),
      }
      if (tool) {
        attachToolResult(tool, result, message.isError)
        // 旧记录：没存耗时，用消息时间差补一个并标为估算。
        if (tool.durationMs == null && issuedRunId === message.runId) {
          const estimated = estimateStepMs(issuedAt, message.createdAt)
          if (estimated !== undefined) {
            tool.durationMs = estimated
            tool.durationEstimated = true
          }
        }
      } else if (process) {
        const estimated =
          issuedRunId === message.runId ? estimateStepMs(issuedAt, message.createdAt) : undefined
        const tool: ToolView = {
          id: message.toolCallId ?? message.id,
          name: message.name ?? 'tool',
          args: {},
          risk: inferRisk(message.name ?? ''),
          status: interrupted ? 'interrupted' : message.isError ? 'error' : 'ok',
          result,
          ...(result.durationMs != null
            ? { durationMs: result.durationMs }
            : estimated !== undefined
              ? { durationMs: estimated, durationEstimated: true }
              : {}),
          at: message.createdAt,
        }
        process.tools.push(tool)
        process.parts?.push({ kind: 'tool', key: tool.id, toolId: tool.id })
      }
    }
  }

  return out.filter(
    (entry) =>
      entry.kind !== 'process' ||
      entry.tools.length > 0 ||
      entry.text.some((part) => part.trim()) ||
      entry.reasoning.some((part) => part.trim()),
  )
}

/**
 * Put the execution runs a dialogue page skipped back into the timeline as
 * collapsed placeholders. A placeholder carries only counts, so an old run
 * costs a few bytes until the reader expands it.
 *
 * A run is placed after the dialogue message it follows and nowhere else: an
 * anchor that is not on screen means the run belongs to an earlier window the
 * reader has not scrolled to, so stacking those placeholders on top would show
 * a wall of execution boxes above the conversation.
 */
export function withPendingProcesses(
  blocks: UIMessage[],
  processes: SessionProcessSummary[],
): UIMessage[] {
  if (processes.length === 0) return blocks
  const loaded = new Set<string>()
  for (const block of blocks) {
    if (block.kind === 'process' && block.runId && !block.pending) loaded.add(block.runId)
  }
  const pending = processes.filter((entry) => !loaded.has(entry.runId))
  if (pending.length === 0) return blocks
  const out = [...blocks]
  // Newest first while splicing so runs that share one anchor keep their order.
  for (const summary of [...pending].reverse()) {
    const anchor = summary.afterId ? out.findIndex((block) => block.id === summary.afterId) : -1
    if (anchor < 0) continue
    out.splice(anchor + 1, 0, {
      kind: 'process',
      id: `pending-${summary.runId}`,
      runId: summary.runId,
      text: [],
      reasoning: [],
      tools: [],
      parts: [],
      pending: {
        stepCount: summary.stepCount,
        toolCount: summary.toolCount,
        failed: summary.failed,
      },
    })
  }
  return out
}

/**
 * Runs whose execution steps are already part of `messages`.
 *
 * A run id is not proof of that: stored user messages (and answers) carry the
 * id of the run they belong to, so counting every message with a run id marked
 * every run as loaded and dropped every placeholder - the reader then saw a
 * dialogue whose execution boxes could never be opened. Only a tool result or
 * a tool-calling turn is a step.
 */
export function runsWithSteps(messages: StoredMessage[]): Set<string> {
  const out = new Set<string>()
  for (const message of messages) {
    if (!message.runId) continue
    const isStep =
      message.role === 'tool' ||
      (message.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0)
    if (isStep) out.add(message.runId)
  }
  return out
}

/** Runs whose exchange the reader already sees in full: a question and its answer. */
export function runsWithAnswer(messages: StoredMessage[]): Set<string> {
  const answers = answerMessageIds(messages)
  const out = new Set<string>()
  for (const message of messages) {
    if (!message.runId || message.role !== 'assistant') continue
    if (!answers.has(message.id)) continue
    out.add(message.runId)
  }
  return out
}

/**
 * Runs that deserve a collapsed box of their own after paging back.
 *
 * Paging a conversation returns the questions and the answers and leaves their
 * execution steps behind. Giving every one of those runs a "not loaded yet"
 * box buries the dialogue under a stack of grey placeholders - one per turn,
 * growing with every scroll. A run that finished normally does not need that
 * box: its answer is the outcome the reader asked for. A run that stopped
 * without an answer (interrupted, failed, still working) is exactly the case
 * where the box is all that is left, so only those keep one.
 */
export function processPlaceholders(
  reported: readonly SessionProcessSummary[],
  messages: StoredMessage[],
): SessionProcessSummary[] {
  if (reported.length === 0) return []
  const answered = runsWithAnswer(messages)
  return reported.filter((entry) => !answered.has(entry.runId))
}

/**
 * Merge the runs a page reported as placeholders with the ones already on
 * screen. A run whose steps are in the loaded transcript is dropped: the box
 * is real content now, and putting it back would show the same run twice.
 */
export function mergePendingProcesses(
  previous: SessionProcessSummary[],
  incoming: SessionProcessSummary[],
  loadedRunIds: ReadonlySet<string>,
): SessionProcessSummary[] {
  const out: SessionProcessSummary[] = []
  const seen = new Set<string>()
  for (const entry of [...previous, ...incoming]) {
    if (loadedRunIds.has(entry.runId) || seen.has(entry.runId)) continue
    seen.add(entry.runId)
    out.push(entry)
  }
  return out
}

/** Steps the reader already opened for one run, kept for the session's lifetime. */
export interface CachedRun {
  /** Dialogue message the run follows, when it was known at load time. */
  afterId?: string
  messages: StoredMessage[]
}

/**
 * Splice the runs a reader already opened back into a freshly loaded
 * transcript. Only runs whose anchor is on screen are restored: those are the
 * ones sitting inside the window, and putting them back keeps the box the
 * reader read instead of a "not loaded yet" placeholder. A run whose anchor is
 * gone belongs to an earlier window and stays out, so reopening a conversation
 * never grows a stack of boxes above its first message.
 */
export function restoreCachedRuns(
  messages: StoredMessage[],
  cached: ReadonlyMap<string, CachedRun>,
): StoredMessage[] {
  if (cached.size === 0) return messages
  const known = new Set(messages.map((message) => message.id))
  const anchored = new Map<number, StoredMessage[]>()
  const runs = [...cached.values()].sort(
    (left, right) => firstTime(left) - firstTime(right),
  )
  for (const entry of runs) {
    const fresh = entry.messages.filter((message) => !known.has(message.id))
    if (fresh.length === 0) continue
    const anchor = entry.afterId
      ? messages.findIndex((message) => message.id === entry.afterId)
      : -1
    if (anchor < 0) continue
    const bucket = anchored.get(anchor)
    if (bucket) bucket.push(...fresh)
    else anchored.set(anchor, fresh)
    for (const step of fresh) known.add(step.id)
  }
  // Newest anchor first, so an earlier insertion never shifts a later index.
  let out = messages
  for (const position of [...anchored.keys()].sort((left, right) => right - left)) {
    out = [...out.slice(0, position + 1), ...anchored.get(position)!, ...out.slice(position + 1)]
  }
  return out
}

function firstTime(entry: CachedRun): number {
  const stamp = entry.messages[0]?.createdAt
  const time = stamp ? Date.parse(stamp) : Number.NaN
  return Number.isFinite(time) ? time : 0
}

/**
 * Insert one run's stored steps after the dialogue message they follow. The
 * dialogue page holds only user/answer messages, so the steps are spliced back
 * in instead of replacing the transcript. When the anchor is gone the steps
 * still land in transcript order, on the first message written after them.
 */
export function insertProcessMessages(
  messages: StoredMessage[],
  incoming: StoredMessage[],
  afterId?: string,
): StoredMessage[] {
  const existing = new Set(messages.map((message) => message.id))
  const fresh = incoming.filter((message) => !existing.has(message.id))
  if (fresh.length === 0) return messages
  const anchor = afterId ? messages.findIndex((message) => message.id === afterId) : -1
  const index = anchor >= 0 ? anchor + 1 : timeIndex(messages, fresh[0])
  return [...messages.slice(0, index), ...fresh, ...messages.slice(index)]
}

/** First message written after `stamp`, or the end when the steps are newest. */
function timeIndex(messages: StoredMessage[], step: StoredMessage | undefined): number {
  const stamp = step?.createdAt
  if (!stamp) return messages.length
  const after = messages.findIndex((message) => message.createdAt > stamp)
  return after < 0 ? messages.length : after
}

/** Plain-text transcript for copying the whole conversation. */
export function transcriptText(messages: StoredMessage[]): string {
  const parts: string[] = []
  for (const message of messages) {
    if (message.role === 'user' && !message.control) {
      if (message.content.trim()) parts.push(t("## 我\n{v1}", { v1: message.content.trim() }))
      if (message.images?.length) parts.push(t("（附带 {v1} 张图片）", { v1: message.images.length }))
      if (message.references?.length) {
        const names = message.references.map(
          (path) => path.replace(/\\/g, '/').split('/').filter(Boolean).pop() || path,
        )
        parts.push(t("（参照项目：{v1}）", { v1: names.join('、') }))
      }
      continue
    }
    if (message.role === 'assistant') {
      if (message.content.trim()) parts.push(`## Pilot\n${message.content.trim()}`)
      for (const call of message.toolCalls ?? []) {
        const args = JSON.stringify(call.arguments ?? {})
        parts.push(t("> 调用 {v1} {v2}", { v1: call.name, v2: args.length > 400 ? `${args.slice(0, 400)}…` : args }))
      }
      continue
    }
    if (message.role === 'tool' && message.content.trim()) {
      const body = message.content.trim()
      parts.push(
        t("> {v1} {v2}\n{v3}", { v1: message.name ?? 'tool', v2: message.isError ? t("失败") : t("完成"), v3: body.length > 4_000 ? `${body.slice(0, 4_000)}…` : body }),
      )
    }
  }
  return parts.join('\n\n')
}

/**
 * Text the answer area should show for a run that is still streaming.
 *
 * Once the answer is frozen the answer area never changes again: everything the
 * model writes afterwards is process (see `appendLiveProcessText`), which is
 * also where the stored transcript puts it. Showing a closing line here used to
 * cost more than it gave: the first few frames of a verification recap are too
 * short to read as a report, so they appeared under the answer and then vanished
 * when the text grew past the threshold — the reader watched a second conclusion
 * appear, disappear and reappear in the step box.
 */
export function liveAnswerText(live: LiveRun | undefined): string {
  if (!live) return ''
  if (live.answer?.trim()) return live.answer
  return live.content
}

const LIVE_NOTE_PREFIX = 'live-note-'

/**
 * Fold one streamed delta into a live run.
 *
 * Kept here rather than inside the renderer's event handler so the branching is
 * testable: before the answer is frozen the text is the answer in progress, and
 * after it the text grows the process box. Text must never be buffered invisibly
 * in either case, or the reader watches a run that stopped moving.
 */
export function applyLiveDelta(
  live: LiveRun,
  delta: { text?: string; reasoning?: string },
): LiveRun {
  const withText = delta.text
    ? live.answer
      ? appendLiveProcessText(live, delta.text)
      : { ...live, content: live.content + delta.text }
    : live
  return delta.reasoning ? appendLiveReasoning(withText, delta.reasoning) : withText
}

/**
 * Append streamed thinking to the live run's process parts.
 *
 * Thinking used to live in a block of its own above the answer, which appeared
 * when the model started thinking and vanished the moment the step settled - the
 * transcript moved up and down under the reader's eyes on every step. Writing the
 * text into the step box instead keeps it where the rest of the work is, and the
 * folded row only ever shows its first line, so a growing stream cannot change
 * the height of the page.
 *
 * The part key is derived from the step, not from the tool call that ends it: the
 * block is created by the first delta of the step and keeps its identity until
 * the run ends, so React updates the row instead of remounting it.
 */
export function appendLiveReasoning(live: LiveRun, text: string, at?: string): LiveRun {
  if (!text) return live
  const key = `r-${live.step}`
  const parts = live.parts ?? []
  const last = parts[parts.length - 1]
  const reasoning = live.reasoning + text
  if (last && last.kind === 'reasoning' && last.key === key) {
    return {
      ...live,
      reasoning,
      parts: [...parts.slice(0, -1), { ...last, text: last.text + text }],
    }
  }
  return {
    ...live,
    reasoning,
    parts: [
      ...parts,
      { kind: 'reasoning', key, text, at: at ?? new Date().toISOString() },
    ],
  }
}

/**
 * Append text to the live process box, growing the last streaming note.
 *
 * Called for every delta that arrives after the run's answer is frozen. The
 * answer area stays still and the text is visible while it arrives, instead of
 * being buffered invisibly until the next tool call settles the message.
 */
export function appendLiveProcessText(live: LiveRun, text: string): LiveRun {
  if (!text) return live
  const parts = live.parts ?? []
  const last = parts[parts.length - 1]
  if (last && last.kind === 'note' && last.key.startsWith(LIVE_NOTE_PREFIX)) {
    const merged = [...parts.slice(0, -1), { ...last, text: last.text + text }]
    const processText =
      live.processText.length > 0
        ? [...live.processText.slice(0, -1), live.processText[live.processText.length - 1]! + text]
        : [text]
    return { ...live, parts: merged, processText }
  }
  return {
    ...live,
    parts: [...parts, { kind: 'note', key: `${LIVE_NOTE_PREFIX}${live.step}`, text }],
    processText: [...live.processText, text],
  }
}

/**
 * Close the text that is currently streaming into a live run.
 *
 * Called when a message ends: the first report-shaped text becomes the run's
 * answer, and a closing recap stays in the process - a run that wrote its
 * conclusion and then appended a verification recap used to show two equally
 * formatted conclusions on screen, and the reader could not tell which one was
 * the answer. A short closing line stays in the answer area because the stored
 * transcript keeps it there too.
 *
 * A later outcome report replaces the frozen answer (`isConclusionReport`): a
 * run that rewrites its `## 结果` after a few closing calls has written a new
 * final answer, and `answerMessageIds` gives the slot to that last report too.
 * The earlier answer keeps its place in the process box (`answerAt`).
 *
 * A message boundary caused by a truncated answer (`freeze: false`) must not
 * freeze a half-written report: the loop re-sends the partial answer, and the
 * continuation would then be stranded in the step box.
 */
export function settleLiveAnswer(
  live: LiveRun,
  key: string,
  options?: { freeze?: boolean },
): LiveRun {
  const text = live.content.trim() ? live.content : ''
  if (!text) return live
  const freeze = options?.freeze !== false
  const report = isDeliverableText(text)
  if (!live.answer) {
    return freeze && report ? { ...live, answer: text, content: '' } : live
  }
  if (!report) return live
  if (!freeze || !isConclusionReport(text)) {
    return {
      ...live,
      content: '',
      processText: [...live.processText, text],
      parts: [...(live.parts ?? []), { kind: 'note', key, text }],
    }
  }
  // The run rewrote its conclusion: the earlier answer goes back into the
  // process at the point where it appeared, the newest report takes the slot.
  const previous = live.answer
  const parts = live.parts ?? []
  const at = Math.min(Math.max(live.answerAt ?? parts.length, 0), parts.length)
  const moved: ProcessPart[] = [
    ...parts.slice(0, at),
    { kind: 'note', key: `${key}-previous`, text: previous },
    ...parts.slice(at),
  ]
  return {
    ...live,
    answer: text,
    answerCalls: 0,
    answerAt: moved.length,
    content: '',
    processText: [...live.processText, previous],
    parts: moved,
  }
}

/**
 * Put a frozen answer back into the process because the run kept working.
 *
 * The text keeps its place in reading order (`answerAt`), so the released report
 * appears before whatever the run wrote afterwards instead of landing under it.
 */
export function releaseLiveAnswer(live: LiveRun, key: string): LiveRun {
  const text = live.answer
  if (!text) return live
  const parts = live.parts ?? []
  const at = Math.min(Math.max(live.answerAt ?? parts.length, 0), parts.length)
  return {
    ...live,
    answer: undefined,
    answerCalls: 0,
    answerAt: undefined,
    content: '',
    processText: [...live.processText, text],
    parts: [...parts.slice(0, at), { kind: 'note', key, text }, ...parts.slice(at)],
  }
}

/**
 * Update the live answer once a tool call closes the message that preceded it.
 *
 * The stored transcript treats a report with a long stretch of further calls of
 * its run as a mid-run checkpoint (see `answerMessageIds`), so the live view has to give
 * that slot up too - otherwise the answer area shows the checkpoint while the run
 * streams and the real conclusion only appears after the reload. The call that
 * froze the answer does not count: it is the boundary that ended that message.
 */
export function trackAnswerCall(
  before: LiveRun,
  settled: LiveRun,
  key: string,
): LiveRun {
  if (!settled.answer) return settled
  if (!before.answer || before.answer !== settled.answer) {
    return {
      ...settled,
      answerCalls: 0,
      answerAt: settled.answerAt ?? (settled.parts ?? []).length,
    }
  }
  const calls = (before.answerCalls ?? 0) + 1
  const released = { ...settled, answerCalls: calls, answerAt: before.answerAt }
  return calls >= REPORT_CHECKPOINT_CALLS ? releaseLiveAnswer(released, key) : released
}

export function emptyLiveRun(sessionId: string): LiveRun {
  return {
    runId: '',
    sessionId,
    content: '',
    reasoning: '',
    processText: [],
    processReasoning: [],
    tools: [],
    parts: [],
    step: 0,
    startedAt: Date.now(),
    status: 'running',
  }
}

export function liveProcess(
  live: LiveRun | undefined,
  showReasoning = true,
): Extract<UIMessage, { kind: 'process' }> | null {
  if (!live) return null
  const hasTools = live.tools.length > 0
  const hasText = live.processText.some((part) => part.trim())
  // Thinking that has not yet been claimed by a tool call lives only in the
  // parts (and in `reasoning`), so the box has to open on it: the reader asked
  // to see thinking inside the step box, not in a separate block that flickers.
  // 设置里关掉思考显示时，思考不算「让过程盒出现」的内容：否则会先闪出一个
  // 只有思考、又被过滤成空白的盒子。
  const hasReasoning =
    showReasoning &&
    (live.processReasoning.some((part) => part.trim()) ||
      (live.parts ?? []).some((part) => part.kind === 'reasoning' && part.text.trim()))
  if (!hasTools && !hasText && !hasReasoning && !live.compacted && !live.error) return null
  return {
    kind: 'process',
    id: `live-process-${live.runId}`,
    runId: live.runId,
    text: live.processText,
    reasoning: live.processReasoning,
    tools: live.tools,
    parts: live.parts ?? [],
    ...(live.compacted ? { compacted: live.compacted } : {}),
    ...(live.error ? { error: live.error } : {}),
    startedAt: live.startedAt,
    live: true,
  }
}

/**
 * Newest `limit` steps of a process block plus how many older ones are hidden.
 * The collapsed execution box shows only these.
 */
export function recentProcessParts(
  process: Extract<UIMessage, { kind: 'process' }>,
  limit: number,
  /** 已经按显示开关筛过的步骤；缺省用整轮步骤。 */
  source?: ProcessPart[],
): { parts: ProcessPart[]; hidden: number } {
  const all = source ?? processParts(process)
  const hidden = Math.max(0, all.length - Math.max(0, limit))
  return { parts: hidden > 0 ? all.slice(hidden) : all, hidden }
}

/**
 * Ordered execution steps of a process block. Blocks built before `parts`
 * existed fall back to the grouped arrays.
 */
export function processParts(process: Extract<UIMessage, { kind: 'process' }>): ProcessPart[] {
  if (process.parts && process.parts.length > 0) return process.parts
  const out: ProcessPart[] = []
  process.reasoning.forEach((text, index) => {
    if (text.trim()) out.push({ kind: 'reasoning', key: `r-${index}`, text })
  })
  process.text.forEach((text, index) => {
    if (text.trim()) out.push({ kind: 'note', key: `n-${index}`, text })
  })
  process.tools.forEach((tool) => out.push({ kind: 'tool', key: tool.id, toolId: tool.id }))
  return out
}

export function toolStatusLabel(status: ToolView['status']): string {
  switch (status) {
    case 'running':
      return t("执行中")
    case 'waiting':
      return t("等待批准")
    case 'ok':
      return t("完成")
    case 'error':
      return t("失败")
    case 'denied':
      return t("已拒绝")
    case 'interrupted':
      return t("已中断")
  }
}

export function riskLabel(risk: ToolRisk): string {
  switch (risk) {
    case 'read':
      return t("只读")
    case 'write':
      return t("写入")
    case 'exec':
      return t("命令")
    case 'control':
      return t("控制")
  }
}

export function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** Clock label of one execution step, e.g. "14:05:32". */
export function formatClock(iso?: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export function formatRelative(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const diff = Date.now() - date.getTime()
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return t("刚刚")
  if (diff < hour) return t("{v1} 分钟前", { v1: Math.floor(diff / minute) })
  if (diff < day) return t("{v1} 小时前", { v1: Math.floor(diff / hour) })
  if (diff < 7 * day) return t("{v1} 天前", { v1: Math.floor(diff / day) })
  return date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

/**
 * Strip Electron's IPC wrapper from a rejected invoke so the toast shows the
 * message the main process actually threw. `Error invoking remote method
 * 'pilot:profile-benchmark': Error: No API key ...` becomes
 * `No API key ...`.
 */
export function stripIpcWrapper(message: string): string {
  const match = /^Error invoking remote method '[^']*':\s*(?:\w*Error:\s*)?([\s\S]*)$/.exec(message)
  const cleaned = (match ? (match[1] ?? '') : message).trim()
  return cleaned || message
}

/** Elapsed time for a running task, e.g. "3m 12s". */
export function formatElapsedSince(iso?: string): string {
  if (!iso) return ''
  const start = new Date(iso).getTime()
  if (Number.isNaN(start)) return ''
  return formatDuration(Date.now() - start)
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m ${seconds}s`
}

/** Below this the counter would only flash, so a quick call stays quiet. */
export const RUNNING_LABEL_MIN_MS = 3_000
/** From here on the label also says the step has not stalled. */
export const RUNNING_LABEL_QUIET_MS = 45_000

/**
 * Elapsed label for a tool that has not returned yet. A command that is still
 * working gets a counter that keeps moving, so a two-minute build never looks
 * like a frozen window; once it is long enough to worry about, the label says
 * so explicitly instead of leaving the user to guess.
 */
export function runningToolLabel(at: string | undefined, now = Date.now()): string {
  if (!at) return ''
  const start = new Date(at).getTime()
  if (Number.isNaN(start)) return ''
  const elapsed = now - start
  if (elapsed < RUNNING_LABEL_MIN_MS) return ''
  const duration = formatDuration(elapsed)
  return elapsed < RUNNING_LABEL_QUIET_MS
    ? t("已运行 {v1}", { v1: duration })
    : t("已运行 {v1} · 仍在执行", { v1: duration })
}

/**
 * Elapsed suffix of the topbar "running" pill. The whole run is what the user
 * waits on, so the clock starts with the run and keeps moving even while the
 * model thinks without calling a tool.
 */
export function runElapsedLabel(
  startedAt: number | undefined,
  now = Date.now(),
): string {
  if (!startedAt || Number.isNaN(startedAt)) return ''
  const elapsed = now - startedAt
  if (elapsed < RUNNING_LABEL_MIN_MS) return ''
  return formatDuration(elapsed)
}

export function formatNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`
  return String(value)
}
