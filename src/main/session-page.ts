import type { Session, SessionPage, SessionProcessSummary, StoredMessage } from '../shared/types'

/**
 * Paging for the chat transcript.
 *
 * A stored transcript interleaves two very different things: the dialogue
 * (what the user asked and what Pilot answered) and the execution steps of each
 * run (assistant tool-call turns plus their tool results). The full page mixes
 * both, so scrolling back through an old conversation drags every tool call and
 * its output into the renderer even though the reader only asked for earlier
 * messages.
 *
 * `dialoguePage` pages on dialogue messages only and reports the runs it
 * skipped, so the renderer can show a collapsed placeholder and fetch those
 * steps when the reader actually expands the box.
 */

const MIN_PAGE = 1
const MAX_PAGE = 300

export function pageLimit(limit?: number): number {
  return Math.max(MIN_PAGE, Math.min(MAX_PAGE, Math.round(limit ?? 120) || 120))
}

/** A message the conversation shows on its own, without the execution box. */
export function isDialogueMessage(message: StoredMessage): boolean {
  if (message.role === 'user') {
    return (
      Boolean(message.content.trim()) ||
      Boolean(message.images?.length) ||
      Boolean(message.references?.length)
    )
  }
  if (message.role === 'assistant') {
    // A tool-call turn is an execution step even when it carries a short note.
    if (message.toolCalls && message.toolCalls.length > 0) return false
    return Boolean(message.content.trim() || message.reasoning?.trim())
  }
  return false
}

/**
 * Dialogue-only page ending just before `before` (a message id), or at the end
 * of the session. Every execution run inside the returned slice is reported in
 * `processes` instead of being included, so the page stays small.
 */
export function dialoguePage(session: Session, before?: string, limit?: number): SessionPage {
  const safeLimit = pageLimit(limit)
  let end = session.messages.length
  if (before) {
    const index = session.messages.findIndex((message) => message.id === before)
    if (index >= 0) {
      end = index
      // The boundary must not fall inside a run: the steps before it would be
      // half-loaded and the same run would be summarized twice across pages.
      while (end > 0 && !isDialogueMessage(session.messages[end - 1]!)) end -= 1
    }
  }

  let index = end - 1
  let count = 0
  let start = end
  for (; index >= 0; index -= 1) {
    if (!isDialogueMessage(session.messages[index]!)) continue
    if (count >= safeLimit) break
    count += 1
    start = index
  }

  const slice = session.messages.slice(start, end)
  const processes = processesIn(session.messages, start, end)
  return {
    session: {
      ...session,
      messages: slice.filter(isDialogueMessage),
      messageCount: session.messages.length,
    },
    hasMore: session.messages.slice(0, start).some(isDialogueMessage),
    ...(processes.length > 0 ? { processes } : {}),
  }
}

/** A dialogue window that brings nothing: the store has no dialogue to show. */
function emptyDialoguePage(session: Session): SessionPage {
  return {
    session: {
      ...session,
      messages: [],
      messageCount: session.messages.length,
    },
    hasMore: false,
    hasNewer: false,
  }
}

/** One page over `[start, end)`: dialogue only, its runs summarized. */
function dialogueWindow(
  session: Session,
  start: number,
  end: number,
  anchorId?: string,
): SessionPage {
  const messages = session.messages
  const slice = messages.slice(start, end)
  const processes = processesIn(messages, start, end)
  return {
    session: {
      ...session,
      messages: slice.filter(isDialogueMessage),
      messageCount: messages.length,
    },
    hasMore: messages.slice(0, start).some(isDialogueMessage),
    hasNewer: messages.slice(end).some(isDialogueMessage),
    ...(anchorId ? { anchorId } : {}),
    ...(processes.length > 0 ? { processes } : {}),
  }
}

