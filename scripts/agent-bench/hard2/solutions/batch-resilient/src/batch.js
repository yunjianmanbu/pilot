/**
 * 以 limit 并发跑一批异步 job。
 * jobs: [() => Promise<any>]
 * 返回 { results, errors }：results 与 jobs 同序，errors 按 index 升序。
 * 单个 job 失败不影响其他 job。
 */
export async function runBatch(jobs, limit = 4) {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    throw new RangeError('limit 必须是正数：' + limit)
  }
  const size = Math.floor(limit)
  const results = new Array(jobs.length)
  const errors = []
  let next = 0

  const worker = async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= jobs.length) return
      try {
        results[index] = await jobs[index]()
      } catch (error) {
        errors.push({ index, message: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  const workers = Array.from({ length: Math.min(size, jobs.length) || 1 }, () => worker())
  await Promise.all(workers)
  errors.sort((a, b) => a.index - b.index)
  return { results, errors }
}
