/**
 * 让安装版自己拥有「能跑自升级循环」的一份完整源码。
 *
 * 安装包里的 `resources/source` 只是客户端源码的只读副本：没有 `pilot/scripts/`
 * （尺子与流水线都不进安装包），也没有 `.git`（自升级要用 worktree 隔离候选）。
 * 所以安装版永远找不到可用的自升级仓库，手机上那条「开始一轮」只能显示原因。
 *
 * 解法与个人源码一样：用打包时写下的官方地址（`resources/self-source-git.json`）
 * 把仓库拉到 userData，拉出来的是一棵真工作树：
 * - `pilot/scripts/evolve-loop.mjs` 在里面，`findEvolveRoot` 能命中；
 * - `.git` 在里面（bare 仓库 + `worktree add`），`git worktree add` 建候选树可用；
 * - 之后 `pilot upgrade` 之类的提交历史也都在，回退有依据。
 *
 * 只在需要时做一次：脚本已在就立刻返回；clone 与依赖安装都在后台，进度靠
 * `evolve.changed` 推给面板，人不需要回电脑敲任何命令。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  ensureBareRepo,
  gitRevision,
  loadSelfSourceDefaults,
  officialRepoPath,
  resolveBaseRef,
  runGit,
  sanitizeGitOutput,
  type SelfSourceDefaults,
  type SelfSourceSettings,
} from './self-source-git'

/** 与 `core/evolve.ts` 的 SCRIPT_RELATIVE 一致：自升级脚本相对仓库根的位置。 */
const SCRIPT_RELATIVE = join('pilot', 'scripts', 'evolve-loop.mjs')
/** 依赖目录相对仓库根：题库与门禁要在这里跑 pnpm。 */
const DEPS_RELATIVE = join('pilot', 'pilot', 'node_modules')
const CLONE_TIMEOUT_MS = 15 * 60_000
const INSTALL_TIMEOUT_MS = 30 * 60_000
/**
 * 源码树已经在了，「有没有新提交」的检查窗口。面板每次刷新都会问一次状态，
 * 每次都 `git fetch` 会把网络和主进程一起拖着走，所以窗口内只读本地记录。
 */
const REFRESH_INTERVAL_MS = 30 * 60_000
const FETCH_TIMEOUT_MS = 5 * 60_000

export interface PrepareOptions extends EvolveRepoOptions {
  /**
   * 已经命中的仓库根（可能来自开发工作区，不是自举树）。
   * 有它且不是自举目录时，说明这台电脑本来就有源码，不该再克隆第二份。
   */
  currentRoot?: string
}

export interface EvolveRepoOptions {
  /** True when running from an installed build. */
  packaged: boolean
  /** Running app directory; dev mode reads the live checkout from here. */
  appPath: string
  /** Electron resources directory; holds `self-source-git.json` when packaged. */
  resourcesPath: string
  /** Writable userData directory; the checkout lives here. */
  userDataPath: string
  /** Optional progress callback so the phone panel can redraw while this runs. */
  onChange?: (note: string) => void
}

export interface EvolveRepoState {
  /** Checkout path (may not exist yet). */
  path: string
  /** True when `pilot/scripts/evolve-loop.mjs` is present. */
  ready: boolean
  /** Human-readable status, shown on the panel instead of a raw path. */
  note: string
  /** npm dependencies of the client inside the checkout. */
  deps: 'ready' | 'installing' | 'missing' | 'error'
  revision: string
}

interface RecordedState {
  revision: string
  fetchedAt: string
  deps: string
  error?: string
}

const RECORD_FILE = '.pilot-evolve-repo.json'

export function evolveRepoPath(userDataPath: string): string {
  return join(userDataPath, 'evolve-repo')
}

function scriptOf(root: string): string {
  return join(root, SCRIPT_RELATIVE)
}

async function readRecord(root: string): Promise<RecordedState | null> {
  try {
    return JSON.parse(await readFile(join(root, RECORD_FILE), 'utf8')) as RecordedState
  } catch {
    return null
  }
}