/**
 * 以某条消息为锚的一页正文：搜索命中直接跳到它附近，而不是把整条转写拉进窗口。
 *
 * 窗口在锚点前后各取一半（合计 `limit` 条正文），执行步骤只作为 `processes` 摘要
 * 带出来，不把工具输出塞进页面。命中落在执行步骤上时，`anchorId` 指回它前面那条
 * 正文：界面滚到那条上，步骤本身仍由占位框按需展开。
 */
export function dialoguePageAround(
  session: Session,
  messageId: string,
  limit?: number,
): SessionPage {
  const safeLimit = pageLimit(limit)
  const messages = session.messages
  const hit = messages.findIndex((message) => message.id === messageId)
  if (hit < 0) return dialoguePage(session, undefined, safeLimit)
  if (!messages.some(isDialogueMessage)) return emptyDialoguePage(session)

  let anchor = hit
  if (!isDialogueMessage(messages[anchor]!)) {
    let back = hit - 1
    while (back >= 0 && !isDialogueMessage(messages[back]!)) back -= 1
    if (back >= 0) {
      anchor = back
    } else {
      let forward = hit + 1
      while (forward < messages.length && !isDialogueMessage(messages[forward]!)) forward += 1
      if (forward < messages.length) anchor = forward
    }
  }

  const half = Math.floor(safeLimit / 2)
  let start = anchor
  let before = 0
  for (let index = anchor - 1; index >= 0 && before < half; index -= 1) {
    if (!isDialogueMessage(messages[index]!)) continue
    before += 1
    start = index
  }

  let count = 0
  let end = start
  for (let index = start; index < messages.length && count < safeLimit; index += 1) {
    if (!isDialogueMessage(messages[index]!)) continue
    count += 1
    end = index + 1
  }
  // 别把最后一轮的执行步骤甩在页外：它们属于这一页末尾那条正文。
  while (end < messages.length && !isDialogueMessage(messages[end]!)) end += 1

  return dialogueWindow(session, start, end, messages[anchor]!.id)
}

/**
 * 承接已加载窗口之后的一页正文（「加载更新消息」）。`after` 是窗口里最后一条
 * 消息；页面从它之后的第一条正文开始，边界同样不切在 run 中间（步骤随其前一条
 * 正文走，作为 `processes` 摘要回来）。
 */
export function dialoguePageAfter(
  session: Session,
  after: string,
  limit?: number,
): SessionPage {
  const safeLimit = pageLimit(limit)
  const messages = session.messages
  const at = messages.findIndex((message) => message.id === after)
  if (at < 0) return dialoguePage(session, undefined, safeLimit)

  let start = at + 1
  while (start < messages.length && !isDialogueMessage(messages[start]!)) start += 1
  if (start >= messages.length) {
    return { ...dialogueWindow(session, messages.length, messages.length), hasNewer: false }
  }

  let collected = 0
  let end = start
  for (let index = start; index < messages.length && collected < safeLimit; index += 1) {
    if (!isDialogueMessage(messages[index]!)) continue
    collected += 1
    end = index + 1
  }
  while (end < messages.length && !isDialogueMessage(messages[end]!)) end += 1

  return dialogueWindow(session, start, end)
}

/**
 * 「读到哪儿算够一页」的停机条件，给从转写文件尾部倒着读的调用方用。
 *
 * 比 `dialoguePage` 多要一条正文（limit + 1）：多出来的那条在分页起点之前，用来
 * 回答 hasMore。不带 before 时数到末尾的 limit + 1 条正文即可；带 before 时先要找到
 * 那条消息，再在它前面数够 limit + 1 条。只数正文，不数执行步骤，所以 `dialoguePage`
 * 的边界回退（不能切在一个 run 中间）在窗口里看到的切点与全文一致。
 */
