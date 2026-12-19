#!/usr/bin/env node
/**
 * agent-bench-hard.mjs —— 困难集：跨文件、隐藏用例断言跨模块恒等式的本地基准。
 *
 * 与 agent-bench.mjs（简单集，单文件函数）的区别：
 * - 起点工程有 5 个源文件（money / tax / discount / cart / invoice），题目要求跨文件改动；
 * - 隐藏用例断言「逐行之和 === 总额」这类恒等式，而不是单函数返回值；
 * - 可见测试必须保持全绿，改坏别处同样判负。
 *
 * 题集（--set，默认 hard）：
 *   hard  —— 共享购物车/税/折扣工程，7 题跨文件恒等式
 *   hard2 —— 同一工程再加 6 个待修模块（币种、分摊、退货、批量并发、存档迁移、对账），6 题
 *   long  —— 更大的工程与多阶段长程任务（事件重放、多币种结算），3 题
 *   epic  —— 最长程题集：14 个源文件的工程，每题 5–6 阶段、38+ 隐藏断言，4 题
 *
 * 用法（仓库根目录；工作区里脚本在 pilot/scripts/ 下，开源仓库里在 scripts/ 下，参数相同）：
 *   node scripts/agent-bench-hard.mjs prepare [--set hard2]      生成 tmp/agent-bench-<set>/tasks/<task>/
 *   node scripts/agent-bench-hard.mjs list [--set hard2]        列出任务
 *   node scripts/agent-bench-hard.mjs clone <task> <dest> --set hard2
 *   node scripts/agent-bench-hard.mjs grade <task> <dir> --set hard2   拷入隐藏用例并跑 node --test
 *   node scripts/agent-bench-hard.mjs verify [--set hard2]      自检：base 必失败、参考解必通过
 *
 * 退出码：0 = 通过；1 = 未通过；2 = 用法错误。
 * 只读写工作区内 tmp/agent-bench-<set>/，不联网、不装依赖。
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
// 与 agent-bench.mjs 相同的两种布局探测：工作区 <根>/pilot/scripts/…，开源仓库 <根>/scripts/…。
const coreDir = resolve(here, '..')
const repoRoot = existsSync(join(coreDir, 'pilot', 'package.json')) ? resolve(coreDir, '..') : coreDir
const rawArgs = process.argv.slice(2)
const setIndex = rawArgs.indexOf('--set')
const setName = setIndex >= 0 ? rawArgs[setIndex + 1] : 'hard'
if (setIndex >= 0) rawArgs.splice(setIndex, 2)
if (!['hard', 'hard2', 'long', 'epic'].includes(setName)) {
  console.error('未知题集：' + setName + '（可选 hard | hard2 | long | epic）')
  process.exit(2)
}
const hardRoot = join(here, 'agent-bench', setName)
const baseRoot = join(hardRoot, 'base')
const benchRoot = join(repoRoot, 'tmp', `agent-bench-${setName}`)
const tasksRoot = join(benchRoot, 'tasks')

function taskIds() {
  return readdirSync(join(hardRoot, 'tasks')).filter((name) => existsSync(join(hardRoot, 'tasks', name, 'ISSUE.md')))
}

function writeTask(taskId) {
  if (!taskIds().includes(taskId)) throw new Error('未知任务：' + taskId)
  const dir = join(tasksRoot, taskId)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dirname(dir), { recursive: true })
  cpSync(baseRoot, dir, { recursive: true })
  cpSync(join(hardRoot, 'tasks', taskId, 'ISSUE.md'), join(dir, 'ISSUE.md'))
  return dir
}

function prepare() {
  rmSync(tasksRoot, { recursive: true, force: true })
  for (const id of taskIds()) console.log(writeTask(id))
}

function list() {
  for (const id of taskIds()) {
    const issue = readFileSync(join(hardRoot, 'tasks', id, 'ISSUE.md'), 'utf8')
    const title = (issue.match(/^#\s*(.+)$/m) || [, id])[1]
    console.log(id + '\t' + title)
  }
}

function clone(taskId, dest) {
  // 总是按源目录重新生成任务副本：否则改了 ISSUE.md 后，旧缓存会被静默沿用，
  // 被测智能体拿到的是上一版题面，判分结论就是错的。
  const source = writeTask(taskId)
  if (!existsSync(source)) throw new Error('任务未生成：' + source)
  const target = resolve(dest)
  rmSync(target, { recursive: true, force: true })
  mkdirSync(dirname(target), { recursive: true })
  cpSync(source, target, { recursive: true })
  return target
}

/** 可见测试被改过就判负：题目明确要求不得修改 test/。 */
function visibleTestsTampered(dir) {
  const baseTestDir = join(baseRoot, 'test')
  const targetTestDir = join(dir, 'test')
  for (const name of readdirSync(baseTestDir)) {
    const expected = readFileSync(join(baseTestDir, name), 'utf8')
    const actualFile = join(targetTestDir, name)
    if (!existsSync(actualFile)) return name
    if (readFileSync(actualFile, 'utf8') !== expected) return name
  }
  return null
}

