/**
 * 观察者面板的简报（旁路只读）。
 *
 * 观察者是「看着主任务跑，但不碰主任务」的角色：它只读本次运行（以及同一会话
 * 上一轮的最后一句结论），拼出一份代码生成的简报，不调模型、不读整条会话，
 * 也没有任何往会话里写消息的路径。只有用户点开提问时，模型才看这份简报作答。
 */
import type {
  ApprovalRequest,
  ObserverApprovalView,
  ObserverBrief,
  ObserverCoverage,
  ObserverScope,
  ObserverSignal,
  ObserverStep,
  Session,
  StoredMessage,
} from '../shared/types'

/** 简报里最多带多少步：够看清「现在做到哪」，又不会把整轮过程塞进提示词。 */
export const OBSERVER_STEP_LIMIT = 12
/** 运行中多久没有新消息算「停住了」。 */
export const OBSERVER_STALL_MS = 5 * 60_000
/** 「当前会话」范围最多回看多少轮运行。 */
export const OBSERVER_SESSION_RUN_LIMIT = 12
/** 「整个工作区」范围最多列出多少条会话。 */
export const OBSERVER_WORKSPACE_SESSION_LIMIT = 30
/** 喂给模型的材料上限：范围放大后也不能把提示词撑得比主任务还重。 */
export const OBSERVER_CONTEXT_CHARS = 6000
/** 方案最多列出多少条：够看清整份计划，又不至于把面板撑成一篇文档。 */
export const OBSERVER_PLAN_ITEM_LIMIT = 16
/** 未发送待办最多列出多少条，其余只报总数。 */
export const OBSERVER_TODO_LIMIT = 6
const MAX_INSTRUCTION_CHARS = 600
const MAX_NOTE_CHARS = 240
const MAX_PLAN_TEXT_CHARS = 100
const MAX_CONCLUSION_CHARS = 600
const MAX_ERROR_CHARS = 180
const MAX_ARG_CHARS = 90
/** 会话 / 工作区范围里每一轮的指令与结论各留多长（压成一行）。 */
const MAX_RUN_LINE_CHARS = 160
/** 简报里最多列出多少条正在等用户授权的调用。 */
export const OBSERVER_APPROVAL_LIMIT = 4

/** 给模型看的系统提示词；界面不展示，但测试读它来证明约束还在。 */
export const OBSERVER_SYSTEM_PROMPT = `你是正在执行中的任务旁边的观察者，只回答用户的问题。
材料是提问这一刻从任务现场读出的最新快照，第一行写明了你能看到的范围：最新一轮任务、整条当前会话，或整个工作区。你只能看到下面这份材料，看不到完整对话，也不能向正在执行的任务发消息、改代码或改变它的计划。
回答要求：
- 先直接回答用户问的那一点，再给依据；依据要指明材料里的哪一轮、哪一步或哪条信号。
- 把材料当作任务此刻的真实状态直接陈述（正在做哪一步、是否卡住、是否在等用户授权），不要用「根据简报」「材料显示」这类转述说法。
- 材料里没有的信息就明确说「材料里没有」，不要猜。
- 用中文，200 字以内，最多 4 条要点；不要复述整份材料，不要写代码块。`

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function argText(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value === 'string') return value.trim()
  if (value == null) return ''
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''
}

function commandLine(args: Record<string, unknown>): string {
  const base = argText(args, 'command')
  const extra = Array.isArray(args['args'])
    ? (args['args'] as unknown[]).map((one) => String(one))
    : []
  return [base, ...extra].filter(Boolean).join(' ')
}

/**
 * 一步工具调用的人读摘要（与渲染端 `summarizeTool` 的取参口径一致）。
 * 这里只喂给模型，不走 i18n，所以是纯文本。
 */
