// 真实实现基准 + 两引擎对照：同一查询在「内置扫描」与「ripgrep」下结果集必须一致。
//
// 这是一组**基准探针**，不是回归门：它跑真实仓库的全文搜索，几十秒起步，所以默认
// 跳过，不让每一次全量测试都为它付这个成本。要用时显式打开（在 pilot/pilot 下）：
//   BENCH=1 node node_modules/vitest/vitest.mjs run tests/zz-bench-search-real.test.ts
// 需要 rg 对照的项：RG_DIR=<含 rg.exe 的目录>，不给就只跑内置那几项（对照项会 SKIP）。
// 扫描根默认取仓库根（从本文件位置推导，不在代码里写死本机路径），可用 BENCH_ROOT 覆盖。
import { describe, expect, it, afterAll } from 'vitest'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { searchFiles } from '../src/main/workspace'
import { invalidateSearchCache, resetRipgrepCache } from '../src/main/workspace/search-collect'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const ROOT = process.env['BENCH_ROOT'] ?? REPO_ROOT
const BENCH = process.env['BENCH'] === '1'

/** 仓库自带 `tmp/rgdir/<ripgrep-…>/rg.exe` 时直接用它，省掉每次手写 RG_DIR。 */
function findRipgrepDir(): string {
  const base = join(REPO_ROOT, 'tmp', 'rgdir')
  if (!existsSync(base)) return ''
  for (const name of readdirSync(base)) {
    const dir = join(base, name)
    if (existsSync(join(dir, 'rg.exe')) || existsSync(join(dir, 'rg'))) return dir
  }
  return ''
}

const RG_DIR = process.env['RG_DIR'] ?? findRipgrepDir()
const BASE_PATH = process.env['PATH'] ?? ''

function keySet(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('…') && line !== '--')
    .map((line) => line.replace(/:[^:]*$/, ''))
    .sort()
}

describe.skipIf(!BENCH)('two-engine parity', () => {
  const queries = [
    { query: 'invalidateSearchCache' },
    { query: 'searchFiles', glob: '*.ts' },
    { query: 'SEARCH_CONCURRENCY' },
    { query: 'regExp\\(', regex: true, glob: '*.{ts,tsx}' },
    { query: 'setTheme', path: 'pilot/pilot/src' },
  ]

  it('returns the same match set with and without ripgrep', async () => {
    if (!RG_DIR) {
      console.log('SKIP: RG_DIR not set')
      return
    }
    for (const spec of queries) {
      process.env['PATH'] = BASE_PATH
      process.env['PILOT_SEARCH_ENGINE'] = 'builtin'
      resetRipgrepCache()
      invalidateSearchCache()
      const t0 = Date.now()
      const builtin = await searchFiles(ROOT, { ...spec, maxResults: 200 })
      const builtinMs = Date.now() - t0
      expect(builtin.metadata['engine']).toBe('builtin')

      process.env['PATH'] = `${RG_DIR}${process.platform === 'win32' ? ';' : ':'}${BASE_PATH}`
      // 默认策略（auto）现在会选内置，对拍必须显式钉住 rg 才能真的两边都跑。
      process.env['PILOT_SEARCH_ENGINE'] = 'ripgrep'
      resetRipgrepCache()
      invalidateSearchCache()
      const t1 = Date.now()
      const rg = await searchFiles(ROOT, { ...spec, maxResults: 200 })
      const rgMs = Date.now() - t1

      const a = keySet(builtin.output)
      const b = keySet(rg.output)
      const onlyBuiltin = a.filter((x) => !b.includes(x))
      const onlyRg = b.filter((x) => !a.includes(x))
      console.log(
        JSON.stringify({
          spec,
          engine: rg.metadata['engine'],
          fallback: rg.metadata['fallback'] ?? null,
          builtinMs,
          rgMs,
          builtinMatches: a.length,
          rgMatches: b.length,
          onlyBuiltin: onlyBuiltin.slice(0, 8),
          onlyRg: onlyRg.slice(0, 8),
        }),
      )
      expect(rg.metadata['engine']).toBe('ripgrep')
      expect(onlyBuiltin).toEqual([])
      expect(onlyRg).toEqual([])
    }
  }, 600_000)

  it('rejects an uncompilable regex with a readable message', async () => {
    process.env['PATH'] = BASE_PATH
    process.env['PILOT_SEARCH_ENGINE'] = 'builtin'
    resetRipgrepCache()
    invalidateSearchCache()
    await expect(searchFiles(ROOT, { query: 'regEx(Query', regex: true })).rejects.toThrow(
      /Invalid regular expression/,
    )
  }, 60_000)

  it('records cold and warm timing from the workspace root', async () => {
    // 默认策略（auto）：量的是用户真的会跑的那条路径。
    delete process.env['PILOT_SEARCH_ENGINE']
    process.env['PATH'] = BASE_PATH
    resetRipgrepCache()
    invalidateSearchCache()
    const t0 = Date.now()
    const cold = await searchFiles(ROOT, { query: 'invalidateSearchCache' })
    const coldMs = Date.now() - t0
    const t1 = Date.now()
    const warm = await searchFiles(ROOT, { query: 'invalidateSearchCache' })
    const warmMs = Date.now() - t1
    console.log(
      JSON.stringify({
        root: ROOT,
        coldMs,
        warmMs,
        globMatched: cold.metadata['globMatched'],
        dirsPruned: cold.metadata['dirsPruned'],
        ignore: cold.metadata['ignore'],
        warmCacheHit: warm.metadata['cacheHit'],
      }),
    )
    expect(warm.metadata['cacheHit']).toBe(true)
    expect(join(ROOT)).toBeTruthy()
  }, 600_000)

  afterAll(() => {
    delete process.env['PILOT_SEARCH_ENGINE']
    process.env['PATH'] = BASE_PATH
    resetRipgrepCache()
  })
})
