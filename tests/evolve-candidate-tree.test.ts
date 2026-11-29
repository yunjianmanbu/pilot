import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * 候选树会丢（被 clean、被清理工具挪走、checkout 只下来一半），丢了以后
 * 「判定优劣」那一步以前只报一句 `不是 Pilot 源码树（找不到 bin/pilot.js）`,
 * 面板上看着像判分器坏了。这一组用例钉住三条保证：
 *   1. restore 能按候选分支把树原样建回来（源码 + 改动 + 依赖位置）；
 *   2. 分支上只有基提交时，必须明说改动已丢，不能假装修好了;
 *   3. clean 拒绝清理还没落盘的候选，别让一次误操作把改动直接销毁。
 *
 * 为什么把脚本复制进临时仓库：repoRoot 由脚本自身位置推导（`<root>/pilot/scripts` 上两级），
 * 只有这样才能在临时 git 仓库里建 worktree，而不碰真仓库。
 */
const here = dirname(fileURLToPath(import.meta.url))
const scriptsDir = [
  resolve(here, '..', '..', 'scripts'),
  resolve(here, '..', '..', '..', 'scripts'),
].find((dir) => existsSync(join(dir, 'evolve-loop.mjs')))

if (!scriptsDir) throw new Error('找不到 evolve-loop.mjs')
// 顶层 throw 的收窄不会传递进闭包，显式标注成 string。
const sourceScripts: string = scriptsDir

const workDirs: string[] = []
afterEach(() => {
  for (const dir of workDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {
      // Windows 上 worktree 刚退出时偶发 ENOTEMPTY：留着不影响后续用例。
    }
  }
})

function git(cwd: string, args: string[]): { status: number | null; out: string; err: string } {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return { status: run.status, out: String(run.stdout ?? ''), err: String(run.stderr ?? '') }
}

/** 一个够真的最小仓库：有 pilot/pilot/bin/pilot.js，能让 inspectCandidateTree 认成源码树。 */
function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'evolve-tree-'))
  workDirs.push(root)
  for (const name of ['evolve-loop.mjs', 'evolve-corpus.mjs', 'evolve-report.mjs']) {
    mkdirSync(join(root, 'pilot', 'scripts'), { recursive: true })
    copyFileSync(join(sourceScripts, name), join(root, 'pilot', 'scripts', name))
  }
  mkdirSync(join(root, 'pilot', 'pilot', 'bin'), { recursive: true })
  mkdirSync(join(root, 'pilot', 'pilot', 'src'), { recursive: true })
  writeFileSync(join(root, 'pilot', 'pilot', 'bin', 'pilot.js'), '// entry\n')
  // git 不追踪空目录：src 里必须放一个文件，否则检出后 src 不存在。
  writeFileSync(join(root, 'pilot', 'pilot', 'src', 'main.ts'), 'export const main = 1\n')
  // 完整的源码树要三样都在：bin、package.json、src。只查 bin 会把「checkout 只下来一半」
  // 的树当成好树，然后题库在那棵树里构建失败，报出来却是一句「找不到 vite」。
  writeFileSync(join(root, 'pilot', 'pilot', 'package.json'), JSON.stringify({ name: 'fake-inner', version: '0.0.1' }))
  writeFileSync(join(root, 'pilot', 'pilot', 'loop.ts'), 'export const answer = 1\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fake-pilot', version: '0.0.1' }))
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'user.name', 'test'])
  git(root, ['config', 'user.email', 'test@localhost'])
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'base'])
  return root
}

function writeState(root: string, id: string, candidate: Record<string, unknown>): void {
  const out = join(root, 'tmp', 'evolve', 'loop')
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'state.json'), JSON.stringify({ candidates: { [id]: { id, createdAt: new Date().toISOString(), ...candidate } } }))
}