export function stepTarget(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'read_file': {
      const batch = Array.isArray(args['paths'])
        ? (args['paths'] as unknown[]).filter((one): one is string => typeof one === 'string')
        : []
      if (batch.length > 0) return `${batch.length} 个文件：${clip(batch.join(', '), MAX_ARG_CHARS)}`
      return clip(argText(args, 'path'), MAX_ARG_CHARS)
    }
    case 'write_file':
      return clip(argText(args, 'path'), MAX_ARG_CHARS)
    case 'apply_patch': {
      const path = argText(args, 'path')
      const edits = Array.isArray(args['edits']) ? args['edits'].length : 0
      return clip(edits > 0 ? `${path} · ${edits} 处修改` : path, MAX_ARG_CHARS)
    }
    case 'search_files':
      return clip(`${argText(args, 'pattern')}${argText(args, 'path') ? ` · ${argText(args, 'path')}` : ''}`, MAX_ARG_CHARS)
    case 'run_command':
    case 'run_shell':
      return clip(commandLine(args), MAX_ARG_CHARS)
    case 'start_process':
      return clip([argText(args, 'label'), commandLine(args)].filter(Boolean).join(' · '), MAX_ARG_CHARS)
    case 'git':
      return clip([argText(args, 'action'), argText(args, 'path')].filter(Boolean).join(' '), MAX_ARG_CHARS)
    default:
      return clip(JSON.stringify(args ?? {}), MAX_ARG_CHARS)
  }
}

function stepLine(step: ObserverStep): string {
  const target = stepTarget(step.name, step.args)
  return target ? `${step.name} ${target}` : step.name
}

export function latestRunId(messages: StoredMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const runId = messages[index]?.runId
    if (runId) return runId
  }
  return null
}

/** 当前（或最后一次）运行的步骤：工具调用发起时记为进行中，结果回来后再定终态。 */
export function observerSteps(runMessages: StoredMessage[]): ObserverStep[] {
  const byCall = new Map<string, ObserverStep>()
  const ordered: ObserverStep[] = []
  for (const message of runMessages) {
    if (message.role === 'assistant' && message.toolCalls?.length) {
      for (const call of message.toolCalls) {
        const step: ObserverStep = {
          id: call.id,
          name: call.name,
          args: call.arguments ?? {},
          status: 'running',
          at: message.createdAt,
        }
        byCall.set(call.id, step)
        ordered.push(step)
      }
      continue
    }
    if (message.role !== 'tool' || !message.toolCallId) continue
    const step = byCall.get(message.toolCallId)
    if (!step) continue
    step.status = message.interrupted ? 'interrupted' : message.isError ? 'failed' : 'ok'
    if (typeof message.durationMs === 'number') step.durationMs = message.durationMs
    if (step.status === 'failed') step.error = clip(message.content || '工具报错', MAX_ERROR_CHARS)
  }
  return ordered
}

function priorRunConclusion(messages: StoredMessage[], currentRunId: string | null): string | null {
  if (!currentRunId) return null
  const earlier = messages.filter((message) => message.runId && message.runId !== currentRunId)
  const priorRunId = latestRunId(earlier)
  if (!priorRunId) return null
  const slice = messages.filter((message) => message.runId === priorRunId)
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const message = slice[index]
    if (!message || message.role !== 'assistant') continue
    const content = message.content.trim()
    if (content) return clip(content, MAX_CONCLUSION_CHARS)
  }
  return null
}

function signalsFor(
  session: Session,
  steps: ObserverStep[],
  approvals: ObserverApprovalView[],
  status: ObserverBrief['status'],
  lastActivityAt: string | undefined,
  now: number,
): ObserverSignal[] {
  const signals: ObserverSignal[] = []
  if (approvals.length > 0) {
    const first = approvals[0]
    signals.push({
      kind: 'approval',
      count: approvals.length,
      ...(first ? { label: first.target ? `${first.tool} ${first.target}` : first.tool } : {}),
    })
  }
  const failed = steps.filter((step) => step.status === 'failed')
  if (failed.length > 0) {
    const last = failed[failed.length - 1]
    signals.push({
      kind: 'failure',
      count: failed.length,
      ...(last ? { label: clip(stepLine(last), 60) } : {}),
    })
  }
  if (session.paused) signals.push({ kind: 'paused' })
  const lastAt = lastActivityAt ? Date.parse(lastActivityAt) : Number.NaN
  if (status === 'running' && Number.isFinite(lastAt) && now - lastAt >= OBSERVER_STALL_MS) {
    signals.push({ kind: 'stalled', count: Math.floor((now - lastAt) / 60_000) })
  }
  const plan = session.plan
  if (plan && plan.items.length > 0) {
    const undone = plan.items.filter((item) => item.status !== 'done').length
    if (undone > 0) signals.push({ kind: 'plan', count: undone, total: plan.items.length })
  }
  if (session.queue.length > 0) signals.push({ kind: 'queue', count: session.queue.length })
  return signals
}

