#!/usr/bin/env node
/**
 * specialist-usage.mjs —— 按专员汇总最近 N 天的派单与运行用量。
 *
 * 为什么要有它：`specialists` 与 `specialistDispatches` 落在 pilot-core.json，
 * run 记录落在 `<userData>/runs/*.jsonl`，会话元数据落在 `<userData>/sessions/*.json`。
 * 三份数据各管一段，想回答「哪个专员干活最多、花了多少 token、成功率如何」
 * 只能在三份数据之间按 sessionId 做一次映射。映射的纯函数都导出在下面，
 * 单测（tests/specialist-usage.test.ts）直接 import 调用。
 *
 * 归属规则（一路不行就试下一路）：
 *   1. `<userData>/sessions/<id>.json` 里的 `specialistId`（界面上认领给专员的工作区会话）；
 *   2. `specialists[].sessionId`（专员的工位常驻会话）；
 *   3. `specialistDispatches[]` 的 `{ specialistId, sessionId }`（派单落点会话）。
 * 仍拿不到归属、或缺 `sessionId` 的老记录，计为「未归属」，不混进任何专员。
 *
 * 用法（仓库根目录）：
 *   node pilot/scripts/specialist-usage.mjs --days 30
 *   node pilot/scripts/specialist-usage.mjs --days 7 --dir "C:/Users/me/AppData/Roaming/Pilot Dev"
 *   node pilot/scripts/specialist-usage.mjs --days 30 --json
 *
 * 参数：--days N（默认 30，1..3650）、--dir <userData>（可重复，默认
 * `%APPDATA%/Pilot Dev`，读不到 pilot-core.json 时回退 `%APPDATA%/Pilot`）、--json。
 * 退出码：0 正常；2 参数错误或找不到数据目录。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_DAYS = 30
export const MIN_DAYS = 1
export const MAX_DAYS = 3650
export const DEFAULT_DIR_NAMES = ['Pilot Dev', 'Pilot']
export const UNATTRIBUTED_LABEL = '（未归属）'

const DAY_MS = 24 * 60 * 60 * 1000

/** 解析命令行参数；非法值抛 `RangeError`，由 main 转成退出码 2。 */
export function parseArgs(argv = []) {
  const args = { days: DEFAULT_DAYS, dirs: [], json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const token = String(argv[index])
    if (token === '--json') {
      args.json = true
      continue
    }
    if (token === '--help' || token === '-h') {
      args.help = true
      continue
    }
    if (token === '--days' || token === '--dir') {
      const value = argv[index + 1]
      if (value === undefined) throw new RangeError(`${token} 缺少取值`)
      index += 1
      if (token === '--days') {
        const days = Number(value)
        if (!Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) {
          throw new RangeError(`--days 必须是 ${MIN_DAYS}..${MAX_DAYS} 的整数，收到 ${value}`)
        }
        args.days = days
      } else {
        args.dirs.push(String(value))
      }
      continue
    }
    throw new RangeError(`未知参数：${token}`)
  }
  return args
}

/** 本机 %APPDATA%（或 HOME/.config）根目录。 */
export function appDataRoot(env = process.env) {
  if (env.APPDATA) return env.APPDATA
  if (env.HOME) return join(env.HOME, '.config')
  return ''
}

/**
 * 默认数据目录：`%APPDATA%/Pilot Dev` 优先，读不到 pilot-core.json 时回退 `Pilot`。
 * 返回空数组表示一个都没有（调用方报错并退出码 2）。
 */