export function dialogueWindowWants(
  limit?: number,
  before?: string,
): (messages: StoredMessage[]) => boolean {
  const need = pageLimit(limit) + 1
  return (messages) => {
    let bound = messages.length
    if (before) {
      bound = -1
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index]!.id === before) {
          bound = index
          break
        }
      }
      if (bound < 0) return false
    }
    let count = 0
    for (let index = bound - 1; index >= 0; index -= 1) {
      if (!isDialogueMessage(messages[index]!)) continue
      count += 1
      if (count >= need) return true
    }
    return false
  }
}

/**
 * Execution runs inside `[start, end)`, each with `afterId` pointing at the
 * dialogue message it follows (absent when the run opens the slice).
 */
export function processesIn(
  messages: StoredMessage[],
  start: number,
  end: number,
): SessionProcessSummary[] {
  const out: SessionProcessSummary[] = []
  let current: SessionProcessSummary | null = null
  let afterId: string | undefined
  for (let index = start; index < end; index += 1) {
    const message = messages[index]!
    if (isDialogueMessage(message)) {
      afterId = message.id
      current = null
      continue
    }
    const runId = message.runId
    if (!runId) continue
    if (!current || current.runId !== runId) {
      current = {
        runId,
        stepCount: 0,
        toolCount: 0,
        failed: 0,
        ...(afterId ? { afterId } : {}),
      }
      out.push(current)
    }
    if (message.role === 'assistant' || message.role === 'tool') {
      // Tool calls are counted on the calling turn; a result only adds a step
      // and, when it failed, the failure marker the placeholder shows.
      addStep(current, message)
    }
  }
  return out
}

/** 一条执行步骤计入它所在 run 的摘要（内存分页与流式分页共用同一份计数）。 */
function addStep(summary: SessionProcessSummary, message: StoredMessage): void {
  if (message.role === 'assistant') {
    const calls = message.toolCalls?.length ?? 0
    summary.toolCount += calls
    summary.stepCount +=
      calls + (message.reasoning?.trim() ? 1 : 0) + (message.content.trim() ? 1 : 0)
  } else if (message.role === 'tool') {
    summary.stepCount += 1
    if (message.isError) summary.failed += 1
  }
}

/**
 * How much of a run a tail page may swallow when its boundary would cut the
 * run in half. A run longer than this is left to the placeholder, so opening
 * one old conversation still cannot drag an unbounded transcript into the
 * window.
 */
const MAX_TAIL_RUN_EXPAND = 400

/** First index of the run `index` belongs to (itself when it opens the run). */
function runStartIndex(messages: StoredMessage[], index: number): number {
  const runId = messages[index]?.runId
  if (!runId) return index
  let start = index
  while (start > 0 && messages[start - 1]?.runId === runId) start -= 1
  return start
}

/** First index after the run `index` belongs to. */
function runEndIndex(messages: StoredMessage[], index: number): number {
  const runId = messages[index]?.runId
  if (!runId) return index + 1
  let end = index + 1
  while (end < messages.length && messages[end]?.runId === runId) end += 1
  return end
}

/**
 * Move a tail boundary so it never opens in the middle of a run. Half a run
 * renders as a truncated execution box whose earlier steps are unreachable,
 * and re-opening that conversation would show only the second half because
 * the page starts inside it. Prefer the run's first message; when that run is
 * too big to pull in, skip the whole run so it comes back as a placeholder.
 */
export function alignTailStart(
  messages: StoredMessage[],
  start: number,
  end: number,
): number {
  if (start <= 0 || start >= end) return Math.max(0, start)
  const runStart = runStartIndex(messages, start)
  if (runStart === start) return start
  if (start - runStart <= MAX_TAIL_RUN_EXPAND) return withAnchor(messages, runStart)
  const skipped = withAnchor(messages, runEndIndex(messages, start))
  // A run that still runs to the end of the transcript cannot be skipped: the
  // page would come back empty, and the renderer draws an empty transcript as
  // the welcome screen, so opening the conversation looked like the start page.
  // Its newest slice is worse than a whole run but far better than nothing.
  return skipped < end ? skipped : start
}