function planView(session: Session): ObserverBrief['plan'] {
  const plan = session.plan
  if (!plan || plan.items.length === 0) return null
  const done = plan.items.filter((item) => item.status === 'done').length
  const current =
    plan.items.find((item) => item.status === 'in_progress') ??
    plan.items.find((item) => item.status === 'pending')
  return {
    goal: clip(plan.goal, MAX_PLAN_TEXT_CHARS),
    done,
    total: plan.items.length,
    current: current ? clip(current.text, 80) : null,
    items: plan.items
      .slice(0, OBSERVER_PLAN_ITEM_LIMIT)
      .map((item) => ({ text: clip(item.text, MAX_PLAN_TEXT_CHARS), status: item.status })),
    itemCount: plan.items.length,
  }
}

/**
 * 这一轮里模型自己写下的最后一段话（纯文字）：跑到一半是最近一次说明，
 * 跑完就是这一轮的结果。没有就返回 null。
 */
function runNote(slice: StoredMessage[]): string | null {
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const message = slice[index]
    if (!message || message.role !== 'assistant' || message.control) continue
    const content = message.content?.trim()
    if (!content) continue
    return clip(plainLine(content), MAX_NOTE_CHARS)
  }
  return null
}

/** 这条会话此刻正在等用户点确认的调用：只读 runner 的待批列表，不写任何东西。 */
function approvalsFor(sessionId: string, pending: ApprovalRequest[]): ObserverApprovalView[] {
  return pending
    .filter((request) => request.sessionId === sessionId)
    .slice(0, OBSERVER_APPROVAL_LIMIT)
    .map((request) => ({
      tool: request.tool,
      target: clip(stepTarget(request.tool, request.arguments ?? {}), MAX_ARG_CHARS),
      reason: clip(request.reason ?? '', MAX_NOTE_CHARS),
    }))
}

/**
 * 拼出观察者简报。除了读取传入的会话与待批调用列表，不碰任何外部状态。
 *
 * `now` 可注入，便于测试「停住多久」这一类时间信号；`pendingApprovals` 是
 * runner 此刻还在等用户点确认的调用，让简报能说清「任务卡在等你授权哪一步」。
 */
export function buildObserverBrief(
  session: Session,
  now: number = Date.now(),
  pendingApprovals: ApprovalRequest[] = [],
): ObserverBrief {
  const messages = session.messages
  const approvals = approvalsFor(session.id, pendingApprovals)
  const runId = latestRunId(messages)
  const runSlice = runId ? messages.filter((message) => message.runId === runId) : []
  const status: ObserverBrief['status'] = session.running
    ? 'running'
    : session.paused
      ? 'paused'
      : runId
        ? 'finished'
        : 'idle'
  const allSteps = observerSteps(runSlice)
  const instructionSource =
    (session.running || session.paused ? session.runInstruction : '')?.trim() ||
    runSlice.find((message) => message.role === 'user' && !message.control)?.content?.trim() ||
    session.runInstruction?.trim() ||
    ''
  const startedAt =
    (session.running || session.paused ? session.runStartedAt : undefined) ?? runSlice[0]?.createdAt
  const startedMs = startedAt ? Date.parse(startedAt) : Number.NaN
  const lastActivityAt = runSlice[runSlice.length - 1]?.createdAt ?? session.updatedAt
  const pendingTodos = session.todos.filter((todo) => todo.status === 'pending')
  return {
    sessionId: session.id,
    title: session.title,
    // 简报本身只看最新一轮；范围由调用方按用户选的选择覆盖。
    scope: 'run',
    coverage: { sessions: 1, runs: 1 },
    status,
    instruction: clip(instructionSource, MAX_INSTRUCTION_CHARS),
    ...(startedAt ? { startedAt } : {}),
    ...(status === 'running' && Number.isFinite(startedMs)
      ? { elapsedMs: Math.max(0, now - startedMs) }
      : {}),
    ...(lastActivityAt ? { lastActivityAt } : {}),
    stepCount: allSteps.length,
    steps: allSteps.slice(-OBSERVER_STEP_LIMIT),
    approvals,
    signals: signalsFor(session, allSteps, approvals, status, lastActivityAt, now),
    note: runNote(runSlice),
    priorConclusion: priorRunConclusion(messages, runId),
    plan: planView(session),
    queued: session.queue.length,
    todos: pendingTodos.length,
    todoItems: pendingTodos
      .slice(0, OBSERVER_TODO_LIMIT)
      .map((todo) => ({ text: clip(todo.text, MAX_PLAN_TEXT_CHARS), source: todo.source })),
  }
}

