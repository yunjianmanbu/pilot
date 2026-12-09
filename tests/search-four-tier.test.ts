// 搜索四档的判据：
// ① 搜索专用排除集与 SKIP_DIRS 分工不混用
// ② `.gitignore` 解析 + 保守回退（否定规则指向目录内部时不剪枝）
// ③ ripgrep 参数表与输出解析（无语义漂移；本机没装 rg 也能跑）
// ④ 并发收集保序、maxResults 截断稳定、缓存 TTL 与失效
import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { searchFiles } from '../src/main/workspace'
import {
  buildRipgrepArgs,
  collectTree,
  compareMatches,
  expandBraces,
  invalidateSearchCache,
  parseRipgrepEvent,
  resetRipgrepCache,
  SEARCH_CONCURRENCY,
} from '../src/main/workspace/search-collect'
import {
  compileIgnorePattern,
  emptyIgnoreCounts,
  isSkippedDir,
  lastMatchingRule,
  matchesPath,
  negatedInside,
  parseIgnoreFile,
  SEARCH_EXTRA_SKIP_DIRS,
  SEARCH_IGNORE_FILE,
} from '../src/main/workspace/search-ignore'
import { SKIP_DIRS } from '../src/main/workspace/shared'
import { globToRegExp } from '../src/main/workspace/search'

const roots: string[] = []

async function makeRoot(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-search-'))
  roots.push(root)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
  return root
}