export function resolveDataDirs(env = process.env) {
  const root = appDataRoot(env)
  if (!root) return []
  for (const name of DEFAULT_DIR_NAMES) {
    const dir = join(root, name)
    if (existsSync(join(dir, 'pilot-core.json'))) return [dir]
  }
  return []
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 合并一个 runs JSONL 文件里的全部事件：`t:'run'` 建记录，`t:'patch'` 覆盖字段。
 * 返回 { runs, badLines }，坏行只计数不抛错（写盘中断会留下半行）。
 */
export function mergeRunEvents(text) {
  const byId = new Map()
  let badLines = 0
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim()
    if (!line) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      badLines += 1
      continue
    }
    if (!event || typeof event !== 'object') continue
    if (event.t === 'run' && event.run && typeof event.run === 'object') {
      const id = String(event.run.id ?? '')
      if (!id) {
        badLines += 1
        continue
      }
      byId.set(id, { ...event.run })
    } else if (event.t === 'patch' && typeof event.id === 'string' && event.patch) {
      const current = byId.get(event.id)
      if (current) byId.set(event.id, { ...current, ...event.patch })
    }
  }
  return { runs: [...byId.values()], badLines }
}

/** 读 `<userData>/sessions/*.json` 里的会话元数据（忽略 `.messages.jsonl`）。 */
export function readSessionFiles(dataDir) {
  const dir = join(dataDir, 'sessions')
  if (!existsSync(dir)) return []
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const sessions = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const parsed = readJson(join(dir, name))
    if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') sessions.push(parsed)
  }
  return sessions
}

/** 读 `<userData>/runs/*.jsonl` 并合并成 run 列表。 */
export function readRunsFromDir(dataDir) {
  const dir = join(dataDir, 'runs')
  if (!existsSync(dir)) return { runs: [], badLines: 0, files: 0 }
  let names = []
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.jsonl'))
  } catch {
    return { runs: [], badLines: 0, files: 0 }
  }
  const runs = []
  let badLines = 0
  for (const name of names) {
    let text = ''
    try {
      text = readFileSync(join(dir, name), 'utf8')
    } catch {
      continue
    }
    const merged = mergeRunEvents(text)
    runs.push(...merged.runs)
    badLines += merged.badLines
  }
  return { runs, badLines, files: names.length }
}

/** 读一个 userData 目录：core 里的 specialists / dispatches，sessions 目录，runs 目录。 */
export function readInstance(dataDir) {
  const core = readJson(join(dataDir, 'pilot-core.json')) ?? {}
  const specialists = Array.isArray(core.specialists) ? core.specialists : []
  const dispatches = Array.isArray(core.specialistDispatches) ? core.specialistDispatches : []
  const sessionList = []
  if (Array.isArray(core.sessions)) sessionList.push(...core.sessions)
  for (const workspace of Array.isArray(core.workspaces) ? core.workspaces : []) {
    if (Array.isArray(workspace?.sessions)) sessionList.push(...workspace.sessions)
  }
  sessionList.push(...readSessionFiles(dataDir))
  const { runs, badLines, files } = readRunsFromDir(dataDir)
  return { dataDir, specialists, dispatches, sessions: sessionList, runs, runFiles: files, badLines }
}

/**
 * 建立 sessionId → specialistId 的归属表。返回 Map，冲突时先写者胜：
 * 会话文件里的 `specialistId`（最权威）→ 专员工位会话 → 派单落点会话。
 */
export function buildOwnership({ specialists = [], dispatches = [], sessions = [] }) {
  const owner = new Map()
  const claim = (sessionId, specialistId) => {
    if (typeof sessionId !== 'string' || !sessionId) return
    if (typeof specialistId !== 'string' || !specialistId) return
    if (!owner.has(sessionId)) owner.set(sessionId, specialistId)
  }
  for (const session of sessions) {
    if (session && typeof session === 'object') claim(session.id, session.specialistId)
  }
  for (const specialist of specialists) {
    if (specialist && typeof specialist === 'object') claim(specialist.sessionId, specialist.id)
  }
  const ordered = [...dispatches].sort((a, b) => String(a?.createdAt ?? '').localeCompare(String(b?.createdAt ?? '')))
  for (const dispatch of ordered) {
    if (dispatch && typeof dispatch === 'object') claim(dispatch.sessionId, dispatch.specialistId)
  }
  return owner
}