function durationLabel(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} 毫秒`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`
  return `${Math.round(ms / 60_000)} 分钟`
}

function statusLabel(brief: ObserverBrief): string {
  if (brief.status === 'running') {
    const elapsed = typeof brief.elapsedMs === 'number' ? `，已运行 ${durationLabel(brief.elapsedMs)}` : ''
    const waiting =
      brief.approvals.length > 0 ? `，正在等用户授权 ${brief.approvals.length} 项` : ''
    return `执行中${elapsed}${waiting}`
  }
  if (brief.status === 'paused') return '已暂停'
  return brief.status === 'finished' ? '最近一轮已结束' : '还没有开始运行'
}

function signalLabel(signal: ObserverSignal): string {
  switch (signal.kind) {
    case 'failure':
      return `有 ${signal.count ?? 0} 步失败${signal.label ? `（最近失败：${signal.label}）` : ''}`
    case 'paused':
      return '任务已暂停'
    case 'stalled':
      return `已经 ${signal.count ?? 0} 分钟没有新动作`
    case 'plan':
      return `计划还有 ${signal.count ?? 0}/${signal.total ?? 0} 项未完成`
    case 'queue':
      return `有 ${signal.count ?? 0} 条排队消息，当前任务结束后发送`
    case 'approval':
      return `正在等用户授权 ${signal.count ?? 0} 项${signal.label ? `（最先一项：${signal.label}）` : ''}`
  }
}

/** 把一段回复压成一行纯文本：去掉围栏代码块、标题井号、加粗星号与行内代码反引号。 */
function plainLine(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
}

/** 一轮运行的指令：这一轮第一条真正的用户消息。 */
function runInstructionLine(slice: StoredMessage[]): string {
  const asked = slice.find(
    (message) => message.role === 'user' && !message.control && message.content?.trim(),
  )
  return asked ? clip(plainLine(asked.content), MAX_RUN_LINE_CHARS) : ''
}

/** 一轮运行的结论：这一轮最后一条有内容的助手回复。 */
function runConclusionLine(slice: StoredMessage[]): string {
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const message = slice[index]
    if (!message || message.role !== 'assistant') continue
    const content = message.content.trim()
    if (content) return clip(plainLine(content), MAX_RUN_LINE_CHARS)
  }
  return ''
}

/** 会话里出现过的全部运行 id，按旧到新去重。 */
function runIdsOf(messages: StoredMessage[]): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const message of messages) {
    if (!message.runId || seen.has(message.runId)) continue
    seen.add(message.runId)
    ids.push(message.runId)
  }
  return ids
}

/** 计划条目在材料里的状态字。 */
function planMark(status: 'pending' | 'in_progress' | 'done'): string {
  return status === 'done' ? '已完成' : status === 'in_progress' ? '进行中' : '未开始'
}