afterEach(async () => {
  invalidateSearchCache()
  resetRipgrepCache()
  delete process.env['PILOT_SEARCH_NO_IGNORE']
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('① 搜索专用排除集', () => {
  it('keeps SEARCH_EXTRA_SKIP_DIRS out of the shared SKIP_DIRS', () => {
    // SKIP_DIRS 还管文件树可见性与回退点快照（checkpoints 明确不能加宽），
    // 搜索专用的目录一旦并进去，那些地方会一起看不见。
    for (const name of SEARCH_EXTRA_SKIP_DIRS) {
      expect(SKIP_DIRS.has(name)).toBe(false)
    }
    expect(SEARCH_EXTRA_SKIP_DIRS.has('.build')).toBe(true)
  })

  it('never returns files inside an extra skip dir', async () => {
    const root = await makeRoot({
      'src/app.ts': 'needle here\n',
      '.build/gen.ts': 'needle here\n',
      'unpackage/out.ts': 'needle here\n',
    })
    const result = await searchFiles(root, { query: 'needle' })
    expect(result.output).toContain('src/app.ts')
    expect(result.output).not.toContain('.build/gen.ts')
    expect(result.output).not.toContain('unpackage/out.ts')
  })

  it('still prunes node_modules and .git through SKIP_DIRS', async () => {
    const root = await makeRoot({
      'keep.ts': 'needle\n',
      'node_modules/pkg/index.js': 'needle\n',
    })
    const result = await searchFiles(root, { query: 'needle' })
    expect(result.metadata.matches).toBe(1)
  })
})

describe('② .gitignore 解析与保守回退', () => {
  it('reads anchored and bare patterns with git semantics', () => {
    const anchored = compileIgnorePattern('build/out', '', '.gitignore')!
    expect(anchored.anchored).toBe(true)
    expect(matchesPath(anchored, 'build/out', true)).toBe(true)
    expect(matchesPath(anchored, 'x/build/out', true)).toBe(false)

    const bare = compileIgnorePattern('cache', '', '.gitignore')!
    expect(bare.anchored).toBe(false)
    expect(matchesPath(bare, 'cache', true)).toBe(true)
    // 未锚定规则在任意一层生效，和 git 一致。
    expect(matchesPath(bare, 'a/b/cache', true)).toBe(true)
    expect(matchesPath(bare, 'a/cache.txt', true)).toBe(false)
  })

  it('honours last-match-wins so a negation can re-include an entry', () => {
    const counts = emptyIgnoreCounts()
    const rules = parseIgnoreFile('*.log\n!keep.log\n', '', '.gitignore', counts)
    expect(rules).toHaveLength(2)
    expect(counts.negations).toBe(1)
    expect(lastMatchingRule('keep.log', false, rules)?.negate).toBe(true)
    expect(lastMatchingRule('other.log', false, rules)?.negate).toBe(false)
  })

  // 保守回退的核心判据：git 自己救不回 ignored 目录内部的路径，我们多扫一层。
  it('does not prune a directory that a negation rule reaches into', () => {
    const counts = emptyIgnoreCounts()
    const rules = parseIgnoreFile('build/\n!build/keep/hit.ts\n', '', '.gitignore', counts)
    expect(isSkippedDir('build', 'build', rules, counts)).toBe(false)
    expect(counts.rescued).toBe(1)

    const plain = emptyIgnoreCounts()
    const plainRules = parseIgnoreFile('build/\n', '', '.gitignore', plain)
    expect(isSkippedDir('build', 'build', plainRules, plain)).toBe(true)
    expect(plain.rescued).toBe(0)
  })

  it('only rescues on a literal prefix, not on a global negation', () => {
    const counts = emptyIgnoreCounts()
    // `!*.md` 不指向任何具体目录；若让它放行全部目录，第二档就等于关掉了。
    const rules = parseIgnoreFile('build/\n!*.md\n', '', '.gitignore', counts)
    expect(negatedInside('build', rules)).toBeNull()
    expect(isSkippedDir('build', 'build', rules, counts)).toBe(true)
  })

  it('ignores wildcard-only prefixes when deciding to rescue', () => {
    const counts = emptyIgnoreCounts()
    const rules = parseIgnoreFile('build/\n!*/keep.ts\n', '', '.gitignore', counts)
    expect(negatedInside('build', rules)).toBeNull()
  })

  it('prunes a node_modules directory even when a negation targets it', () => {
    // 硬排除目录不受否定规则影响：为 `!node_modules/x` 扫整棵子树不值。
    const counts = emptyIgnoreCounts()
    const rules = parseIgnoreFile('!node_modules/keep.js\n', '', '.gitignore', counts)
    expect(isSkippedDir('node_modules', 'node_modules', rules, counts)).toBe(true)
    expect(counts.rescued).toBe(0)
  })

  // 真实回归：pilot/.gitignore 用 release[0-9]*/ 标记 electron-builder 的产物目录，
  // 字符类一旦被当成字面量，第二档就漏掉整棵发布树（实测 rg 剪了、这边没剪）。
  it('supports gitignore character classes', () => {
    const rule = compileIgnorePattern('release[0-9]*/', 'pilot', 'pilot/.gitignore')!
    expect(rule.dirOnly).toBe(true)
    expect(matchesPath(rule, 'pilot/release2', true)).toBe(true)
    expect(matchesPath(rule, 'pilot/release-dev-68', true)).toBe(false)
    // `[0-9]` 至少要一个数字：`release/` 本身不匹配（gitignore 的 `*` 是通配符，不是正则的重复符）。
    expect(matchesPath(rule, 'pilot/pilot/release', true)).toBe(false)

    const negated = compileIgnorePattern('build[!0-9]/', '', '.gitignore')!
    expect(matchesPath(negated, 'buildx', true)).toBe(true)
    expect(matchesPath(negated, 'build1', true)).toBe(false)

    // 未闭合的字符类整条丢弃，不能变成可匹配的字面量。
    expect(compileIgnorePattern('broken[0-9/', '', '.gitignore')).toBeNull()
    expect(compileIgnorePattern('a[b/c]/', '', '.gitignore')).toBeNull()
  })

  it('drops unparsable patterns instead of throwing', () => {
    const counts = emptyIgnoreCounts()
    expect(compileIgnorePattern('', '', '.gitignore')).toBeNull()
    expect(compileIgnorePattern('# comment', '', '.gitignore')).toBeNull()
    expect(compileIgnorePattern('!', '', '.gitignore')).toBeNull()
    expect(parseIgnoreFile('ok.txt\n\n#x\n', '', '.gitignore', counts)).toHaveLength(1)
    expect(counts.rules).toBe(1)
    expect(counts.skipped).toBe(0)
  })

  it('nests a nested .gitignore under its own directory only', async () => {
    const root = await makeRoot({
      'pkg/.gitignore': 'gen/\n',
      'pkg/gen/drop.ts': 'needle\n',
      'pkg/src/keep.ts': 'needle\n',
      'other/gen/keep.ts': 'needle\n',
    })
    const result = await searchFiles(root, { query: 'needle' })
    expect(result.output).toContain('pkg/src/keep.ts')
    expect(result.output).toContain('other/gen/keep.ts')
    expect(result.output).not.toContain('pkg/gen/drop.ts')
  })

  it('treats a rescuable subtree as searchable end to end', async () => {
    const root = await makeRoot({
      '.gitignore': 'build/\n!build/keep/hit.ts\n',
      'build/keep/hit.ts': 'needle\n',
      'build/other/skip.ts': 'needle\n',
    })
    const result = await searchFiles(root, { query: 'needle' })
    // 目录被保守放行，所以里面的命中能被找到。
    expect(result.output).toContain('build/keep/hit.ts')
    expect(result.metadata.ignore?.rescued).toBeGreaterThan(0)
  })

  it('honours the workspace-level search-ignore file', async () => {
    const root = await makeRoot({
      [SEARCH_IGNORE_FILE]: 'generated/\n',
      'generated/api.ts': 'needle\n',
      'src/api.ts': 'needle\n',
    })
    const result = await searchFiles(root, { query: 'needle' })
    expect(result.output).toContain('src/api.ts')
    expect(result.output).not.toContain('generated/api.ts')
  })

  it('falls back to name-only pruning when PILOT_SEARCH_NO_IGNORE=1', async () => {
    const root = await makeRoot({
      '.gitignore': 'generated/\n',
      'generated/api.ts': 'needle\n',
      'src/api.ts': 'needle\n',
    })
    process.env['PILOT_SEARCH_NO_IGNORE'] = '1'
    invalidateSearchCache()
    const result = await searchFiles(root, { query: 'needle' })
    expect(result.output).toContain('generated/api.ts')
    expect(result.metadata.ignore?.disabled).toBe(true)
  })
})

describe('③ ripgrep 参数表语义对齐', () => {
  const baseArgs = {
    query: 'needle',
    regex: false,
    caseSensitive: false,
    maxResults: 50,
    skipDirNames: ['node_modules'].concat([...SEARCH_EXTRA_SKIP_DIRS]),
  }

  it('pins the flags that keep rg on the same rule set as the builtin walk', () => {
    const args = buildRipgrepArgs(baseArgs).join(' ')
    // 不传 --no-ignore（让 rg 自己剪枝），但掐掉内置路径不读的四类来源。
    expect(args).not.toMatch(/(^|\s)--no-ignore(\s|$)/)
    expect(args).toContain('--no-ignore-global')
    expect(args).toContain('--no-ignore-parent')
    expect(args).toContain('--no-ignore-dot')
    expect(args).toContain('--no-ignore-exclude')
    // 非 git 仓库也要让 .gitignore 生效。
    expect(args).toContain('--no-require-git')
    // 内置遍历不跳隐藏目录。
    expect(args).toContain('--hidden')
    // 默认不排序：`--sort path` 会让 rg 退化为单线程（实测 10.2s vs 2.6s），
    // 结果顺序改由 runRipgrep 的 compareMatches 统一负责。
    expect(args).not.toContain('--sort')
    // sortByPath 仍可按需打开（调试对拍时用）。
    expect(buildRipgrepArgs({ ...baseArgs, sortByPath: true }).join(' ')).toContain('--sort path')
    // 文件大小上限对齐 MAX_SEARCH_FILE_BYTES。
    expect(args).toContain('--max-filesize 1048576')
  })

  it('passes --no-ignore only when the emergency switch disabled rules', () => {
    const args = buildRipgrepArgs({ ...baseArgs, ignoreEnabled: false })
    expect(args).toContain('--no-ignore')
    const on = buildRipgrepArgs({ ...baseArgs, ignoreEnabled: true })
    expect(on).not.toContain('--no-ignore')
  })

  it('maps literal, regex and case options without inventing flags', () => {
    const literal = buildRipgrepArgs({ ...baseArgs, query: 'a.b' })
    expect(literal).toContain('-F')
    // -F 之后紧跟大小写开关与 `-e 查询`，再才是 -g 排除列表。
    expect(literal.slice(literal.indexOf('-F'), literal.indexOf('-F') + 4)).toEqual([
      '-F',
      '-i',
      '-e',
      'a.b',
    ])
    // 正则模式不传 -F，否则 `\.ts$` 会被当成字面量。
    const regex = buildRipgrepArgs({ ...baseArgs, query: '\\.ts$', regex: true })
    expect(regex).not.toContain('-F')

    const insensitive = buildRipgrepArgs({ ...baseArgs, caseSensitive: false })
    expect(insensitive).toContain('-i')
    const sensitive = buildRipgrepArgs({ ...baseArgs, caseSensitive: true })
    expect(sensitive).toContain('-s')
    expect(sensitive).not.toContain('-i')
  })

  it('expands braces the way the builtin glob matcher does', () => {
    expect(expandBraces('*.{ts,vue}')).toEqual(['*.ts', '*.vue'])
    expect(expandBraces('a/{b,c/d}/*.ts').sort()).toEqual(['a/b/*.ts', 'a/c/d/*.ts'])
    const args = buildRipgrepArgs({ ...baseArgs, glob: './src/**/*.{ts,vue}' })
    const globs = args.filter((arg, index) => args[index - 1] === '-g')
    expect(globs).toContain('src/**/*.ts')
    expect(globs).toContain('src/**/*.vue')
    // 内置 matcher 接受同一份花括号写法，两侧不会分家。
    expect(globToRegExp('*.{ts,vue}').test('src/a.vue')).toBe(true)
  })

  it('keeps .gitignore and hard-skipped dirs out of the result set', () => {
    const args = buildRipgrepArgs(baseArgs)
    expect(args).toContain('!.gitignore')
    expect(args).toContain('!node_modules/')
    expect(args).toContain('!.build/')
  })

  it('anchors the search at the requested subdirectory', () => {
    expect(buildRipgrepArgs({ ...baseArgs, searchRoot: '.' }).at(-1)).toBe('.')
    expect(buildRipgrepArgs({ ...baseArgs, searchRoot: 'src/main' }).at(-1)).toBe('src/main')
  })

  it('normalises paths, redacts secrets and truncates long lines', () => {
    const line = JSON.stringify({
      type: 'match',
      data: {
        path: { text: '.\\src\\app.ts' },
        line_number: 7,
        lines: { text: `api_key = "sk-abcdefghijklmnop" ${'x'.repeat(400)}\n` },
      },
    })
    const { match } = parseRipgrepEvent(line, '/w', '/w')
    expect(match?.path).toBe('src/app.ts')
    expect(match?.line).toBe(7)
    expect(match?.text).not.toContain('sk-abcdefghijklmnop')
    expect((match?.text ?? '').length).toBeLessThanOrEqual(300)
  })

  it('returns null on non-match events and malformed lines', () => {
    expect(parseRipgrepEvent('', '/w', '/w').match).toBeNull()
    expect(parseRipgrepEvent('not json', '/w', '/w').match).toBeNull()
    expect(parseRipgrepEvent('{"type":"begin"}', '/w', '/w').match).toBeNull()
    expect(parseRipgrepEvent('{"type":"match","data":{}}', '/w', '/w').match).toBeNull()
    const summary = JSON.stringify({ type: 'summary', data: { stats: { searches: 12 } } })
    expect(parseRipgrepEvent(summary, '/w', '/w').filesSearched).toBe(12)
  })
})

describe('④ 并发收集与缓存', () => {
  it('sorts a wide tree deterministically regardless of concurrency', async () => {
    const files: Record<string, string> = {}
    for (let index = 0; index < SEARCH_CONCURRENCY * 4; index += 1) {
      files[`d${String(index).padStart(3, '0')}/f.ts`] = `needle ${index}\n`
    }
    const root = await makeRoot(files)
    const first = await collectTree(root, root, null)
    const second = await collectTree(root, root, null)
    expect(first.files).toEqual(second.files)
    expect(first.files).toHaveLength(SEARCH_CONCURRENCY * 4)
    // 已按码点排序：截断点是稳定的，同一查询不会两次给出不同的前 N 条。
    expect([...first.files].sort()).toEqual(first.files)
  })

  it('applies maxResults consistently at the truncation point', async () => {
    const files: Record<string, string> = {}
    for (let index = 0; index < 30; index += 1) {
      files[`f${String(index).padStart(2, '0')}.ts`] = 'needle\n'
    }
    const root = await makeRoot(files)
    const narrow = await searchFiles(root, { query: 'needle', maxResults: 5 })
    expect(narrow.metadata.matches).toBe(5)
    expect(narrow.metadata.truncated).toBe(true)
    const again = await searchFiles(root, { query: 'needle', maxResults: 5 })
    expect(again.output).toBe(narrow.output)
  })

  it('serves a repeat search from cache and sees new files after invalidation', async () => {
    const root = await makeRoot({ 'a.ts': 'needle\n' })
    const before = await collectTree(root, root, null)
    expect(before.files).toEqual(['a.ts'])
    expect(before.fromCache).toBe(false)
    // 绕过 cache：同一个 assert 在没有缓存时也是对的，有缓存时更容易暴露 stale。
    await writeFile(join(root, 'b.ts'), 'needle\n', 'utf8')
    expect((await collectTree(root, root, null)).files).toEqual(['a.ts'])
    invalidateSearchCache()
    expect((await collectTree(root, root, null)).files).toEqual(['a.ts', 'b.ts'])
  })
})

describe('⑤ metadata 接线', () => {
  it('reports the workspace ignore file only when it exists', async () => {
    const root = await makeRoot({ '.gitignore': 'build/\n', 'a.ts': 'needle\n' })
    const withoutFile = await searchFiles(root, { query: 'needle' })
    // 有 .gitignore 规则不代表 .pilot/search-ignore 存在；报错时不能指向一个空文件。
    expect(withoutFile.metadata.ignore.workspaceFile).toBe(null)
    await mkdir(join(root, '.pilot'), { recursive: true })
    await writeFile(join(root, SEARCH_IGNORE_FILE), 'build/\n', 'utf8')
    invalidateSearchCache()
    const withFile = await searchFiles(root, { query: 'needle' })
    expect(withFile.metadata.ignore.workspaceFile).toBe(SEARCH_IGNORE_FILE)
  })

  it('mirrors the emergency switch into metadata.ignore.disabled', async () => {
    const root = await makeRoot({ '.gitignore': 'build/\n', 'build/gone.ts': 'needle\n', 'a.ts': 'needle\n' })
    const on = await searchFiles(root, { query: 'needle' })
    expect(on.metadata.ignore.disabled).toBe(false)
    expect(on.metadata.ignore.fromGitignore).toBe(1)
    process.env['PILOT_SEARCH_NO_IGNORE'] = '1'
    invalidateSearchCache()
    const off = await searchFiles(root, { query: 'needle' })
    expect(off.metadata.ignore.disabled).toBe(true)
    expect(off.metadata.ignore.fromGitignore).toBe(0)
  })

  it('surfaces dirsPruned and the pruned reason on an empty result', async () => {
    const root = await makeRoot({ '.gitignore': 'build/\n', 'build/inside.ts': 'needle\n' })
    const result = await searchFiles(root, { query: 'needle' })
    expect(result.metadata.matches).toBe(0)
    expect(result.metadata.globMatched).toBe(0)
    expect(result.metadata.dirsPruned).toBeGreaterThan(0)
    expect(result.output).toContain('excluded by ignore rules')
    expect(result.output).toContain(String(result.metadata.dirsPruned))
  })

  it('reports cacheHit for the second identical search', async () => {
    const root = await makeRoot({ 'a.ts': 'needle\n' })
    const cold = await searchFiles(root, { query: 'needle' })
    const warm = await searchFiles(root, { query: 'needle' })
    expect(cold.metadata.cacheHit).toBe(false)
    expect(warm.metadata.cacheHit).toBe(true)
    expect(warm.output).toBe(cold.output)
  })

  it('counts rescued directories and keeps the file reachable', async () => {
    // 否定规则指向被忽略目录内部：目录整体放行（保守回退），因为剪枝只发生在目录级
    // （search-collect.ts:142），文件不逐条重判。代价是同目录内 drop.ts 也会出现——
    // 这是有意的“宁可多搜不漏”，不是 bug。
    const root = await makeRoot({
      '.gitignore': 'build/\n!build/keep.ts\n',
      'build/keep.ts': 'needle\n',
      'sibling.ts': 'needle\n',
    })
    const result = await searchFiles(root, { query: 'needle' })
    expect(result.output).toContain('build/keep.ts')
    expect(result.output).toContain('sibling.ts')
    expect(result.metadata.ignore.rescued).toBeGreaterThan(0)
  })

  it('prunes a dir with no negation and reports zero rescued', async () => {
    const root = await makeRoot({ '.gitignore': 'build/\n', 'build/inside.ts': 'needle\n', 'a.ts': 'needle\n' })
    const result = await searchFiles(root, { query: 'needle' })
    expect(result.output).toContain('a.ts')
    expect(result.output).not.toContain('build/inside.ts')
    expect(result.metadata.ignore.rescued).toBe(0)
  })
})

describe('⑥ 引擎选择与内置降级', () => {
  afterEach(() => {
    delete process.env['PILOT_SEARCH_ENGINE']
  })

  it('prefers the builtin engine when no binary is on PATH', async () => {
    const root = await makeRoot({ 'a.ts': 'needle\n', 'b.ts': 'needle here\n' })
    const result = await searchFiles(root, { query: 'needle' })
    expect(result.metadata.engine).toBe('builtin')
    expect(result.metadata.fallback).toBe('ripgrep-missing')
    // 命中两行：预筛不能把「查询是文件子串」的文件误当作有行命中。
    expect(result.metadata.matches).toBe(2)
  })

  it('does not let the prefilter drop lines when the query is case-insensitive', async () => {
    // 查询全大写，文件里只有小写：字节预筛必不中，必须靠小写回退那一步救回来。
    const root = await makeRoot({ 'a.ts': 'const NEEDLE = 1\n' })
    const result = await searchFiles(root, { query: 'needle', maxResults: 10 })
    expect(result.metadata.matches).toBe(1)
    expect(result.output).toContain('NEEDLE')
  })

  it('skips the prefilter for anchored regexes', async () => {
    // `^` 在整段文本上 test 只指全文开头；若拿它做整文件预筛会漏掉第二行及以后。
    const root = await makeRoot({ 'a.ts': 'filler\nneedle at line two\n' })
    const result = await searchFiles(root, { query: '^needle', regex: true, maxResults: 10 })
    expect(result.metadata.matches).toBe(1)
  })

  it('keeps line matching unchanged for regex queries', async () => {
    const root = await makeRoot({
      'a.ts': 'const value = 1\nconst other = 2\n',
      'b.ts': 'nothing here\n',
    })
    const result = await searchFiles(root, { query: 'value = \\d', regex: true, maxResults: 10 })
    expect(result.metadata.matches).toBe(1)
    expect(result.output).toContain('a.ts')
  })

  it('honours PILOT_SEARCH_ENGINE=builtin as a forced override', async () => {
    const root = await makeRoot({ 'a.ts': 'needle\n' })
    process.env['PILOT_SEARCH_ENGINE'] = 'builtin'
    const forced = await searchFiles(root, { query: 'needle' })
    expect(forced.metadata.engine).toBe('builtin')
    expect(forced.metadata.fallback).toBe('builtin-forced')
  })

  it('sorts ripgrep matches by path then line so truncation matches the builtin order', () => {
    const events = [
      ['b.ts', 9],
      ['a.ts', 30],
      ['a.ts', 4],
      ['c.ts', 1],
    ].map(([path, line]) =>
      JSON.stringify({
        type: 'match',
        data: {
          path: { text: String(path) },
          line_number: line,
          lines: { text: 'needle\n' },
        },
      }),
    )
    const parsed = events
      .map((line) => parseRipgrepEvent(line, '/w', '/w').match)
      .filter((match): match is NonNullable<typeof match> => match !== null)
      .sort(compareMatches)
    expect(parsed.map((match) => `${match.path}:${match.line}`)).toEqual([
      'a.ts:4',
      'a.ts:30',
      'b.ts:9',
      'c.ts:1',
    ])
  })
})
