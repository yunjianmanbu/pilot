// 提示词变更历史：把每条 static 提示词的当前文本与上次记录比对，变了就追加一版。
//
// 为什么落盘而不是只在内存里：用户问的是"这句话什么时候被改成了现在这样"，
// 答案必须跨重启存在。文件放在 userData 下（调用方传路径），不进工作区，
// 不会被自改流程或 git 带走。
//
// 三条边界：
// - 比对只认 hash：文本没变就不写盘，因此打开设置多少次都不会长出假版本；
// - 每条最多保留 `PROMPT_REVISIONS_PER_ENTRY` 版，最早的自然淘汰；
// - 读写失败一律吞掉：历史是辅助信息，不能反过来让设置页打不开。
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { PROMPT_REVISIONS_PER_ENTRY, type PromptRevision } from '../shared/prompts'

/** 行级 LCS 的上限：提示词远小于这个量级，超过就退化成多重集差，避免 O(n²) 炸内存。 */
const LCS_MAX_LINES = 400

export function promptHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

function toLines(text: string): string[] {
  // 空文本是 0 行，不是 1 行空行：否则「第一版」会被算成删掉了 1 行。
  if (text.length === 0) return []
  return text.split(/\r?\n/)
}

/**
 * 两版文本的行级增删数量。
 *
 * 用 LCS 而不是「行数相减」：中间插入一行会让后者算成 0 增 0 删。只用计数不用
 * 完整补丁，是因为设置页要回答的是「这次改动大小」，逐行 diff 由当前文本与历史
 * 文本并排看即可。
 */
export function lineDelta(previous: string, next: string): { added: number; removed: number } {
  const before = toLines(previous)
  const after = toLines(next)
  if (before.length > LCS_MAX_LINES || after.length > LCS_MAX_LINES) {
    const counts = new Map<string, number>()
    for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1)
    let common = 0
    for (const line of after) {
      const left = counts.get(line) ?? 0
      if (left <= 0) continue
      common += 1
      counts.set(line, left - 1)
    }
    return { added: after.length - common, removed: before.length - common }
  }
  // 滚动数组算最长公共子序列长度。
  let previousRow = new Array<number>(after.length + 1).fill(0)
  for (let i = 1; i <= before.length; i += 1) {
    const row = new Array<number>(after.length + 1).fill(0)
    for (let j = 1; j <= after.length; j += 1) {
      row[j] =
        before[i - 1] === after[j - 1]
          ? previousRow[j - 1]! + 1
          : Math.max(previousRow[j]!, row[j - 1]!)
    }
    previousRow = row
  }
  const common = previousRow[after.length] ?? 0
  return { added: after.length - common, removed: before.length - common }
}

export interface PromptHistoryFile {
  version: 1
  entries: Record<string, PromptRevision[]>
}

export interface PromptSnapshot {
  id: string
  text: string
}

/**
 * 记录一次快照，返回最新的完整历史（按 id）。
 *
 * `now` 可注入，测试里用来固定时间戳。
 */
export async function recordPromptRevisions(
  file: string,
  snapshots: PromptSnapshot[],
  now: Date = new Date(),
): Promise<Record<string, PromptRevision[]>> {
  const history = await readPromptHistory(file)
  let changed = false
  for (const snapshot of snapshots) {
    const hash = promptHash(snapshot.text)
    const list = history[snapshot.id] ?? []
    const last = list[list.length - 1]
    if (last && last.hash === hash) continue
    const delta = last ? lineDelta(last.text, snapshot.text) : { added: toLines(snapshot.text).length, removed: 0 }
    const revision: PromptRevision = {
      at: now.toISOString(),
      hash,
      text: snapshot.text,
      added: delta.added,
      removed: delta.removed,
    }
    history[snapshot.id] = [...list, revision].slice(-PROMPT_REVISIONS_PER_ENTRY)
    changed = true
  }
  if (changed) await writePromptHistory(file, { version: 1, entries: history })
  return history
}

export async function readPromptHistory(file: string): Promise<Record<string, PromptRevision[]>> {
  try {
    const raw = await readFile(file, 'utf8')
    const parsed = JSON.parse(raw) as Partial<PromptHistoryFile>
    if (!parsed || typeof parsed !== 'object' || !parsed.entries) return {}
    const out: Record<string, PromptRevision[]> = {}
    for (const [id, list] of Object.entries(parsed.entries)) {
      if (!Array.isArray(list)) continue
      out[id] = list
        .filter(
          (item): item is PromptRevision =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as PromptRevision).hash === 'string' &&
            typeof (item as PromptRevision).text === 'string',
        )
        .slice(-PROMPT_REVISIONS_PER_ENTRY)
    }
    return out
  } catch {
    // 文件不存在、被截断、被手改坏：都当成「还没有历史」，下一版会重新记。
    return {}
  }
}

export async function writePromptHistory(file: string, data: PromptHistoryFile): Promise<void> {
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  } catch {
    // 历史写不进去不影响功能：当前文本照样能从代码里看到。
  }
}