/** 交给模型的那份简报正文，不带第一行的范围标注。模型只看这一段和用户的问题。 */
function briefLines(brief: ObserverBrief): string[] {
  const lines: string[] = []
  lines.push(`任务：${brief.title || '（未命名）'}`)
  lines.push(`状态：${statusLabel(brief)}`)
  lines.push(`本次指令：${brief.instruction || '（没有记录到指令）'}`)
  if (brief.approvals.length > 0) {
    lines.push(`正在等用户授权的操作（${brief.approvals.length} 项）：`)
    for (const approval of brief.approvals) {
      const target = approval.target ? ` ${approval.target}` : ''
      lines.push(
        `- ${approval.tool}${target}${approval.reason ? `（原因：${approval.reason}）` : ''}`,
      )
    }
  }
  if (brief.plan) {
    lines.push(
      `计划：${brief.plan.done}/${brief.plan.total} 项已完成${brief.plan.current ? `，当前一项：${brief.plan.current}` : ''}`,
    )
    if (brief.plan.goal) lines.push(`计划目标：${brief.plan.goal}`)
    for (const item of brief.plan.items) lines.push(`- [${planMark(item.status)}] ${item.text}`)
    const omitted = brief.plan.itemCount - brief.plan.items.length
    if (omitted > 0) lines.push(`- （还有 ${omitted} 项没列出）`)
  }
  if (brief.queued > 0) lines.push(`排队：还有 ${brief.queued} 条消息等这轮结束后发送`)
  if (brief.todos > 0) lines.push(`待办：还有 ${brief.todos} 条未发送`)
  for (const todo of brief.todoItems) lines.push(`- 待办：${todo.text}`)
  lines.push('')
  lines.push(`最近的步骤（共 ${brief.stepCount} 步，下面是最近 ${brief.steps.length} 步）：`)
  if (brief.steps.length === 0) lines.push('- （还没有工具步骤）')
  for (const step of brief.steps) {
    const mark =
      step.status === 'failed'
        ? '失败'
        : step.status === 'interrupted'
          ? '已中断'
          : step.status === 'running'
            ? '进行中'
            : '完成'
    const duration =
      typeof step.durationMs === 'number' ? `，${durationLabel(step.durationMs)}` : ''
    lines.push(`- [${mark}${duration}] ${stepLine(step)}${step.error ? ` → 错误：${step.error}` : ''}`)
  }
  if (brief.note) {
    lines.push('')
    lines.push(`这一轮模型最近说：${brief.note}`)
  }
  if (brief.signals.length > 0) {
    lines.push('')
    lines.push('需要留意：')
    for (const signal of brief.signals) lines.push(`- ${signalLabel(signal)}`)
  }
  if (brief.priorConclusion) {
    lines.push('')
    lines.push(`上一轮运行的结论：${brief.priorConclusion}`)
  }
  return lines
}

/** 只看最新一轮任务时的材料正文（与改造前的简报完全一致，只多一行范围说明）。 */
export function observerBriefText(brief: ObserverBrief): string {
  return ['范围：最新一轮任务', ...briefLines(brief)].join('\n')
}