/**
 * The dialogue message that introduced a run belongs to it: without it the
 * reader sees steps whose question scrolled out of the window, and the
 * placeholder has no anchor to sit after.
 */
function withAnchor(messages: StoredMessage[], index: number): number {
  return index > 0 && !messages[index - 1]?.runId ? index - 1 : index
}

/**
 * How many whole runs the newest page carries. A page bounded only by message
 * count puts a dozen collapsed execution boxes above the reader's own question
 * and makes a long conversation look like nothing but tool calls, so the tail
 * is cut on run boundaries too.
 */
export const TAIL_RUN_LIMIT = 6

/** Move the window start forward until it carries at most `TAIL_RUN_LIMIT` runs. */
function capTailRuns(messages: StoredMessage[], start: number, end: number): number {
  const starts: number[] = []
  const seen = new Set<string>()
  for (let index = start; index < end; index += 1) {
    const runId = messages[index]?.runId
    if (!runId || seen.has(runId)) continue
    seen.add(runId)
    starts.push(index)
  }
  if (starts.length <= TAIL_RUN_LIMIT) return start
  const cut = starts[starts.length - TAIL_RUN_LIMIT]!
  // Keep the question that introduced the oldest run in the window too.
  return withAnchor(messages, cut)
}

/**
 * The newest slice of a transcript, used as the first page when a session is
 * opened. The window holds whole runs only and stops after a few of them, so
 * opening a long conversation never lays out its entire tool history at once.
 * Older turns stay behind "load earlier" and come back in transcript order;
 * the runs a reader actually expanded are restored by the renderer, so no run
 * is reported as a placeholder stacked above the window.
 */
export function sessionPage(session: Session, before?: string, limit = 120): SessionPage {
  let end = session.messages.length
  if (before) {
    const index = session.messages.findIndex((message) => message.id === before)
    if (index >= 0) end = index
  }
  const safeLimit = pageLimit(limit)
  let start = capTailRuns(
    session.messages,
    alignTailStart(session.messages, Math.max(0, end - safeLimit), end),
    end,
  )
  // Invariant: a session with messages never pages empty. An empty page makes
  // the conversation render as the welcome screen, which reads as "the session
  // is gone" even though every message is still on disk.
  if (start >= end && end > 0) start = Math.max(0, end - safeLimit)
  return {
    session: {
      ...session,
      messages: session.messages.slice(start, end),
      messageCount: session.messages.length,
    },
    hasMore: start > 0,
  }
}

/** Stored messages of one run, oldest first. Capped so one huge run stays bounded. */
export function runMessages(
  messages: StoredMessage[],
  runId: string,
  limit = 600,
): StoredMessage[] {
  return capRunMessages(messages.filter((message) => message.runId === runId), limit)
}

/** 一轮执行最多交出多少条步骤（`runMessages` 的收口，流式读盘时也用同一套）。 */
export function capRunMessages(found: StoredMessage[], limit?: number): StoredMessage[] {
  const safeLimit = Math.max(1, Math.min(2_000, Math.round(limit ?? 600) || 600))
  return found.length > safeLimit ? found.slice(-safeLimit) : found
}

/**
 * 一页正文窗口的流式收集器。
 *
 * 为什么要它：未加载的会话不能为了「跳转到一条搜索命中」就把整份转写 hydrate 进主进程
 * ——247 MB 的会话同步读盘 + parse 实测约 2 s，期间主进程整个卡住，用户点一下搜索
 * 结果就像卡死。这里把转写逐条喂进来（异步读盘），只留当前窗口那几十条正文和每个
 * run 的计数，收够一页就让调用方停止读文件。
 *
 * 结果与对整份会话调用 `dialoguePageAround` / `dialoguePageAfter` 一致。
 */
