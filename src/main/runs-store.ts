import { appendFile, mkdir, unlink } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { RunRecord } from '../shared/types'
import { writeFileAtomic } from './atomic-write'

/**
 * 运行记录（runs）的独立存储。
 *
 * 为什么不在 `pilot-core.json` 里：core 每次保存都整份重写，而一条 run 里
 * `usageSteps` 一步一个样本，实测占 core 体积的 95%（748 条 / 6.1 MB）。于是
 * 每完成一次任务——哪怕只是改了条反馈——都要重写 7 MB 的 JSON。外置之后
 * core 回到 1 MB 以内，`readJson` 解析失败就退回 `defaults()`（即所有工作区
 * 和设置无声消失）的风险窗口也随之缩小。
 *
 * 布局：`<userData>/runs/<工作区哈希>.jsonl`，一个工作区一个文件。
 * 一行一个事件，后写的覆盖先写的（按 run id 合并）：
 *
 *   {"t":"meta","path":"…"}                 文件属于哪个工作区（诊断用）
 *   {"t":"run","run":{…}}                   开跑时的完整记录
 *   {"t":"patch","id":"run-1","patch":{…}}  结束 / 打分的增量
 *
 * 只追加不原地改写，所以一次 `finishRun` 是一次 append，而不是重写整个库。
 * 合并后的有效记录涨到两倍窗口时压缩一次（重写为每 run 一条），否则反复
 * 重跑同一个任务的会话会让文件无限增长。
 *
 * 单写者假设：只有 Electron 主进程写这些文件，同一文件的写操作在本类内部
 * 串行排队，所以不需要文件锁。
 */

export const RUNS_DIR = 'runs'
/** 每个工作区保留的运行记录条数（与旧 core 的上限一致）。 */
export const MAX_RUNS_PER_WORKSPACE = 200
/** 追加多少次后压缩一次：文件稳态在 1~2 倍窗口之间。 */
const COMPACT_AFTER_APPENDS = MAX_RUNS_PER_WORKSPACE
const FILE_MODE = 0o600

export type RunsEvent =
  | { t: 'run'; run: RunRecord }
  | { t: 'patch'; id: string; patch: Partial<RunRecord> }

interface MetaEvent {
  t: 'meta'
  path: string
}

/**
 * 工作区的路径不进文件名（Windows 上文件名长度和非法字符都受限制，中文名也
 * 难以回读），改用稳定哈希。路径本身写在 `meta` 行里，出问题能查是哪个目录。
 */
export function runsFileName(workspacePath: string): string {
  return `${createHash('sha1').update(workspacePath).digest('hex').slice(0, 20)}.jsonl`
}

/** 把一批 run 写成文件体：meta 行 + 每个 run 一条，旧的在前（与 append 顺序一致）。 */
function serializeRuns(workspacePath: string, runs: RunRecord[]): string {
  const lines = [JSON.stringify({ t: 'meta', path: workspacePath } satisfies MetaEvent)]
  // 调用方传的是「新的在前」（与 `runs()` 的返回值一致），文件里按写入时序旧→新。
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]
    if (run) lines.push(JSON.stringify({ t: 'run', run } satisfies RunsEvent))
  }
  return `${lines.join('\n')}\n`
}

export class RunsStorage {
  /** 同一文件的写操作串行执行：append 与 compaction 不能交错。 */
  private readonly queue = new Map<string, Promise<void>>()
  /** 自上次压缩以来追加的次数。 */
  private readonly appends = new Map<string, number>()

  constructor(private readonly root: string) {}

  runsPath(workspacePath: string): string {
    return join(this.root, RUNS_DIR, runsFileName(workspacePath))
  }

  existsSync(workspacePath: string): boolean {
    return existsSync(this.runsPath(workspacePath))
  }