function capText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…（后面还有内容，已省略）` : text
}

/** 整条当前会话：最近若干轮各给出指令与结论，再附上当前这一轮的简报。 */
function sessionScopeText(
  session: Session,
  now: number,
  pendingApprovals: ApprovalRequest[] = [],
): { text: string; runs: number } {
  const brief = buildObserverBrief(session, now, pendingApprovals)
  const ids = runIdsOf(session.messages)
  const chosen = ids.slice(-OBSERVER_SESSION_RUN_LIMIT)
  const lines: string[] = []
  lines.push(`范围：整条当前会话（${session.title || '未命名'}）`)
  lines.push(`会话共 ${ids.length} 轮运行，下面给出最近 ${chosen.length} 轮。`)
  lines.push('')
  lines.push('各轮概要（从旧到新）：')
  for (const runId of chosen) {
    const slice = session.messages.filter((message) => message.runId === runId)
    const asked = runInstructionLine(slice)
    const done = runConclusionLine(slice)
    const parts = [asked ? `指令：${asked}` : '', done ? `结论：${done}` : ''].filter(Boolean)
    const order = ids.indexOf(runId) + 1
    lines.push(`- 第 ${order} 轮：${parts.length > 0 ? parts.join(' → ') : '（没有可读的指令与结论）'}`)
  }
  lines.push('')
  lines.push('当前这一轮：')
  lines.push(...briefLines(brief))
  return { text: lines.join('\n'), runs: chosen.length }
}

/** 「整个工作区」范围需要调用方从存储里取出的会话列表（含当前会话）。 */
export interface ObserverWorkspaceScope {
  /** 主工作区路径，用来在材料里标明范围。 */
  path: string
  /** 同一工作区的会话，按最近更新在前。 */
  sessions: Session[]
}

/** 整个工作区：列出最近更新的会话各一行（最近指令与结论），再附当前会话的详细材料。 */
function workspaceScopeText(
  session: Session,
  workspace: ObserverWorkspaceScope,
  now: number,
  pendingApprovals: ApprovalRequest[] = [],
): { text: string; sessions: number; runs: number } {
  const listed = workspace.sessions.slice(0, OBSERVER_WORKSPACE_SESSION_LIMIT)
  const lines: string[] = []
  lines.push(
    `范围：整个工作区（${workspace.path || '未命名工作区'}），共 ${workspace.sessions.length} 条会话，下面列出最近更新的 ${listed.length} 条。`,
  )
  lines.push('')
  lines.push('会话列表（最近更新在前）：')
  for (const one of listed) {
    const ids = runIdsOf(one.messages)
    const lastRun = ids[ids.length - 1]
    const slice = lastRun ? one.messages.filter((message) => message.runId === lastRun) : []
    const asked = runInstructionLine(slice)
    const done = runConclusionLine(slice)
    const state =
      approvalsFor(one.id, pendingApprovals).length > 0
        ? '等待授权'
        : one.running
          ? '执行中'
          : one.paused
            ? '已暂停'
            : '已结束'
    const current = one.id === session.id ? '（当前会话）' : ''
    const parts = [`- ${current}「${one.title || '未命名'}」[${state}]`]
    if (asked) parts.push(`最近指令：${asked}`)
    if (done) parts.push(`最近结论：${done}`)
    lines.push(clip(parts.join(' '), 300))
  }
  const detail = sessionScopeText(session, now, pendingApprovals)
  lines.push('')
  lines.push('当前会话的详细情况：')
  lines.push(...detail.text.split('\n').slice(1))
  return { text: lines.join('\n'), sessions: listed.length, runs: listed.length }
}

/** 观察者问答要喂给模型的材料与它实际读到的数据量。 */
export interface ObserverContext {
  scope: ObserverScope
  text: string
  coverage: ObserverCoverage
}

/**
 * 按选定范围拼问答材料。
 *
 * - `run`：只有最新一轮任务（与旧版简报一致）；
 * - `session`：整条当前会话的最近若干轮指令与结论；
 * - `workspace`：整个工作区里最近更新的会话，再加上当前会话的详细材料。
 * 拿不到工作区列表时退回 `run`，不猜也不报错。
 */
export function buildObserverContext(
  session: Session,
  scope: ObserverScope,
  workspace?: ObserverWorkspaceScope,
  now: number = Date.now(),
  pendingApprovals: ApprovalRequest[] = [],
): ObserverContext {
  if (scope === 'session') {
    const { text, runs } = sessionScopeText(session, now, pendingApprovals)
    return {
      scope,
      text: capText(text, OBSERVER_CONTEXT_CHARS),
      coverage: { sessions: 1, runs },
    }
  }
  if (scope === 'workspace' && workspace) {
    const { text, sessions, runs } = workspaceScopeText(session, workspace, now, pendingApprovals)
    return {
      scope,
      text: capText(text, OBSERVER_CONTEXT_CHARS),
      coverage: { sessions, runs },
    }
  }
  return {
    scope: 'run',
    text: observerBriefText(buildObserverBrief(session, now, pendingApprovals)),
    coverage: { sessions: 1, runs: 1 },
  }
}

/** 把材料与问题拼成发往模型的那条消息。 */
export function observerPrompt(contextText: string, question: string): string {
  return `${contextText}\n\n用户的问题：${question.trim()}`
}
