// 进程内路径锁：同一个文件的「读 → 改 → 写」必须串行。
//
// 解决的是同一 Pilot 进程里多个会话同时改一个文件：`applyPatch` 是
// 读全文 → 在内存里改 → 整文件写回，两个会话交错执行时后写的那个会把前一个
// 的改动整段盖掉，而且两边都认为自己成功了。加了这把锁以后，后一个的读发生
// 在前一个写完之后，它读到的就是最新内容。
//
// 边界：这把锁只在一个进程内有效。跨进程（PILOT_USER_DATA_DIR 另起的实例、
// 编辑器、git）不共享这把锁，它们之间靠原子的 `.tmp` + rename 和 git 自己。
// 也因为这个原因，`task` 里不能再对同一个 target 取锁：没有重入，会等自己。
import { resolve } from 'node:path'

const chains = new Map<string, Promise<void>>()

/**
 * Windows 的文件系统大小写不敏感，`src/A.ts` 与 `SRC/a.ts` 是同一个文件，
 * 所以 key 统一取绝对路径再小写。符号链接的别名不在这一层处理：写入前
 * `resolveForWrite` 已经拒绝了穿过符号链接的路径。
 */
export function lockKeyFor(target: string): string {
  return resolve(target).toLowerCase()
}

/** 同一个 key 上排队，前一个失败也要把位置让给下一个。 */
export async function withPathLock<T>(target: string, task: () => Promise<T>): Promise<T> {
  const key = lockKeyFor(target)
  const previous = chains.get(key)
  const run = previous ? previous.then(task, task) : task()
  // 队列里只留最后一个，否则每写一次文件就多一条永不回收的 promise 链。
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  chains.set(key, settled)
  try {
    return await run
  } finally {
    if (chains.get(key) === settled) chains.delete(key)
  }
}

/** Only for tests: whether anyone is queued or holding this path. */
export function lockPending(target: string): boolean {
  return chains.has(lockKeyFor(target))
}