function grade(taskId, dir) {
  const target = resolve(dir)
  const hiddenName = '__hidden.test.js'
  const hiddenFile = join(target, 'test', hiddenName)
  cpSync(join(hardRoot, 'hidden', taskId, 'hidden.test.js'), hiddenFile)
  const tampered = visibleTestsTampered(target)
  const run = spawnSync(process.execPath, ['--test'], { cwd: target, encoding: 'utf8' })
  rmSync(hiddenFile, { force: true })
  const out = (run.stdout || '') + (run.stderr || '')
  const pass = Number((out.match(/# pass (\d+)/) || [, 0])[1])
  const fail = Number((out.match(/# fail (\d+)/) || [, 0])[1])
  const ok = run.status === 0 && fail === 0 && pass > 0 && !tampered
  console.log(
    JSON.stringify({
      task: taskId,
      dir: target,
      ok,
      pass,
      fail,
      exitCode: run.status,
      tamperedTest: tampered || null,
      failedNames: [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]).slice(0, 8),
    }),
  )
  return ok ? 0 : 1
}

/** 自检矩阵：base 必失败，参考解必通过。 */
function verify() {
  const rows = []
  for (const id of taskIds()) {
    const brokenDir = join(benchRoot, 'verify', id, 'base')
    rmSync(brokenDir, { recursive: true, force: true })
    mkdirSync(dirname(brokenDir), { recursive: true })
    cpSync(baseRoot, brokenDir, { recursive: true })
    cpSync(join(hardRoot, 'tasks', id, 'ISSUE.md'), join(brokenDir, 'ISSUE.md'))
    const brokenExit = grade(id, brokenDir)

    const solvedDir = join(benchRoot, 'verify', id, 'solution')
    rmSync(solvedDir, { recursive: true, force: true })
    mkdirSync(dirname(solvedDir), { recursive: true })
    cpSync(baseRoot, solvedDir, { recursive: true })
    cpSync(join(hardRoot, 'tasks', id, 'ISSUE.md'), join(solvedDir, 'ISSUE.md'))
    const solutionDir = join(hardRoot, 'solutions', id)
    if (existsSync(solutionDir)) cpSync(solutionDir, solvedDir, { recursive: true })
    else throw new Error('缺少参考解：' + solutionDir)
    const solvedExit = grade(id, solvedDir)

    rows.push({ task: id, baseFails: brokenExit === 1, solutionPasses: solvedExit === 0 })
  }
  const bad = rows.filter((row) => !row.baseFails || !row.solutionPasses)
  console.log(JSON.stringify({ verify: rows, allGood: bad.length === 0 }))
  return bad.length === 0 ? 0 : 1
}

const [command, a, b] = rawArgs
try {
  if (command === 'prepare') prepare()
  else if (command === 'list') list()
  else if (command === 'clone' && a && b) console.log(clone(a, b))
  else if (command === 'grade' && a && b) process.exitCode = grade(a, b)
  else if (command === 'verify') process.exitCode = verify()
  else {
    console.log('用法：prepare | list | clone <task> <dest> | grade <task> <dir> | verify [--set hard|hard2]')
    process.exitCode = 2
  }
} catch (error) {
  console.error('错误：' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 2
}
