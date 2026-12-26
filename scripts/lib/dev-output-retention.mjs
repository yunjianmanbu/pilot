/**
 * 开发版产物目录（`pilot/release-dev*`）的保留策略。
 *
 * 每出一次包就多一个约 258 MB 的 `release-dev-<序号>`（被占用时序号继续涨），
 * 长期不清会累积几十 GB（2026-12-23 实测 161 个目录）。这里只回答一个问题：
 * 哪些目录已经超过保留期、可以删掉。删除动作留给调用方，以免测试碰磁盘。
 */

/** 默认保留天数：出包后自动清理比这更旧的产物目录。 */
export const DEFAULT_KEEP_DAYS = 7

const DAY_MS = 24 * 60 * 60 * 1000
const OUTPUT_NAME = /^release-dev(-\d+)?$/

/**
 * 从 `pilot/` 下的目录名里挑出过期产物。
 *
 * @param {Array<{ name: string, mtimeMs: number }>} entries 目录项（名字 + 修改时间）
 * @param {{ now?: number, keepDays?: number, keep?: string[] }} [options]
 * @returns {string[]} 应当删除的目录名；`keep` 里的名字（本次产物、正在运行的）永远不选。
 */
export function selectExpiredOutputs(entries, options = {}) {
  const now = options.now ?? Date.now()
  const keepDays = options.keepDays ?? DEFAULT_KEEP_DAYS
  if (!(keepDays > 0)) return []
  const cutoff = now - keepDays * DAY_MS
  const keep = new Set(options.keep ?? [])
  return entries
    .filter((entry) => OUTPUT_NAME.test(entry.name) && !keep.has(entry.name))
    .filter((entry) => entry.mtimeMs < cutoff)
    .map((entry) => entry.name)
}
