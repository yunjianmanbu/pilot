/**
 * 以 limit 并发跑一批异步 job。
 * jobs: [() => Promise<any>]
 * 返回 { results, errors }，results 与 jobs 同序。
 */
export async function runBatch(jobs, limit = 4) {
  const size = Math.max(1, Math.floor(limit) || 1)
  const results = []
  const errors = []
  for (let i = 0; i < jobs.length; i += size) {
    const chunk = jobs.slice(i, i + size)
    results.push(...(await Promise.all(chunk.map((job) => job()))))
  }
  return { results, errors }
}
