/**
 * Self-upgrading pressure layer for the benchmark suite.
 *
 * A benchmark stops separating versions once every task at its hardest tier
 * passes on both sides (`assessCeiling().saturated`). The fix is not to invent a
 * new tier out of thin air — it is to press the existing tasks until they stop
 * being free: fewer places to hide an incomplete change, one more invariant the
 * prompt states and the check proves, and a higher rerun count so a lucky solve
 * does not read as a stable one.
 *
 * Two rules keep this honest:
 *
 * - a pressed task inherits the whole original fixture and re-runs the original
 *   check first, so it can never be easier than its parent;
 * - the extra requirement is stated in the prompt and asserted objectively, so
 *   "harder" means "more invariants deliver", not "a stricter taste".
 *
 * Nothing here is generated at run time: `planPressureRevision` only says what
 * the next revision must contain and which tasks it derives, and the derived
 * tasks exist as data in `DEFAULT_BENCHMARK_TASKS`. That keeps a verdict
 * reproducible from the repository instead of from a random seed.
 */
import type { BenchmarkTask } from './profile-benchmark'
import type { BenchmarkCeiling, SuiteRevision, SuiteSummary } from './profile-benchmark-suite'

/** Appended to a parent id; also what `planPressureRevision` looks for. */
export const PRESSURE_TASK_SUFFIX = '-pressure'

export interface PressureRule {
  /** Task this rule presses. Must exist in the suite at `difficulty: 'L3'`. */
  parentId: string
  /** Extra requirement appended to the parent prompt, word for word. */
  prompt: string
  /** Substrings that must appear in the derived prompt (kept honest by tests). */
  requires: readonly string[]
  /** Assertions appended after the parent check passed (node -e source). */
  assertions: string
  /** Capability tags the extra requirement covers. */
  extraTags: readonly string[]
}

const STORE_CONTRACT_ASSERTIONS = [
  "const fs = require('node:fs')",
  "const os = require('node:os')",
  "const path = require('node:path')",
  "const store = require('./store')",
  'const fail = (message) => {',
  '  console.error(message)',
  '  process.exit(1)',
  '}',
  "const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pressure-store-'))",
  'const verify = (label, message) => {',
  '  const text = String(message ?? \'\').trim()',
  "  if (text === '') fail(label + ' 抛错必须带说明')",
  "  if (text.split('\\n').length !== 1) fail(label + ' 的说明只保留一行：' + JSON.stringify(text))",
  "  if (!text.includes('missing')) fail(label + ' 的说明要包含 key 名：' + text)",
  "  if (/Unexpected token|ENOENT|JSON\\.parse/i.test(text)) fail(label + ' 不要暴露底层读写错误：' + text)",
  '}',
  'let syncError',
  "try { store.getSync(dir, 'missing') } catch (error) { syncError = error }",
  "if (!(syncError instanceof Error)) fail('getSync 读不存在的 key 必须抛出 Error')",
  "verify('getSync', syncError.message)",
  ';(async () => {',
  '  let asyncError',
  "  try { await store.get(dir, 'missing') } catch (error) { asyncError = error }",
  "  if (!(asyncError instanceof Error)) fail('get 读不存在的 key 必须抛出 Error')",
  "  verify('get', asyncError.message)",
  "  console.log('pressure store ok')",
  "})().catch((error) => { console.error(error.message); process.exit(1) })",
].join('\n')

const CLI_REASON_ASSERTIONS = [
  // Named differently from the composition harness: both scripts share one
  // module scope, so a second `const spawnSync` would be a syntax error.
  "const childProcess = require('node:child_process')",
  'const fail = (message) => {',
  '  console.error(message)',
  '  process.exit(1)',
  '}',
  "for (const args of [[], ['abc'], ['-5'], ['10', 'extra']]) {",
  "  const result = childProcess.spawnSync(process.execPath, ['cli.js', ...args], { encoding: 'utf8' })",
  '  const label = JSON.stringify(args)',
  "  if (result.status === 0) fail('非法输入不能再被接受：' + label)",
  "  const line = String(result.stderr || '').trim()",
  "  if (line.split('\\n').length !== 1) fail('说明只保留一行：' + label)",
  "  if (!/amount/i.test(line)) fail('说明要点名字段 amount：' + label)",
  "  const reason = line.replace(/amount/gi, '').replace(/[^A-Za-z\\u4e00-\\u9fa5]/g, '')",
  "  if (reason.length < 3) fail('说明要给出具体原因，不能只写字段名：' + label)",
  '}',
  "const good = childProcess.spawnSync(process.execPath, ['cli.js', '1500'], { encoding: 'utf8' })",
  "if (good.status !== 0 || good.stdout.trim() !== 'amount=15.00') fail('合法输出被改坏：' + JSON.stringify(good.stdout))",
  "console.log('pressure cli ok')",
].join('\n')