function runLoop(root: string, args: string[]): { code: number; out: string; err: string } {
  const run = spawnSync(process.execPath, [join(root, 'pilot', 'scripts', 'evolve-loop.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
  })
  return { code: run.status ?? -1, out: String(run.stdout ?? ''), err: String(run.stderr ?? '') }
}

describe('evolve-loop 候选树丢失后的恢复', () => {
  it('树被删掉后 restore 按候选分支重建，改动还在', () => {
    const root = makeRepo()
    const base = git(root, ['rev-parse', 'HEAD']).out.trim()
    const tree = join(root, 'tmp', 'evolve', 'worktrees', 'c1')
    mkdirSync(dirname(tree), { recursive: true })
    const added = git(root, ['worktree', 'add', '-q', '-b', 'pilot-20260101', tree, 'HEAD'])
    expect(added.status).toBe(0)

    // 模拟 guard 把改动提交到候选分支。
    writeFileSync(join(tree, 'pilot', 'pilot', 'loop.ts'), 'export const answer = 2\n')
    expect(git(tree, ['add', '-A']).status).toBe(0)
    expect(git(tree, ['commit', '-q', '-m', 'evolve(c1): 改动']).status).toBe(0)
    const commit = git(tree, ['rev-parse', 'HEAD']).out.trim()

    // 树被清掉（清理工具 / 误删）。
    rmSync(tree, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    git(root, ['worktree', 'prune'])
    expect(existsSync(tree)).toBe(false)

    writeState(root, 'c1', {
      status: 'guarded',
      layer: 'code',
      baseCommit: base,
      commit,
      branch: 'pilot-20260101',
      tree,
    })
    const result = runLoop(root, ['restore', '--id', 'c1'])
    expect(result.code).toBe(0)
    expect(result.out).toContain('已按分支 pilot-20260101')
    expect(existsSync(join(tree, 'pilot', 'pilot', 'bin', 'pilot.js'))).toBe(true)
    expect(readFileSync(join(tree, 'pilot', 'pilot', 'loop.ts'), 'utf8')).toContain('answer = 2')
  })

  it('分支上只有基提交时直说改动已丢，不假装恢复成功', () => {
    const root = makeRepo()
    const base = git(root, ['rev-parse', 'HEAD']).out.trim()
    const tree = join(root, 'tmp', 'evolve', 'worktrees', 'c2')
    mkdirSync(dirname(tree), { recursive: true })
    expect(git(root, ['worktree', 'add', '-q', '-b', 'pilot-20260102', tree, 'HEAD']).status).toBe(0)
    rmSync(tree, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    git(root, ['worktree', 'prune'])

    writeState(root, 'c2', { status: 'guarded', layer: 'code', baseCommit: base, branch: 'pilot-20260102', tree })
    const result = runLoop(root, ['restore', '--id', 'c2'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('没有候选改动')
    expect(result.err).toContain('重新写一遍改动')
  })

  it('分支也不在了就说清楚只能重来，而不是报找不到 bin/pilot.js', () => {
    const root = makeRepo()
    writeState(root, 'c3', {
      status: 'guarded',
      layer: 'code',
      baseCommit: git(root, ['rev-parse', 'HEAD']).out.trim(),
      branch: 'pilot-不存在',
      tree: join(root, 'tmp', 'evolve', 'worktrees', 'c3'),
    })
    const result = runLoop(root, ['restore', '--id', 'c3'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('pilot-不存在 也不在了')
    expect(result.err).not.toContain('找不到 bin/pilot.js')
  })
})

describe('evolve-loop clean 不销毁未落盘的改动', () => {
  it('候选还在流程中且没有 commit 时拒绝 clean', () => {
    const root = makeRepo()
    const tree = join(root, 'tmp', 'evolve', 'worktrees', 'c4')
    mkdirSync(dirname(tree), { recursive: true })
    expect(git(root, ['worktree', 'add', '-q', '-b', 'pilot-20260104', tree, 'HEAD']).status).toBe(0)

    writeState(root, 'c4', {
      status: 'guarded',
      layer: 'code',
      baseCommit: git(root, ['rev-parse', 'HEAD']).out.trim(),
      branch: 'pilot-20260104',
      tree,
    })
    const result = runLoop(root, ['clean', '--id', 'c4'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('会把改动直接丢掉')
    expect(existsSync(tree)).toBe(true)
  })

  it('已落盘（有 commit）的候选可以 clean，分支留着', () => {
    const root = makeRepo()
    const tree = join(root, 'tmp', 'evolve', 'worktrees', 'c5')
    mkdirSync(dirname(tree), { recursive: true })
    expect(git(root, ['worktree', 'add', '-q', '-b', 'pilot-20260105', tree, 'HEAD']).status).toBe(0)
    writeFileSync(join(tree, 'pilot', 'pilot', 'loop.ts'), 'export const answer = 3\n')
    git(tree, ['add', '-A'])
    git(tree, ['commit', '-q', '-m', 'evolve(c5)'])

    writeState(root, 'c5', {
      status: 'guarded',
      layer: 'code',
      baseCommit: git(root, ['rev-parse', 'HEAD']).out.trim(),
      commit: git(tree, ['rev-parse', 'HEAD']).out.trim(),
      branch: 'pilot-20260105',
      tree,
    })
    const result = runLoop(root, ['clean', '--id', 'c5'])
    expect(result.code).toBe(0)
    expect(existsSync(tree)).toBe(false)
    expect(git(root, ['branch', '--list', 'pilot-20260105']).out).toContain('pilot-20260105')
  })
})

describe('evolve-loop 半坏的候选树', () => {
  it('缺 package.json 的树算不完整：按分支重建而不是拉去构建', () => {
    const root = makeRepo()
    const base = git(root, ['rev-parse', 'HEAD']).out.trim()
    const tree = join(root, 'tmp', 'evolve', 'worktrees', 'c6')
    mkdirSync(dirname(tree), { recursive: true })
    expect(git(root, ['worktree', 'add', '-q', '-b', 'pilot-20260106', tree, 'HEAD']).status).toBe(0)
    writeFileSync(join(tree, 'pilot', 'pilot', 'loop.ts'), 'export const answer = 6\n')
    git(tree, ['add', '-A'])
    git(tree, ['commit', '-q', '-m', 'evolve(c6)'])
    const commit = git(tree, ['rev-parse', 'HEAD']).out.trim()

    // checkout 只下来一半：bin 在，package.json 不在。
    rmSync(join(tree, 'pilot', 'pilot', 'package.json'), { force: true })

    writeState(root, 'c6', { status: 'guarded', layer: 'code', baseCommit: base, commit, branch: 'pilot-20260106', tree })
    const result = runLoop(root, ['restore', '--id', 'c6'])
    expect(result.code).toBe(0)
    expect(existsSync(join(tree, 'pilot', 'pilot', 'package.json'))).toBe(true)
    expect(readFileSync(join(tree, 'pilot', 'pilot', 'loop.ts'), 'utf8')).toContain('answer = 6')
  })

  it('重建前把没提交的改动另存成 rescued.diff，不让它随树一起消失', () => {
    const root = makeRepo()
    const base = git(root, ['rev-parse', 'HEAD']).out.trim()
    const tree = join(root, 'tmp', 'evolve', 'worktrees', 'c7')
    mkdirSync(dirname(tree), { recursive: true })
    expect(git(root, ['worktree', 'add', '-q', '-b', 'pilot-20260107', tree, 'HEAD']).status).toBe(0)
    // 还没提交的改动，而树已经半坏（package.json 被剪掉）。
    writeFileSync(join(tree, 'pilot', 'pilot', 'loop.ts'), 'export const answer = 7\n')
    rmSync(join(tree, 'pilot', 'pilot', 'package.json'), { force: true })

    writeState(root, 'c7', { status: 'guarded', layer: 'code', baseCommit: base, branch: 'pilot-20260107', tree })
    const result = runLoop(root, ['restore', '--id', 'c7'])
    // 分支上只有基提交 → 重建回不来改动，必须明确报错，而不是静默建一棵空树。
    expect(result.code).toBe(2)
    const rescued = join(root, 'tmp', 'evolve', 'loop', 'candidates', 'c7', 'rescued.diff')
    expect(existsSync(rescued)).toBe(true)
    expect(readFileSync(rescued, 'utf8')).toContain('answer = 7')
  })
})

describe('基线口径解析', () => {
  it('把 only: 口径拆回 --only，避免拿它当 --suite 直接退出、也不用非法目录名', async () => {
    const mod = await import(pathToFileURL(join(sourceScripts, 'evolve-loop.mjs')).href)
    const parse = mod.parseRecordedSuite
    expect(typeof parse).toBe('function')
    expect(parse({ suite: 'only:money-rounding' })).toEqual({
      suite: 'all',
      only: ['money-rounding'],
      label: 'only:money-rounding',
    })
    expect(parse({ suite: 'only:a,b' }).only).toEqual(['a', 'b'])
    expect(parse({ suite: 'smoke' })).toEqual({ suite: 'smoke', only: [], label: 'smoke' })
    expect(parse({}).suite).toBe('hard')
  })
})

describe('题库失败分类', () => {
  it('把「树坏了 / 依赖没装 / 题库自己没写出结果」分开，因为处理方式相反', async () => {
    const mod = await import(pathToFileURL(join(sourceScripts, 'evolve-loop.mjs')).href)
    const classify = mod.classifyBenchFailure
    expect(typeof classify).toBe('function')
    expect(classify({ output: '错误：不是 Pilot 源码树（找不到 bin/pilot.js）：X' }).kind).toBe('tree')
    expect(classify({ treeOk: false }).kind).toBe('tree')
    expect(classify({ output: "'vite' 不是内部或外部命令" }).kind).toBe('deps')
    expect(classify({ depsOk: false }).kind).toBe('deps')
    expect(classify({ output: '题库没跑成（exit 1），没有 summary.json：X' }).kind).toBe('bench')
    expect(classify({ output: '模型返回 401' }).kind).toBe('unknown')
    // 凭据被拒是环境问题，不能当成候选写得不行：它要么重试要么提示改 Key，绝不能写成“判定失败”。
    expect(classify({ output: 'run-failed DeepSeek rejected the API key (N)' }).kind).toBe('infra')
    expect(classify({ output: '基础设施不可用：infra_error' }).kind).toBe('infra')
  })
})