export class DialogueStreamWindow {
  private readonly safeLimit: number
  private readonly half: number
  /** 窗口起点已定（得到锚点之后），后续正文按页收。 */
  private anchored = false
  /** 目标消息（搜索命中 / `after` 锚点）已在流里出现过。 */
  private hitSeen = false
  /** 命中的是执行步骤、前面又没有正文：等后面第一条正文当锚点。 */
  private pendingAnchor = false
  private anchorId: string | undefined
  /** 锚点之前最近的正文（最多 half + 1 条，多的一条用来判断 hasMore）。 */
  private recent: StoredMessage[] = []
  /** recent 溢出过：窗口之前确实还有更早的正文。 */
  private overflow = false
  private moreBefore = false
  private window: StoredMessage[] = []
  /** 窗口开始之前出现过的正文条数（`after` 模式的 hasMore）。 */
  private dialoguesBefore = 0
  private hasNewer = false
  private done = false
  private readonly runs: SessionProcessSummary[] = []
  private current: SessionProcessSummary | null = null
  private lastDialogueId: string | undefined

  constructor(
    private readonly mode: 'around' | 'after',
    private readonly target: string,
    limit?: number,
  ) {
    this.safeLimit = pageLimit(limit)
    this.half = Math.floor(this.safeLimit / 2)
  }

  /** 喂一条消息；返回 false 表示这一页已经收够，调用方可以停止读文件。 */
  visit(message: StoredMessage): boolean {
    if (this.done) return false
    const dialogue = isDialogueMessage(message)
    if (this.mode === 'around') this.visitAround(message, dialogue)
    else this.visitAfter(message, dialogue)
    if (dialogue) {
      this.lastDialogueId = message.id
      this.current = null
    } else {
      this.tally(message)
    }
    return !this.done
  }

  private visitAround(message: StoredMessage, dialogue: boolean): void {
    if (!this.anchored) {
      if (!this.hitSeen && message.id === this.target) {
        this.hitSeen = true
        if (dialogue) {
          const before = this.half > 0 ? this.recent.slice(-this.half) : []
          this.anchorId = message.id
          this.window = [...before, message]
          this.moreBefore = this.overflow || this.recent.length > this.half
        } else if (this.recent.length > 0) {
          // 命中是执行步骤：锚点取它前面那条正文，步骤本身仍由占位框按需展开。
          this.anchorId = this.recent[this.recent.length - 1]!.id
          this.window = [...this.recent]
          this.moreBefore = this.overflow
        } else {
          // 命中前面没有正文：退一步取它后面第一条正文。
          this.pendingAnchor = true
          return
        }
        this.anchored = true
        return
      }
      if (!dialogue) return
      if (this.pendingAnchor) {
        this.pendingAnchor = false
        this.anchored = true
        this.anchorId = message.id
        this.window = [message]
        this.moreBefore = false
        return
      }
      if (this.hitSeen) return
      this.recent.push(message)
      if (this.recent.length > this.half + 1) {
        this.recent.shift()
        this.overflow = true
      }
      return
    }
    if (!dialogue) return
    if (this.window.length < this.safeLimit) this.window.push(message)
    else {
      // 这一页已经收满，后面还有正文：界面显示「加载更新消息」。
      this.hasNewer = true
      this.done = true
    }
  }

  private visitAfter(message: StoredMessage, dialogue: boolean): void {
    if (!this.hitSeen) {
      if (message.id === this.target) {
        this.hitSeen = true
        this.anchored = true
        if (dialogue) this.dialoguesBefore += 1
        return
      }
      if (dialogue) this.dialoguesBefore += 1
      return
    }
    if (!dialogue) return
    if (this.window.length < this.safeLimit) this.window.push(message)
    else {
      this.hasNewer = true
      this.done = true
    }
  }

  private tally(message: StoredMessage): void {
    const runId = message.runId
    if (!runId) return
    if (!this.current || this.current.runId !== runId) {
      this.current = {
        runId,
        stepCount: 0,
        toolCount: 0,
        failed: 0,
        ...(this.lastDialogueId ? { afterId: this.lastDialogueId } : {}),
      }
      this.runs.push(this.current)
    }
    addStep(this.current, message)
  }