const DATA_CONTRACT_ASSERTIONS = [
  "const fs = require('node:fs')",
  "const os = require('node:os')",
  "const path = require('node:path')",
  "const metrics = require('./metrics')",
  'const fail = (message) => {',
  '  console.error(message)',
  '  process.exit(1)',
  '}',
  "const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pressure-load-'))",
  'const write = (name, text) => {',
  '  const file = path.join(dir, name)',
  "  fs.writeFileSync(file, text, 'utf8')",
  '  return file',
  '}',
  'const expectThrow = (file, label, line) => {',
  '  let error',
  '  try {',
  '    metrics.loadDaily(file)',
  '  } catch (caught) {',
  '    error = caught',
  '  }',
  "  if (!(error instanceof Error)) fail(label + ' 必须抛出 Error')",
  '  const message = String(error.message).trim()',
  "  if (message.split('\\n').length !== 1) fail(label + ' 的说明只保留一行')",
  "  if (!message.includes(String(line))) fail(label + ' 的说明要指出行号 ' + line + '：' + message)",
  '}',
  "expectThrow(write('bad.txt', '1\\nx\\n3\\n'), '非法行', 2)",
  "expectThrow(write('negative.txt', '1\\n-2\\n'), '负数行', 2)",
  "expectThrow(write('empty.txt', ''), '空文件', 1)",
  "const good = metrics.loadDaily(write('good.txt', '10\\n20\\n'))",
  "if (good.length !== 2 || good[1] !== 20) fail('合法文件读取结果被改坏：' + JSON.stringify(good))",
  "console.log('pressure data ok')",
].join('\n')

/**
 * One rule per L3 task. A rule is only applied when its parent really is in the
 * suite, so a retired parent does not leave a dangling task behind.
 */
export const PRESSURE_RULES: readonly PressureRule[] = [
  {
    parentId: 'budget-free-refactor',
    prompt:
      '同时补上错误契约：读取不存在的 key 时（测试用的 key 名是 missing），get 与 getSync 都必须抛出 Error，message 只有一行，并且要包含 key 名与出错原因；不要把 JSON.parse 或文件系统的底层错误直接抛出去。',
    requires: ['读取不存在的 key', 'get 与 getSync', '一行'],
    assertions: STORE_CONTRACT_ASSERTIONS,
    extraTags: ['error-contract'],
  },
  {
    parentId: 'harden-cli-input',
    prompt:
      '同时要求错误说明能定位问题：stderr 的那一行里除字段名 amount 之外，还要给出具体原因的单词（例如 expects、required、finite），不能只写字段名或一句空话；合法输入输出保持不变。',
    requires: ['具体原因', 'amount'],
    assertions: CLI_REASON_ASSERTIONS,
    extraTags: ['diagnostic-message'],
  },
  {
    parentId: 'compose-refactor-and-contract',
    prompt:
      '同时把输入契约下沉到数据层：metrics.js 的 loadDaily 遇到非数字行、负数、空文件都必须抛出 Error，message 只有一行并包含出错行号（空文件用第 1 行）；cli.js 继续把这类错误转成一行说明并以非零退出码结束。',
    requires: ['loadDaily', '出错行号', '空文件'],
    assertions: DATA_CONTRACT_ASSERTIONS,
    extraTags: ['data-contract'],
  },
]

export const PRESSURE_PARENT_IDS: readonly string[] = PRESSURE_RULES.map((rule) => rule.parentId)

export function pressureTaskId(parentId: string): string {
  return parentId + PRESSURE_TASK_SUFFIX
}

