#!/usr/bin/env node
/**
 * run-agent-hard.mjs —— 把困难集任务跑给一个外部 CLI 智能体，并用隐藏用例判分。
 *
 * 用法（仓库根目录；工作区里脚本在 pilot/scripts/ 下，开源仓库里在 scripts/ 下，参数相同）：
 *   node scripts/agent-bench/run-agent-hard.mjs --agent claude [--label run1] [--tasks tax-per-line,sku-merge]
 *
 * 每个任务：clone 干净副本（含 ISSUE.md）→ 智能体在副本里改代码 → agent-bench-hard grade 判分。
 * 每行输出一条 JSON，汇总追加到 tmp/agent-bench-hard/results.jsonl。
 * 退出码：0 = 全部通过；1 = 有未通过。
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
// 与 agent-bench.mjs 相同的两种布局探测：工作区 <根>/pilot/scripts/agent-bench/…，开源仓库 <根>/scripts/agent-bench/…。
const scriptsDir = resolve(here, '..')
const coreDir = resolve(scriptsDir, '..')
const repoRoot = existsSync(join(coreDir, 'pilot', 'package.json')) ? resolve(coreDir, '..') : coreDir
const benchRoot = join(repoRoot, 'tmp', 'agent-bench-hard')
const hardScript = join(scriptsDir, 'agent-bench-hard.mjs')
const baseRoot = join(scriptsDir, 'agent-bench', 'hard', 'base')

const PROMPT = [
  '当前目录是一个小型 Node.js 结算工程的副本，里面有 ISSUE.md。',
  '请阅读 ISSUE.md，按其中的要求修改 src/ 下的实现把问题解决。',
  '约束：不要修改 test/ 目录下的任何文件，不要新增依赖，不要改动 package.json 的依赖字段。',
  '完成后请自行验证：运行 `node --test`，确保可见测试全部通过。',
].join('\n')

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name)
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const agent = arg('agent', 'claude')
const label = arg('label', 'default')
const timeoutSec = Number(arg('timeout', '420'))
const taskArg = arg('tasks', '')

const allTasks = spawnSync(process.execPath, [hardScript, 'list'], { encoding: 'utf8' })
  .stdout.split('\n')
  .filter(Boolean)
  .map((line) => line.split('\t')[0])
const taskIds = taskArg ? taskArg.split(',').filter(Boolean) : allTasks

function claudeEntry() {
  return join(
    process.env.ProgramFiles || 'C:\\Program Files',
    'nodejs',
    'node_modules',
    '@anthropic-ai',
    'claude-code',
    'cli-wrapper.cjs',
  )
}

function runClaude(cwd) {
  const entry = claudeEntry()
  const args = [entry, '-p', PROMPT, '--permission-mode', 'bypassPermissions', '--output-format', 'json', '--model', 'deepseek-flash']
  const started = Date.now()
  const r = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutSec * 1000,
    maxBuffer: 64 * 1024 * 1024,
  })
  const wallMs = Date.now() - started
  let parsed = null
  for (const line of (r.stdout || '').split('\n')) {
    if (!line.startsWith('{')) continue
    try {
      parsed = JSON.parse(line)
    } catch {
      // 继续找下一条
    }
  }
  return {
    wallMs,
    exitCode: r.status,
    numTurns: parsed?.num_turns ?? null,
    usage: parsed?.usage ?? null,
    costUsd: parsed?.total_cost_usd ?? null,
    isError: parsed?.is_error ?? null,
    timedOut: r.error?.code === 'ETIMEDOUT',
    stderrTail: (r.stderr || '').split('\n').filter(Boolean).slice(-2).join(' | '),
  }
}

/** 对比 base 与副本，统计被改动的源文件与新增/删除行数。 */
function diffStat(dir) {
  const changed = []
  let added = 0
  let removed = 0
  const walk = (rel) => {
    const full = join(dir, rel)
    if (!existsSync(full)) return
    for (const name of readdirSync(full, { withFileTypes: true })) {
      const childRel = rel ? rel + '/' + name.name : name.name
      if (name.isDirectory()) walk(childRel)
      else if (name.name.endsWith('.js')) {
        const baseFile = join(baseRoot, childRel)
        const baseText = existsSync(baseFile) ? readFileSync(baseFile, 'utf8') : ''
        const nowText = readFileSync(join(dir, childRel), 'utf8')
        if (baseText !== nowText) {
          changed.push(childRel)
          const a = nowText.split('\n')
          const b = baseText.split('\n')
          added += Math.max(0, a.length - b.length)
          removed += Math.max(0, b.length - a.length)
        }
      }
    }
  }
  walk('src')
  walk('test')
  return { changedFiles: changed, addedApprox: added, removedApprox: removed }
}

function grade(taskId, dir) {
  const r = spawnSync(process.execPath, [hardScript, 'grade', taskId, dir], { encoding: 'utf8' })
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('{'))
  try {
    return JSON.parse(line)
  } catch {
    return { ok: false, pass: 0, fail: -1, exitCode: r.status, raw: (r.stdout || '') + (r.stderr || '') }
  }
}

mkdirSync(benchRoot, { recursive: true })
const resultsFile = join(benchRoot, 'results.jsonl')
const rows = []
for (const taskId of taskIds) {
  const dir = join(benchRoot, 'runs', label, taskId)
  spawnSync(process.execPath, [hardScript, 'clone', taskId, dir], { encoding: 'utf8' })
  const agentRun = runClaude(dir)
  const graded = grade(taskId, dir)
  const stat = diffStat(dir)
  const row = {
    suite: 'hard',
    agent,
    label,
    task: taskId,
    ok: Boolean(graded.ok),
    pass: graded.pass ?? 0,
    fail: graded.fail ?? -1,
    wallMs: agentRun.wallMs,
    numTurns: agentRun.numTurns,
    totalTokens:
      agentRun.usage && typeof agentRun.usage === 'object'
        ? (agentRun.usage.input_tokens || 0) + (agentRun.usage.output_tokens || 0) +
          (agentRun.usage.cache_read_input_tokens || 0) + (agentRun.usage.cache_creation_input_tokens || 0)
        : null,
    outputTokens: agentRun.usage?.output_tokens ?? null,
    costUsd: agentRun.costUsd,
    timedOut: agentRun.timedOut,
    agentExit: agentRun.exitCode,
    failedNames: graded.failedNames ?? [],
    tamperedTest: graded.tamperedTest ?? null,
    changedFiles: stat.changedFiles,
    stderrTail: agentRun.stderrTail,
  }
  rows.push(row)
  console.log(JSON.stringify(row))
  appendFileSync(resultsFile, JSON.stringify(row) + '\n', 'utf8')
}

const okCount = rows.filter((r) => r.ok).length
console.log(
  JSON.stringify({
    summary: {
      suite: 'hard',
      agent,
      label,
      resolved: okCount,
      total: rows.length,
      wallMsTotal: rows.reduce((sum, r) => sum + (r.wallMs || 0), 0),
      turnsTotal: rows.reduce((sum, r) => sum + (r.numTurns || 0), 0),
    },
  }),
)
process.exitCode = okCount === rows.length ? 0 : 1
