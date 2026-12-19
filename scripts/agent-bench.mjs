#!/usr/bin/env node
/**
 * agent-bench.mjs —— 本地可复现的智能体基准（SWE-bench 风格：issue → 补丁 → 隐藏测试评分）
 *
 * 公开基准（SWE-bench 等）的方法是：给智能体一个 issue，让它自己改代码，用**它看不到的**测试判分。
 * 这里把同一套方法落到零依赖、无网络、无构建的本地 fixture 上，任何 CLI 智能体都能在几分钟内被打分。
 *
 * 用法（仓库根目录；工作区里脚本在 pilot/scripts/ 下，开源仓库里在 scripts/ 下，参数相同）：
 *   node scripts/agent-bench.mjs prepare                 生成 tmp/agent-bench/tasks/<task>/
 *   node scripts/agent-bench.mjs list                    列出任务与判分命令
 *   node scripts/agent-bench.mjs clone <task> <dest>     复制干净副本到 dest
 *   node scripts/agent-bench.mjs grade <task> <dir>      拷入隐藏测试并跑 node --test
 *   node scripts/agent-bench.mjs reset <task>            重建单个任务副本
 *
 * 退出码：0 = 通过；1 = 未通过；2 = 用法错误。
 * 只读写工作区内 tmp/agent-bench/，不联网、不装依赖。
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMMON, TASKS } from './agent-bench/fixtures.mjs'

const here = dirname(fileURLToPath(import.meta.url))
// 两种布局都要能跑：工作区 <根>/pilot/scripts/…（仓库根在上两级），开源仓库 <根>/scripts/…（上一级）。
// 判据是 scripts 的父目录里有没有 pilot/package.json：工作区有（<根>/pilot/pilot/package.json），独立仓没有。
const coreDir = resolve(here, '..')
const repoRoot = existsSync(join(coreDir, 'pilot', 'package.json')) ? resolve(coreDir, '..') : coreDir
const tasksRoot = join(repoRoot, 'tmp', 'agent-bench', 'tasks')

function writeTask(taskId) {
  const task = TASKS[taskId]
  if (!task) throw new Error('未知任务：' + taskId)
  const dir = join(tasksRoot, taskId)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  for (const [rel, content] of Object.entries(COMMON)) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  // 任务可自带初始文件（新模块的 stub、额外数据）。不给 stub 的话「该叫什么文件名」
  // 会变成运气题，和要考察的能力无关。
  for (const [rel, content] of Object.entries(task.files ?? {})) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  writeFileSync(join(dir, 'ISSUE.md'), task.issue, 'utf8')
  return dir
}

function prepare() {
  rmSync(tasksRoot, { recursive: true, force: true })
  for (const id of Object.keys(TASKS)) console.log(writeTask(id))
}

function clone(taskId, dest) {
  if (!TASKS[taskId]) throw new Error('未知任务：' + taskId)
  const source = join(tasksRoot, taskId)
  if (!existsSync(source)) writeTask(taskId)
  const target = resolve(dest)
  rmSync(target, { recursive: true, force: true })
  mkdirSync(dirname(target), { recursive: true })
  cpSync(source, target, { recursive: true })
  console.log(target)
}

function grade(taskId, dir) {
  const task = TASKS[taskId]
  if (!task) throw new Error('未知任务：' + taskId)
  const target = resolve(dir)
  if (!existsSync(target)) throw new Error('目录不存在：' + target)
  mkdirSync(join(target, 'test'), { recursive: true })
  writeFileSync(join(target, 'test', 'hidden.bench.test.mjs'), task.hidden, 'utf8')
  // Node 22 在 Windows 上把 `--test test/` 当成模块路径解析（Cannot find module），
  // 不带参数时它自己按 *.test.(m|c)?js 发现用例，跨平台一致。
  const result = spawnSync(process.execPath, ['--test'], {
    cwd: target,
    encoding: 'utf8',
    timeout: 180000,
  })
  const output = String(result.stdout ?? '') + String(result.stderr ?? '')
  const pass = Number((/^# pass (\d+)/m.exec(output) || [])[1] ?? 0)
  const fail = Number((/^# fail (\d+)/m.exec(output) || [])[1] ?? 1)
  const ok = result.status === 0 && fail === 0
  console.log(JSON.stringify({ task: taskId, dir: target, ok, pass, fail, exitCode: result.status }))
  if (!ok) {
    const lines = output
      .split('\n')
      .filter((line) => /^not ok |AssertionError|Error:/.test(line))
      .slice(0, 10)
    for (const line of lines) console.log('  ' + line.trim())
  }
  return ok ? 0 : 1
}

function list() {
  for (const [id, task] of Object.entries(TASKS)) console.log(id + '\t' + task.title)
}

const [command, a, b] = process.argv.slice(2)
try {
  if (command === 'prepare') prepare()
  else if (command === 'list') list()
  else if (command === 'clone' && a && b) clone(a, b)
  else if (command === 'grade' && a && b) process.exitCode = grade(a, b)
  else if (command === 'reset' && a) console.log(writeTask(a))
  else {
    console.log('用法：prepare | list | clone <task> <dest> | grade <task> <dir> | reset <task>')
    process.exitCode = 2
  }
} catch (error) {
  console.error('错误：' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 2
}