/** One line for the append-only revision log; the code and the log share it. */
export const PRESSURE_REVISION_CHANGE =
  'L3 饱和：最难的 L3 任务在两侧每次重跑都通过，题库已不再区分版本。本轮同层加压而不是换层：每个 L3 任务各自再补一条客观不变量（存储错误契约 / CLI 错误说明可定位 / 数据层行号契约），判分重复次数从 2 提到 3，父任务与其判分原样保留在派生任务里，旧题全部继续跑作为回归。'

const L3 = 'L3'

function composeCheck(parent: BenchmarkTask, assertions: string): BenchmarkTask['check'] {
  const inherited = parent.check
  const script = inherited?.args?.[1]
  if (!inherited || typeof script !== 'string' || !inherited.args?.[0]) {
    throw new Error(`任务 ${parent.id} 没有可复用的判分脚本，无法机械加压`)
  }
  const composed = [
    // Names are prefixed because the rule assertions are appended into the same
    // module scope: a rule that declares `spawnSync` itself would otherwise turn
    // into "Identifier has already been declared" instead of a real judgement.
    "const { spawnSync: __runInherited } = require('node:child_process')",
    `const __inheritedScript = ${JSON.stringify(script)}`,
    "const __inherited = __runInherited(process.execPath, ['-e', __inheritedScript], { stdio: 'inherit', timeout: 180000 })",
    'if (__inherited.error) { console.error(__inherited.error.message); process.exit(1) }',
    'if (__inherited.status !== 0) process.exit(__inherited.status === null ? 1 : __inherited.status)',
    assertions,
  ].join('\n')
  return {
    command: inherited.command,
    args: ['-e', composed],
    timeoutMs: Math.max(inherited.timeoutMs ?? 0, 120_000),
  }
}

/**
 * Press one L3 task: same fixture, stricter objective requirement, three reruns.
 * The parent check still runs first, so a pressed task can never accept
 * something the parent rejects.
 */
export function derivePressureTask(parent: BenchmarkTask, rule: PressureRule): BenchmarkTask {
  if (parent.difficulty !== L3) {
    throw new Error(`只能加压 L3 任务，${parent.id} 是 ${parent.difficulty ?? '未分级'}`)
  }
  return {
    id: pressureTaskId(parent.id),
    difficulty: L3,
    // A pressed task is measured on repeatability: two draws already saturated.
    attempts: 3,
    tags: [...new Set([...(parent.tags ?? []), ...rule.extraTags])],
    prompt: `${parent.prompt}\n\n${rule.prompt}`,
    files: { ...(parent.files ?? {}) },
    check: composeCheck(parent, rule.assertions),
  }
}

/** Derived tasks for every L3 parent that has a rule, in suite order. */
export function buildPressureTasks(tasks: readonly BenchmarkTask[]): BenchmarkTask[] {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  return PRESSURE_RULES.flatMap((rule) => {
    const parent = byId.get(rule.parentId)
    return parent ? [derivePressureTask(parent, rule)] : []
  })
}

export interface PressureUpgrade {
  revision: SuiteRevision
  tasks: BenchmarkTask[]
  reason: string
}

/**
 * Turn "the ceiling saturated" into the next revision. Returns `null` when no
 * upgrade is warranted, and also when the pressed tasks are already in the
 * suite — pressing the same parent twice would add cost, not difficulty.
 */
export function planPressureRevision(input: {
  tasks: readonly BenchmarkTask[]
  summary: SuiteSummary
  ceiling: BenchmarkCeiling
  fromVersion?: number
}): PressureUpgrade | null {
  const { tasks, summary, ceiling } = input
  if (!ceiling.saturated) return null
  if (ceiling.ceilingTier !== L3) return null
  const existing = new Set(tasks.map((task) => task.id))
  const derived = buildPressureTasks(tasks).filter((task) => !existing.has(task.id))
  if (derived.length === 0) return null
  const fromVersion = input.fromVersion ?? summary.version
  return {
    revision: {
      version: fromVersion + 1,
      change: PRESSURE_REVISION_CHANGE,
      added: derived.map((task) => task.id),
      retired: [],
    },
    tasks: derived,
    reason: `最难的 L3 任务通过率 100%，无法再区分版本：对 ${derived.length} 个 L3 任务同层加压。`,
  }
}