  /**
   * 拼出这一页。目标消息没在转写里出现过（已被删掉、传错了 id）时返回 null，
   * 让调用方退回最新一页正文。
   */
  page(head: Session): SessionPage | null {
    if (!this.hitSeen) return null
    if (this.pendingAnchor) {
      // 命中前后都没有正文：会话里没有可展示的对话。
      return {
        session: { ...head, messages: [], messageCount: head.messageCount },
        hasMore: false,
        hasNewer: false,
      }
    }
    const messages = this.window
    const ids = new Set(messages.map((message) => message.id))
    // 只有跟在窗口内正文后面的 run 才算这一页的执行步骤，与 processesIn 同一口径。
    const processes = this.runs.filter((run) => run.afterId && ids.has(run.afterId))
    return {
      session: { ...head, messages, messageCount: head.messageCount },
      hasMore: this.mode === 'around' ? this.moreBefore : this.dialoguesBefore > 0,
      hasNewer: this.hasNewer,
      ...(this.anchorId ? { anchorId: this.anchorId } : {}),
      ...(processes.length > 0 ? { processes } : {}),
    }
  }
}

/** 以某条消息为锚的流式正文窗口（搜索命中跳转用，等价于 `dialoguePageAround`）。 */
export function dialogueAroundStream(messageId: string, limit?: number): DialogueStreamWindow {
  return new DialogueStreamWindow('around', messageId, limit)
}

/** 承接某条消息之后的一页正文，流式版（等价于 `dialoguePageAfter`）。 */
export function dialogueAfterStream(after: string, limit?: number): DialogueStreamWindow {
  return new DialogueStreamWindow('after', after, limit)
}

/** `diskTailPage` 要的最小存储面：能从文件尾部倒着读够就停。 */
export interface TailTranscriptSource {
  tailMessages(
    id: string,
    wants: (messages: StoredMessage[]) => boolean,
  ): { messages: StoredMessage[]; atStart: boolean } | null
}

/**
 * 尾部原始消息（含执行步骤）够一页的停机条件。
 *
 * 与 `dialogueWindowWants` 同一套思路但数的是全部消息：多要一条，窗口里算出来的
 * `hasMore` 与整份会话口径一致。带 `before` 时先要找到那条消息，再在它前面数够。
 */
function rawWindowWants(limit: number, before?: string): (messages: StoredMessage[]) => boolean {
  const need = pageLimit(limit) + 1
  return (messages) => {
    if (!before) return messages.length >= need
    let bound = -1
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]!.id === before) {
        bound = index
        break
      }
    }
    return bound >= need
  }
}

/**
 * 未加载会话的「尾部一页」：只从转写文件尾部倒着读到够一页，不把整份转写
 * hydrate 进内存（同步读 + parse 一份 247 MB 的转写要卡住主进程约 2 秒）。
 *
 * 返回的页与对整份会话调用 `dialoguePage` / `sessionPage` 一致；只是没读到文件
 * 头时 `hasMore` 一定为 true，`messageCount` 用索引里记的总条数。
 */
export function diskTailPage(
  source: TailTranscriptSource,
  head: Session,
  limit: number | undefined,
  dialogue: boolean,
  before?: string,
): SessionPage | null {
  const safeLimit = pageLimit(limit)
  const window = dialogue
    ? source.tailMessages(head.id, dialogueWindowWants(safeLimit, before))
    : source.tailMessages(head.id, rawWindowWants(safeLimit, before))
  if (!window) return null
  const full: Session = { ...head, messages: window.messages }
  const page = dialogue
    ? dialoguePage(full, before, safeLimit)
    : sessionPage(full, before, safeLimit)
  return {
    ...page,
    hasMore: window.atStart ? page.hasMore : true,
    session: {
      ...page.session,
      messageCount: window.atStart ? window.messages.length : head.messageCount,
    },
  }
}
