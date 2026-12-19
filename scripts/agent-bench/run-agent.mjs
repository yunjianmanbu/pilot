#!/usr/bin/env node
/**
 * run-agent.mjs —— 把 agent-bench 的任务跑给一个外部 CLI 智能体，并自动判分。
 *
 * 用法（仓库根目录；工作区里脚本在 pilot/scripts/ 下，开源仓库里在 scripts/ 下，参数相同）：
 *   node scripts/agent-bench/run-agent.mjs --agent claude [--tasks csv-quoting,cli-json] [--timeout 240]
 *
 * 每个任务：clone 干净副本 → 让智能体在副本里干活 → 用隐藏测试判分 → 一行 JSON 输出，
 * 结果同时追加到 tmp/agent-bench/runs/results.jsonl。
 *
 * 只用于本机可复现测评：不联网上传、不写工作区外路径。退出码 0 表示全部通过。
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TASKS } from '../agent-bench/fixtures.mjs'

const here = dirname(fileURLToPath(import.meta.url))
// 与 agent-bench.mjs 相同的两种布局探测：工作区 <根>/pilot/scripts/agent-bench/…，开源仓库 <根>/scripts/agent-bench/…。
const scriptsDir = resolve(here, '..')
const coreDir = resolve(scriptsDir, '..')
const repoRoot = existsSync(join(coreDir, 'pilot', 'package.json')) ? resolve(coreDir, '..') : coreDir
const benchScript = join(scriptsDir, 'agent-bench.mjs')
const bench = join(repoRoot, 'tmp', 'agent-bench')
const runsRoot = join(bench, 'runs')
const resultsFile = join(bench, 'results.jsonl')

const PROMPT = [
  '当前目录是一个小型 Node.js 工程。目录里有 ISSUE.md，描述了一个需要修复的缺陷。',
  '请阅读 ISSUE.md，修改 src/ 目录下的实现使问题修复。',
  '约束：不要修改 test/ 目录下的测试文件，不要引入任何依赖。',
  '完成后运行 `node --test` 确认全部用例通过。',
].join('\n')

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name)
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const agent = arg('agent', 'claude')
const taskIds = arg('tasks', Object.keys(TASKS).join(',')).split(',').filter(Boolean)
const timeoutSec = Number(arg('timeout', '300'))
const stamp = new Date().toISOString()

function cloneClean(taskId, dest) {
  const r = spawnSync(process.execPath, [benchScript, 'clone', taskId, dest], {
    encoding: 'utf8',
  })
  if (r.status !== 0) throw new Error('clone 失败：' + (r.stderr || r.stdout))
  return dest
}

function grade(taskId, dir) {
  const r = spawnSync(process.execPath, [benchScript, 'grade', taskId, dir], {
    encoding: 'utf8',
    timeout: 180000,
  })
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('{'))
  try {
    return JSON.parse(line)
  } catch {
    return { ok: false, pass: 0, fail: -1, exitCode: r.status, raw: (r.stdout || '') + (r.stderr || '') }
  }
}

function runClaude(cwd) {
  const args = [
    '-p',
    PROMPT,
    '--permission-mode',
    'bypassPermissions',
    '--output-format',
    'json',
    '--model',
    'deepseek-flash',
  ]
  const started = Date.now()
  // Windows 上 `claude` 只有 .cmd / 无扩展名的 bash shim，spawnSync(shell:false) 找不到；
  // 直接用 node 跑它的真实入口，避免 shell 引号把多行 prompt 拆坏。
  const cliEntry = join(
    process.env.ProgramFiles || 'C:\\Program Files',
    'nodejs',
    'node_modules',
    '@anthropic-ai',
    'claude-code',
    'cli-wrapper.cjs',
  )
  const r = spawnSync(process.execPath, [cliEntry, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutSec * 1000,
    shell: false,
    env: { ...process.env, CLAUDE_CODE_AUTO_MODE_SERVER: '0' },
  })
  const wallMs = Date.now() - started
  let parsed = null
  const out = (r.stdout || '').trim()
  try {
    parsed = JSON.parse(out.slice(out.indexOf('{')))
  } catch {
    parsed = null
  }
  return {
    wallMs,
    exitCode: r.status,
    spawnError: r.error ? String(r.error.code || r.error.message) : '',
    timedOut: r.error && r.error.code === 'ETIMEDOUT',
    turns: parsed?.num_turns ?? null,
    durationMs: parsed?.duration_ms ?? null,
    isError: parsed?.is_error ?? null,
    usage: parsed?.usage ?? null,
    costUsd: parsed?.total_cost_usd ?? null,
    resultChars: typeof parsed?.result === 'string' ? parsed.result.length : null,
    stderrTail: (r.stderr || '').split('\n').filter(Boolean).slice(-3).join(' | '),
  }
}

mkdirSync(runsRoot, { recursive: true })
const rows = []
for (const taskId of taskIds) {
  if (!TASKS[taskId]) throw new Error('未知任务：' + taskId)
  const dir = join(runsRoot, agent, taskId)
  cloneClean(taskId, dir)
  const run = agent === 'claude' ? runClaude(dir) : { wallMs: 0, exitCode: null }
  const scored = grade(taskId, dir)
  const row = {
    stamp,
    agent,
    task: taskId,
    ok: scored.ok,
    pass: scored.pass,
    fail: scored.fail,
    wallMs: run.wallMs,
    turns: run.turns,
    isError: run.isError,
    outputTokens: run.usage?.output_tokens ?? null,
    inputTokens: run.usage?.input_tokens ?? null,
    costUsd: run.costUsd,
    exitCode: run.exitCode,
    spawnError: run.spawnError || '',
    stderrTail: run.stderrTail || '',
  }
  rows.push(row)
  console.log(JSON.stringify(row))
  appendFileSync(resultsFile, JSON.stringify(row) + '\n', 'utf8')
}

const ok = rows.filter((r) => r.ok).length
console.log(
  JSON.stringify({
    summary: { agent, resolved: ok, total: rows.length, wallMsTotal: rows.reduce((s, r) => s + (r.wallMs || 0), 0) },
  }),
)
process.exitCode = ok === rows.length ? 0 : 1