async function writeRecord(root: string, value: RecordedState): Promise<void> {
  try {
    await mkdir(root, { recursive: true })
    const target = join(root, RECORD_FILE)
    const temp = `${target}.tmp`
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`)
    await rename(temp, target)
  } catch {
    // 记录写不进去只影响展示，不影响仓库本身。
  }
}

/** 当前状态：纯本地读取，不联网，可以每次 `evolve.state` 都调。 */
export async function evolveRepoState(options: {
  userDataPath: string
  /** While a background preparation is in flight the panel shows this note. */
  note?: string
}): Promise<EvolveRepoState> {
  const root = evolveRepoPath(options.userDataPath)
  const ready = existsSync(scriptOf(root))
  const deps = existsSync(join(root, DEPS_RELATIVE)) ? 'ready' : 'missing'
  const record = ready ? await readRecord(root) : null
  return {
    path: root,
    ready,
    deps: record?.deps === 'installing' && deps === 'missing' ? 'installing' : deps,
    revision: record?.revision ?? '',
    note:
      options.note ??
      (ready
        ? ''
        : record?.error
          ? `上次准备源码失败：${record.error}`
          : '还没有准备自升级源码'),
  }
}

function defaultsToSettings(
  defaults: SelfSourceDefaults,
  gitRef: string,
): SelfSourceSettings {
  return {
    mode: 'builtin',
    gitUrl: defaults.gitUrl,
    gitRef: gitRef || defaults.gitRef || 'main',
    gitPath: defaults.gitPath,
    customPath: '',
  }
}

function runGitLong(args: string[], cwd: string, timeoutMs: number): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, windowsHide: true })
    let out = ''
    const cap = (chunk: Buffer): void => {
      if (out.length < 16_000) out += chunk.toString()
    }
    child.stdout?.on('data', cap)
    child.stderr?.on('data', cap)
    const timer = setTimeout(() => {
      child.kill()
      resolve({ ok: false, out: `${out}\n（超时 ${Math.round(timeoutMs / 1000)} 秒）` })
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, out: error.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, out })
    })
  })
}

/**
 * 异步 fetch：主进程里同步等一次 fetch（最长 5 分钟）会把窗口和手机一起冻住。
 * 与 `fetchOfficial` 同样的 refspec 与兜底，只是不阻塞事件循环。
 */
async function fetchLatest(
  bare: string,
  settings: SelfSourceSettings,
): Promise<{ ok: boolean; out: string }> {
  const mapping = `+refs/heads/${settings.gitRef}:refs/remotes/origin/${settings.gitRef}`
  const first = await runGitLong(
    ['fetch', '--no-tags', '--prune', 'origin', mapping],
    bare,
    FETCH_TIMEOUT_MS,
  )
  if (first.ok) return first
  // 少数服务器只接受裸 refspec。
  return runGitLong(['fetch', '--no-tags', 'origin', settings.gitRef], bare, FETCH_TIMEOUT_MS)
}

function safeHead(root: string): string {
  const result = runGit(['rev-parse', 'HEAD'], root)
  return result.ok ? result.stdout.trim() : ''
}

/**
 * 拉到了代码但里面没有循环脚本：这是内容问题，不是网络问题。
 * 文案必须能指导下一步，否则手机上看只有一句「失败了」什么也做不了。
 */
function missingScriptReason(settings: SelfSourceSettings): string {
  return (
    `官方仓库的 ${settings.gitRef} 里没有 pilot/scripts/evolve-loop.mjs：这条分支还没包含自升级脚本。` +
    '把带脚本的提交推到官方仓库后重试，或改 self-source-git.json 里的 gitRef 指向含该脚本的分支。'
  )
}

function runPnpm(args: string[], cwd: string, timeoutMs: number): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    // Windows 上 `pnpm` 是 .cmd，必须经 shell 才找得到；参数都是固定字面量，没有注入面。
    const child = spawn('pnpm', args, { cwd, shell: process.platform === 'win32', windowsHide: true })
    let out = ''
    const cap = (chunk: Buffer): void => {
      if (out.length < 8_000) out += chunk.toString()
    }
    child.stdout?.on('data', cap)
    child.stderr?.on('data', cap)
    const timer = setTimeout(() => {
      child.kill()
      resolve({ ok: false, out: `${out}\n（超时 ${Math.round(timeoutMs / 1000)} 秒）` })
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, out: error.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, out })
    })
  })
}

/**
 * 拉一份能跑自升级的工作树。幂等：脚本已在就返回；半成品目录会被清掉重来。
 * 失败一律返回一句可读原因，不抛异常——面板要显示它，而不是一个 500。
 */
export async function ensureEvolveRepo(options: EvolveRepoOptions): Promise<EvolveRepoState> {
  const root = evolveRepoPath(options.userDataPath)
  const note = options.onChange ?? ((): void => undefined)
  if (existsSync(scriptOf(root))) {
    const state = await evolveRepoState({ userDataPath: options.userDataPath })
    // 源码在、依赖缺：题库跑不起来，所以这里顺手补上（后台继续，不挡住面板）。
    if (state.deps !== 'ready' && state.deps !== 'installing') void installDeps(root, note)
    return state
  }

  const defaults = await loadSelfSourceDefaults({
    packaged: options.packaged,
    appPath: options.appPath,
    resourcesPath: options.resourcesPath,
  })
  if (!defaults.gitUrl) {
    const failed: EvolveRepoState = {
      path: root,
      ready: false,
      deps: 'missing',
      revision: '',
      note: '这台电脑的安装包没有带官方源码地址（self-source-git.json），无法自动拉取自升级源码',
    }
    await writeRecord(root, { revision: '', fetchedAt: '', deps: 'missing', error: failed.note })
    return failed
  }

  const settings = defaultsToSettings(defaults, defaults.gitRef)
  note(`正在从 ${settings.gitUrl} 拉取自升级源码（${settings.gitRef}，第一次要几分钟）…`)

  const bare = officialRepoPath(options.userDataPath)
  const prepared = await ensureBareRepo(bare, settings.gitUrl)
  if (!prepared.ok) return fail(root, prepared.error ?? '无法准备源码仓库')
  const fetched = await fetchLatest(bare, settings)
  if (!fetched.ok) {
    return fail(root, `拉取源码失败：${sanitizeGitOutput(fetched.out).slice(0, 300)}`)
  }

  const resolved = resolveBaseRef(bare, settings.gitRef, settings.gitPath, true)
  // `resolveBaseRef` 返回的是 ref 名（`origin/main`），记录里要的是提交号：
  // 面板上显示的、以及和 HEAD 比对「是不是新提交」的，都必须是 sha。
  const revision = resolved ? gitRevision(bare, resolved) : ''
  if (!revision) {
    return fail(root, `${settings.gitRef} 里没有 ${settings.gitPath || '仓库根目录'}`)
  }

  // 半成品目录（上次中断）必须先清掉：`worktree add` 要求目标不存在。
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
  await mkdir(join(root, '..'), { recursive: true })
  const added = await runGitLong(['worktree', 'add', '--detach', '-q', root, revision], bare, CLONE_TIMEOUT_MS)
  if (!added.ok) return fail(root, `建工作树失败：${sanitizeGitOutput(added.out)}`)
  if (!existsSync(scriptOf(root))) return fail(root, missingScriptReason(settings))

  note(
    `源码已拉好（${settings.gitRef} @ ${revision.slice(0, 8)}），正在安装依赖（题库与门禁要用，第一次要几分钟）…`,
  )
  await writeRecord(root, {
    revision: runGit(['rev-parse', 'HEAD'], root).stdout.trim(),
    fetchedAt: new Date().toISOString(),
    deps: 'installing',
  })
  void installDeps(root, note)
  return evolveRepoState({ userDataPath: options.userDataPath })
}

function fail(root: string, error: string): EvolveRepoState {
  void writeRecord(root, { revision: '', fetchedAt: '', deps: 'missing', error })
  return { path: root, ready: existsSync(scriptOf(root)), deps: 'missing', revision: '', note: error }
}

let installing = false

/**
 * 在源码树里装客户端依赖。`--frozen-lockfile` 保持与仓库锁定的版本一致，
 * 不用 `--offline`：这份 checkout 是新的，本机缓存通常缺包。
 */
async function installDeps(root: string, note: (text: string) => void): Promise<void> {
  if (installing) return
  const client = join(root, 'pilot', 'pilot')
  if (!existsSync(join(client, 'package.json'))) return
  installing = true
  try {
    const result = await runPnpm(['install', '--frozen-lockfile'], client, INSTALL_TIMEOUT_MS)
    await writeRecord(root, {
      revision: runGit(['rev-parse', 'HEAD'], root).stdout.trim(),
      fetchedAt: new Date().toISOString(),
      deps: result.ok ? 'ready' : 'error',
      ...(result.ok ? {} : { error: `依赖安装失败：${sanitizeGitOutput(result.out).slice(0, 300)}` }),
    })
    note(result.ok ? '自升级源码与依赖都已就绪' : '依赖没装上：题库会因为缺依赖失败，可稍后重试')
  } finally {
    installing = false
  }
}

/** 失败但仍可用时：保留 ready，把原因写进记录让面板显示，而不是当没发生。 */
async function softFail(options: EvolveRepoOptions, error: string): Promise<EvolveRepoState> {
  const root = evolveRepoPath(options.userDataPath)
  const record = await readRecord(root)
  await writeRecord(root, {
    revision: record?.revision ?? '',
    fetchedAt: record?.fetchedAt ?? '',
    deps: record?.deps ?? 'missing',
    error,
  })
  options.onChange?.(error)
  return evolveRepoState({ userDataPath: options.userDataPath, note: error })
}

/**
 * 把已有的源码树更新到官方分支最新。
 *
 * 安装版第一次拉完就永远停在那个提交，之后远端前进它不会自己动——自升级会一直在
 * 旧代码上跑。这里只在工作树干净、且能快进时移动；有本地改动或已分叉时只报告。
 */
export async function refreshEvolveRepo(options: EvolveRepoOptions): Promise<EvolveRepoState> {
  const root = evolveRepoPath(options.userDataPath)
  // 还不是 git 工作树（从没拉过，或上次拉了一半）：首次拉取就是刷新。
  // 注意不能按「缺 evolve-loop.mjs」判断：旧分支拉下来就是缺脚本，那种情况要
  // 继续 fetch 跟到新提交才能自己变好，每次 rm 重建只是把同一个错误重放一遍。
  if (!runGit(['rev-parse', '--git-dir'], root).ok) {
    return ensureEvolveRepo(options)
  }

  const record = await readRecord(root)
  const checkedAt = record?.fetchedAt ? Date.parse(record.fetchedAt) : 0
  if (Number.isFinite(checkedAt) && checkedAt > 0 && Date.now() - checkedAt < REFRESH_INTERVAL_MS) {
    return evolveRepoState({ userDataPath: options.userDataPath })
  }

  const defaults = await loadSelfSourceDefaults({
    packaged: options.packaged,
    appPath: options.appPath,
    resourcesPath: options.resourcesPath,
  })
  // 没有官方地址（未打包且发现不到远端）：保持现状，不猜一个地址去拉。
  if (!defaults.gitUrl) return evolveRepoState({ userDataPath: options.userDataPath })
  const settings = defaultsToSettings(defaults, defaults.gitRef)

  const bare = officialRepoPath(options.userDataPath)
  const prepared = await ensureBareRepo(bare, settings.gitUrl)
  if (!prepared.ok) return softFail(options, prepared.error ?? '无法准备源码仓库')
  const fetched = await fetchLatest(bare, settings)
  if (!fetched.ok) {
    return softFail(options, `拉取最新源码失败：${sanitizeGitOutput(fetched.out).slice(0, 300)}`)
  }
  const resolved = resolveBaseRef(bare, settings.gitRef, settings.gitPath, true)
  const tip = resolved ? gitRevision(bare, resolved) : ''
  if (!tip) {
    return softFail(options, `${settings.gitRef} 里没有 ${settings.gitPath || '仓库根目录'}`)
  }

  const head = safeHead(root)
  const fetchedAt = new Date().toISOString()
  if (!head || tip === head) {
    // 已经是最新：只更新时间戳，窗口内不再重复联网。
    // 但仍缺循环脚本时不能说「好了」——把原因留在记录里，面板要显示它。
    if (!existsSync(scriptOf(root))) {
      return fail(root, missingScriptReason(settings))
    }
    await writeRecord(root, { revision: head, fetchedAt, deps: record?.deps ?? 'missing' })
    return evolveRepoState({ userDataPath: options.userDataPath })
  }

  const behind = Number(runGit(['rev-list', '--count', `${head}..${tip}`], root).stdout || '0')
  const dirty = runGit(['status', '--porcelain', '--untracked-files=no'], root).stdout
  if (dirty) {
    return softFail(
      options,
      `${settings.gitRef} 有 ${behind || '若干'} 个新提交，但自升级源码里有未提交改动，这次没有自动更新`,
    )
  }
  if (!runGit(['merge-base', '--is-ancestor', head, tip], root).ok) {
    return softFail(options, `自升级源码已与 ${settings.gitRef} 分叉，没有自动覆盖`)
  }

  const lockChanged = runGit(
    ['diff', '--name-only', head, tip, '--', 'pilot/pilot/pnpm-lock.yaml'],
    root,
  ).stdout
  const moved = await runGitLong(['checkout', '--detach', '-q', tip], root, CLONE_TIMEOUT_MS)
  if (!moved.ok) return softFail(options, `更新源码失败：${sanitizeGitOutput(moved.out)}`)
  if (!existsSync(scriptOf(root))) return fail(root, missingScriptReason(settings))
  await writeRecord(root, { revision: tip, fetchedAt, deps: record?.deps ?? 'missing' })
  const message = `自升级源码已更新到 ${settings.gitRef} 最新（${tip.slice(0, 8)}，${behind} 个新提交）`
  options.onChange?.(message)
  // 锁变了就必须重装依赖，否则题库会用旧依赖跑新代码。
  if (lockChanged.trim()) void installDeps(root, options.onChange ?? ((): void => undefined))
  return evolveRepoState({ userDataPath: options.userDataPath, note: message })
}

/**
 * 后台准备 + 去重：面板每次刷新都会问一次「有没有源码」，不能让每次刷新都起一个 clone。
 * 同一时刻只允许一个准备任务，后来的调用直接拿到同一个 promise。
 */
let inFlight: Promise<EvolveRepoState> | null = null

export function prepareEvolveRepo(options: PrepareOptions): Promise<EvolveRepoState> {
  const bootRoot = evolveRepoPath(options.userDataPath)
  const current = options.currentRoot ? resolve(options.currentRoot) : ''
  // 已经在用别处的源码树（开发机上的工作区，或用户指定的仓库）：不在这里克隆第二份。
  if (current && current !== resolve(bootRoot) && existsSync(scriptOf(current))) {
    return Promise.resolve({
      path: current,
      ready: true,
      note: '',
      deps: existsSync(join(current, DEPS_RELATIVE)) ? 'ready' : 'missing',
      revision: safeHead(current),
    })
  }
  if (inFlight) return inFlight
  const pending = refreshEvolveRepo(options).finally(() => {
    if (inFlight === pending) inFlight = null
  })
  inFlight = pending
  return pending
}