  /**
   * 同步读取：`Store.runs()` 是同步访问器，调用方（进化证据、计费汇总、IPC）
   * 都在同步路径上。单文件上限约 2 MB，首次解析几十毫秒，之后走内存。
   *
   * 返回 null 表示文件不存在（调用方应保留内存里的内容，等迁移）；
   * 返回空数组表示文件存在但还没有记录。
   */
  readSync(workspacePath: string): RunRecord[] | null {
    let text: string
    try {
      text = readFileSync(this.runsPath(workspacePath), 'utf8')
    } catch {
      return null
    }
    const byId = new Map<string, RunRecord>()
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let event: Record<string, unknown>
      try {
        event = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        // 崩溃可能留下半行；前面的记录仍然有效，和 transcript 的处理一致。
        continue
      }
      if (event['t'] === 'run') {
        const run = event['run'] as RunRecord | undefined
        if (!run || typeof run.id !== 'string') continue
        byId.set(run.id, run)
      } else if (event['t'] === 'patch') {
        const id = event['id']
        if (typeof id !== 'string') continue
        const current = byId.get(id)
        // 补丁早于它的开跑记录（压缩时被裁掉的旧 run）：没有基线可合并，丢掉。
        if (!current) continue
        byId.set(id, { ...current, ...(event['patch'] as Partial<RunRecord>) })
      }
    }
    // 插入顺序 = 首次出现顺序 = 开始时间旧→新；对外要新的在前。
    const runs = [...byId.values()].reverse()
    // 上一个进程没来得及收尾的 run 不可能还在跑：与 core 时代
    // `sanitizeWorkspace` 的处理保持一致，否则界面永远显示「运行中」。
    return runs
      .map((run) => (run.status === 'running' ? { ...run, status: 'interrupted' as const } : run))
      .slice(0, MAX_RUNS_PER_WORKSPACE)
  }

  /** 追加一条事件。失败会抛错：磁盘是真相，静默失败等于丢记录。 */
  append(workspacePath: string, event: RunsEvent): Promise<void> {
    return this.enqueue(workspacePath, async () => {
      const file = this.runsPath(workspacePath)
      await mkdir(dirname(file), { recursive: true })
      await appendFile(file, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: FILE_MODE })
    })
  }

  /**
   * 整份重写（首次迁移与压缩共用）。临时文件 + rename，所以中途失败留下的
   * 是完整的新文件或完整的旧文件，不会出现半截账本。
   */
  writeAll(workspacePath: string, runs: RunRecord[]): Promise<void> {
    return this.enqueue(workspacePath, async () => {
      const file = this.runsPath(workspacePath)
      await mkdir(dirname(file), { recursive: true })
      await writeFileAtomic(file, serializeRuns(workspacePath, runs), { mode: FILE_MODE })
      this.appends.set(workspacePath, 0)
    })
  }

  /** 记一次追加。压缩由调用方在内存更新完之后再判断（见 `shouldCompact`）。 */
  noteAppend(workspacePath: string): void {
    this.appends.set(workspacePath, (this.appends.get(workspacePath) ?? 0) + 1)
  }

  /** 追加次数够多就该压缩了；`writeAll` 会把计数清零。 */
  shouldCompact(workspacePath: string): boolean {
    return (this.appends.get(workspacePath) ?? 0) >= COMPACT_AFTER_APPENDS
  }

  async remove(workspacePath: string): Promise<void> {
    this.appends.delete(workspacePath)
    const previous = this.queue.get(workspacePath)
    this.queue.delete(workspacePath)
    await previous?.catch(() => undefined)
    await unlink(this.runsPath(workspacePath)).catch(() => undefined)
  }

  /**
   * 工作区换了注册路径：把运行记录文件搬到新路径的哈希名下，再删旧文件。
   * 旧文件不存在时返回 false；写入失败会抛错且保留旧文件，不会两头落空。
   */
  async move(from: string, to: string): Promise<boolean> {
    if (from === to) return false
    const previous = this.queue.get(from)
    await previous?.catch(() => undefined)
    const runs = this.readSync(from)
    if (runs === null) return false
    await this.writeAll(to, runs)
    await this.remove(from)
    return true
  }

  private enqueue(workspacePath: string, task: () => Promise<void>): Promise<void> {
    const previous = this.queue.get(workspacePath) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task)
    this.queue.set(workspacePath, next)
    void next
      .catch(() => undefined)
      .then(() => {
        if (this.queue.get(workspacePath) === next) this.queue.delete(workspacePath)
      })
    return next
  }
}
