// 会话写入账本与反向补丁。
//
// 撤销一个文件时，原来是「用基线快照整文件盖回去」（checkpoints.revertPaths 的
// copyFile）。问题在于基线只是会话开始那一刻的内容：会话 A 改完之后，会话 B
// 又改了同一个文件，A 的撤销会把 B 的改动一起盖掉，而且两边都不知道。
//
// 这里换一种做法：会话自己改过什么，全部记在 messages 的工具调用里（write_file
// 的 content、apply_patch 的 oldText/newText），所以可以把这些改动**逆序撤销**，
// 而不是盖回旧版本。B 改的行不受影响，因为整个过程中没有碰它们。
//
// 严格性优先：任何一步不能唯一命中就返回 conflict，交给上层唤起模型合并。宁可
// 不撤，也不错改 —— 宽容匹配在这里会造成静默的数据损坏。
import type { StoredMessage } from '../../shared/types'

export interface LedgerEdit {
  oldText: string
  newText: string
  replaceAll: boolean
}

export interface WriteStep {
  kind: 'write' | 'patch'
  /** write_file 写入的完整内容。 */
  content?: string
  /** apply_patch 的编辑对，按当时应用的顺序。 */
  edits?: LedgerEdit[]
}

const LEDGER_TOOLS = new Set(['write_file', 'apply_patch'])
/** 超过这个行数就不做块级对齐：LCS 的表会大到不值得。 */
const MAX_BLOCK_LCS_CELLS = 4_000_000

function normalize(value: string): string {
  return value.replace(/\\/g, '/').toLowerCase()
}

function stepFrom(name: string, args: Record<string, unknown>): WriteStep | null {
  if (name === 'write_file') {
    const content = typeof args['content'] === 'string' ? args['content'] : null
    return content === null ? null : { kind: 'write', content }
  }
  const edits: LedgerEdit[] = []
  if (Array.isArray(args['edits'])) {
    for (const entry of args['edits'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      const oldText = typeof record['oldText'] === 'string' ? record['oldText'] : ''
      const newText = typeof record['newText'] === 'string' ? record['newText'] : null
      if (!oldText || newText === null) continue
      edits.push({ oldText, newText, replaceAll: record['replaceAll'] === true })
    }
    return edits.length > 0 ? { kind: 'patch', edits } : null
  }
  const oldText = typeof args['oldText'] === 'string' ? args['oldText'] : ''
  const newText = typeof args['newText'] === 'string' ? args['newText'] : null
  if (!oldText || newText === null) return null
  return { kind: 'patch', edits: [{ oldText, newText, replaceAll: args['replaceAll'] === true }] }
}

/**
 * 本会话对某个路径的成功写入，按发生顺序。
 *
 * 判定口径与 `collectSessionArtifacts` 一致：工具调用必须有自己的 tool 结果，
 * 且那条结果不是错误。失败的调用没有改动磁盘，重放它反而是错的。
 */
export function sessionWriteSteps(messages: StoredMessage[], relPath: string): WriteStep[] {
  const wanted = normalize(relPath)
  const steps = new Map<string, WriteStep>()
  const order: string[] = []
  const succeeded = new Set<string>()
  const failed = new Set<string>()

  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) {
        if (!LEDGER_TOOLS.has(call.name)) continue
        const args = call.arguments ?? {}
        const path = typeof args['path'] === 'string' ? normalize(args['path']) : ''
        if (path !== wanted) continue
        const step = stepFrom(call.name, args)
        if (!step) continue
        steps.set(call.id, step)
        order.push(call.id)
      }
      continue
    }
    if (message.role === 'tool' && message.toolCallId) {
      if (message.isError) failed.add(message.toolCallId)
      else succeeded.add(message.toolCallId)
    }
  }

  const out: WriteStep[] = []
  for (const id of order) {
    if (failed.has(id) || !succeeded.has(id)) continue
    out.push(steps.get(id)!)
  }
  return out
}

