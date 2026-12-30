import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

/**
 * 「临时文件 + rename」的原子写盘。
 *
 * 起因（真实报告，2026-12-19 晚）：`pilot dev` 的三个任务先后在 `save()` 里抛
 * `EPERM: operation not permitted, rename '…/pilot-core.json.tmp' -> '…/pilot-core.json'`
 * 并整轮判失败。Windows 上目标（或临时）文件被杀软实时扫描、搜索索引或备份工具
 * 短暂持有句柄时，rename 就会报 EPERM / EBUSY；原先临时文件名固定成 `${path}.tmp`
 * 且不重试，一次几毫秒的占用就会把写盘变成硬失败。
 *
 * 这里做三件事（与 `companion/handlers/runtime.ts:75` 的 renameWithRetry 同一思路，
 * 提到共享模块供 core / messages / runs 复用）：
 *
 * 1. 临时文件名带 pid 与随机后缀，同一路径的并发写不再撞同一个名字；
 * 2. rename 遇到 EPERM / EACCES / EBUSY / EEXIST 时退避重试（10/20/30/40 ms，最多 5 次）；
 * 3. 失败时清理自己那份临时文件，并把 errno 翻成能照着做的中文提示（仍带 code）；
 * 4. 句柄被长期占着（一个没退出的 grep 子孙、杀软、索引）时 rename 永远过不去，
 *    但目标文件本身通常还允许原地写（2026-12-29 实测：同日 14:27 `grep -o` 在
 *    3.5MB 单行 JSON 上回溯爆炸成为孤儿，rename 报 EPERM 而 writeFile 成功）。
 *    这时退化成原地覆写，不让一轮任务因为一句统计命令整轮判失败。
 */

const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST'])
export const ATOMIC_WRITE_MAX_ATTEMPTS = 5
export const ATOMIC_WRITE_RETRY_DELAY_MS = 10

export interface AtomicWriteOptions {
  mode?: number
  /** 总尝试次数（含首次），默认 5。 */
  attempts?: number
  /** 首次重试前的等待毫秒数，之后线性递增，默认 10。 */
  retryDelayMs?: number
  /** 测试注入：替换 rename。 */
  renameFn?: (from: string, to: string) => Promise<void>
  /** 测试注入：替换等待。 */
  sleepFn?: (ms: number) => Promise<void>
  /** rename 重试全部失败后是否退化为原地覆写，默认 true。 */
  fallbackInPlace?: boolean
  /** 测试注入：替换原地覆写。 */
  writeInPlaceFn?: (target: string, body: string) => Promise<void>
}

export function atomicTempPath(target: string): string {
  return `${target}.${process.pid}.${randomUUID()}.tmp`
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? ''
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 原子写入 `body` 到 `target`。失败时抛错（目标文件保持旧内容，临时文件已清理）。
 * 调用方仍可继续依赖「抛错 = 没写成」这一约定。
 */
export async function writeFileAtomic(
  target: string,
  body: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const attempts = Math.max(1, options.attempts ?? ATOMIC_WRITE_MAX_ATTEMPTS)
  const baseDelay = Math.max(0, options.retryDelayMs ?? ATOMIC_WRITE_RETRY_DELAY_MS)
  const doRename = options.renameFn ?? rename
  const sleep = options.sleepFn ?? defaultSleep
  const writeInPlace =
    options.writeInPlaceFn ??
    ((file: string, data: string) => writeFile(file, data, { encoding: 'utf8', mode: options.mode }))
  const temp = atomicTempPath(target)
  await mkdir(dirname(target), { recursive: true })
  try {
    await writeFile(temp, body, { encoding: 'utf8', mode: options.mode })
    for (let attempt = 1; ; attempt += 1) {
      try {
        await doRename(temp, target)
        return
      } catch (error) {
        const code = errorCode(error)
        if (attempt >= attempts || !RETRY_CODES.has(code)) {
          if (RETRY_CODES.has(code) && options.fallbackInPlace !== false) {
            // 原地覆写会先截断，万一写到一半失败，旧内容得能写回去。
            const previous = await readFile(target, 'utf8').catch(() => null)
            try {
              await writeInPlace(target, body)
              return
            } catch {
              if (previous !== null) await writeInPlace(target, previous).catch(() => undefined)
              // 原地写也不行：继续走原来的报错，保留「抛错 = 没写成」的约定。
            }
          }
          const err = new Error(
            `无法写入 ${basename(target)}：文件正被其他程序占用或只读（${code || '未知错误'}），` +
              `已尝试 ${attempt} 次。请关闭打开它的程序（杀毒/同步/备份）后重试`,
            { cause: error },
          ) as NodeJS.ErrnoException
          err.code = code || undefined
          throw err
        }
        await sleep(baseDelay * attempt)
      }
    }
  } finally {
    // rename 成功后临时文件已经不在了；失败才需要清，不能让 .tmp 堆在用户目录里。
    await rm(temp, { force: true }).catch(() => undefined)
  }
}
