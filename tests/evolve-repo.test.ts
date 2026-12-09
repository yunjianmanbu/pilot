import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureEvolveRepo, evolveRepoPath, prepareEvolveRepo, refreshEvolveRepo } from '../src/main/evolve-repo'

const temporary: string[] = []

afterEach(async () => {
  // git 进程刚退出时句柄还在释放中，Windows 上递归删目录会偶发 ENOTEMPTY；
  // 重试几次即可，断言仍然照常跑（这条路只吞目录删除的时序问题）。
  await Promise.all(
    temporary
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })),
  )
})

async function tempDir(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  temporary.push(path)
  return path
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/**
 * 一个假的「官方仓库」：根下就是仓库结构，`pilot/scripts/evolve-loop.mjs`
 * 决定 `findEvolveRoot` 能不能命中。故意不放 `pilot/pilot/package.json`，
 * 这样自举完成后不会真的去跑一次 pnpm install。
 */
async function officialRepo(): Promise<string> {
  const repo = await tempDir('pilot-evolve-official-')
  await mkdir(join(repo, 'pilot', 'scripts'), { recursive: true })
  await mkdir(join(repo, 'pilot', 'pilot', 'src'), { recursive: true })
  await writeFile(join(repo, 'pilot', 'scripts', 'evolve-loop.mjs'), '// loop\n')
  await writeFile(join(repo, 'pilot', 'pilot', 'src', 'main.ts'), 'export const v = 1\n')
  git(repo, 'init', '--quiet', '--initial-branch=main')
  git(repo, 'config', 'user.email', 'test@example.test')
  git(repo, 'config', 'user.name', 'Pilot Test')
  git(repo, 'add', '.')
  git(repo, 'commit', '--quiet', '-m', 'official: initial')
  return repo
}

/** 打包版读的是 resources/self-source-git.json，这里照同一格式写一份。 */
async function resourcesFor(repo: string, gitRef = 'main'): Promise<string> {
  const resources = await tempDir('pilot-evolve-res-')
  await writeFile(
    join(resources, 'self-source-git.json'),
    `${JSON.stringify(
      { gitUrl: pathToFileURL(repo).href, gitRef, gitPath: 'pilot/pilot' },
      null,
      2,
    )}\n`,
  )
  return resources
}

function options(resourcesPath: string, userDataPath: string) {
  return {
    packaged: true,
    appPath: resourcesPath,
    resourcesPath,
    userDataPath,
  }
}

const RECORD = '.pilot-evolve-repo.json'

/** 把「上次检查时间」推到很久以前，模拟过了 30 分钟的检查窗口。 */
async function expireWindow(root: string): Promise<void> {
  const file = join(root, RECORD)
  const record = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
  await writeFile(
    file,
    `${JSON.stringify({ ...record, fetchedAt: new Date(0).toISOString() }, null, 2)}\n`,
  )
}

describe('自升级源码自举', () => {
  it('按官方地址拉出一棵能跑循环的工作树', async () => {
    const repo = await officialRepo()
    const userData = await tempDir('pilot-evolve-user-')
    const resources = await resourcesFor(repo)

    const state = await ensureEvolveRepo(options(resources, userData))

    expect(state.ready).toBe(true)
    expect(state.note).toBe('')
    expect(existsSync(join(evolveRepoPath(userData), 'pilot', 'scripts', 'evolve-loop.mjs'))).toBe(true)
    // 有 .git 才能给候选开 worktree。
    expect(existsSync(join(evolveRepoPath(userData), '.git'))).toBe(true)
    expect(state.revision).toBe(git(repo, 'rev-parse', 'HEAD'))
  })

  it('已经有源码在用时不去克隆第二份', async () => {
    const repo = await officialRepo()
    const userData = await tempDir('pilot-evolve-user-')
    const resources = await resourcesFor(repo)

    const state = await prepareEvolveRepo({
      ...options(resources, userData),
      currentRoot: repo,
    })

    expect(state.path).toBe(repo)
    expect(state.ready).toBe(true)
    expect(existsSync(evolveRepoPath(userData))).toBe(false)
  })

  it('官方仓库前进后，过了检查窗口就会把源码树更新到最新', async () => {
    const repo = await officialRepo()
    const userData = await tempDir('pilot-evolve-user-')
    const resources = await resourcesFor(repo)
    const boot = await ensureEvolveRepo(options(resources, userData))
    expect(boot.ready).toBe(true)

    await writeFile(join(repo, 'pilot', 'pilot', 'src', 'main.ts'), 'export const v = 2\n')
    git(repo, 'commit', '--quiet', '-am', 'official: second')
    const tip = git(repo, 'rev-parse', 'HEAD')

    const root = evolveRepoPath(userData)
    await expireWindow(root)
    const refreshed = await refreshEvolveRepo(options(resources, userData))

    expect(refreshed.ready).toBe(true)
    expect(refreshed.revision).toBe(tip)
    expect(git(root, 'rev-parse', 'HEAD')).toBe(tip)
    // 证据：工作树里真的是新代码，不是只改了记录文件。
    expect(await readFile(join(root, 'pilot', 'pilot', 'src', 'main.ts'), 'utf8')).toContain('v = 2')
    // 克隆 + fetch + 重建一棵工作树；全量并发下默认 15s 会超时。
  }, 120_000)

  it('自举树里有未提交改动时只报告，不覆盖', async () => {
    const repo = await officialRepo()
    const userData = await tempDir('pilot-evolve-user-')
    const resources = await resourcesFor(repo)
    await ensureEvolveRepo(options(resources, userData))
    const root = evolveRepoPath(userData)
    const before = git(root, 'rev-parse', 'HEAD')

    await writeFile(join(root, 'pilot', 'pilot', 'src', 'main.ts'), 'export const v = "local"\n')
    await writeFile(join(repo, 'pilot', 'pilot', 'src', 'main.ts'), 'export const v = 3\n')
    git(repo, 'commit', '--quiet', '-am', 'official: third')
    await expireWindow(root)

    const state = await refreshEvolveRepo(options(resources, userData))

    expect(state.ready).toBe(true)
    expect(state.note).toContain('未提交改动')
    expect(git(root, 'rev-parse', 'HEAD')).toBe(before)
    expect(await readFile(join(root, 'pilot', 'pilot', 'src', 'main.ts'), 'utf8')).toContain('local')
  }, 120_000)

  it('检查窗口内不联网：官方仓库已经不可达也照样返回可用', async () => {
    const repo = await officialRepo()
    const userData = await tempDir('pilot-evolve-user-')
    const resources = await resourcesFor(repo)
    await ensureEvolveRepo(options(resources, userData))
    // 刚检查过，下一次刷新不该再 fetch；把「官方仓库」整个删掉当证据。
    await rm(repo, { recursive: true, force: true })

    const state = await refreshEvolveRepo(options(resources, userData))

    expect(state.ready).toBe(true)
    expect(state.note).toBe('')
  })

  it('拉取失败时给出可读原因，而不是抛异常', async () => {
    const userData = await tempDir('pilot-evolve-user-')
    const resources = await resourcesFor(join(userData, 'does-not-exist'))

    const state = await ensureEvolveRepo(options(resources, userData))

    expect(state.ready).toBe(false)
    expect(state.note).toMatch(/拉取源码失败|无法准备源码仓库/)
  })
})