/** 工具账本记过这个文件吗？shell 改过的文件不在账本里。 */
export function ledgerCoversPath(messages: StoredMessage[], relPath: string): boolean {
  return sessionWriteSteps(messages, relPath).length > 0
}

const SHELL_TOOLS = new Set(['run_shell', 'run_command', 'run_git', 'bash', 'shell'])
const SHELL_TOUCH_LIMIT = 400
const LOOKS_LIKE_FILE = /\.[A-Za-z0-9]{1,8}$/

/**
 * 会话里的 shell 命令可能改过哪些工作区文件。
 *
 * `run_shell` 写文件不经过真工具，所以 messages 里只有一行命令文本，没有内容、
 * 也没有 oldText/newText，反向补丁无从下手。这里只是从命令行里把像路径的 token
 * 抽出来，作用有两个：一是在撤销时标清楚「这个文件不在账本里」，二是让改动列表
 * 能把这类文件也列出来，而不是当它们不存在。
 *
 * 它是启发式：宁多勿漏。多抽出来的路径只会多一次 stat，不会造成写入。
 */
export function shellTouchedPaths(messages: StoredMessage[]): Set<string> {
  const found = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const call of message.toolCalls ?? []) {
      if (!SHELL_TOOLS.has(call.name)) continue
      // run_shell 只有一条命令行；run_command 把可执行文件和参数分开传，两边都要扫。
      const parts: string[] = []
      const command = call.arguments?.['command']
      if (typeof command === 'string') parts.push(command)
      const rawArgs = call.arguments?.['args']
      if (Array.isArray(rawArgs)) {
        for (const entry of rawArgs) if (typeof entry === 'string') parts.push(entry)
      }
      for (const part of parts) {
        for (const token of part.split(/[\s;|&<>()`"']+/)) {
          if (found.size >= SHELL_TOUCH_LIMIT) return found
          const candidate = token.trim().replace(/^['"]+/, '')
          if (!candidate || candidate.startsWith('-')) continue
          if (candidate.includes('://') || candidate.includes('=') || candidate.includes('*')) continue
          if (!candidate.includes('/') && !candidate.includes('\\') && !LOOKS_LIKE_FILE.test(candidate)) {
            continue
          }
          const normalized = candidate.replace(/\\/g, '/').replace(/^\.\//, '')
          if (normalized.length < 3) continue
          found.add(normalized)
        }
      }
    }
  }
  return found
}

/**
 * `shellTouchedPaths` 的集合里有没有这个路径。
 *
 * 集合保留原文大小写（Linux 上大小写就是文件名的一部分），比较时两边都归一化。
 * 命令里只写了文件名或相对片段时（`sed -i … index.ts`、`src/main/x.ts`）也算命中。
 */
export function pathTouchedByShell(paths: Set<string>, relPath: string): boolean {
  const wanted = normalize(relPath)
  const base = wanted.split('/').pop() ?? wanted
  for (const entry of paths) {
    const normalized = normalize(entry)
    if (normalized === wanted) return true
    if (base.length > 2 && (normalized === base || normalized.endsWith(`/${base}`))) return true
  }
  return false
}

/** shell 命令行里是否提到过这个路径（用于给改动条目加 note）。 */
export function shellMayTouch(messages: StoredMessage[], relPath: string): boolean {
  return pathTouchedByShell(shellTouchedPaths(messages), relPath)
}

export type UndoOutcome =
  | { status: 'ok'; text: string }
  | { status: 'delete' }
  | { status: 'conflict'; reason: string }

/**
 * 从基线重放出本会话写入后的内容。账本断了返回 null（宽松匹配一律不认）。
 * 冲突交给模型时用它告诉模型「这个会话到底想把文件变成什么样」。
 */
export function replayWrites(baseline: string | null, steps: WriteStep[]): string | null {
  if (baseline === null && steps.length > 0 && steps[0]!.kind === 'patch') return null
  let text = baseline ?? ''
  for (const step of steps) {
    const next = applyStep(text, step)
    if (next === null) return null
    text = next
  }
  return text
}

export interface UndoInput {
  /** 磁盘现在的文本；null 表示文件已不存在。 */
  current: string | null
  /** 会话基线（会话开始时）的文本；null 表示文件当时不存在。 */
  baseline: string | null
  steps: WriteStep[]
}

function crlfVariant(value: string): string {
  return value.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
}

/** 严格替换：命中次数不是 1（或 replaceAll 下一次都没有）就算冲突。 */
function undoEdit(text: string, edit: LedgerEdit): string | null {
  if (edit.newText === '') return null
  const attempts: Array<{ needle: string; replacement: string }> = [
    { needle: edit.newText, replacement: edit.oldText },
  ]
  if (text.includes('\r\n') && !edit.newText.includes('\r\n')) {
    attempts.push({ needle: crlfVariant(edit.newText), replacement: crlfVariant(edit.oldText) })
  }
  for (const attempt of attempts) {
    let hits = 0
    let first = -1
    let from = 0
    for (;;) {
      const index = text.indexOf(attempt.needle, from)
      if (index === -1) break
      hits += 1
      if (first === -1) first = index
      from = index + Math.max(1, attempt.needle.length)
    }
    if (hits === 0) continue
    if (!edit.replaceAll && hits > 1) return null
    return edit.replaceAll
      ? text.split(attempt.needle).join(attempt.replacement)
      : text.slice(0, first) + attempt.replacement + text.slice(first + attempt.needle.length)
  }
  return null
}

/** 单步正向重放，只用于算出每一步前后的内容；宽松匹配一律判账本断裂。 */
function applyStep(text: string, step: WriteStep): string | null {
  if (step.kind === 'write') return step.content ?? ''
  let current = text
  for (const edit of step.edits ?? []) {
    if (edit.oldText === '') return null
    const index = current.indexOf(edit.oldText)
    if (index === -1) {
      if (current.includes('\r\n') && !edit.oldText.includes('\r\n')) {
        const needle = crlfVariant(edit.oldText)
        const crlfIndex = current.indexOf(needle)
        if (crlfIndex === -1) return null
        const replacement = crlfVariant(edit.newText)
        current = edit.replaceAll
          ? current.split(needle).join(replacement)
          : current.slice(0, crlfIndex) + replacement + current.slice(crlfIndex + needle.length)
        continue
      }
      return null
    }
    if (edit.replaceAll) {
      current = current.split(edit.oldText).join(edit.newText)
      continue
    }
    if (current.indexOf(edit.oldText, index + edit.oldText.length) !== -1) return null
    current = current.slice(0, index) + edit.newText + current.slice(index + edit.oldText.length)
  }
  return current
}

function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

interface Block {
  /** 写入方（own）的片段 */
  own: string[]
  /** 写入之前（prior）的片段 */
  prior: string[]
}

/** own → prior 的行级变更块，用于撤销一次整文件写入。 */
function diffBlocks(own: string[], prior: string[]): Block[] | null {
  if (own.length * prior.length > MAX_BLOCK_LCS_CELLS) return null
  const n = own.length
  const m = prior.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i]![j] = own[i] === prior[j] ? (dp[i + 1]![j + 1] ?? 0) + 1 : Math.max(dp[i + 1]![j] ?? 0, dp[i]![j + 1] ?? 0)
    }
  }
  const blocks: Block[] = []
  let i = 0
  let j = 0
  let block: Block | null = null
  const open = (): Block => {
    if (!block) block = { own: [], prior: [] }
    return block
  }
  const close = (): void => {
    if (block) blocks.push(block)
    block = null
  }
  while (i < n && j < m) {
    if (own[i] === prior[j]) {
      close()
      i += 1
      j += 1
    } else if ((dp[i + 1]![j] ?? 0) >= (dp[i]![j + 1] ?? 0)) {
      open().own.push(own[i] ?? '')
      i += 1
    } else {
      open().prior.push(prior[j] ?? '')
      j += 1
    }
  }
  while (i < n) {
    open().own.push(own[i] ?? '')
    i += 1
  }
  while (j < m) {
    open().prior.push(prior[j] ?? '')
    j += 1
  }
  close()
  return blocks
}

function indexOfBlock(lines: string[], block: string[], from: number): number {
  if (block.length === 0) return -1
  const last = lines.length - block.length
  for (let start = Math.max(0, from); start <= last; start += 1) {
    let hit = true
    for (let offset = 0; offset < block.length; offset += 1) {
      if (lines[start + offset] !== block[offset]) {
        hit = false
        break
      }
    }
    if (hit) return start
  }
  return -1
}

/**
 * 按源文本的换行风格与结尾状态拼回字符串。
 *
 * 拆分时 `splitLines` 已经吃掉了 `\r` 和最后一个空行，拼回来时必须补上：
 * 只认 `\r\n` 会丢掉 Unix 文件末尾的换行（每撤销一次少一行），
 * 一律用 `\n` 会把 CRLF 文件整体改写成 LF。
 */
function joinLines(lines: string[], source: string): string {
  if (lines.length === 0) return ''
  const crlf = source.includes('\r\n')
  const body = lines.join(crlf ? '\r\n' : '\n')
  if (!source.endsWith('\n')) return body
  return `${body}${crlf ? '\r\n' : '\n'}`
}

/**
 * 把当前文本里「本次写入引入的片段」换回写入前的片段，别的行原样保留。
 * 任一片段定位不到、或出现多处，就算冲突。
 */
function undoWholeFileWrite(current: string, own: string, prior: string): string | null {
  if (current === own) return prior
  const lines = splitLines(current)
  const blocks = diffBlocks(splitLines(own), splitLines(prior))
  if (!blocks) return null
  let out = lines
  for (const block of blocks) {
    const start = indexOfBlock(out, block.own, 0)
    if (start === -1) return null
    if (indexOfBlock(out, block.own, start + 1) !== -1) return null
    out = [...out.slice(0, start), ...block.prior, ...out.slice(start + block.own.length)]
  }
  return joinLines(out, current)
}

/**
 * 逆序撤销本会话对该文件的全部写入。
 *
 * 先在内存里重放出每一步之后的内容，这样 `write_file`（整文件覆盖）也知道自己
 * 之前是什么，撤销时只需把「它引入的片段」换回去，不会碰到别人写的行。
 */
export function undoWrites(input: UndoInput): UndoOutcome {
  const steps = input.steps
  if (steps.length === 0) return { status: 'conflict', reason: 'no-ledger' }
  if (input.current === null) {
    return input.baseline === null
      ? { status: 'delete' }
      : { status: 'conflict', reason: 'file-missing' }
  }

  const snapshots: string[] = []
  let replayText = input.baseline ?? ''
  for (const step of steps) {
    if (step.kind === 'patch' && input.baseline === null && snapshots.length === 0) {
      return { status: 'conflict', reason: 'ledger-gap' }
    }
    const next = applyStep(replayText, step)
    if (next === null) return { status: 'conflict', reason: 'ledger-gap' }
    replayText = next
    snapshots.push(next)
  }

  let text = input.current
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!
    if (step.kind === 'patch') {
      for (const edit of [...(step.edits ?? [])].reverse()) {
        const undone = undoEdit(text, edit)
        if (undone === null) return { status: 'conflict', reason: 'match' }
        text = undone
      }
      continue
    }
    const own = step.content ?? ''
    const prior = index === 0 ? input.baseline : (snapshots[index - 1] ?? null)
    if (prior === null) {
      // 会话创建了这个文件：只有磁盘仍然是那一次写入的结果时才敢删。
      return text === own ? { status: 'delete' } : { status: 'conflict', reason: 'created-file-edited-later' }
    }
    const undone = undoWholeFileWrite(text, own, prior)
    if (undone === null) return { status: 'conflict', reason: 'whole-file-write' }
    text = undone
  }

  if (input.baseline === null) {
    return text.trim() === '' ? { status: 'delete' } : { status: 'conflict', reason: 'created-file-edited-later' }
  }
  return { status: 'ok', text }
}