function bucket() {
  return { runs: 0, steps: 0, stepSamples: 0, tokens: 0, durationMs: 0, durationSamples: 0, completed: 0, failed: 0 }
}

function addRun(target, run) {
  target.runs += 1
  const steps = Number(run?.steps)
  if (Number.isFinite(steps)) {
    target.steps += steps
    target.stepSamples += 1
  }
  const tokens = Number(run?.totalTokens)
  if (Number.isFinite(tokens)) target.tokens += tokens
  const span = durationOf(run)
  if (span !== null) {
    target.durationMs += span
    target.durationSamples += 1
  }
  if (run?.status === 'completed') target.completed += 1
  else if (run?.status === 'failed') target.failed += 1
}

/** 一次运行的耗时（毫秒）；缺 startedAt/finishedAt 或时间倒挂时返回 null。 */
export function durationOf(run) {
  const start = Date.parse(run?.startedAt ?? '')
  const end = Date.parse(run?.finishedAt ?? '')
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null
  return end - start
}

function finalize(target) {
  const settled = target.completed + target.failed
  return {
    runs: target.runs,
    avgSteps: target.stepSamples > 0 ? target.steps / target.stepSamples : null,
    totalTokens: target.tokens,
    avgDurationMs: target.durationSamples > 0 ? target.durationMs / target.durationSamples : null,
    completed: target.completed,
    failed: target.failed,
    successRate: settled > 0 ? target.completed / settled : null,
  }
}

/**
 * 聚合：把时间窗内的派单与 run 按专员归桶，拿不到 sessionId 的 run 单独进「未归属」。
 * 纯函数，不读文件；`now` 可注入，便于测试固定时间窗。
 */
export function aggregateSpecialistUsage({
  specialists = [],
  dispatches = [],
  sessions = [],
  runs = [],
  days = DEFAULT_DAYS,
  now = Date.now(),
} = {}) {
  const spanDays = Number.isFinite(days) && days > 0 ? Math.trunc(days) : DEFAULT_DAYS
  const to = Number.isFinite(now) ? now : Date.now()
  const from = to - spanDays * DAY_MS
  const inWindow = (iso) => {
    const at = Date.parse(iso ?? '')
    return Number.isFinite(at) && at >= from && at <= to
  }
  const owner = buildOwnership({ specialists, dispatches, sessions })

  const known = new Map()
  for (const specialist of specialists) {
    if (!specialist || typeof specialist?.id !== 'string') continue
    known.set(specialist.id, {
      specialistId: specialist.id,
      name: String(specialist.name ?? '').trim() || specialist.id,
      dispatches: 0,
      bucket: bucket(),
    })
  }

  for (const dispatch of dispatches) {
    if (!dispatch || typeof dispatch !== 'object') continue
    if (!inWindow(dispatch.createdAt)) continue
    const entry = known.get(dispatch.specialistId)
    if (entry) entry.dispatches += 1
  }

  const unattributed = bucket()
  for (const run of runs) {
    if (!run || typeof run !== 'object') continue
    if (!inWindow(run.startedAt)) continue
    const ownerId = typeof run.sessionId === 'string' && run.sessionId ? owner.get(run.sessionId) : undefined
    const entry = ownerId ? known.get(ownerId) : undefined
    if (entry) addRun(entry.bucket, run)
    else addRun(unattributed, run)
  }

  const rows = [...known.values()]
    .map((entry) => ({ specialistId: entry.specialistId, name: entry.name, dispatches: entry.dispatches, ...finalize(entry.bucket) }))
    .sort((a, b) => b.runs - a.runs || b.dispatches - a.dispatches || a.name.localeCompare(b.name))

  return {
    days: spanDays,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    rows,
    unattributed: finalize(unattributed),
  }
}

/** 毫秒 → 「1分32秒」/「45秒」；null → 「—」。 */
export function formatDuration(ms) {
  if (ms === null || !Number.isFinite(ms)) return '—'
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total}秒`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes < 60) return seconds > 0 ? `${minutes}分${seconds}秒` : `${minutes}分`
  const hours = Math.floor(minutes / 60)
  return `${hours}时${minutes % 60}分`
}

function formatNumber(value) {
  if (value === null || !Number.isFinite(value)) return '—'
  return Math.round(value).toLocaleString('en-US')
}

function formatDecimal(value) {
  if (value === null || !Number.isFinite(value)) return '—'
  return value.toFixed(1)
}

function formatRate(rate) {
  if (rate === null || !Number.isFinite(rate)) return '—'
  return `${(rate * 100).toFixed(1)}%`
}

/** 聚合结果 → Markdown 表格（专员、派单数、run 数、平均步数、总 token、平均耗时、成功率）。 */
export function formatUsageMarkdown(result, { dataDirs = [] } = {}) {
  const lines = [
    `# 专员用量（最近 ${result.days} 天）`,
    '',
    `- 时间窗：${result.from.slice(0, 10)} ~ ${result.to.slice(0, 10)}`,
  ]
  for (const dir of dataDirs) lines.push(`- 数据目录：${dir}`)
  lines.push(
    '',
    '| 专员 | 派单数 | run 数 | 平均步数 | 总 token | 平均耗时 | 成功率 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  )
  for (const row of result.rows) {
    lines.push(
      `| ${row.name} | ${row.dispatches} | ${row.runs} | ${formatDecimal(row.avgSteps)} | ${formatNumber(row.totalTokens)} | ${formatDuration(row.avgDurationMs)} | ${formatRate(row.successRate)} |`,
    )
  }
  const u = result.unattributed
  lines.push(
    `| ${UNATTRIBUTED_LABEL} | — | ${u.runs} | ${formatDecimal(u.avgSteps)} | ${formatNumber(u.totalTokens)} | ${formatDuration(u.avgDurationMs)} | ${formatRate(u.successRate)} |`,
  )
  lines.push(
    '',
    `成功率 = completed / (completed + failed)；${UNATTRIBUTED_LABEL} = run 的 sessionId 缺失或不属于任何专员的会话。`,
  )
  lines.push('')
  return lines.join('\n')
}

const USAGE = '用法：node pilot/scripts/specialist-usage.mjs --days 30 [--dir <userData>] [--json]'

/** 命令行入口：返回退出码（0 正常，2 参数错误或找不到数据目录）。 */
export function main(argv = []) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`)
    return 2
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const dirs = args.dirs.length > 0 ? args.dirs : resolveDataDirs()
  if (dirs.length === 0) {
    process.stderr.write(`找不到数据目录（${DEFAULT_DIR_NAMES.join(' 或 ')} 下都没有 pilot-core.json）\n`)
    return 2
  }
  const merged = { specialists: [], dispatches: [], sessions: [], runs: [] }
  const usedDirs = []
  for (const dir of dirs) {
    const abs = resolve(dir)
    if (!existsSync(join(abs, 'pilot-core.json'))) continue
    usedDirs.push(abs)
    const instance = readInstance(abs)
    merged.specialists.push(...instance.specialists)
    merged.dispatches.push(...instance.dispatches)
    merged.sessions.push(...instance.sessions)
    merged.runs.push(...instance.runs)
  }
  if (usedDirs.length === 0) {
    process.stderr.write(`指定目录里没有 pilot-core.json：${dirs.join(', ')}\n`)
    return 2
  }
  const result = aggregateSpecialistUsage({ ...merged, days: args.days })
  if (args.json) process.stdout.write(`${JSON.stringify({ ...result, dataDirs: usedDirs }, null, 2)}\n`)
  else process.stdout.write(formatUsageMarkdown(result, { dataDirs: usedDirs }))
  return 0
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2))
}
