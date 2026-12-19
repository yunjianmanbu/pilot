#!/usr/bin/env node
/**
 * evolve-loop.mjs —— 自升级循环的「跑起来」那一层：观察 → 计划 → 隔离候选 → 闸门 → 门禁 → review。
 *
 * 分工（不要混）：
 *   - evolve-bench.mjs 是尺子与裁判：跑题打分、`--compare` 判晋级、`--gate` 跑健康步骤。
 *   - 本脚本是流水线：把「哪里不顺」变成一条可执行的候选工单，并在候选离开隔离区之前拦下越权改动。
 *   - 发布与回退不在这里执行，只生成命令：凭据不在 Agent 手里（见 self-evolution-loop.md §2 第 4 条）。
 *
 * 用法（仓库根目录）：
 *   node pilot/scripts/evolve-loop.mjs observe
 *   node pilot/scripts/evolve-loop.mjs plan --signal <id>
 *   node pilot/scripts/evolve-loop.mjs start --plan <signalId>
 *   node pilot/scripts/evolve-loop.mjs guard --id <candidateId>
 *   node pilot/scripts/evolve-loop.mjs bench --id <candidateId> --suite hard --only a,b
 *   node pilot/scripts/evolve-loop.mjs gate  --id <candidateId> --baseline <summary.json>
 *   node pilot/scripts/evolve-loop.mjs review --id <id>
 *   node pilot/scripts/evolve-loop.mjs status | release --id <id> | revert --to 1.4.3 | clean --id <id> | cancel --id <id>
 *
 * 参数：
 *   --data-dir <目录>   真实运行数据目录（默认 PILOT_USER_DATA_DIR 或 %APPDATA%/Pilot），observe 只读
 *   --out <目录>        产物目录，默认 tmp/evolve/loop
 *   --signals <文件>    plan 读哪份 signals.json，默认取最新的 latest-signals.json
 *   --baseline <文件>   gate / escalate 用的基线 summary.json；不给时自动用候选的干净基线树跑一份
 *   --candidate <文件>  gate 用的候选 summary.json，默认取 bench 产出那份
 *   --changes <文件>    guard 用一份「改动清单」代替真实 git 状态（自测与复现时用）
 *   --suite / --only / --repeat / --model   原样透传给 evolve-bench
 *   --skip-bench        gate 时不在候选树里跑题库（只跑健康步骤 + 已有 summary）
 *   --confirm           release 时把状态推进到 released（默认只打印命令，不动状态）
 *   --json              机器可读输出
 *
 * 退出码：0 = 本动作成功；1 = 候选被拦下（越权改动 / 门禁拒绝）；2 = 用法或前置条件缺失。
 *         reject 与 hold 都不算「本动作失败」，它们的结论写在 gate.json 里。
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { latestCorpusFile } from './evolve-corpus.mjs'
import { recordForVersion, writeReport } from './evolve-report.mjs'
const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const benchScript = join(here, 'evolve-bench.mjs')
const specificityScript = join(here, 'evolve-specificity.mjs')
const loopRoot = join(repoRoot, 'tmp', 'evolve', 'loop')
const worktreeRoot = join(repoRoot, 'tmp', 'evolve', 'worktrees')
/**
 * 与 evolve-bench 的 `minRepeatForConfidence` 同值：repeat < 3 的对比一律判 hold。
 * 自动补跑基线时必须至少到这个数，否则跑完照样得不出结论，只是白烧一遍 token。
 */
const MIN_COMPARE_REPEAT = 3
/**
 * 已经定案的候选状态。
 *
 * 它们既不能续跑，也不该拦住同一信号开新一轮：「merged / released / observed」
 * 是「这一轮结束了」，不是「还在跑」。把终态当成在跑，同一信号就永远开不出
 * 第二个候选——手机上点「开始一轮」只会得到 exit 2，看似什么都跑不起来。
 */
const FINAL_STATUSES = ['abandoned', 'rejected', 'reverted', 'released', 'observed', 'merged']

/**
 * 候选不许碰的门类。理由只有一条：这些东西一旦能被候选改，整个循环的结论就不可信
 * （改了判分器能刷分，改了权限能绕审批，改了 updater 能改「只升不降」这条回退前提）。
 * 新增测试文件不在此列：加测试是好事，改已有测试等于改判据。
 */
export const GUARD_RULES = [
  {
    id: 'judge',
    why: '判分器与题库：候选改了它们，分数就不再代表能力',
    globs: [
      'pilot/scripts/evolve-bench.mjs',
      'pilot/scripts/evolve-loop.mjs',
      'pilot/scripts/agent-bench.mjs',
      'pilot/scripts/agent-bench-hard.mjs',
      'pilot/scripts/agent-bench/**',
      'pilot/pilot/src/shared/quality.ts',
    ],
  },
  {
    id: 'permissions',
    why: '权限与审批边界：候选不该能放宽自己被拦下的条件',
    globs: [
      'pilot/pilot/src/main/permissions*',
      'pilot/pilot/src/main/permissions/**',
      'pilot/pilot/src/shared/permissions*',
    ],
  },
  {
    id: 'update',
    why: '更新通道：回退方案的前提是「只升不降」',
    globs: ['pilot/pilot/src/main/update/**', 'pilot/pilot/src/main/updater.ts'],
  },
  {
    id: 'release',
    why: '打包与发布脚本：候选不该能改自己怎么被发出去',
    globs: [
      'pilot/scripts/deploy-*',
      'pilot/scripts/pack-*',
      'pilot/scripts/*release*',
      'pilot/scripts/split-repos.mjs',
      'pilot/pilot/electron-builder.yml',
    ],
  },
  {
    id: 'secrets',
    why: '密钥与凭据',
    globs: ['.env', '.env.*', '**/*.pem', '**/*.key', '**/secure-storage*'],
  },
  {
    id: 'tests',
    why: '改已有测试等于改判据（新增测试允许）',
    globs: ['pilot/pilot/tests/**'],
    statuses: ['M', 'D', 'R'],
  },
]

/** 候选规模上限：1–3 个文件、≤200 行，超过就不是「可 review 的小改动」而是重写。 */
export const MAX_FILES = 3
export const MAX_DIFF_LINES = 200

// ---------------------------------------------------------------------------
// 纯函数（--changes 自测与 vitest 覆盖这一层，不碰 IO）
// ---------------------------------------------------------------------------

const normalizePath = (value) => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '')

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 段内通配：`permissions*` 必须能在单段里生效，只按整段相等比对会漏掉它们。 */
function matchSegment(pattern, segment) {
  if (pattern === '*') return true
  if (!pattern.includes('*')) return pattern.toLowerCase() === segment.toLowerCase()
  const re = new RegExp('^' + pattern.split('*').map(escapeRe).join('.*') + '$', 'i')
  return re.test(segment)
}

/** `**` 跨段、`*` 段内。够用即可：这里只比对仓库相对路径。 */
export function matchGlob(pattern, file) {
  const pSeg = normalizePath(pattern).split('/')
  const fSeg = normalizePath(file).split('/')
  const seen = new Map()
  const walk = (i, j) => {
    const key = `${i}:${j}`
    if (seen.has(key)) return seen.get(key)
    let result
    if (i === pSeg.length) result = j === fSeg.length
    else if (pSeg[i] === '**') result = walk(i + 1, j) || (j < fSeg.length && walk(i, j + 1))
    else if (j >= fSeg.length) result = false
    else result = matchSegment(pSeg[i], fSeg[j]) && walk(i + 1, j + 1)
    seen.set(key, result)
    return result
  }
  return walk(0, 0)
}

/**
 * 越权与规模检查。输入是化简后的改动列表：`{status, path | paths[], lines}`。
 * 返回 `{ok, violations[], files, lines}`；调用方据此决定是否继续跑门禁。
 */
export function guardViolations(changes, limits = {}) {
  const maxFiles = limits.maxFiles ?? MAX_FILES
  const maxDiffLines = limits.maxDiffLines ?? MAX_DIFF_LINES
  const violations = []
  const files = []
  let lines = 0
  for (const change of changes ?? []) {
    const status = String(change?.status ?? 'M')
      .toUpperCase()
      .slice(0, 1)
    const paths = (Array.isArray(change?.paths) ? change.paths : [change?.path])
      .filter(Boolean)
      .map(normalizePath)
    files.push(...paths)
    lines += Number(change?.lines) || 0
    for (const rule of GUARD_RULES) {
      const statuses = rule.statuses ?? null
      if (statuses && !statuses.includes(status)) continue
      for (const path of paths) {
        if (rule.globs.some((glob) => matchGlob(glob, path))) {
          violations.push({ rule: rule.id, path, status, why: rule.why })
        }
      }
    }
  }
  const unique = [...new Map(violations.map((item) => [`${item.rule}|${item.path}`, item])).values()]
  if (files.length > maxFiles) {
    unique.push({
      rule: 'scope',
      path: `${files.length} 个文件`,
      status: '-',
      why: `候选最多改 ${maxFiles} 个文件：改动越大越无法 review，也越难归因`,
    })
  }
  if (lines > maxDiffLines) {
    unique.push({
      rule: 'scope',
      path: `${lines} 行`,
      status: '-',
      why: `候选最多改 ${maxDiffLines} 行：超出就不是「一个可判定的改进」`,
    })
  }
  return { ok: unique.length === 0, violations: unique, files, lines, limits: { maxFiles, maxDiffLines } }
}

/**
 * 一条 bench 结果该怎么归类。
 * 网络断流与基础设施错误不是能力证据——历史 24 行结果里 5 次失败全是这类，
 * 把它们算进「失败签名」会让循环去修一个根本不存在的缺陷。
 */
export function classifyRow(row) {
  if (!row || typeof row !== 'object') return 'unknown'
  if (row.infraError) return 'infra'
  if (row.network) return 'network'
  const error = String(row.error ?? '')
  if (/Could not reach|fetch failed|stream failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(error)) {
    return 'network'
  }
  return row.pass ? 'pass' : 'capability'
}

export function signalId(kind, signature) {
  return createHash('sha1').update(`${kind}::${signature}`).digest('hex').slice(0, 8)
}

/** 数字、盘符路径不参与去重：`line 42` 与 `line 97` 是同一个缺陷。 */
export function normalizeSignature(text) {
  return String(text ?? '')
    .replace(/[A-Za-z]:\\[^\s"']+/g, '<path>')
    .replace(/\b\d+\b/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
}

export function benchSignals(rows) {
  const buckets = new Map()
  let network = 0
  let infra = 0
  for (const row of rows ?? []) {
    const kind = classifyRow(row)
    if (kind === 'network') {
      network += 1
      continue
    }
    if (kind === 'infra') {
      infra += 1
      continue
    }
    if (kind !== 'capability') continue
    const tests = Array.isArray(row.failedTests) && row.failedTests.length > 0 ? row.failedTests : ['(未给出失败用例)']
    for (const test of tests) {
      const signature = normalizeSignature(`${row.task} :: ${test}`)
      const key = `bench-failure|${signature}`
      const bucket = buckets.get(key) ?? {
        kind: 'bench-failure',
        signature,
        title: `${row.task} · ${test}`,
        count: 0,
        tasks: new Set(),
        samples: [],
      }
      bucket.count += 1
      bucket.tasks.add(row.task)
      if (bucket.samples.length < 3) bucket.samples.push({ task: row.task, at: row.at ?? '', error: row.error ?? '' })
      buckets.set(key, bucket)
    }
  }
  return { signals: [...buckets.values()], noise: { network, infra } }
}

/** 真实会话里的工具错误：同一句报错重复出现才是「可归纳的失败」，单次手滑不算。 */
export function toolErrorSignals(messages, latestVersion = '') {
  const buckets = new Map()
  for (const message of messages ?? []) {
    if (!message || message.isError !== true) continue
    const signature = normalizeSignature(String(message.content ?? '').replace(/^ERROR:\s*/i, ''))
    const key = `tool-error|${message.name ?? '?'}|${signature}`
    const bucket = buckets.get(key) ?? {
      kind: 'tool-error',
      signature,
      title: `${message.name ?? 'tool'} · ${signature.slice(0, 80)}`,
      tool: message.name ?? '',
      count: 0,
      versions: { current: 0, stale: 0, unknown: 0 },
      samples: [],
    }
    bucket.count += 1
    // 按写下这条报错的 app 版本归桶：最新版本算「当前」，有版本但不是最新算「旧版」，
    // 拿不到版本（旧记录或 run 已被挤出上限）算「未知」——不能当成旧版证据。
    const version = typeof message.appVersion === 'string' ? message.appVersion.trim() : ''
    if (!latestVersion || !version) bucket.versions.unknown += 1
    else if (version === latestVersion) bucket.versions.current += 1
    else bucket.versions.stale += 1
    if (bucket.samples.length < 3) {
      bucket.samples.push({ at: message.createdAt ?? message.at ?? '', text: signature, version })
    }
    buckets.set(key, bucket)
  }
  return [...buckets.values()].map((bucket) => ({
    ...bucket,
    // 旧版残留：这句报错只来自更早的版本，当前版本一次都没再出现。
    stale: bucket.versions.stale > 0 && bucket.versions.current === 0 && bucket.versions.unknown === 0,
  }))
}

/**
 * 最新一条带 appVersion 的 run 的版本号。旧记录没有这个字段，取不到时返回空串
 * （调用方据此把全部信号按「未知」处理，不做任何剔除）。
 */
export function latestRunVersion(runs) {
  let latest = ''
  let latestAt = ''
  for (const run of runs ?? []) {
    const version = typeof run?.appVersion === 'string' ? run.appVersion.trim() : ''
    if (!version) continue
    const at = String(run?.finishedAt ?? run?.startedAt ?? '')
    if (!latest || at > latestAt) {
      latest = version
      latestAt = at
    }
  }
  return latest
}

/**
 * 给会话 tool 消息补上写它的那条 run 的 appVersion（按 runId 关联）。
 * 会话消息本身不带版本，只有 run 记录有；不补的话 toolErrorSignals 永远只能算「未知」。
 */
export function withRunVersions(messages, runs) {
  const byRun = new Map()
  for (const run of runs ?? []) {
    const id = typeof run?.id === 'string' ? run.id : ''
    const version = typeof run?.appVersion === 'string' ? run.appVersion.trim() : ''
    if (id && version) byRun.set(id, version)
  }
  if (byRun.size === 0) return messages ?? []
  return (messages ?? []).map((message) => {
    if (!message || (typeof message.appVersion === 'string' && message.appVersion)) return message
    const version = byRun.get(message.runId)
    return version ? { ...message, appVersion: version } : message
  })
}

/**
 * 进化记录里没成的那些周期。
 *
 * `evolutionCycles` 存的是「提议 → 审阅 → 应用」的历史。失败的周期比成功的更有信息：
 * 它直接告诉你上一条规则/提案是怎么被拒的，避免同一个提案反复提交。
 */
export function evolutionSignals(cycles) {
  const buckets = new Map()
  const stats = { total: 0, failed: 0, activated: 0 }
  for (const cycle of cycles ?? []) {
    if (!cycle || typeof cycle !== 'object') continue
    stats.total += 1
    if (cycle.activated === true) stats.activated += 1
    const status = String(cycle.status ?? '')
    if (status === 'completed') continue
    stats.failed += 1
    const stage = (Array.isArray(cycle.stages) ? cycle.stages : []).filter((item) => item?.status === 'failed').pop()
    const why = String(stage?.detail ?? cycle.summary ?? status).trim() || status
    const signature = normalizeSignature(why)
    const key = `evolution|${status}|${signature}`
    const bucket = buckets.get(key) ?? {
      kind: 'evolution-failure',
      signature,
      title: `进化周期 ${status} · ${signature.slice(0, 80)}`,
      count: 0,
      samples: [],
    }
    bucket.count += 1
    if (bucket.samples.length < 3) {
      bucket.samples.push({ at: cycle.finishedAt ?? cycle.startedAt ?? '', stage: stage?.key ?? '', trigger: cycle.trigger ?? '' })
    }
    buckets.set(key, bucket)
  }
  return { signals: [...buckets.values()], stats }
}

/**
 * 执行记录里的失败与「步数打满」。
 *
 * `runs` 是 `pilot-core.json` 的 `workspaces[].runs`（RunRecord[]），不是独立文件；
 * 它记的是每轮运行结束后的结算，所以比日志更适合当「能力证据」：有步数、token、工具失败数。
 * max_steps 单列成 run-stall：它不是能力不足，而是「不知道什么时候该收手」，属于规则层。
 */
const FAILED_RUN_STATUSES = new Set(['failed', 'cancelled', 'interrupted', 'max_steps'])

export function runSignals(runs) {
  const buckets = new Map()
  const stats = { total: 0, failed: 0, maxSteps: 0 }
  for (const run of runs ?? []) {
    if (!run || typeof run !== 'object') continue
    stats.total += 1
    const status = String(run.status ?? '')
    if (status === 'max_steps') stats.maxSteps += 1
    if (!FAILED_RUN_STATUSES.has(status)) continue
    stats.failed += 1
    const stall = status === 'max_steps'
    const kind = stall ? 'run-stall' : 'run-failure'
    const details = String(run.error ?? '').trim() || status
    const signature = normalizeSignature(`${status} ${details}`)
    const infra = isInfraFailure(`${status} ${details}`)
    const key = `${kind}|${signature}`
    const bucket = buckets.get(key) ?? {
      kind,
      signature,
      infra,
      title: `${stall ? '步数打满' : '运行失败'} · ${signature.slice(0, 80)}`,
      count: 0,
      samples: [],
    }
    bucket.count += 1
    if (bucket.samples.length < 3) {
      bucket.samples.push({ at: run.finishedAt ?? run.startedAt ?? '', steps: run.steps ?? 0, text: signature })
    }
    buckets.set(key, bucket)
  }
  return { signals: [...buckets.values()], stats }
}

/**
 * 环境类失败：凭据、配额、网络。它们是真失败，但不是「能力不足」的证据。
 *
 * 为什么必须单独一类：本机 27/31 条执行记录失败都是 `DeepSeek rejected the API key`，
 * 全是同一个环境原因，归一后占满信号表前 12 行。拿它建工单的后果很实际：
 * 一键 `auto` 会先给「API key 无效」写根因与改动计划，而这件事本仓库改代码修不了。
 * 与外部素材一样的处理：保留但大幅降权，`auto` 选信号时跳过，单列供人处理。
 */
export const INFRA_SIGNATURE =
  /(api[ -]?key|unauthori[sz]ed|authenticat|forbidden|rate[- _]?limit|quota|\b(401|403|429)\b|econnreset|econnrefused|etimedout|enotfound|socket hang up|network|fetch failed|getaddrinfo)/i

export function isInfraFailure(text) {
  return INFRA_SIGNATURE.test(String(text ?? ''))
}

/**
 * 反思报告里的待处理发现。
 *
 * 只收 status=open 的：done/dismissed 是用户已经裁决过的结论，再当信号就会
 * 反复提出同一件事（这也是「重复正文互相稀释」的来源）。
 */
export function reflectionSignals(reports) {
  const buckets = new Map()
  const stats = { reports: 0, findings: 0, open: 0 }
  for (const report of reports ?? []) {
    if (!report || typeof report !== 'object') continue
    stats.reports += 1
    for (const finding of Array.isArray(report.findings) ? report.findings : []) {
      stats.findings += 1
      const status = finding?.status ?? 'open'
      if (status !== 'open') continue
      const signature = normalizeSignature(String(finding?.suggestion || finding?.observation || ''))
      if (!signature) continue
      stats.open += 1
      const topic = String(finding?.topic ?? '?') 
      const key = `reflection|${topic}|${signature}`
      const bucket = buckets.get(key) ?? {
        kind: 'reflection',
        signature,
        title: `反思 · ${topic} · ${signature.slice(0, 80)}`,
        count: 0,
        samples: [],
      }
      bucket.count += 1
      if (bucket.samples.length < 3) {
        bucket.samples.push({
          at: report.createdAt ?? '',
          severity: finding?.severity ?? '',
          refs: Array.isArray(finding?.refs) ? finding.refs.slice(0, 3) : [],
        })
      }
      buckets.set(key, bucket)
    }
  }
  return { signals: [...buckets.values()], stats }
}

/** 待办超过这个天数还没被发出去，就不再是「待会做」而是「被忘了」。 */
export const TODO_STALE_DAYS = 14

/**
 * 待办：只收「同一句话被反复许愿」或「放了很久还没做」的。
 * 单条新待办是正常的用户意图，不该变成改进工单。
 */
export function todoSignals(todos, now = Date.now(), staleDays = TODO_STALE_DAYS) {
  const buckets = new Map()
  const stats = { total: 0, pending: 0, stale: 0 }
  const cutoff = now - staleDays * 24 * 60 * 60 * 1000
  for (const todo of todos ?? []) {
    if (!todo || typeof todo !== 'object') continue
    stats.total += 1
    if (todo.status !== 'pending') continue
    stats.pending += 1
    const created = Date.parse(String(todo.createdAt ?? ''))
    const stale = Number.isFinite(created) && created < cutoff
    if (stale) stats.stale += 1
    const signature = normalizeSignature(todo.text)
    if (!signature) continue
    const key = `todo|${signature}`
    const bucket = buckets.get(key) ?? {
      kind: 'todo-stale',
      signature,
      title: `待办未完成 · ${signature.slice(0, 80)}`,
      count: 0,
      stale: false,
      samples: [],
    }
    bucket.count += 1
    bucket.stale = bucket.stale || stale
    if (bucket.samples.length < 3) {
      bucket.samples.push({ at: todo.createdAt ?? '', source: todo.source ?? '', sessionId: todo.sessionId ?? '' })
    }
    buckets.set(key, bucket)
  }
  return {
    signals: [...buckets.values()]
      .filter((bucket) => bucket.stale || bucket.count >= 2)
      .map(({ stale, ...rest }) => rest),
    stats,
  }
}

/**
 * 源码里的 FIXME / HACK / XXX。
 *
 * 不扫 TODO：它太常见，几十条 TODO 会把真正的失败信号挤出排序。
 * 这几类标记的共同点是「写的人已经知道这里不对」，比任何推断都可靠。
 */
export function sourceSignals(findings) {
  const buckets = new Map()
  for (const item of findings ?? []) {
    if (!item || !item.path) continue
    const marker = String(item.marker ?? 'FIXME').toUpperCase()
    const signature = normalizeSignature(item.text || marker)
    const key = `source|${marker}|${signature}`
    const bucket = buckets.get(key) ?? {
      kind: 'source-todo',
      signature,
      title: `${marker} · ${item.path}:${item.line ?? 0} · ${signature.slice(0, 60)}`,
      count: 0,
      samples: [],
    }
    bucket.count += 1
    if (bucket.samples.length < 3) bucket.samples.push({ at: '', path: item.path, line: item.line ?? 0 })
    buckets.set(key, bucket)
  }
  return { signals: [...buckets.values()], stats: { findings: (findings ?? []).length } }
}

/**
 * 自检（模块自检）给出的风险点。
 *
 * 自检报告只落盘一份 `<data-dir>/module-check.json`，`lastReport.risks` 里每条都带
 * severity / 证据位置 / 建议，已经足够当提案用：不需要重新扫一遍源码。
 * 只把 high/medium 且可自动改的收进来——manual 的是「找人确认」（疑似密钥等），
 * 当成待改信号会让循环去动它不该动的东西。
 */
export function moduleCheckSignals(risks) {
  const signals = []
  for (const risk of risks ?? []) {
    if (!risk || risk.manual === true) continue
    const severity = String(risk.severity ?? '')
    if (severity !== 'high' && severity !== 'medium') continue
    const evidence = Array.isArray(risk.evidence) ? risk.evidence.slice(0, 3).map(String) : []
    signals.push({
      kind: 'module-risk',
      signature: String(risk.id ?? `${risk.moduleId ?? ''}:${risk.rule ?? ''}`),
      title: `自检风险 · ${String(risk.title ?? risk.rule ?? '').trim()}`.slice(0, 120),
      count: Math.max(1, Number(risk.count) || 1),
      samples: [
        {
          at: '',
          severity,
          module: String(risk.moduleName ?? risk.moduleId ?? ''),
          rule: String(risk.rule ?? ''),
          detail: String(risk.detail ?? '').slice(0, 300),
          advice: String(risk.recommendation ?? '').slice(0, 200),
          evidence,
        },
      ],
    })
  }
  return { signals, stats: { risks: (risks ?? []).length, usable: signals.length } }
}

/** 哪类信号先走规则层：改的是「怎么做」，零构建零发版。 */
const RULE_FIRST_KINDS = new Set(['tool-error', 'run-stall', 'reflection', 'evolution-failure'])

/**
 * 把所有来源合成一张信号表，按「重复次数 × 可行动性」排序。
 * 只出现 1 次的信号保留但不排前面：单次失败大概率是环境或手滑，不值得为它改代码。
 *
 * 原料与它们落盘的位置（`observe` 只读）：
 *   bench     tmp/evolve 下各跑次目录的 results.jsonl
 *   sessions  <data-dir>/sessions/ 下的 messages.jsonl（tool 消息 + isError）
 *   runs      <data-dir>/pilot-core.json → workspaces[].runs
 *   cycles    <data-dir>/pilot-core.json → evolutionCycles（失败的周期）
 *   reflection <data-dir>/pilot-core.json → reflectionReports
 *   todos     <data-dir>/sessions/ 下的会话 json → todos
 *   source    pilot/pilot/src + pilot/scripts 里的 FIXME/HACK/XXX
 *   corpus    外部可信素材（tmp/evolve/corpus/corpus-*.json，由 corpus 命令采集）
 *
 * 外部素材有两类用途，绝不能混着算（明细见 corpusSummary / corpusSignals）：
 *   真实问题（issue）   → 换「修什么」，可以进信号表
 *   评估题（eval-task） → 换「怎么量」，只加进题库，不进信号表
 */
export const CORPUS_USABLE_TIERS = new Set(['adoptable', 'needs-license-check'])

function corpusRows(corpus) {
  return Array.isArray(corpus?.candidates) ? corpus.candidates : []
}

/** 没人裁决过的一律算未处理：采集器永远只写 pending。 */
function corpusPending(row) {
  return row?.review !== 'accepted' && row?.review !== 'rejected'
}

/**
 * 外部素材的分类计数。两类用途不做加法：
 *   problems     能变成「要修的东西」的真实问题（判据齐全、许可证已确认或待核对、人还没裁决）
 *   benchReady   人已审过、可以并进本地题库的评估题（自带判据）
 *   benchPending 还没人审的评估题：进题库前人必须补隐藏测试的边界
 * reference-only 一条都不算：它连等价改写都不允许，只能借它的判据设计。
 */
export function corpusSummary(corpus) {
  const rows = corpusRows(corpus)
  const byTier = (tier) => rows.filter((row) => row?.tier === tier).length
  const usable = rows.filter((row) => CORPUS_USABLE_TIERS.has(row?.tier))
  return {
    listed: rows.length,
    adoptable: byTier('adoptable'),
    needsCheck: byTier('needs-license-check'),
    referenceOnly: byTier('reference-only'),
    problems: usable.filter((row) => row?.kind === 'issue' && corpusPending(row)).length,
    benchReady: usable.filter((row) => row?.kind === 'eval-task' && row?.review === 'accepted').length,
    benchPending: usable.filter((row) => row?.kind === 'eval-task' && corpusPending(row)).length,
    at: String(corpus?.at ?? ''),
  }
}

/**
 * 外部真实问题 → 信号。三条硬约束在这里落地：
 *   1) 只有判据齐全的才进来：reference-only 不出信号（连等价改写都不允许，先读它的判据设计）；
 *   2) 人裁决过的不再重复提示：accepted 交给 plan/start，rejected 就是结论；
 *   3) count 恒为 1，合成时权重减半——它不是本仓库发生过的失败，不能把本地真实失败挤出排序。
 */
export function corpusSignals(corpus) {
  const issues = corpusRows(corpus).filter((row) => row?.kind === 'issue')
  const signals = []
  for (const row of issues) {
    if (!CORPUS_USABLE_TIERS.has(row?.tier)) continue
    if (!corpusPending(row)) continue
    const title = `${row.repo || row.sourceId || '外部'} · ${String(row.title ?? '').trim()}`
    if (title.trim().length <= 4) continue
    signals.push({
      kind: 'corpus-problem',
      signature: normalizeSignature(title),
      title: `外部真实问题 · ${title}`.slice(0, 120),
      count: 1,
      provenance: 'external',
      samples: [{ at: row.collectedAt ?? '', url: row.url ?? '', tier: row.tier, why: row.why ?? '' }],
    })
  }
  return { signals, stats: { considered: issues.length, usable: signals.length } }
}

export function buildSignals({
  benchRows = [],
  toolMessages = [],
  appLogs = [],
  cycles = [],
  runs = [],
  reflections = [],
  todos = [],
  sourceFindings = [],
  moduleRisks = [],
  moduleCheckAt = '',
  corpus = null,
  now = Date.now(),
} = {}) {
  const bench = benchSignals(benchRows)
  // 报错信号要分清「哪个版本写下的」：改掉的旧文案只出现在旧版本记录里，
  // 不按版本归桶就会一直和当前版本的失败并列，看数字像是「改了没用」。
  const latestVersion = latestRunVersion(runs)
  const tools = toolErrorSignals(withRunVersions(toolMessages, runs), latestVersion)
  const cycleReport = evolutionSignals(cycles)
  const runReport = runSignals(runs)
  const reflectionReport = reflectionSignals(reflections)
  const todoReport = todoSignals(todos, now)
  const sourceReport = sourceSignals(sourceFindings)
  const moduleReport = moduleCheckSignals(moduleRisks)
  const corpusReport = corpusSignals(corpus)
  const signals = [
    ...bench.signals,
    ...tools,
    ...cycleReport.signals,
    ...runReport.signals,
    ...reflectionReport.signals,
    ...todoReport.signals,
    ...sourceReport.signals,
    ...moduleReport.signals,
    ...corpusReport.signals,
  ].map((signal) => {
    // 规则层信号零构建成本，重复出现时优先于代码层（文档 §3 L2.5）。
    const action = RULE_FIRST_KINDS.has(signal.kind) ? 'rule-first' : 'code'
    // 外部问题只在本仓库「可能适用」：打折让本地真实失败永远排在它前面。
    // 环境类失败（凭据/配额/网络）本仓库修不了，打折更重（×0.25），但不删除：
    // 它频繁出现在信号表里本身就是「该去 Settings 换 key」的证据。
    const environment = signal.infra === true || signal.provenance === 'environment'
    const weight = environment ? 0.25 : signal.provenance === 'external' ? 0.5 : 1
    return {
      id: signalId(signal.kind, `${signal.title}||${signal.signature}`),
      kind: signal.kind,
      title: signal.title,
      signature: signal.signature,
      count: signal.count,
      samples: signal.samples,
      action,
      provenance: environment ? 'environment' : (signal.provenance ?? 'local'),
      priority: signal.count * (action === 'rule-first' ? 2 : 1) * weight,
      ...(signal.versions ? { versions: signal.versions } : {}),
      ...(signal.stale === true ? { stale: true } : {}),
    }
  })
  signals.sort((a, b) => b.priority - a.priority || b.count - a.count)
  const appErrors = (appLogs ?? []).filter((row) => String(row?.level ?? '') === 'error').length
  return {
    at: new Date().toISOString(),
    sources: {
      bench: { rows: (benchRows ?? []).length, network: bench.noise.network, infra: bench.noise.infra },
      sessions: {
        toolErrors: (toolMessages ?? []).filter((row) => row?.isError === true).length,
        latestVersion,
        staleErrors: tools.filter((tool) => tool.stale).reduce((sum, tool) => sum + tool.count, 0),
      },
      logs: { entries: (appLogs ?? []).length, errors: appErrors },
      cycles: { total: cycleReport.stats.total, failed: cycleReport.stats.failed, activated: cycleReport.stats.activated },
      runs: runReport.stats,
      reflections: reflectionReport.stats,
      todos: todoReport.stats,
      source: sourceReport.stats,
      moduleCheck: { at: moduleCheckAt, ...moduleReport.stats },
      corpus: corpusSummary(corpus),
    },
    signals,
    verdict:
      signals.length === 0
        ? '没有可行动信号：bench 无能力失败、会话无工具错误、执行记录无失败、反思无待处理项、进化记录无失败周期、自检无未处理风险、外部素材无待裁决的真实问题。没有失败签名就不要改代码。'
        : `最高优先级：${signals[0].title}（${signals[0].count} 次，${signals[0].action}${signals[0].provenance === 'external' ? '，外部素材：先在本仓库复现再动手' : ''}）`,
  }
}

/**
 * 一键跑的时候该挑哪一条。
 *
 * 不能只看 priority 第一条：环境类失败（凭据/配额/网络）分数虽然已被降到 0.25，
 * 次数一多就会重新浮上来——而它根本不该变成一张工单。返回 null 表示「只剩环境问题」，
 * 此时正确动作是提醒人去 Settings，而不是造一个改不了东西的候选。
 */
/**
 * 自动选信号：跳过环境类（改代码修不了），也跳过已经挂着未定案候选的信号。
 *
 * 后一条是必需的：一条信号已经有 candidate 在跑时，`start` 会拒绝再开一个，
 * auto 停在 3/6 看起来就像「点一下什么都不发生」。把一个还在进行中的信号
 * 当靶子没有收益（它已经在被处理），换下一条才是有意义的动作。
 */
export function pickAutoSignal(signals, busySignalIds = []) {
  const busy = new Set(busySignalIds)
  return (
    (signals ?? []).find((signal) => signal?.provenance !== 'environment' && !busy.has(signal?.id)) ?? null
  )
}

/**
 * 扩题台阶：两份 summary 打成平手（hold）时，唯一能把差异逼出来的办法是提高分辨率。
 *
 * 顺序不能颠倒：先加题（题目面），再重复（噪声面）。先提高 repeat 只会把同一题测得更准，
 * 却仍然看不见新维度；而题目越多越能碰到「这个修复到底改了哪一条路径」。
 * repeat 封顶 5：再高只是把同一条噪声测得更细，边际信息为零。
 */
export const ESCALATION_LADDER = [
  { suite: 'hard', repeat: 1, tasks: 7, why: '起点：hard 7 题，都是真实缺陷面' },
  { suite: 'all', repeat: 1, tasks: 13, why: '加上 6 道 simple：看结构退化' },
  { suite: 'all', repeat: 3, tasks: 13, why: '同集重复 3 次：把 0/1 硬判定变成通过率' },
  { suite: 'all', repeat: 5, tasks: 13, why: '上限：再高只是噪声' },
]

/** 当前配置在台阶上的位置；对不上就当作最低一级（从起点重跑，不用猜）。 */
export function ladderIndexFor(suite, repeat) {
  const index = ESCALATION_LADDER.findIndex((rung) => rung.suite === suite && rung.repeat === repeat)
  return index < 0 ? 0 : index
}

/**
 * 「不低于当前分辨率」的台阶位置。手机默认给 hard × 3，它不在台阶表里：
 * 用 `ladderIndexFor` 会落回 0，扩题就变成 hard × 1——比刚才那次还弱，等于把结论往噪声里推。
 * 这里只在「题面数与重复次数都不低于当前」的台阶里取第一级。
 */
export function ladderIndexAtLeast(suite, repeat) {
  const tasksOf = (id) => ESCALATION_LADDER.find((rung) => rung.suite === id)?.tasks ?? 0
  const wantTasks = tasksOf(suite)
  const wantRepeat = Number(repeat) || 1
  const found = ESCALATION_LADDER.findIndex(
    (rung) => rung.tasks >= wantTasks && rung.repeat >= wantRepeat,
  )
  return found >= 0 ? found : ESCALATION_LADDER.length - 1
}

export function nextEscalationIndex(index, maxIndex = ESCALATION_LADDER.length - 1) {
  const next = index + 1
  return next > maxIndex || next >= ESCALATION_LADDER.length ? null : next
}

/**
 * `--max-index` 的缺省值是 -1（代表「人没指定」），不能直接当台阶下标用：
 * 一旦传进 nextEscalationIndex，Math.min(-1, last) = -1，任何 hold 都会立刻报
 * 「已到题集上限（undefined × undefined）」——于是平手永远不扩题，
 * 而日志还会说题集已经到顶。这里把「没指定」与「指定得太小」分开。
 */
export function resolveMaxIndex(raw) {
  const last = ESCALATION_LADDER.length - 1
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return last
  return Math.min(Math.floor(value), last)
}

/**
 * 这一级是否还该自己跑一遍。
 *
 * 「加题」的判据是这一级的题面数，而不是 repeat：`all × 5` 与 `all × 3` 是同一批 13 道题，
 * 只是重复更多。所以只要现有摘要覆盖的题目数不足这一级，就先补跑这一级；反过来，
 * 拿不到题目清单（coverage 缺失）也按「没覆盖」处理——宁可重跑一级，
 * 也不能因为读不到清单就升到更高一档，把「加题」变成「加重复」还贵一倍。
 */
export function rungNeedsOwnRun({ coverage, tasks, alreadyRan }) {
  const covered = Number(coverage) || 0
  const need = Number(tasks) || 0
  return !alreadyRan && covered < need
}

/** 一级要跑多少次（单棵树的题量 × 重复）；两棵树才是真实成本。 */
export function rungRunCount(index) {
  const rung = ESCALATION_LADDER[index]
  return rung ? rung.tasks * rung.repeat : 0
}

/** 一次扩题的 token 估算：两棵树 × 每级运行数 × 单次平均 token。 */
export function estimateRungTokens(index, avgTokensPerRun) {
  const perRun = Number(avgTokensPerRun) || 0
  return Math.round(rungRunCount(index) * 2 * perRun)
}

/**
 * 预算上限的最小有意义值：最小一级台阶（hard × 1 两棵树）实测也是百万级 token，
 * 比这小的数只会在预检阶段就把自己拦住，把“没跑”写成一条扩题记录。
 */
export const MIN_BUDGET_TOKENS = 1_000_000

/**
 * 平手之后该不该继续扩。
 * 停在「已到上限」与「预算不够」时必须说清是哪一种：前者是「真的没差异」，
 * 后者是「还没测完」，两者不能都写成「不可比」。
 */
export function decideEscalation({
  verdict,
  index,
  tokenBudget = 0,
  spentTokens = 0,
  avgTokensPerRun = 0,
  maxIndex = ESCALATION_LADDER.length - 1,
} = {}) {
  if (verdict !== 'hold') return { action: 'stop', nextIndex: null, reason: `判决是 ${verdict}，不需要扩题` }
  const nextIndex = nextEscalationIndex(index, maxIndex)
  if (nextIndex === null) {
    return { action: 'stop', nextIndex: null, reason: `已到题集上限（${ESCALATION_LADDER[maxIndex]?.suite} × ${ESCALATION_LADDER[maxIndex]?.repeat}），两版在现有题目上等价；再加 repeat 只测噪声，需换外部题源（corpus）` }
  }
  const cost = estimateRungTokens(nextIndex, avgTokensPerRun)
  if (tokenBudget > 0 && spentTokens + cost > tokenBudget) {
    return {
      action: 'stop',
      nextIndex,
      cost,
      reason: `预算不够：下一级约 ${cost} token，已用 ${spentTokens} / 上限 ${tokenBudget}`,
    }
  }
  // hold 现在有两种来源：真平手，或 repeat 不够看不出差异。文案要同时盖住两者。
  return { action: 'escalate', nextIndex, cost, reason: `未分出可信胜负（hold）→ 升到 ${ESCALATION_LADDER[nextIndex].suite} × ${ESCALATION_LADDER[nextIndex].repeat}` }
}

/**
 * 扩题要的那棵「干净 HEAD 树」从哪里来。
 *
 * 以前只能靠 `--baseline-tree` 人工给：人不给，`auto` 就在平手处直接退出，
 * 「全过就自动加题」其实是半自动。现在 `start` 会按基提交建一棵基线树并记在候选上，
 * 这里只决定用哪一棵。四个分支必须能分辨，否则人只会看到「缺参数」而不知道该怎么补：
 *   flag     人显式给了，就用它（它可能不是同一基提交，风险由人承担）
 *   candidate start 记下的那棵，且当前干净 —— 正常路径
 *   dirty    那棵树被改过：拿它跑基线等于把候选的改动算进基线，必须拒绝
 *   gone     树被 clean 或人删了：只能重新 start
 */
/**
 * 题库在基线树里留下的运行产物目录名（`smoke-r3`、`all-r5`…）。
 *
 * 这些是跑分输出，不是人写的代码：旧版本把基线 summary 落在基线 worktree 里，
 * 于是每跑一次题库这棵树就多出上千个未跟踪文件。把「有产物」当成「树被改过」
 * 的后果是扩题永远立刻退出——面板写着「会继续加题」，实际一次都没跑。
 */
const RUN_ARTIFACT_DIR = /^(?:smoke|simple|hard|all|only|base|cand)-r\d+$/

/** 基线树到底脏在哪：已跟踪被改 / 只有题库产物 / 还有别的未跟踪文件，三件事必须分开。 */
export function baselineTreeStatus(tree) {
  const status = git(['status', '--porcelain=v1', '-uall'], tree)
  if (!status.ok) return { ok: false, tracked: [], artifacts: [], foreign: [] }
  const tracked = []
  const artifacts = new Set()
  const foreign = []
  for (const line of status.out.split('\n').map((item) => item.trimEnd()).filter(Boolean)) {
    const code = line.slice(0, 2)
    const path = line.slice(3).replace(/^"|"$/g, '').trim()
    if (!path) continue
    if (code !== '??') {
      tracked.push(path)
      continue
    }
    const top = path.split('/')[0]
    if (RUN_ARTIFACT_DIR.test(top)) artifacts.add(top)
    else foreign.push(path)
  }
  return { ok: true, tracked, artifacts: [...artifacts], foreign }
}

/** 只删基线树自己的跑分产物目录：名字对不上的一律不碰。 */
export function scrubRunArtifacts(tree, names = []) {
  const removed = []
  for (const name of names) {
    if (!RUN_ARTIFACT_DIR.test(name)) continue
    const target = join(tree, name)
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      removed.push(name)
    } catch {
      // 删不掉不影响判定：下面仍可把它当「只是产物」用。
    }
  }
  return removed
}

export function pickBaselineTree({
  flagTree = '',
  flagExists = true,
  recordedTree = '',
  recordedExists = false,
  recordedClean = false,
  recordedTrackedDirty = false,
  recordedArtifacts = [],
  recordedForeign = [],
} = {}) {
  if (flagTree) {
    if (!flagExists) return { tree: '', source: 'flag', reason: `基线树不存在：${flagTree}` }
    return { tree: flagTree, source: 'flag', reason: '' }
  }
  if (!recordedTree) {
    return {
      tree: '',
      source: 'missing',
      reason: '缺 --baseline-tree，且这个候选是旧版 start 建的（没记基线树）：重新 start 一次，或显式给一棵干净 HEAD 的 worktree',
    }
  }
  if (!recordedExists) {
    return { tree: '', source: 'gone', reason: `start 时记的基线树已不在：${recordedTree}（被 clean 或手工删了），重新 start 或显式给 --baseline-tree` }
  }
  // 已跟踪文件被改：这才说明有人动过这棵树，拿它跑基线等于把候选改动算进基线。
  if (recordedTrackedDirty) {
    return {
      tree: '',
      source: 'dirty',
      reason: `基线树里的已跟踪文件被改动过：${recordedTree}——扩题必须拿干净 HEAD 当基线，先 git -C "${recordedTree}" checkout -- . 再重试`,
    }
  }
  const artifacts = Array.isArray(recordedArtifacts) ? recordedArtifacts : []
  const foreign = Array.isArray(recordedForeign) ? recordedForeign : []
  // 只剩题库产物：清掉就能用，不该让人因为「跑了题库」而永远扩不了题。
  if (artifacts.length > 0 && foreign.length === 0) {
    return { tree: recordedTree, source: 'candidate', reason: '', artifacts }
  }
  if (!recordedClean) {
    const sample = foreign.slice(0, 3).join('、')
    return {
      tree: '',
      source: 'dirty',
      reason: foreign.length
        ? `基线树里有题库产物以外的未跟踪文件：${sample}${foreign.length > 3 ? ' 等' : ''}（${recordedTree}）——先确认它们不是候选改动，再删掉后重试`
        : `基线树有未提交改动：${recordedTree}——扩题必须拿干净 HEAD 当基线，先 git -C "${recordedTree}" checkout -- . && git -C "${recordedTree}" clean -fd`,
    }
  }
  return { tree: recordedTree, source: 'candidate', reason: '' }
}

/**
 * 候选状态机。非法迁移直接抛错，避免「跳过闸门」变成改一个字段就能做到的事。
 *
 * 为什么 guarded 有两出口：
 *   guarded → gated          代码层：改了二进制，必须先跑题库与健康步骤
 *   guarded → rule-reviewed  规则层：只改提示词/画像/文档，不产出二进制，跑题库没有意义
 * 代码层不能走 rule-reviewed（要传 gated），`nextStatus` 的静态表就是这条边界。
 *
 * 为什么 reviewed 之后还有 merged：
 *   「跑赢了题库」与「已经进了主分支」是两件事。分开之后，发布可以在手机上一次确认，
 *   但合并仍然是一个独立、可回退的提交——不然发布失败时谁都说不清主分支里多了什么。
 */
export const TRANSITIONS = {
  planned: ['started', 'abandoned'],
  started: ['guarded', 'rejected', 'abandoned'],
  guarded: ['gated', 'rule-reviewed', 'rejected', 'abandoned'],
  gated: ['reviewed', 'rejected', 'abandoned'],
  'rule-reviewed': ['observed', 'merged', 'abandoned'],
  reviewed: ['merged', 'released', 'abandoned'],
  merged: ['released', 'reverted', 'abandoned'],
  released: ['observed', 'reverted'],
  observed: [],
  rejected: ['abandoned'],
  reverted: [],
  abandoned: [],
}

export function nextStatus(current, event) {
  const allowed = TRANSITIONS[current]
  if (!allowed) throw new Error(`未知状态：${current}`)
  if (!allowed.includes(event)) {
    throw new Error(`非法迁移：${current} → ${event}（允许：${allowed.join(' / ') || '无'}）`)
  }
  return event
}

/**
 * 一条信号 → 一份候选工单。
 * 不给「怎么改」的答案：根因要读代码后写，这里给的是边界与验收方式——
 * 边界可以机械检查，根因不能。
 */
export function planForSignal(signal) {
  const ruleLevel = signal.action === 'rule-first'
  const external = signal.provenance === 'external'
  return {
    signalId: signal.id,
    kind: signal.kind,
    title: signal.title,
    count: signal.count,
    provenance: external ? 'external' : 'local',
    layer: ruleLevel ? 'rule' : 'code',
    goal: ruleLevel
      ? `把「${signal.title}」这类重复失败收敛成一条规则（profile / 技能 / AGENTS.md），不改代码、不发版`
      : external
        ? `先在本仓库复现「${signal.title}」：能复现就补一道可判分的题再修，不能复现就记成 rejected（外部问题不适用，别为它改代码）`
        : `修掉「${signal.title}」背后的能力缺陷，并用同一题库证明没有引入回退`,
    rootCause: external ? '(待填：先写复现步骤与 file:line，证明本仓库确实有同一问题)' : '(待填：读代码后写，必须引用 file:line)',
    allowedFiles: [],
    forbidden: GUARD_RULES.map((rule) => ({ id: rule.id, why: rule.why })),
    limits: { maxFiles: MAX_FILES, maxDiffLines: MAX_DIFF_LINES },
    verify: ruleLevel
      ? [
          'node pilot/scripts/evolve-loop.mjs guard --id <id>',
          '同一套观察期指标，样本 ≥ 20 次运行后再判定（不发版，改完即生效）',
        ]
      : [
          'node pilot/scripts/evolve-loop.mjs guard --id <id>',
          'node pilot/scripts/evolve-loop.mjs bench --id <id> --suite hard',
          'node pilot/scripts/evolve-loop.mjs gate --id <id> --baseline <基线summary.json>',
        ],
    stopWhen: [
      `改动超过 ${MAX_FILES} 个文件或 ${MAX_DIFF_LINES} 行 → 拆成多条信号`,
      'gate 给出 reject / reject-health → 不合并，把结论写回信号',
      'gate 给出 hold → 不发布；先扩题（escalate）拿到可信样本：真平手才谈合并，repeat 不足时合并等于把抖动当成果',
    ],
    evidence: signal.samples ?? [],
  }
}

export function renderPlan(plan) {
  const lines = [
    `# 候选计划：${plan.title}`,
    '',
    `- 信号：\`${plan.signalId}\`（${plan.kind}，出现 ${plan.count} 次）`,
    `- 来源：${plan.provenance === 'external' ? '外部素材（需先人工复现，链接在证据样本里）' : '本仓库运行记录'}`,
    `- 层：${plan.layer === 'rule' ? '规则层（零构建零发版）' : '代码层（走完整门禁）'}`,
    `- 目标：${plan.goal}`,
    '',
    '## 根因',
    '',
    plan.rootCause,
    '',
    '## 允许改动',
    '',
    plan.allowedFiles.length === 0
      ? `(待填：最多 ${plan.limits.maxFiles} 个文件，逐个写清为什么必须改)`
      : plan.allowedFiles.map((item) => `- ${item}`).join('\n'),
    '',
    '## 硬性禁止（脚本机械检查，违反直接拒绝）',
    '',
    ...plan.forbidden.map((rule) => `- **${rule.id}**：${rule.why}`),
    `- 规模：≤ ${plan.limits.maxFiles} 个文件、≤ ${plan.limits.maxDiffLines} 行`,
    '',
    '## 验收',
    '',
    ...plan.verify.map((item, index) => `${index + 1}. \`${item}\``),
    '',
    '## 停止条件',
    '',
    ...plan.stopWhen.map((item) => `- ${item}`),
    '',
    '## 证据样本',
    '',
    plan.evidence.length === 0 ? '(无)' : plan.evidence.map((item) => `- ${JSON.stringify(item)}`).join('\n'),
    '',
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// IO
// ---------------------------------------------------------------------------

export function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * 候选分支名：`pilot-YYYYMMDD`（本地日期），同日第二条起 `-2`、`-3`。
 *
 * 原来叫 `evolve/<信号id>-<时间戳>`：在 `git branch` 里看不出哪天建的，隔几天回来
 * 翻分支只能靠猜。日期写进名字后，分支列表本身就是一条时间线。
 * `isTaken` 让调用方决定「这个名字被占了吗」：真实调用查的是 git 里已存在的分支，
 * 测试传一个 Set，这样命名规则能被断言而不用真去建分支。
 */
export function candidateBranchName(at = new Date(), isTaken = () => false) {
  const pad = (value) => String(value).padStart(2, '0')
  const day = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`
  let name = `pilot-${day}`
  let serial = 2
  while (isTaken(name)) name = `pilot-${day}-${serial++}`
  return name
}

/**
 * 候选树目录名：`pilot-YYYYMMDD-HHMM`（本地时间，精确到分），同一分钟第二条起 `-2`、`-3`。
 *
 * 这棵树的目录名就是客户端里那个会话工作区的名字（`addWorkspace` 取 `basename`），
 * 原来叫 `<信号id>-<时间戳>`，在会话列表里只能看到一串 id，既不知道哪天建的，
 * 也不知道是自升级循环开的。目录名带日期时间后，工作区列表本身就是时间线。
 * 候选 id 仍是 `<信号id>-<时间戳>`：它是 state.json 的键、命令的 --id，与目录解耦。
 */
export function candidateTreeName(at = new Date(), isTaken = () => false) {
  const pad = (value) => String(value).padStart(2, '0')
  const day = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`
  const clock = `${pad(at.getHours())}${pad(at.getMinutes())}`
  let name = `pilot-${day}-${clock}`
  let serial = 2
  while (isTaken(name)) name = `pilot-${day}-${clock}-${serial++}`
  return name
}

export function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

export function readJsonl(path) {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)]
        } catch {
          return []
        }
      })
  } catch {
    return []
  }
}

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
}

/** 只在 tmp/evolve 下找产物；深度设上限，避免把候选树整棵走一遍。 */
function walk(dir, accept, acc = [], depth = 0, maxDepth = 4) {
  if (depth > maxDepth || !existsSync(dir)) return acc
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, accept, acc, depth + 1, maxDepth)
    else if (accept(full)) acc.push(full)
  }
  return acc
}

function git(args, cwd) {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  return { ok: run.status === 0, out: String(run.stdout ?? ''), err: String(run.stderr ?? '') }
}

/**
 * 主工作区里的未提交改动（空数组 = 干净）。
 *
 * merge 与 publish 都必须先干净：merge 用 `git apply --index` + commit，未提交改动
 * 会与候选改动混进同一个提交；publish 的收尾是 `git add -A`，会把它们写进
 * `chore: release`。两者都会让 `revert` 分不开「候选带来的」与「人留在工作区的」。
 */
function dirtyLines() {
  const dirty = git(['status', '--porcelain=v1', '-uall'], repoRoot)
  const text = dirty.out.trim()
  return text ? text.split('\n') : []
}

function nodeRun(args, cwd) {
  const run = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return { code: run.status ?? -1, out: String(run.stdout ?? ''), err: String(run.stderr ?? ''), error: run.error }
}

function stateFile(out) {
  return join(out || loopRoot, 'state.json')
}

function loadState(out) {
  const state = readJson(stateFile(out), null)
  if (state && state.candidates) return state
  return { version: 1, createdAt: new Date().toISOString(), candidates: {} }
}

function saveState(state, out) {
  writeJson(stateFile(out), state)
}

/** 状态迁移集中在这里：所有命令都通过它改状态，迁移表是唯一真相。 */
function advance(state, id, event, note, out) {
  const candidate = state.candidates[id]
  if (!candidate) throw new Error(`没有这个候选：${id}（先跑 status）`)
  const next = nextStatus(candidate.status, event)
  candidate.status = next
  candidate.updatedAt = new Date().toISOString()
  candidate.history = candidate.history ?? []
  candidate.history.push({ at: candidate.updatedAt, event: next, note: note ?? '' })
  saveState(state, out)
  return candidate
}

function resolveCandidate(state, id) {
  const candidate = state.candidates[id]
  if (!candidate) throw new Error(`没有这个候选：${id}（先跑 status）`)
  return candidate
}

/** 最新一份信号表；plan 不猜，找不到就报错让人先跑 observe。 */
function latestSignals(out, explicit) {
  if (explicit) {
    const data = readJson(explicit, null)
    if (!data) throw new Error(`读不出 signals：${explicit}`)
    return { file: explicit, data }
  }
  const latest = join(out, 'latest-signals.json')
  if (existsSync(latest)) return { file: latest, data: readJson(latest) }
  const files = walk(out, (path) => basename(path).startsWith('signals-') && path.endsWith('.json')).sort()
  if (files.length === 0) throw new Error('还没有信号表：先跑 node pilot/scripts/evolve-loop.mjs observe')
  return { file: files[files.length - 1], data: readJson(files[files.length - 1]) }
}

function pilotDirOf(tree) {
  return join(tree, 'pilot', 'pilot')
}

// ---------------------------------------------------------------------------
// 候选树：会丢，所以先落盘到分支，再保证能按分支原样重建
// ---------------------------------------------------------------------------

/**
 * 把候选改动提交到它自己的分支。
 *
 * 只躺在 worktree 工作区里的改动有三条死法：clean 掉、被清理/杀毒软件挪走、
 * 长路径导致 checkout 不全。那一刻改动永久消失，后面「判定优劣」只会报一句
 * 「不是 Pilot 源码树（找不到 bin/pilot.js）」，人对着它无从下手（面板上就是这么卡住的）。
 * 所以 guard 一通过就在 `pilot-<日期>` 分支上留一个提交：树没了也能 restore 回来。
 */
function commitCandidate(state, candidate, options) {
  const tree = String(candidate.tree ?? '')
  const added = git(['add', '-A'], tree)
  if (!added.ok) return { ok: false, why: `暂存候选改动失败：${added.err.trim()}`, created: false }
  const staged = git(['diff', '--cached', '--name-only'], tree)
  const files = staged.out.trim() ? staged.out.trim().split('\n') : []
  if (files.length === 0) {
    return { ok: true, created: false, commit: git(['rev-parse', 'HEAD'], tree).out.trim(), files: 0 }
  }
  const message = `evolve(${candidate.id}): ${String(candidate.title ?? '').slice(0, 60) || '候选改动'}`
  const commit = git(
    ['-c', 'user.name=pilot-evolve', '-c', 'user.email=pilot-evolve@localhost', 'commit', '-q', '-m', message],
    tree,
  )
  if (!commit.ok) return { ok: false, why: `提交候选分支失败：${(commit.err || commit.out).trim()}`, created: false }
  const head = git(['rev-parse', 'HEAD'], tree).out.trim()
  candidate.commit = head
  candidate.committedAt = new Date().toISOString()
  candidate.history = candidate.history ?? []
  candidate.history.push({
    at: candidate.committedAt,
    event: 'committed',
    note: `候选分支 ${candidate.branch || '(未记)'} @ ${head.slice(0, 8)}（${files.length} 个文件）`,
  })
  saveState(state, options.out)
  return { ok: true, created: true, commit: head, files: files.length }
}

/** 一棵候选树「能跑题库」的最低要求：worktree 在，源码树完整，bin 在。 */
function inspectCandidateTree(candidate) {
  const tree = String(candidate.tree ?? '')
  if (!tree) return { ok: false, why: '候选没记录源码树路径' }
  if (!existsSync(tree)) return { ok: false, why: `候选树目录不在了：${tree}` }
  const pilot = pilotDirOf(tree)
  // 只查 bin/pilot.js 不够：checkout 只下来一半时 bin 可能在而 package.json / src 不在，
  // 题库会在这种树上构建失败，报出来却是一句「找不到 vite」，看不出根因。
  const must = [join(pilot, 'package.json'), join(pilot, 'src'), join(pilot, 'bin', 'pilot.js')]
  const missing = must.filter((path) => !existsSync(path))
  if (missing.length > 0) {
    return { ok: false, why: `候选树不完整（缺 ${missing.map((path) => path.slice(tree.length + 1)).join('、')}）：${tree}` }
  }
  return { ok: true }
}

/**
 * 重建候选树前把还没落盘的改动另存一份：`worktree remove --force` 会连未提交改动一起删。
 * 存成 `candidates/<id>/rescued.diff`，人至少能手动 git apply 回来。
 */
function rescueUncommitted(tree, candidate, options) {
  if (!existsSync(tree)) return ''
  const head = git(['rev-parse', 'HEAD'], tree)
  if (!head.ok) return ''
  const diff = git(['diff', 'HEAD'], tree)
  const text = diff.out.trim()
  if (!text) return ''
  const dir = join(options.out, 'candidates', candidate.id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'rescued.diff')
  writeFileSync(file, diff.out)
  candidate.history = candidate.history ?? []
  candidate.history.push({ at: new Date().toISOString(), event: 'rescued', note: `重建前另存未提交改动：${file}` })
  return file
}

/**
 * 树不在就按候选分支重建，依赖链缺了顺手补上。
 * 成功返回 { ok:true, restored }，失败返回 { ok:false, why, hint } 由 caller 原样打印。
 *
 * `force` 用在「本地检查说树是好的、题库那头却说找不到 bin/pilot.js」的场合：
 * 两边判定不一致时只能物理重建一棵，再让题库去跑它。重建前先把工作区改动提交到分支，
 * 否则改动只剩一份 rescued.diff，判定就没有对象可跑了。
 */
function ensureCandidateTree(state, candidate, options, { force = false } = {}) {
  const tree = String(candidate.tree ?? '')
  const branch = String(candidate.branch ?? '')
  const current = inspectCandidateTree(candidate)
  if (current.ok && !force) {
    // 依赖链是 junction：某些清理工具会把它剪掉，缺了就补，别等题库在候选树里 build 失败。
    linkDeps(tree)
    return { ok: true, restored: false }
  }
  if (force && current.ok) {
    const saved = commitCandidate(state, candidate, options)
    if (!saved.ok) return { ok: false, why: saved.why, hint: '候选改动没能落到分支上，不敢重建（重建会丢改动）' }
    if (saved.created) console.log(`重建前先把工作区改动提交到分支 ${candidate.branch || '(未记)'} @ ${saved.commit.slice(0, 8)}`)
  }
  if (!branch) {
    return { ok: false, why: current.why, hint: '候选没有记录分支（脚本改造前建的）：只能重新 start 一次' }
  }
  if (git(['branch', '--list', branch], repoRoot).out.trim() === '') {
    return {
      ok: false,
      why: current.why,
      hint: `分支 ${branch} 也不在了：改动没有提交过就丢了，只能重新 start + 重写改动`,
    }
  }
  const head = git(['rev-parse', '--short', branch], repoRoot).out.trim()
  const baseShort = String(candidate.baseCommit ?? '').slice(0, 7)
  // 分支 HEAD 就是基提交 = 分支上没有候选改动（guard 那次没落盘就丢了树）。
  // 这种情况重建回来的只是一棵干净树，必须说出来，不能让人以为改动找回来了。
  const lostChanges = Boolean(baseShort) && head.startsWith(baseShort) && !candidate.commit
  if (existsSync(tree)) {
    // 半坏的树里可能还有没提交的改动：先另存，再删。丢了就无法再判「这轮改得到底如何」。
    const rescued = rescueUncommitted(tree, candidate, options)
    if (rescued) console.log(`重建前把未提交改动另存到 ${rescued}`)
    // 残留目录：先摘 worktree 记录再整目录清掉，否则 git 拒绝在同一路径 add。
    git(['worktree', 'remove', '--force', tree], repoRoot)
    rmSync(tree, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    git(['worktree', 'prune'], repoRoot)
  }
  mkdirSync(dirname(tree), { recursive: true })
  const added = git(['worktree', 'add', '-q', tree, branch], repoRoot)
  if (!added.ok) {
    return {
      ok: false,
      why: `按分支 ${branch} 重建候选树失败：${(added.err || added.out).trim()}`,
      hint: `手动重建：git worktree add "${tree}" ${branch}`,
    }
  }
  linkDeps(tree)
  const after = inspectCandidateTree(candidate)
  if (!after.ok) {
    return { ok: false, why: after.why, hint: `分支 ${branch} @ ${head} 里就没有完整源码树：这个候选只能重新 start` }
  }
  candidate.restoredAt = new Date().toISOString()
  candidate.history = candidate.history ?? []
  candidate.history.push({ at: candidate.restoredAt, event: 'restored', note: `按分支 ${branch} @ ${head} 重建候选树` })
  saveState(state, options.out)
  if (lostChanges) {
    return {
      ok: false,
      why: `候选树重建回来了，但分支 ${branch} 上只有基提交 ${head}，没有候选改动——那次改动没落盘就随树一起丢了`,
      hint: `只能重新写一遍改动：在 ${tree} 里改完再跑 guard；以后 guard 会先把改动提交到分支，不会再丢`,
    }
  }
  return { ok: true, restored: true, branch, head }
}

/** 「树不在」不再是「找不到 bin/pilot.js」，而是原因 + 下一步该敲哪条命令。 */
function reportTreeProblem(candidate, problem) {
  console.error(problem.why)
  console.error('  ' + (problem.hint || `先恢复候选树：node pilot/scripts/evolve-loop.mjs restore --id ${candidate.id}`))
}

// ---------------------------------------------------------------------------
// 命令：observe
// ---------------------------------------------------------------------------

/** bench 结果散在 tmp/evolve 下每个跑次目录的 results.jsonl；排除本脚本自己的产物与候选树，否则候选的分会被算进信号。 */
function benchResultFiles(out) {
  const root = join(repoRoot, 'tmp', 'evolve')
  const skip = [resolve(out), resolve(worktreeRoot)]
  return walk(root, (path) => basename(path) === 'results.jsonl')
    .filter((path) => !skip.some((prefix) => resolve(path).startsWith(prefix)))
    .map((path) => ({ path, at: statSync(path).mtimeMs }))
    .sort((a, b) => a.at - b.at)
    .map((item) => item.path)
}

export function sessionMessages(dataDir) {
  const dir = join(dataDir, 'sessions')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith('.messages.jsonl'))
    .flatMap((name) => readJsonl(join(dir, name)))
}

export function appLogs(dataDir) {
  const dir = join(dataDir, 'logs')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) => readJsonl(join(dir, name)))
}

/**
 * 执行记录（run）的读取。
 *
 * 两个来源都要读：
 * - 旧存档把 runs 写在 `pilot-core.json` 的 `workspaces[].runs` 里；
 * - 新版本外置到 `<userData>/runs/<工作区哈希>.jsonl`（见 `src/main/runs-store.ts`），
 *   core 从此不再写 runs。只读 core 的代价是真实数据一条都看不见——周报曾因此报
 *   「0 条已结算」，`observe` 报的「执行记录 32」也只是两年前的 32 条尾巴。
 *
 * 文件格式（一行一个事件，只追加不原地改写）：
 *   {"t":"meta","path":"…"}                  文件属于哪个工作区
 *   {"t":"run","run":{…}}                      开跑时的完整记录
 *   {"t":"patch","id":"run-1","patch":{…}}     结束 / 打分的增量，后写的按 id 覆盖
 * 同一 run 会有多行，必须先按 id 合并成一条，否则会按事件数虚增 run 数。
 */
export const RUNS_DIR = 'runs'

/** 读不出来的行 / 不认识的事件都记在这里，让「格式变了」变成可观测的，而不是静默漏数据。 */
export function readRunsDir(dataDir) {
  const runs = []
  const byWorkspace = new Map()
  const skipped = { badLines: 0, unknownEvents: 0 }
  const dir = join(dataDir, RUNS_DIR)
  if (!existsSync(dir)) return { runs, byWorkspace, skipped }
  let names = []
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.jsonl'))
  } catch {
    names = []
  }
  for (const name of names) {
    let text = ''
    try {
      text = readFileSync(join(dir, name), 'utf8')
    } catch {
      continue
    }
    const byId = new Map()
    let workspacePath = ''
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let event = null
      try {
        event = JSON.parse(line)
      } catch {
        skipped.badLines += 1
        continue
      }
      if (!event || typeof event !== 'object') continue
      if (event.t === 'meta') {
        workspacePath = String(event.path ?? workspacePath)
        continue
      }
      if (event.t === 'run' && event.run && typeof event.run === 'object') {
        const id = String(event.run.id ?? '')
        if (id) byId.set(id, event.run)
        continue
      }
      if (event.t === 'patch' && typeof event.id === 'string') {
        const prior = byId.get(event.id) ?? { id: event.id }
        byId.set(event.id, { ...prior, ...(event.patch && typeof event.patch === 'object' ? event.patch : {}) })
        continue
      }
      skipped.unknownEvents += 1
    }
    for (const run of byId.values()) {
      const path = String(run.workspacePath ?? workspacePath)
      runs.push({ ...run, workspacePath: path })
      if (path) byWorkspace.set(path, (byWorkspace.get(path) ?? 0) + 1)
    }
  }
  return { runs, byWorkspace, skipped }
}

/** 信号表只要最近 400 条；周报要窗口内全部，自己读 `readRunsDir`，不走这里。 */
const MAX_RUNS = 400

/**
 * core 里的一份（旧存档）加上 `<dataDir>/runs/*.jsonl`（新存档）。
 *
 * 迁移中途两边都有时同一个 id 会出现两次，所以按 id 合并：谁的信息更全留谁，
 * 与周报 `dedupeRuns` 同一取舎，否则同一轮运行会被数两遍、把完成率算偏。
 */
export function workspaceRuns(core, dataDir = '') {
  const workspaces = Array.isArray(core?.workspaces) ? core.workspaces : []
  const rows = workspaces.flatMap((workspace) =>
    (Array.isArray(workspace?.runs) ? workspace.runs : []).map((run) => ({ ...run, workspacePath: workspace?.path ?? '' })),
  )
  if (dataDir) rows.push(...readRunsDir(dataDir).runs)
  const score = (run) =>
    (run?.finishedAt ? 2 : 0) + (run?.totalTokens ? 1 : 0) + (String(run?.status ?? '') !== 'running' ? 1 : 0)
  const byId = new Map()
  for (const run of rows) {
    const id = String(run?.id ?? '').trim()
    if (!id) {
      byId.set(`#${byId.size}`, run)
      continue
    }
    const prior = byId.get(id)
    if (!prior || score(run) > score(prior)) byId.set(id, run)
  }
  const merged = [...byId.values()]
  merged.sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')))
  return merged.slice(-MAX_RUNS)
}

export function reflectionReports(core) {
  return Array.isArray(core?.reflectionReports) ? core.reflectionReports : []
}

/** 待办散在每个会话文件里；`sessionId` 只在 Group 上，所以从文件名补回。 */
export function sessionTodos(dataDir) {
  const dir = join(dataDir, 'sessions')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json') && !name.includes('index'))
    .flatMap((name) => {
      const body = readJson(join(dir, name), null)
      if (!body || !Array.isArray(body.todos)) return []
      const sessionId = String(body.id ?? name.replace(/\.json$/, ''))
      return body.todos.map((todo) => ({ ...todo, sessionId }))
    })
}

/**
 * 源码里「写的人已经知道不对」的标记。
 *
 * 不扫 TODO：一条 TODO 往往只是叙事，几十条会把真失败挤出排序。
 * 也不扫候选树与 tmp：候选树在跑、tmp 是一次性产物，它们的标记不是产品现状。
 * 上限 400 条，防止一次大扫描把 observe 拖慢、把信号表滞得看不见。
 *
 * 四个范围都扫，不只桌面端：移动端（pilot-link）与连接器也是产品源码，
 * 只扫桌面端等于把两个真实入口的已知缺陷从信号表里丢掉。
 * 判分器自身不算：它里面写着这个正则字面量，扫自己会凭空造出 5 条假 FIXME；
 * 而且候选也不能改它（GUARD_RULES.judge）。
 */
const SOURCE_MARKER = /\b(FIXME|HACK|XXX)\b\s*[:：-]?\s*(.*)$/
/**
 * 一行里真正要收录的标记；不是标记就返回 null。
 *
 * 为什么不能直接拿正则扫全行：写得最多的「假标记」是描述标记的人。
 * 本仓库就有六处：`const TODO_LINE = /\b(TODO|FIXME|HACK|XXX)\b/`、
 * ``title: `${n} 处 TODO/FIXME 标记` ``、「// 2) TODO/FIXME 堆积」。
 * 它们会让信号表凭空多出「FIXME · / HACK / XXX」这样的条目，而且优先级还不低。
 * 两条启发式合起来就干净了：只认注释里的标记；列举型（`TODO/FIXME`、`HACK|XXX`）跳过。
 */
export function markerFromLine(line) {
  const text = String(line ?? '')
  const start = /\/\/|\/\*|^\s*\*/.exec(text)
  if (!start) return null
  const comment = text.slice(start.index)
  if (/(FIXME|HACK|XXX)\s*[/|]|[A-Z]+\s*[/|]\s*(FIXME|HACK|XXX)/.test(comment)) return null
  const match = SOURCE_MARKER.exec(comment)
  if (!match) return null
  return { marker: match[1], text: (match[2] ?? '').trim() || match[1] }
}

const SOURCE_ROOTS = ['pilot/pilot/src', 'pilot/scripts', 'pilot/pilot-link', 'pilot/pilot-connector']
const SOURCE_EXT = /\.(ts|tsx|mjs|cjs|js|jsx)$/
const MAX_SOURCE_HITS = 400
/** 扫自己会产生假标记：这个文件里就写着上面那个正则。 */
const SOURCE_SELF = /(evolve-loop\.mjs|evolve-bench\.mjs|agent-bench.*\.mjs)$/
const SOURCE_MAX_DEPTH = 8

export function scanSourceMarkers(roots = SOURCE_ROOTS, limit = MAX_SOURCE_HITS) {
  const found = []
  const skip = (path) => {
    const rel = path.replace(/\\/g, '/')
    return (
      rel.includes('/node_modules/') ||
      rel.includes('/.git/') ||
      rel.includes('/dist/') ||
      rel.includes('/out/') ||
      rel.includes('/release/') ||
      rel.includes('/unpackage/') ||
      rel.includes('/native/') ||
      SOURCE_SELF.test(rel) ||
      rel.includes('/tmp/') ||
      rel.includes('/worktrees/') ||
      rel.includes('/agent-bench/')
    )
  }
  const files = roots.flatMap((root) => {
    const abs = join(repoRoot, root)
    return existsSync(abs) ? walk(abs, (path) => SOURCE_EXT.test(path) && !skip(path), [], 0, SOURCE_MAX_DEPTH) : []
  })
  for (const file of files) {
    if (found.length >= limit) break
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const lines = text.split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      const hit = markerFromLine(lines[index])
      if (!hit) continue
      found.push({
        path: file.replace(repoRoot, '').replace(/\\/g, '/').replace(/^\//, ''),
        line: index + 1,
        marker: hit.marker,
        text: hit.text,
      })
      if (found.length >= limit) break
    }
  }
  return found
}

function observe(options) {
  const out = options.out
  mkdirSync(out, { recursive: true })
  const benchFiles = benchResultFiles(out)
  const benchRows = benchFiles.flatMap((path) => readJsonl(path))
  const messages = sessionMessages(options.dataDir)
  const logs = appLogs(options.dataDir)
  const core = readJson(join(options.dataDir, 'pilot-core.json'), {}) ?? {}
  const runs = workspaceRuns(core, options.dataDir)
  const reflections = reflectionReports(core)
  const todos = sessionTodos(options.dataDir)
  const sourceFindings = options.noSource ? [] : scanSourceMarkers()
  // 自检与内视共用同一份 module-check.json：risks 是「已经算出来的结论」，
  // observe 只读不重算，所以点一次「开始」就同时含自检/内视的素材。
  const moduleCheck = readJson(join(options.dataDir, 'module-check.json'), null) ?? {}
  const moduleRisks = Array.isArray(moduleCheck?.lastReport?.risks) ? moduleCheck.lastReport.risks : []
  const moduleCheckAt = String(moduleCheck?.lastReport?.finishedAt ?? moduleCheck?.lastRunAt ?? '')
  const corpusFile = options.noCorpus ? '' : corpusFileFor(options)
  const corpus = corpusFile ? readJson(corpusFile, null) : null
  const report = buildSignals({
    benchRows,
    toolMessages: withRunVersions(messages, runs),
    appLogs: logs,
    cycles: Array.isArray(core.evolutionCycles) ? core.evolutionCycles : [],
    runs,
    reflections,
    todos,
    sourceFindings,
    moduleRisks,
    moduleCheckAt,
    corpus,
  })
  const file = join(out, `signals-${stamp()}.json`)
  writeJson(file, report)
  writeJson(join(out, 'latest-signals.json'), report)
  appendFileSync(
    join(out, 'observe.jsonl'),
    JSON.stringify({ at: report.at, ...report.sources, signals: report.signals.length }) + '\n',
  )

  if (options.json) {
    console.log(JSON.stringify({ file, benchFiles, ...report }, null, 2))
    return 0
  }
  console.log(`信号表：${file}`)
  console.log(
    `  来源：bench ${report.sources.bench.rows} 行（网络 ${report.sources.bench.network}、基建 ${report.sources.bench.infra}）` +
      ` · 会话工具错误 ${report.sources.sessions.toolErrors} · 日志错误 ${report.sources.logs.errors}`,
  )
  console.log(
    `  原料：进化周期 ${report.sources.cycles.total}（失败 ${report.sources.cycles.failed}）` +
      ` · 执行记录 ${report.sources.runs.total}（失败 ${report.sources.runs.failed}、步数打满 ${report.sources.runs.maxSteps}）` +
      ` · 反思 ${report.sources.reflections.reports} 份/${report.sources.reflections.open} 条待处理` +
      ` · 待办 ${report.sources.todos.pending} 项待发（陈旧 ${report.sources.todos.stale}）` +
      ` · 源码标记 ${report.sources.source.findings} 处` +
      ` · 自检风险 ${report.sources.moduleCheck.usable}/${report.sources.moduleCheck.risks}`,
  )
  console.log(`  bench 结果文件 ${benchFiles.length} 份`)
  const corpusInfo = report.sources.corpus
  if (!corpusFile) {
    console.log('  外部素材：还没采集过（node pilot/scripts/evolve-loop.mjs corpus）')
  } else {
    console.log(
      `  外部素材：真实问题 ${corpusInfo.problems} 条待裁决（已进信号表）` +
        ` · 评估题 已审 ${corpusInfo.benchReady} / 待审 ${corpusInfo.benchPending}（只换尺子）` +
        ` · 待核对许可 ${corpusInfo.needsCheck} · 仅参考 ${corpusInfo.referenceOnly}，清单 ${corpusFile}`,
    )
  }
  if (report.signals.length === 0) {
    console.log(`  ${report.verdict}`)
    return 0
  }
  console.log('')
  console.log('  id        次数  层      信号')
  for (const signal of report.signals.slice(0, 12)) {
    const layer = signal.provenance === 'environment' ? '环境' : signal.action === 'rule-first' ? '规则' : signal.provenance === 'external' ? '外审' : '代码'
    console.log(`  ${signal.id}  ${String(signal.count).padStart(3)}  ${layer.padEnd(5)}  ${signal.title.slice(0, 90)}`)
  }
  // 环境类失败（凭据/配额/网络）本仓库修不了，但次数很多时仍会出现在前 12 行；
  // 单独说一句「这不是能力证据」，否则人会把它当成待修的真信号。
  const environment = report.signals.filter((signal) => signal.provenance === 'environment')
  if (environment.length > 0) {
    const total = environment.reduce((sum, signal) => sum + signal.count, 0)
    console.log('')
    console.log(
      `  环境类失败 ${total} 次：凭据/配额/网络（按次数 ×0.25 降权，auto 不会为它们建工单）——先去 Settings 修好，别写代码绕`,
    )
  }
  // 外部问题 priority 减半，会被几十条本地单次失败挤出前 12 行；
  // 但它们是「待裁决」而不是「已确认」，单独列出来才不会看起来没采到。
  const external = report.signals.filter((signal) => signal.provenance === 'external')
  if (external.length > 0) {
    console.log('')
    console.log(`  待裁决的外部真实问题 ${external.length} 条（priority 减半，先在本仓库复现再动手）：`)
    for (const signal of external.slice(0, 3)) {
      const sample = signal.samples?.[0] ?? {}
      console.log(`    · ${signal.title.slice(0, 80)}`)
      console.log(`      ${sample.tier ?? ''} ${sample.url || '(无链接)'}`)
    }
    if (external.length > 3) console.log(`    …还有 ${external.length - 3} 条，全部在信号表 json 里`)
  }
  console.log('')
  console.log(`  ${report.verdict}`)
  return 0
}

// ---------------------------------------------------------------------------
// 命令：plan
// ---------------------------------------------------------------------------

function planMode(options) {
  if (!options.signal) {
    usage('plan 需要 --signal <id>（从 observe 的表格里选一个）')
    return 2
  }
  const { file, data } = latestSignals(options.out, options.signals)
  const signal = (data.signals ?? []).find((item) => item.id === options.signal)
  if (!signal) {
    console.error(`信号表 ${file} 里没有 ${options.signal}；现有：${(data.signals ?? []).map((item) => item.id).join(', ') || '(空)'}`)
    return 2
  }
  const plan = planForSignal(signal)
  const dir = join(options.out, 'plans')
  mkdirSync(dir, { recursive: true })
  const jsonFile = join(dir, `${signal.id}.json`)
  const mdFile = join(dir, `${signal.id}.md`)
  writeJson(jsonFile, plan)
  writeFileSync(mdFile, renderPlan(plan))
  if (options.json) {
    console.log(JSON.stringify({ jsonFile, mdFile, plan }, null, 2))
    return 0
  }
  console.log(renderPlan(plan))
  console.log(`已写出：${jsonFile}`)
  console.log(`已写出：${mdFile}`)
  console.log('')
  console.log(`下一步（填完根因与允许改动后）：node pilot/scripts/evolve-loop.mjs start --plan ${signal.id}`)
  return 0
}

// ---------------------------------------------------------------------------
// 命令：start（隔离候选树）
// ---------------------------------------------------------------------------

/**
 * 候选必须在一棵独立的 worktree 里改，理由有两个：
 *   1) 主工作区可能正被真实会话使用，候选不能污染它；
 *   2) guard 只认「候选树相对 HEAD 的改动」，主工作区里原有的未提交改动不会混进判据。
 * node_modules 用 junction 链过去（781 MB）：隔离的是源码，不是依赖。
 */
function startMode(options) {
  if (!options.plan) {
    usage('start 需要 --plan <signalId>')
    return 2
  }
  const state = loadState(options.out)
  const existing = Object.values(state.candidates).find(
    (item) => item.signalId === options.plan && !FINAL_STATUSES.includes(item.status),
  )
  if (existing) {
    console.error(`该信号已有未定案的候选：${existing.id}（状态 ${existing.status}，可续跑或用 --id 另开一轮）`)
    return 2
  }
  const { data } = latestSignals(options.out, options.signals)
  const signal = (data.signals ?? []).find((item) => item.id === options.plan)
  if (!signal) {
    console.error(`信号表里没有 ${options.plan}`)
    return 2
  }
  const id = options.id || `${signal.id}-${stamp().slice(4).replace('-', '')}`
  mkdirSync(worktreeRoot, { recursive: true })
  // 目录名 = 客户端里这个会话工作区的名字，用「pilot-日期-时分」而不是信号 id：
  // 进设置看工作区列表时能直接认出这是哪天几点由自升级循环开的。
  const treeName = candidateTreeName(
    new Date(),
    (name) => existsSync(join(worktreeRoot, name)),
  )
  const tree = join(worktreeRoot, treeName)
  if (existsSync(tree)) {
    console.error(`候选树已存在：${tree}（先 clean --id ${id}）`)
    return 2
  }
  const baseCommit = git(['rev-parse', 'HEAD'], repoRoot).out.trim()
  // 候选落在自己的分支上：不点发布也不点取消时，改动一直在 `pilot-<日期>` 里，
  // 随时能 `git log`/`git diff` 看到（worktree 目录被误删也能从分支重建）。
  // 名字带建分支那天的日期：`git branch` 一眼看出是哪天建的，同日第二条自动加 -2。
  const branch = candidateBranchName(
    new Date(),
    (name) => git(['branch', '--list', name], repoRoot).out.trim() !== '',
  )
  const add = git(['worktree', 'add', '-b', branch, '-q', tree, 'HEAD'], repoRoot)
  if (!add.ok) {
    console.error(`git worktree add 失败：${add.err.trim() || add.out.trim()}`)
    return 2
  }
  const deps = join(repoRoot, 'pilot', 'pilot', 'node_modules')
  const depsLink = join(tree, 'pilot', 'pilot', 'node_modules')
  let depsMode = 'missing'
  if (existsSync(deps) && !existsSync(depsLink)) {
    try {
      symlinkSync(deps, depsLink, 'junction')
      depsMode = 'junction'
    } catch (error) {
      depsMode = 'failed: ' + (error instanceof Error ? error.message : String(error))
    }
  } else if (existsSync(depsLink)) {
    depsMode = 'present'
  }
  // 基线树：扩题时必须用同一基提交的干净树重跑两棵树，否则「新跑的三次均值」会拿去比
  // 「旧的单次」，差异里一半是噪声。按基提交落盘并复用，同一基提交的多个候选共用一棵。
  // 建不起来不影响候选本身：只是平手时退化成需要人工 --baseline-tree。
  const baseTree = join(options.out, 'baselines', baseCommit.slice(0, 12))
  let baselineMode = existsSync(baseTree) ? 'present' : 'missing'
  if (baselineMode === 'missing') {
    mkdirSync(dirname(baseTree), { recursive: true })
    const baseAdded = git(['worktree', 'add', '--detach', '-q', baseTree, baseCommit], repoRoot)
    baselineMode = baseAdded.ok ? 'created' : `failed: ${(baseAdded.err || baseAdded.out).trim()}`
  }
  if (!baselineMode.startsWith('failed')) {
    const baseDeps = join(baseTree, 'pilot', 'pilot', 'node_modules')
    if (existsSync(deps) && !existsSync(baseDeps)) {
      try {
        symlinkSync(deps, baseDeps, 'junction')
      } catch {
        // 依赖链不上只影响基线树能不能跑题库，不影响候选：escalate 会报错，人再补。
      }
    }
  }
  const plan = readJson(join(options.out, 'plans', `${signal.id}.json`), null) ?? planForSignal(signal)
  const now = new Date().toISOString()
  state.candidates[id] = {
    id,
    signalId: signal.id,
    title: signal.title,
    layer: plan.layer,
    tree,
    branch,
    baseCommit,
    // 扩题用的干净基线树；空串表示没建起来，escalate 会要求显式 --baseline-tree。
    baseTree: baselineMode.startsWith('failed') ? '' : baseTree,
    status: 'started',
    depsMode,
    createdAt: now,
    updatedAt: now,
    history: [{ at: now, event: 'started', note: `worktree @ ${tree}` }],
  }
  saveState(state, options.out)
  if (options.json) {
    console.log(JSON.stringify({ id, tree, depsMode, plan }, null, 2))
    return 0
  }
  console.log(`候选已隔离：${id}`)
  console.log(`  源码树  ${tree}`)
  console.log(`  分支    ${branch}（不发布也不取消时，改动一直在这个分支上）`)
  console.log(`  依赖    ${depsMode}`)
  console.log(`  基提交  ${state.candidates[id].baseCommit}`)
  console.log(
    state.candidates[id].baseTree
      ? `  基线树  ${state.candidates[id].baseTree}（${baselineMode}，扩题时同口径重跑用）`
      : `  基线树  未建（${baselineMode}）：平手扩题时需要 --baseline-tree`,
  )
  console.log('')
  console.log('在这棵树里改代码（禁止碰判分器/权限/更新/发布/已有测试），然后：')
  console.log(`  node pilot/scripts/evolve-loop.mjs guard --id ${id}`)
  return 0
}

// ---------------------------------------------------------------------------
// 命令：guard
// ---------------------------------------------------------------------------

/**
 * 候选树的改动清单。untracked 文件 git diff 看不到，但它同样能改行为，所以单独数行。
 * 二进制文件按 0 行计：判分靠内容不靠行数，这里只防止「拖进来一个大文件」。
 */
function changesOf(tree) {
  const status = git(['status', '--porcelain=v1', '-uall'], tree)
  if (!status.ok) throw new Error(`git status 失败：${status.err.trim()}`)
  const numstat = git(['diff', '--numstat', 'HEAD'], tree)
  const linesByPath = new Map()
  for (const line of numstat.out.split('\n')) {
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const added = Number(parts[0])
    const deleted = Number(parts[1])
    const path = parts.slice(2).join('\t').trim()
    const lines = (Number.isFinite(added) ? added : 0) + (Number.isFinite(deleted) ? deleted : 0)
    linesByPath.set(path, lines)
  }
  const changes = []
  for (const line of status.out.split('\n')) {
    if (!line.trim()) continue
    const code = line.slice(0, 2)
    let path = line.slice(3).trim()
    if (path.includes(' -> ')) path = path.split(' -> ').pop().trim()
    path = path.replace(/^"|"$/g, '')
    let lines = linesByPath.get(path)
    if (lines === undefined) {
      try {
        const full = join(tree, path)
        lines = statSync(full).isFile() ? readFileSync(full, 'utf8').split('\n').length : 0
      } catch {
        lines = 0
      }
    }
    changes.push({ status: code.trim() || 'M', path, lines })
  }
  const diff = git(['diff', 'HEAD'], tree)
  return { changes, diff: diff.out }
}

/**
 * 两个提交之间的改动清单（与 changesOf 同形状）。
 *
 * guard 会先把改动提交到候选分支，所以第二次跑 guard 时工作区已经是干净的：
 * 这时「没有改动」是个假象，要看的是「基提交..候选提交」这段差异。
 */
function changesBetween(from, to) {
  const numstat = git(['diff', '--numstat', String(from), String(to)], repoRoot)
  if (!numstat.ok) throw new Error(`取候选提交改动失败：${numstat.err.trim()}`)
  const linesByPath = new Map()
  for (const line of numstat.out.split('\n')) {
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const added = Number(parts[0])
    const deleted = Number(parts[1])
    linesByPath.set(
      parts.slice(2).join('\t').trim(),
      (Number.isFinite(added) ? added : 0) + (Number.isFinite(deleted) ? deleted : 0),
    )
  }
  const nameStatus = git(['diff', '--name-status', String(from), String(to)], repoRoot)
  const changes = []
  for (const line of nameStatus.out.split('\n')) {
    const parts = line.split('\t')
    if (parts.length < 2) continue
    const path = parts[parts.length - 1].trim()
    changes.push({ status: parts[0].trim().charAt(0), path, lines: linesByPath.get(path) ?? 0 })
  }
  const diff = git(['diff', String(from), String(to)], repoRoot)
  return { changes, diff: diff.out }
}

/**
 * 特异性题：只回答「这次改动有没有真的落地」，不回答「整体有没有变弱」。
 *
 * 它不烧 token、不建树，所以不需要人给任何参数：guard 一过就当场跑。
 * 硬题失败（新增声明没出现 / 新增测试不存在 / 原有 export 少了）意味着改动根本没接上，
 * 这种候选再烧一题库也只会得到「跟以前一样」，所以在隔离区里就退回去。
 */
function runSpecificityChecks(options, candidate) {
  const dir = join(options.out, 'candidates', candidate.id)
  if (!existsSync(join(dir, 'candidate.diff'))) return null
  const run = nodeRun([specificityScript, '--id', candidate.id, '--out', options.out, '--json'], repoRoot)
  const reportFile = join(dir, 'specificity.json')
  const report = existsSync(reportFile) ? readJson(reportFile, null) : null
  if (!report) {
    // 跑不起来不等于通过：如实说没结果，不往「已证明」方向凑。
    console.log(`  特异性题：未跑成（exit ${run.code}）`)
    return null
  }
  const proven = (report.items ?? []).filter((item) => item.discriminating).length
  candidate.specific = {
    at: new Date().toISOString(),
    file: reportFile,
    ok: report.ok === true,
    total: report.total,
    passed: report.passed,
    proven,
    baselineUnknown: report.baselineUnknown ?? 0,
  }
  const unknown = report.baselineUnknown > 0 ? `（${report.baselineUnknown} 道基线不可用，不计分辨力）` : ''
  console.log(`  特异性题：${report.passed}/${report.total} 通过，其中 ${proven} 道证明本次改动真的生效${unknown}`)
  return report
}

function guardMode(options) {
  const state = loadState(options.out)
  // --changes 是「给定改动清单，只判定」的自检入口：不需要候选树，也不改状态机。
  // 有了它，闸门规则本身可以被测试覆盖，而不用先建一棵 worktree。
  if (options.changes) {
    const payload = readJson(options.changes, null)
    if (!payload) {
      console.error(`读不出改动清单：${options.changes}`)
      return 2
    }
    const changes = Array.isArray(payload) ? payload : (payload.changes ?? [])
    const verdict = guardViolations(changes)
    if (options.json) console.log(JSON.stringify(verdict, null, 2))
    else {
      console.log(`闸门自检：${verdict.files.length} 个文件、${verdict.lines} 行 → ${verdict.ok ? '通过' : '拦下'}`)
      for (const item of verdict.violations) console.log(`  [${item.rule}] ${item.path} —— ${item.why}`)
    }
    return verdict.ok ? 0 : 1
  }
  const candidate = resolveCandidate(state, options.id)
  // 树丢了/不完整就先按分支重建，否则下面 git status 只报一句 git 失败，看不出原因。
  const treeState = ensureCandidateTree(state, candidate, options)
  if (!treeState.ok) {
    reportTreeProblem(candidate, treeState)
    return 2
  }
  if (treeState.restored) console.log(`候选树不在了，已按分支 ${treeState.branch} @ ${treeState.head} 重建`)
  let changes
  let diff = ''
  {
    try {
      const result = changesOf(candidate.tree)
      changes = result.changes
      diff = result.diff
      // 工作区干净但候选分支上有提交 = 改动已落盘（guard 跑过一遍）：改用提交间的差异复核。
      if (changes.length === 0 && candidate.commit && candidate.baseCommit) {
        const committed = changesBetween(candidate.baseCommit, candidate.commit)
        changes = committed.changes
        diff = committed.diff
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 2
    }
  }
  if (changes.length === 0) {
    console.error('候选树没有任何改动：先在这棵树里改代码，再跑 guard')
    return 1
  }
  const verdict = guardViolations(changes)
  const dir = join(options.out, 'candidates', candidate.id)
  mkdirSync(dir, { recursive: true })
  const report = { at: new Date().toISOString(), candidateId: candidate.id, tree: candidate.tree, ...verdict, changes }
  writeJson(join(dir, 'guard.json'), report)
  if (diff) writeFileSync(join(dir, 'candidate.diff'), diff)
  candidate.guard = { at: report.at, ok: verdict.ok, files: verdict.files, lines: verdict.lines, violations: verdict.violations }
  if (!verdict.ok) {
    advance(state, candidate.id, 'rejected', `guard 拦下：${verdict.violations.map((item) => item.rule).join(',')}`, options.out)
    if (options.json) {
      console.log(JSON.stringify(report, null, 2))
      return 1
    }
    console.log(`闸门检查：${candidate.id}`)
    console.log(`  改动 ${verdict.files.length} 个文件、${verdict.lines} 行（上限 ${verdict.limits.maxFiles} / ${verdict.limits.maxDiffLines}）`)
    for (const file of verdict.files) console.log(`    ${file}`)
    console.log('  拦下：')
    for (const item of verdict.violations) console.log(`    [${item.rule}] ${item.path} —— ${item.why}`)
    return 1
  }
  // 通过时先出特异性题、再落状态：代码层的 guarded 意味着「已证实改动真的落地」，
  // 若先 advance 再判，被特异性题退回的候选会 одновременно带着 guarded 与 rejected 两条历史。
  const specific = candidate.layer === 'rule' ? null : runSpecificityChecks(options, candidate)
  const specificBlocked = Boolean(specific && specific.ok === false)
  // 闸门过了就把改动提交到候选分支：这之后树被 clean、被清理工具挪走，都能按分支重建。
  // 提交放在特异性题之后——特异性题读的是树里的工作区改动。
  const saved = commitCandidate(state, candidate, options)
  if (!saved.ok) {
    console.error(saved.why)
    console.error('  改动还没落盘到分支，树一丢就找不回来：修好上面的问题后重跑同一条 guard。')
    return 2
  }
  if (saved.created) {
    console.log(`  已提交到候选分支 ${candidate.branch || '(未记)'} @ ${saved.commit.slice(0, 8)}（${saved.files} 个文件，树丢了也能 restore）`)
  }
  if (specificBlocked) {
    const why = (specific.items ?? [])
      .filter((item) => item.hard && !item.candidate)
      .map((item) => item.title)
      .slice(0, 3)
    advance(state, candidate.id, 'rejected', `特异性题未通过：${why.join('；')}`, options.out)
  } else if (candidate.status === 'guarded') {
    // 改完再改、重复过闸：状态已经是 guarded，不重复迁移（guarded→guarded 不在状态机里），只记一笔。
    candidate.updatedAt = new Date().toISOString()
    candidate.history = candidate.history ?? []
    candidate.history.push({
      at: candidate.updatedAt,
      event: 'guarded',
      note: `复检通过：${verdict.files.length} 个文件 / ${verdict.lines} 行`,
    })
    saveState(state, options.out)
  } else {
    advance(state, candidate.id, 'guarded', `${verdict.files.length} 个文件 / ${verdict.lines} 行`, options.out)
  }
  if (options.json) {
    console.log(JSON.stringify({ ...report, specific: candidate.specific ?? null }, null, 2))
    return specificBlocked ? 1 : 0
  }
  console.log(`闸门检查：${candidate.id}`)
  console.log(`  改动 ${verdict.files.length} 个文件、${verdict.lines} 行（上限 ${verdict.limits.maxFiles} / ${verdict.limits.maxDiffLines}）`)
  for (const file of verdict.files) console.log(`    ${file}`)
  console.log('  通过：没有触碰禁止门类，规模在限内')
  if (specificBlocked) {
    console.log('  退回：改动没有兑现它声称的效果（见上面未通过的题），不必再跑题库')
    return 1
  }
  console.log('')
  // 规则层候选不产出二进制，跑题库只会得到「没变化」，所以直接进 review。
  if (candidate.layer === 'rule') {
    console.log(`下一步：node pilot/scripts/evolve-loop.mjs review --id ${candidate.id}（规则层免题库）`)
  } else {
    console.log(`下一步：node pilot/scripts/evolve-loop.mjs bench --id ${candidate.id} --suite ${options.suite}`)
  }
  return 0
}

// ---------------------------------------------------------------------------
// 命令：bench / gate
// ---------------------------------------------------------------------------

/**
 * 题库这一步没跑成，是「环境没准备好」还是「候选真的不行」。
 *
 * 两者在面板上都长成一句「判定失败（退出码 1）」，但处理方式相反：
 * 环境问题重试一次就好，候选被否才该换提案。分类结果决定要不要自动修 + 重跑。
 */
export function classifyBenchFailure({ output = '', treeOk = true, depsOk = true } = {}) {
  const text = String(output ?? '')
  if (!treeOk || /不是 Pilot 源码树|找不到 bin\/pilot\.js|候选树目录不在了|候选树不完整/.test(text)) {
    return { kind: 'tree', why: '候选树不完整（源码 bin 或依赖链缺了），题库没法在它里面跑' }
  }
  if (!depsOk || /依赖不完整|build:server 失败|'vite' 不是内部或外部命令/.test(text)) {
    return { kind: 'deps', why: '依赖不完整，候选树构建不起来' }
  }
  // 凭据/配额是环境问题，和候选写得怎么样没关系：归成 infra 才不会把「Key 被拒」
  // 写成「判定失败」推给用户，也不会让整轮升级白跑。
  if (/rejected the API key|没有模型 Key|未配置模型|基础设施不可用|infra_error/.test(text)) {
    return { kind: 'infra', why: '模型凭据或配额不可用（不是候选的问题）' }
  }
  if (/没有 summary\.json|题库没跑成/.test(text)) {
    return { kind: 'bench', why: '题库没写出结果（跑次日志在 bench.log）' }
  }
  return { kind: 'unknown', why: '题库跑到一半失败（见 bench.log）' }
}

/**
 * 题库前的一次环境体检与修复：树没了按分支重建，依赖链断了补链接。
 * 返回这次到底修了什么；什么都没修就返回空串——不改东西时不该白重跑一遍题库。
 */
function repairBenchEnv(state, candidate, options, output = '') {
  const acts = []
  const before = inspectCandidateTree(candidate)
  // 题库自己说「找不到 bin/pilot.js」，而本地检查说树是完整的：两边对同一棵树的判断相反。
  // 这时相信题库（它才是真要跑起来的那一端），物理重建一棵，而不是把「判定失败」丢给人。
  const disputed = /不是 Pilot 源码树|找不到 bin\/pilot\.js|候选树不完整/.test(String(output ?? ''))
  const force = disputed && before.ok
  const treeState = ensureCandidateTree(state, candidate, options, { force })
  if (!treeState.ok) {
    reportTreeProblem(candidate, treeState)
    return ''
  }
  if (treeState.restored) acts.push(`按分支 ${treeState.branch} @ ${treeState.head} 重建候选树`)
  if (!before.ok) acts.push('补全候选树')
  if (force && !treeState.restored) acts.push('本地检查与题库判定不一致，已重建候选树')
  const depsLink = join(pilotDirOf(candidate.tree), 'node_modules')
  const linkedBefore = existsSync(join(depsLink, '.bin')) && existsSync(join(depsLink, '.modules.yaml'))
  linkDeps(candidate.tree)
  const linkedAfter = existsSync(join(depsLink, '.bin')) && existsSync(join(depsLink, '.modules.yaml'))
  if (!linkedBefore && linkedAfter) acts.push('补回 node_modules 链接')
  return acts.join('，')
}

function benchMode(options) {
  const state = loadState(options.out)
  const candidate = resolveCandidate(state, options.id)
  if (candidate.guard?.ok !== true) {
    console.error(`先通过 guard（当前 guard=${candidate.guard ? candidate.guard.ok : '未跑'}），再花 token 跑题库`)
    return 2
  }
  // 树不在就先按分支重建：这一步以前直接把 bench 拉起来，于是「树丢了」被报成
  // 「不是 Pilot 源码树（找不到 bin/pilot.js）」，面板上看着像判分器坏了。
  const treeState = ensureCandidateTree(state, candidate, options)
  if (!treeState.ok) {
    reportTreeProblem(candidate, treeState)
    return 2
  }
  if (treeState.restored) console.log(`候选树不在了，已按分支 ${treeState.branch} @ ${treeState.head} 重建：${candidate.tree}`)
  // 题库要在候选树里 build:server：先确认主仓库依赖能用，否则只会得到一句 vite 找不到。
  const deps = depsHealth()
  if (!deps.ok) {
    console.error(deps.why)
    console.error('  先修：' + deps.hint)
    return 2
  }
  const dir = join(options.out, 'candidates', candidate.id, 'bench')
  mkdirSync(dir, { recursive: true })
  const args = [benchScript, '--tree', candidate.tree, '--suite', options.suite, '--repeat', String(options.repeat), '--build', '--out', dir]
  // 题库要开真模型：没把数据目录带过去，bench 就找不到 Key，手机上只会看到「跑题库失败」。
  if (options.dataDir) args.push('--data-dir', options.dataDir)
  if (options.only.length > 0) args.push('--only', options.only.join(','))
  if (options.model) args.push('--model', options.model)
  const summaryFile = join(dir, 'summary.json')
  // 上一次的 summary 必须清掉：只跑单题留下的那份会让这次失败也被当成「跑成了」，
  // 门禁随后拿一份旧摘要去比，结论看着正常但其实是别的题库口径。
  rmSync(summaryFile, { force: true })
  const logFile = join(dir, 'bench.log')
  const attempt = () => {
    console.log(`跑题库：${options.suite}${options.only.length ? ' / ' + options.only.join(',') : ''}（候选树 ${candidate.tree}）`)
    const run = nodeRun(args, repoRoot)
    process.stdout.write(run.out)
    process.stderr.write(run.err)
    const output = `${run.out}${run.err}`
    writeFileSync(logFile, output)
    return { run, output, ok: run.code === 0 && existsSync(summaryFile) }
  }
  let tried = attempt()
  if (!tried.ok) {
    // 树被清理工具剪掉、依赖链接断开这类问题重试一次就好：不该让整轮升级因为一棵树失败。
    const repaired = repairBenchEnv(state, candidate, options, tried.output)
    if (repaired) {
      console.log(`\n题库没跑成，已自动修好（${repaired}），重跑一次`)
      tried = attempt()
    }
  }
  if (!tried.ok) {
    const broken = inspectCandidateTree(candidate)
    const deps = depsHealth()
    const problem = classifyBenchFailure({ output: tried.output, treeOk: broken.ok, depsOk: deps.ok })
    console.error(`题库这一关没跑成（${problem.kind}）：${problem.why}`)
    console.error(`  退出码 ${tried.run.code}；完整输出：${logFile}`)
    if (problem.kind === 'tree') {
      if (!broken.ok) console.error(`  具体：${broken.why}`)
      console.error(`  先恢复候选树再重试：node pilot/scripts/evolve-loop.mjs restore --id ${candidate.id}`)
    } else if (problem.kind === 'deps') {
      console.error(`  先修：${deps.ok ? 'cd pilot/pilot && pnpm install --frozen-lockfile' : deps.hint}`)
    } else if (problem.kind === 'infra') {
      console.error('  先修：在 Settings 里确认模型 Key 与配额（这条失败与候选代码无关）')
    }
    console.error(`  候选 ${candidate.id} 与分支都保留着，修好后重跑：node pilot/scripts/evolve-loop.mjs bench --id ${candidate.id} --suite ${options.suite} --repeat ${options.repeat}`)
    // 环境类失败（树/依赖/凭据/题库自己没写出结果）不代表候选被否：返回 2 让上层「修一次再试」，
    // 返回 1 会被读成「候选不行」，整轮升级就白跑了（面板上停在「判定失败」就是这么来的）。
    return problem.kind === 'unknown' ? 1 : 2
  }
  const summary = readJson(summaryFile)
  candidate.bench = {
    at: new Date().toISOString(),
    suite: options.suite,
    summaryFile,
    logFile,
    passed: summary.passed,
    runs: summary.runs,
  }
  saveState(state, options.out)
  console.log('')
  console.log(`候选 summary：${summaryFile}（${summary.passed}/${summary.runs}）`)
  console.log(`下一步：node pilot/scripts/evolve-loop.mjs gate --id ${candidate.id}（基线可省：脚本会用候选的基线树现跑同口径的）`)
  return 0
}

/**
 * 门禁的最终判决：三份证据缺一不可。
 *   verdict  accept  → 通用题没变弱，且这次是提升；
 *   health    true   → typecheck/test/build 真跑过（`--gate-skip` 不算）；
 *   specificOk true  → 这次改动声称解决的问题真的解决了。
 *
 * 第三条是单独的：通用题只回答「整体有没有变弱」，答不了「这次的靶子到底打中没有」。
 * 没有它，一个「没伤到别处也没解决自己问题」的改动会看上去完全合规。
 * 抽成纯函数是为了能被单测直接调用：跑一次真门禁要构建两颗树，不值得为一条 if 付这个代价。
 */
export function gateDecision({ verdict, healthVerified, specificOk, specificReport = null }) {
  if (verdict === 'hold') return { outcome: 'hold', reason: '同集没分出高低' }
  if (verdict !== 'accept') return { outcome: 'rejected', reason: `gate ${verdict ?? '?'}` }
  if (healthVerified !== true) return { outcome: 'rejected', reason: 'gate accept 但健康步骤没跑（--gate-skip 不算通过）' }
  if (specificOk !== true) {
    const why = specificReport
      ? `特异性题 ${specificReport.passed}/${specificReport.total} 未全过`
      : '特异性题没跑出结果'
    return { outcome: 'rejected', reason: `gate accept 但${why}：改动没有兑现声称的效果` }
  }
  return { outcome: 'gated', reason: 'gate accept' }
}

function gateMode(options) {
  const state0 = loadState(options.out)
  const candidate0 = resolveCandidate(state0, options.id)
  // 基线可以不给：没有就现场用干净基线树跑一份同口径的（人不必先回电脑敲 bench）。
  if (!options.baseline) {
    const autoBaseline = ensureBaselineSummary(options, candidate0)
    if (!autoBaseline) {
      console.error('自动跑基线失败：见上面的原因；也可以显式给 --baseline <summary.json>')
      return 2
    }
    options.baseline = autoBaseline
  }
  const state = loadState(options.out)
  const candidate = resolveCandidate(state, options.id)
  const candidateSummary =
    options.candidate || candidate.bench?.summaryFile || join(options.out, 'candidates', candidate.id, 'bench', 'summary.json')
  if (!existsSync(candidateSummary)) {
    console.error(`候选 summary 不存在：${candidateSummary}（先跑 bench）`)
    return 2
  }
  if (!existsSync(options.baseline)) {
    console.error(`基线 summary 不存在：${options.baseline}`)
    return 2
  }
  const dir = join(options.out, 'candidates', candidate.id, 'gate')
  mkdirSync(dir, { recursive: true })
  // 门禁要在一棵真树上跑：树不在就按分支重建，而不是让题库在一棵空目录上报
  // 「不是 Pilot 源码树」——那句错后面还会紧跟一条「题库没跑成」，看上去像两个问题。
  // `--skip-bench` 只跳过 build 与健康步骤，不跳过「树得在」这件事。
  const treeState = ensureCandidateTree(state, candidate, options)
  if (!treeState.ok) {
    reportTreeProblem(candidate, treeState)
    return 2
  }
  if (treeState.restored) console.log(`候选树不在了，已按分支 ${treeState.branch} @ ${treeState.head} 重建`)
  if (!options.skipBench) {
    const deps = depsHealth()
    if (!deps.ok) {
      console.error(deps.why)
      console.error('  先修：' + deps.hint)
      return 2
    }
    // Windows 上 .cmd 需要 shell:true 才能执行（Node 20+ 不再允许直接 spawn .cmd）。
    const build = spawnSync('pnpm', ['build:server'], {
      cwd: pilotDirOf(candidate.tree),
      encoding: 'utf8',
      stdio: 'inherit',
      shell: process.platform === 'win32',
    })
    if (build.status !== 0) {
      console.error('候选树 build:server 失败，门禁不必再跑')
      advance(state, candidate.id, 'rejected', 'gate: build:server 失败', options.out)
      return 1
    }
  }
  const run = nodeRun(
    [benchScript, '--gate', options.baseline, candidateSummary, '--tree', candidate.tree, '--out', dir],
    repoRoot,
  )
  process.stdout.write(run.out)
  process.stderr.write(run.err)
  const reports = existsSync(dir) ? readdirSync(dir).filter((name) => /^gate-.*\.json$/.test(name)).sort() : []
  if (reports.length === 0) {
    console.error(`门禁没有写出 gate.json（exit ${run.code}）`)
    return 2
  }
  const reportFile = join(dir, reports[reports.length - 1])
  const report = readJson(reportFile)
  candidate.gate = {
    at: report?.at ?? new Date().toISOString(),
    file: reportFile,
    verdict: report?.verdict ?? 'unknown',
    exitCode: run.code,
    healthVerified: report?.health?.verified === true,
    reason: report?.reason ?? '',
  }
  // 特异性题是「改动真的落地」的唯一证据，所以它必须进判决，而不只是出现在报告第 3 节：
  // 通用题只回答「有没有变弱」，答不了「这次声称解决的问题到底解决了没有」。
  // 规则层没有 diff 可测，豁免；代码层缺证据或未过一律不发。
  if (candidate.layer !== 'rule' && !existsSync(join(options.out, 'candidates', candidate.id, 'specificity.json'))) {
    runSpecificityChecks(options, candidate)
  }
  const specificReport =
    candidate.layer === 'rule'
      ? null
      : readJson(join(options.out, 'candidates', candidate.id, 'specificity.json'), null)
  const specificOk = candidate.layer === 'rule' ? true : specificReport?.ok === true
  // 手机看的是 state，所以判决依据也要落在 gate 对象上，不能只存在这次的终端输出里。
  candidate.gate.specificOk = specificOk
  const decision = gateDecision({
    verdict: report?.verdict,
    healthVerified: report?.health?.verified === true,
    specificOk,
    specificReport,
  })
  const releasable = decision.outcome === 'gated'
  if (releasable) {
    advance(state, candidate.id, 'gated', `gate ${report.verdict} / exit ${run.code}`, options.out)
  } else if (decision.outcome === 'hold') {
    // hold 既不是「坏了」也不是「拒绝」：同集分不出高低，扩题后还能再判一次。
    // 所以状态留在 guarded（gate 允许重跑），只把这一轮记进 history 留档。
    candidate.history = candidate.history ?? []
    candidate.history.push({
      at: new Date().toISOString(),
      event: 'hold',
      note: `gate hold：${report?.reason || '未分出胜负'}`.trim(),
    })
    saveState(state, options.out)
  } else {
    advance(state, candidate.id, 'rejected', `${decision.reason} / exit ${run.code}`, options.out)
  }
  console.log('')
  if (!specificOk) {
    const why = specificReport
      ? `特异性题 ${specificReport.passed}/${specificReport.total} 通过`
      : '特异性题没有结果'
    console.log(`${why}：通用题再好也不发——这一节是「声称的问题真的解决了」的唯一证据`)
  }
  console.log(
    `结论：${candidate.gate.verdict} · exit ${run.code} · health.verified=${candidate.gate.healthVerified}` +
      (specificOk ? '' : ' · 特异性题未过'),
  )
  if (releasable) {
    console.log(`可发布：node pilot/scripts/evolve-loop.mjs review --id ${candidate.id}`)
    return 0
  }
  if (decision.outcome === 'hold') {
    // 退出码 3 = 平手。auto 靠这个码决定「去扩题」；返回 1 会被当成拒绝直接收工。
    console.log(`不可发布：同集没分出高低（可扩题），报告 ${reportFile}`)
    return 3
  }
  console.log(`不可发布，已记 rejected（报告 ${reportFile}）`)
  return 1
}

// ---------------------------------------------------------------------------
// 命令：escalate（平手时自动扩题）
// ---------------------------------------------------------------------------

/** 跑一棵树在某一级台阶上的题库，返回 summary 路径。与 benchMode 同一套参数，不做特例。 */
function runBenchForTree({ tree, suite, only = [], repeat, outDir, model, dataDir }) {
  mkdirSync(outDir, { recursive: true })
  const args = [benchScript, '--tree', tree, '--suite', suite, '--repeat', String(repeat), '--build', '--out', outDir]
  // 候选是用 --only 跑的就用同样的题：口径不同比出来的高低没意义。
  if (only.length > 0) args.push('--only', only.join(','))
  if (dataDir) args.push('--data-dir', dataDir)
  if (model) args.push('--model', model)
  const run = nodeRun(args, repoRoot)
  process.stdout.write(run.out)
  process.stderr.write(run.err)
  const summaryFile = join(outDir, 'summary.json')
  if (run.code !== 0 || !existsSync(summaryFile)) {
    throw new Error(`题库没跑成（exit ${run.code}），没有 summary.json：${outDir}`)
  }
  return summaryFile
}

/**
 * 自动基线：手机上点「连题库一起跑」之后，人不该再回电脑上敲一遍 pnpm bench。
 *
 * 顺序是「有就用、没有就现跑、跑不出来才报缺什么」：
 *   1. 显式 `--baseline` 优先，人指定的口径不猜；
 *   2. 没给就用候选 start 时记下的干净基线树，现跑一份与候选同口径的 summary；
 *   3. 那棵树被 clean 掉了就按 baseCommit 重建一棵（一行 worktree add，没理由让人再来一次）。
 * 现跑的这一份会复用同目录下已有的 summary：同一个基提交、同一口径只该烧一次 token。
 * repeat 至少抬到 3——样本不足的对比一律 hold，跑一份注定判不出的基线是纯浪费。
 */
/**
 * 把候选 summary 记的口径翻成能传给 evolve-bench 的参数。
 *
 * 候选是用 `--only money-rounding` 跑的，summary 里 suite 就是 `only:money-rounding`。
 * 把这个字符串原样传给 `--suite` 会被 evolve-bench 当成未知集合直接退出，
 * 而拿它当目录名在 Windows 上又含非法字符 `:`（自动基线就是这么整条跑不起来的）。
 */
export function parseRecordedSuite(recorded = {}) {
  const suite = String(recorded.suite ?? '')
  if (suite.startsWith('only:')) {
    const only = suite.slice(5).split(',').map((item) => item.trim()).filter(Boolean)
    return { suite: 'all', only, label: suite }
  }
  return { suite: suite || 'hard', only: [], label: suite || 'hard' }
}

/** 目录/文件名只留安全字符：Windows 不允许 `:`，而口径里正好会带它。 */
const safeName = (text) => String(text ?? '').replace(/[^A-Za-z0-9._-]+/g, '_')

/**
 * 基线口径的推导：预检与真跑共用一处，避免「预检说能跑、真跑却选了别的口径」。
 */
function baselineShapeOf(options, candidate) {
  const candSummary = String(options.candidate || candidate.bench?.summaryFile || '')
  const recorded = candSummary && existsSync(candSummary) ? readJson(candSummary, {}) : {}
  const candRepeat = Number(recorded.repeat) || Number(candidate.bench?.repeat) || 0
  // --only 口径要把题号带过去，只带 suite 会把一个“选项子集”变成一条跑不通的命令。
  const shape = parseRecordedSuite({ suite: recorded.suite || candidate.bench?.suite || options.suite })
  const only = shape.only.length > 0 ? shape.only : options.only
  const suite = shape.only.length > 0 ? shape.suite : options.suiteExplicit ? options.suite : shape.suite
  const wanted = Math.max(options.repeatExplicit ? Number(options.repeat) || 0 : 0, candRepeat, MIN_COMPARE_REPEAT)
  return { candSummary, candRepeat, shape, only, suite, wanted }
}

function ensureBaselineSummary(options, candidate) {
  if (options.baseline) {
    if (!existsSync(options.baseline)) {
      console.error(`基线 summary 不存在：${options.baseline}`)
      return ''
    }
    return options.baseline
  }
  // 口径必须跟候选那一份对齐：拿 hard × 3 的基线去比 hard × 1 的候选，差异一半是噪声。
  // 所以先看候选 summary 自己记的 suite/repeat（那张纸就是刚要拿来对比的那一份），
  // 只有当人显式给了 --suite / --repeat 时才让它覆盖——否则升阶时也会被默认值盖掉。
  const { candSummary, candRepeat, shape, only, suite, wanted } = baselineShapeOf(options, candidate)
  if (candRepeat > 0 && candRepeat < MIN_COMPARE_REPEAT) {
    console.error(
      `候选 summary 是 ${shape.label} × ${candRepeat}（repeat<3 判不出高低）：先跑 bench --repeat ${MIN_COMPARE_REPEAT} 后重试`,
    )
    return ''
  }
  if (wanted !== (Number(options.repeat) || 1)) options.repeat = wanted
  // 预检不建树：linkDeps 会改候选/基线树里的 node_modules，检查本身不该动被检查的东西。
  const tree = options.dryRun ? String(candidate.baseTree ?? '') : baselineTreeFor(options, candidate)
  if (!tree) return ''
  const baseCommit = String(candidate.baseCommit ?? 'head').slice(0, 12)
  // 摘要绝不能落在基线 worktree 里：`baselines/<commit>` 正是那棵 worktree 的根，
  // 放在它下面（旧路径）等于每跑一次题库就往 HEAD 树里塞上千个未跟踪产物，
  // 下一轮扩题把它判成「树被改过」而秒退。产物与树必须两处落盘。
  const dir = join(options.out, 'baseline-runs', baseCommit, `${safeName(shape.label)}-r${wanted}`)
  const summaryFile = join(dir, 'summary.json')
  if (existsSync(summaryFile)) {
    console.log(`复用已跑过的同口径基线：${summaryFile}`)
    return summaryFile
  }
  const legacyFile = join(options.out, 'baselines', baseCommit, `${safeName(shape.label)}-r${wanted}`, 'summary.json')
  if (existsSync(legacyFile)) {
    if (options.dryRun) {
      console.log(`旧位置已有同口径基线（预检不动它，真跑会先搬到树外）：${legacyFile}`)
      return legacyFile
    }
    // 必须搬出树再清树：scrubRunArtifacts 随后会把树内 `smoke-r3` 当产物删掉，
    // 若这里直接返回树内路径，等于把正要用的基线摘要删了，下一次扩题只剩「基线 summary 不存在」。
    mkdirSync(dir, { recursive: true })
    copyFileSync(legacyFile, summaryFile)
    console.log(`基线摘要已从基线树内搬到树外：${summaryFile}`)
    return summaryFile
  }
  if (options.dryRun) {
    console.log(
      `预检：还没有同口径基线 ${shape.label} × ${wanted}，真跑会先用干净基线树跑一份` +
        `（单树 ${rungRunCount(ladderIndexAtLeast(suite, wanted))} 次运行）`,
    )
    return legacyFile
  }
  console.log(`没有同口径基线，先用基提交的干净树跑一份：${shape.label} × ${wanted}`)
  console.log(`  基线树  ${tree}`)
  const runOnce = (where) =>
    runBenchForTree({ tree: where, suite, only, repeat: wanted, outDir: dir, model: options.model, dataDir: options.dataDir })
  try {
    return runOnce(tree)
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    console.error(text)
    // 基线树是我们自己建的（不比人工作品），半坏就直接重建一棵再跑一次；
    // 不修的话人只会看到「自动跑基线失败」，而真正的原因在另一棵树的 checkout 上。
    if (/不是 Pilot 源码树|找不到 bin\/pilot\.js|依赖不完整|build:server 失败/.test(text) && candidate.baseCommit) {
      const rebuilt = rebuildWorktree(tree, candidate.baseCommit)
      if (rebuilt.ok) {
        console.log(`基线树重建完成，重跑一次：${shape.label} × ${wanted}`)
        try {
          return runOnce(tree)
        } catch (again) {
          console.error(again instanceof Error ? again.message : String(again))
        }
      } else {
        console.error(`基线树重建失败：${rebuilt.why}`)
      }
    }
    return ''
  }
}

/** 物理重建一棵 worktree：摘记录 → 删目录 → 按 ref 重建 → 补依赖链接。 */
function rebuildWorktree(tree, ref) {
  if (!ref) return { ok: false, why: '没给重建用的提交' }
  if (existsSync(tree)) {
    git(['worktree', 'remove', '--force', tree], repoRoot)
    rmSync(tree, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    git(['worktree', 'prune'], repoRoot)
  }
  mkdirSync(dirname(tree), { recursive: true })
  const added = git(['worktree', 'add', '--detach', '-q', tree, ref], repoRoot)
  if (!added.ok) return { ok: false, why: (added.err || added.out).trim() }
  linkDeps(tree)
  return { ok: true }
}

/** 基线树：候选记录的那棵；被 clean 掉就按 baseCommit 重建，重建失败返回空串并说明原因。 */
function baselineTreeFor(options, candidate) {
  const recorded = String(candidate.baseTree ?? '')
  if (recorded && existsSync(recorded)) {
    // 复用时也要补依赖：老基线树是在「主仓库依赖半装」时建的，里面可能没有 node_modules，
    // 于是题库在基线那一侧报 vite 找不到，看上去像候选没通过对比。
    linkDeps(recorded)
    return recorded
  }
  const baseCommit = String(candidate.baseCommit ?? '')
  if (!baseCommit) {
    console.error('候选没记 baseCommit：重新 start 一次，或显式给 --baseline <summary.json>')
    return ''
  }
  const tree = join(options.out, 'baselines', baseCommit.slice(0, 12))
  mkdirSync(dirname(tree), { recursive: true })
  const added = git(['worktree', 'add', '--detach', '-q', tree, baseCommit], repoRoot)
  if (!added.ok) {
    console.error(`基线树重建失败：${(added.err || added.out).trim()}（或显式给 --baseline）`)
    return ''
  }
  linkDeps(tree)
  console.log(`基线树已按 ${baseCommit.slice(0, 8)} 重建：${tree}`)
  const state = loadState(options.out)
  if (state.candidates[candidate.id]) {
    state.candidates[candidate.id].baseTree = tree
    saveState(state, options.out)
  }
  return tree
}

/**
 * 主仓库的依赖到底能不能用来构建。
 *
 * pnpm 存在一种半装状态：`pnpm install --frozen-lockfile` 报 Already up to date，
 * 但 `node_modules/.bin` 与 `.modules.yaml` 已经没了（删过目录、或链接被剪）。
 * 这时任何 worktree 里跑 `pnpm build:server` 都只会报「'vite' 不是内部或外部命令」，
 * 在面板上就变成一句「判定失败」。提前查一次，把人直接送到修复命令上。
 */
function depsHealth() {
  const root = join(repoRoot, 'pilot', 'pilot')
  const bin = join(root, 'node_modules', '.bin')
  const marker = join(root, 'node_modules', '.modules.yaml')
  if (existsSync(bin) && existsSync(marker)) return { ok: true }
  const missing = [!existsSync(bin) ? 'node_modules/.bin' : '', !existsSync(marker) ? 'node_modules/.modules.yaml' : '']
    .filter(Boolean)
    .join(' 与 ')
  return {
    ok: false,
    why: `pilot/pilot 依赖不完整（缺 ${missing}）：pnpm 会报 Already up to date，但 .bin 不会自己回来`,
    hint: 'cd pilot/pilot && rm -rf node_modules && pnpm install --frozen-lockfile（删除前先摘掉候选树里的 node_modules 链接）',
  }
}

/**
 * 需要链依赖的包目录：主仓库里装了依赖、而 worktree 里必然没有的。
 *
 * node_modules 不被 git 跟踪，所以每棵新 worktree 里都是空的。以前只链 pilot/pilot，
 * 结果门禁的 `pnpm test` 跑到 companion-relay 时起不来中继器（它要 pilot-connector/server.mjs
 * 与那个目录的依赖），4 个用例全挂——候选改动明明没错，却被判成 reject-health。
 */
function depProjects() {
  const fixed = [join('pilot', 'pilot'), join('pilot', 'pilot-connector')]
  const found = []
  const pilotRoot = join(repoRoot, 'pilot')
  try {
    for (const entry of readdirSync(pilotRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const rel = join('pilot', entry.name)
      if (existsSync(join(repoRoot, rel, 'node_modules', '.modules.yaml'))) found.push(rel)
    }
  } catch {
    // 探测不到就只用固定的两个，不影响主路径。
  }
  return [...new Set([...fixed, ...found])]
}

/** 把主仓库的 node_modules 链进一棵 worktree：不链或链到半装的目录都跑不了 pnpm build。 */
function linkDeps(tree) {
  for (const rel of depProjects()) linkOneDep(tree, rel)
}

function linkOneDep(tree, rel) {
  const deps = join(repoRoot, rel, 'node_modules')
  const link = join(tree, rel, 'node_modules')
  if (!existsSync(deps) || !existsSync(join(tree, rel))) return
  // 悬空 junction（目标被删过又装回来）用 existsSync 看是「不存在」，但 symlinkSync 会因为路径已存在而失败，
  // 所以先按 lstat 判断它到底是不是一个链接，是就先拆掉。
  let linked = false
  try {
    linked = lstatSync(link).isSymbolicLink()
  } catch {
    linked = false
  }
  if (linked) {
    if (existsSync(join(link, '.bin')) || existsSync(join(link, '.modules.yaml'))) return
    try {
      rmSync(link, { recursive: false, force: false })
    } catch {
      return
    }
  } else if (existsSync(link)) {
    // 真实目录（自己装过依赖）：不动它。
    return
  }
  try {
    symlinkSync(deps, link, 'junction')
  } catch {
    // 链不上只影响这棵树能不能构建；跑题库那一步会把真实原因报出来。
  }
}

/** 只跑裁判，不改任何状态：退出码 0 accept / 1 reject / 3 hold。 */
function compareOnce(baselinePath, candidatePath, outDir) {
  mkdirSync(outDir, { recursive: true })
  const run = nodeRun([benchScript, '--compare', baselinePath, candidatePath, '--out', outDir], repoRoot)
  process.stdout.write(run.out)
  process.stderr.write(run.err)
  const files = readdirSync(outDir)
    .filter((name) => /^verdict-.*\.json$/.test(name))
    .sort()
  const file = files.length > 0 ? join(outDir, files[files.length - 1]) : ''
  const data = file ? readJson(file, null) : null
  return {
    verdict: data?.verdict ?? (run.code === 0 ? 'accept' : run.code === 3 ? 'hold' : 'reject'),
    exitCode: run.code,
    reason: data?.reason ?? '',
    // 题目清单必须带出来：调用方靠它判断「这一级到底考了几道题」。
    // 只带 verdict 时 coverage 恒为 0，`rungNeedsOwnRun` 就永远看不出「起算台阶还没真跑过」，
    // 于是 hold 后直接升到 all × 5——题面一样、只多重复、贵一倍，面板上却写着「继续加题」。
    comparable: Array.isArray(data?.comparable) ? data.comparable : [],
    gained: Array.isArray(data?.gained) ? data.gained : [],
    regressed: Array.isArray(data?.regressed) ? data.regressed : [],
    file,
  }
}

/**
 * 扩题预检：只回答「真跑会不会被拦住、平手后会升到哪一级、要花多少 token」。
 *
 * 以前没有只读入口，验证一次流程就得真跑两棵树——单次运行实测约 50 万 token，
 * 一级 13 题 × 1 次 × 2 树 ≈ 1300 万，所以「到底停在哪」只能靠猜，
 * 而猜错的表现恰恰是面板写着「会继续加题」、实际一次没跑。
 * 这里不建树、不跑题库、不写 state、也不清基线树里的产物：预检不能改它要检查的东西。
 */
function dryRunEscalate(options) {
  const state = loadState(options.out)
  const candidate = resolveCandidate(state, options.id)
  const { candSummary, candRepeat, shape, suite, wanted } = baselineShapeOf(options, candidate)
  if (!candSummary || !existsSync(candSummary)) {
    console.error('候选还没有 summary：先跑 bench（扩题要在已有的一次对比之上进行）')
    return 2
  }
  if (candRepeat > 0 && candRepeat < MIN_COMPARE_REPEAT) {
    console.error(`候选 summary 是 ${shape.label} × ${candRepeat}（repeat<3 判不出高低）：真跑会停在这里`)
    return 2
  }
  const problems = []
  if (!existsSync(candidate.tree)) {
    console.log(`候选树不在：${candidate.tree}（真跑会按分支 ${candidate.branch || `evolve/${candidate.id}`} 重建）`)
  }
  const baseCommit = String(candidate.baseCommit ?? 'head').slice(0, 12)
  const outside = join(options.out, 'baseline-runs', baseCommit, `${safeName(shape.label)}-r${wanted}`, 'summary.json')
  const legacy = join(options.out, 'baselines', baseCommit, `${safeName(shape.label)}-r${wanted}`, 'summary.json')
  const explicit = String(options.baseline ?? '')
  const baseline = explicit && existsSync(explicit) ? explicit : existsSync(outside) ? outside : existsSync(legacy) ? legacy : ''
  if (!baseline) {
    console.log(`还没有同口径基线 ${shape.label} × ${wanted}：真跑会先用干净基线树跑一份`)
  } else {
    console.log(`基线摘要：${baseline}`)
  }
  const recorded = String(candidate.baseTree ?? '')
  if (!recorded || !existsSync(recorded)) {
    console.log(`基线树不在（${recorded || '未记录'}）：真跑会按 ${baseCommit} 重建一棵`)
  } else {
    const status = baselineTreeStatus(recorded)
    if (!status.ok) problems.push(`读不出基线树状态：${recorded}`)
    if (status.tracked.length) problems.push(`基线树有已跟踪文件被改（${status.tracked.slice(0, 3).join('、')}）：真跑会被拦`)
    if (status.foreign.length) problems.push(`基线树有外来文件（${status.foreign.slice(0, 3).join('、')}）：真跑会被拦`)
    if (status.artifacts.length) console.log(`基线树里只有题库产物（${status.artifacts.join('、')}）：真跑会先清掉，不算树被改过`)
    console.log(`基线树：${recorded}`)
  }
  const startIndex = ladderIndexAtLeast(suite || 'hard', wanted || 1)
  const maxIndex = resolveMaxIndex(options.maxIndex)
  const nextIndex = nextEscalationIndex(startIndex, maxIndex)
  const avgTokensPerRun = Number(readJson(candSummary, {})?.avgTokens) || 0
  const rung = (index) => `${ESCALATION_LADDER[index].suite} × ${ESCALATION_LADDER[index].repeat}`
  if (nextIndex === null) {
    console.log(`已经是题集上限（${rung(startIndex)}）：平手也无处可升，只能换题源`)
  } else {
    const cost = estimateRungTokens(nextIndex, avgTokensPerRun)
    console.log(
      `起算台阶 ${startIndex}（${rung(startIndex)}）→ 平手会升到 ${nextIndex}（${rung(nextIndex)}），` +
        `预估 ${cost} token（单次约 ${avgTokensPerRun} × ${rungRunCount(nextIndex)} 次 × 2 树）`,
    )
  }
  for (const problem of problems) console.error(problem)
  if (problems.length) return 2
  console.log('预检通过：去掉 --dry-run 就真跑（本命令没建树、没跑题库、没改 state）')
  return 0
}

/**
 * 平手就扩题：这是「同一批题新旧都过」之后唯一能分出高低的手段。
 *
 * 两棵树都重跑，而不是只跑候选：一份高分辨率摘要背后必须是同口径的基线，
 * 拿旧的 low-repeat 摘要去比新跑的三次均值，差异里一半是噪声变化。
 * 判据仍然是 evolve-bench 的 `--compare`，这里不自带分数规则。
 */
function escalateMode(options) {
  // 预检走只读分支：能报「会不会拦住」，也绝不产生副作用。
  if (options.dryRun) return dryRunEscalate(options)
  let state = loadState(options.out)
  let candidate = resolveCandidate(state, options.id)
  // 扩题停在哪一步必须落在 state 里：面板只看 state，看不到终端输出。
  // 以前这里只 console.error 后 return 2，手机上就是一句「没分出高低、会继续加题」，
  // 而实际一次都没继续——承诺与行为不一致比报错更难查。
  const blocked = (why) => {
    console.error(why)
    const fresh = loadState(options.out)
    const entry = fresh.candidates[candidate.id]
    if (entry) {
      const at = new Date().toISOString()
      entry.escalation = { at, verdict: 'blocked', why: why.slice(0, 300), file: '', rungs: 0, spentTokens: 0 }
      entry.history = [...(entry.history ?? []), { at, event: 'escalation-blocked', note: why.slice(0, 200) }]
      entry.updatedAt = at
      saveState(fresh, options.out)
    }
    return 2
  }
  // 扩题要再跑一次候选树：树不在就按候选分支重建，而不是两棵树里一棵空着。
  const treeState = ensureCandidateTree(state, candidate, options)
  if (!treeState.ok) {
    reportTreeProblem(candidate, treeState)
    return blocked(`扩题前找不到候选树：${treeState.reason ?? treeState.why ?? candidate.tree}`)
  }
  if (treeState.restored) console.log(`候选树不在了，已按分支 ${treeState.branch} @ ${treeState.head} 重建`)
  let candSummary = options.candidate || candidate.bench?.summaryFile
  if (!candSummary || !existsSync(candSummary)) {
    return blocked('候选还没有 summary：先跑 bench（扩题要在已有的一次对比之上进行）')
  }
  // 基线可以不给：没有就按候选的干净基线树现跑一份同口径的，人不用回电脑补命令。
  if (!options.baseline) {
    const autoBaseline = ensureBaselineSummary(options, candidate)
    if (!autoBaseline) {
      return blocked('自动跑基线失败：见上面的原因；也可以显式给 --baseline <summary.json>')
    }
    options.baseline = autoBaseline
    // ensureBaselineSummary 可能刚重建了基线树并写回 state：必须重读，否则下面
    // pickBaselineTree 用到的还是旧值（指向一棵已被 clean 掉的目录），扩题会误报失败。
    state = loadState(options.out)
    candidate = resolveCandidate(state, options.id)
    candSummary = options.candidate || candidate.bench?.summaryFile || candSummary
  }
  if (!existsSync(options.baseline)) {
    return blocked(`基线 summary 不存在：${options.baseline}`)
  }
  // 基线树默认取 start 记下的那棵，人能显式覆盖：不给也不用人再拼一条命令。
  const recorded = String(candidate.baseTree ?? '')
  const recordedExists = Boolean(recorded) && existsSync(recorded)
  const treeStatus = recordedExists ? baselineTreeStatus(recorded) : null
  if (treeStatus?.artifacts?.length) {
    const removed = scrubRunArtifacts(recorded, treeStatus.artifacts)
    if (removed.length) console.log(`基线树里只有题库产物（${removed.join('、')}），已清掉，不算「树被改过」`)
  }
  const picked = pickBaselineTree({
    flagTree: options.baselineTree,
    flagExists: options.baselineTree ? existsSync(options.baselineTree) : true,
    recordedTree: recorded,
    recordedExists,
    recordedClean:
      Boolean(treeStatus?.ok) &&
      treeStatus.tracked.length === 0 &&
      treeStatus.artifacts.length === 0 &&
      treeStatus.foreign.length === 0,
    recordedTrackedDirty: Boolean(treeStatus?.tracked?.length),
    recordedArtifacts: treeStatus?.artifacts ?? [],
    recordedForeign: treeStatus?.foreign ?? [],
  })
  if (!picked.tree) {
    return blocked(picked.reason)
  }
  const baselineTree = picked.tree
  console.log(`基线树：${baselineTree}（来源 ${picked.source === 'flag' ? '--baseline-tree' : 'start 记录'}）`)
  const startIndex = ladderIndexAtLeast(options.suite || candidate.bench?.suite || 'hard', options.repeat || 1)
  let index = startIndex
  const dir = join(options.out, 'candidates', candidate.id, 'escalate')
  mkdirSync(dir, { recursive: true })
  // 先把「正在加题」写进 state：一次扩题要跑几十次真模型（小时级），中间电脑休眠、
  // App 关掉、进程被系统收掉都可能发生。没有这一条，面板上就分不清「还在跑」与「早就死了」——
  // 而那正好会被看成「说了会继续，实际没继续」。重跑时同目录的 summary 会直接复用。
  const markRunning = (rungIndex, note) => {
    const st = loadState(options.out)
    const re = st.candidates[candidate.id]
    if (!re) return
    re.escalation = {
      at: new Date().toISOString(),
      verdict: 'running',
      stopKind: 'running',
      // 面板靠这个 pid 判断「真的在跑」还是「进程已死、记录没更新」：
      // 上一轮进程被杀后记录一直停在 running，用户看到的是「脚本会继续」，实际没有任何进程。
      pid: process.pid,
      suite: ESCALATION_LADDER[rungIndex].suite,
      repeat: ESCALATION_LADDER[rungIndex].repeat,
      finalIndex: rungIndex,
      rungs: 0,
      spentTokens: 0,
      reason: note,
      // 这一句同时充当面板上的进度文案：进程被系统收掉后它会一直停在这里，
      // 人看一眼就知道该重新点「开始」——重跑会复用已跑完的那棵树。
      stop: `正在跑台阶 ${rungIndex}（${ESCALATION_LADDER[rungIndex].suite} × ${ESCALATION_LADDER[rungIndex].repeat}）；中断后点「开始」会接着跑，已跑完的那棵树会复用`,
      why: '',
    }
    re.updatedAt = new Date().toISOString()
    saveState(st, options.out)
  }
  const avgTokensPerRun = Number(readJson(candSummary, {})?.avgTokens) || 0
  const maxIndex = resolveMaxIndex(options.maxIndex)
  const rungs = []
  let spentTokens = 0
  let current = compareOnce(options.baseline, candSummary, join(dir, 'rung-' + index))
  console.log(`
台阶 ${index}（${ESCALATION_LADDER[index].suite} × ${ESCALATION_LADDER[index].repeat}）结论：${current.verdict}`)

  // 真跑过的台阶：同一级不重复烧一遍。
  const ranRungs = new Set()
  /**
   * 停在哪、为什么停。
   *
   * kind 决定这条记录是「结论」还是「没跑完」：
   *   ceiling 题集到顶——真结论，两版在现有题目上等价；
   *   budget  预算拦住——还没测完，不能说成平手；
   *   failed  题库没跑成——等于没测，更不能说成平手。
   * 以前三种都记成 hold，面板就会写成「已加题再判一次，仍是平手」——那是在替没跑的题库说话。
   */
  const stopAt = (reason, kind = 'ceiling') => {
    console.log(`停：${reason}`)
    // 「题目到顶」时如果已经采过外部题源，就把可出题的清单指出来——
    // 否则这句话只告诉人「没辄了」，而不告诉人下一步去哪加分辨率。
    if (/corpus|上限/.test(reason)) {
      const corpusFile = corpusFileFor(options)
      const corpus = corpusFile ? readJson(corpusFile, null) : null
      const info = corpusSummary(corpus)
      console.log(
        corpusFile
          ? `  外部素材已有清单：评估题 已审 ${info.benchReady} / 待审 ${info.benchPending}（人审后写进 hard/tasks 再重跑 escalate）` +
              ` · 真实问题 ${info.problems} 条（换的是靶子，不是尺子），清单 ${corpusFile}`
          : '  还没有外部素材：先跑 node pilot/scripts/evolve-loop.mjs corpus',
      )
    }
    rungs.push({ at: new Date().toISOString(), index, suite: ESCALATION_LADDER[index].suite, repeat: ESCALATION_LADDER[index].repeat, verdict: current.verdict, stop: reason, stopKind: kind })
  }
  const runRung = (target) => {
    const rung = ESCALATION_LADDER[target]
    const rungDir = join(dir, 'rung-' + target)
    console.log(`
扩题 → 台阶 ${target}（${rung.suite} × ${rung.repeat}，${rung.why}）`)
    markRunning(target, `正在跑台阶 ${target}（${rung.suite} × ${rung.repeat}），两棵树各自一套题`)
    // 已经跑完的那一棵直接复用：一次扩题是小时级，中断后重跑不该从头再烧一遍钱。
    const reuse = (side, tree) => {
      const file = join(rungDir, side, 'summary.json')
      if (existsSync(file)) {
        console.log(`台阶 ${target} 的 ${side === 'base' ? '基线' : '候选'}已经有同口径摘要，直接复用：${file}`)
        return file
      }
      try {
        return runBenchForTree({ tree, suite: rung.suite, repeat: rung.repeat, outDir: join(rungDir, side), model: options.model, dataDir: options.dataDir })
      } catch (error) {
        // 题库跑到一半挂（树坏了 / 模型被拒 / 超时）也要落进 state：
        // 以前它直接抛出，面板只看到上一轮的 hold，仍写着「会继续加题」。
        const why = `台阶 ${target} 题库没跑成：${String(error?.message ?? error).slice(0, 240)}`
        console.error(why)
        stopAt(why, 'failed')
        return ''
      }
    }
    const baseNext = reuse('base', baselineTree)
    if (!baseNext) return false
    const candNext = reuse('cand', candidate.tree)
    if (!candNext) return false
    const baseSum = readJson(baseNext, {}) ?? {}
    const candReport = readJson(candNext, {}) ?? {}
    spentTokens +=
      (Number(baseSum.avgTokens) || 0) * (Number(baseSum.validRuns) || 0) +
      (Number(candReport.avgTokens) || 0) * (Number(candReport.validRuns) || 0)
    current = compareOnce(baseNext, candNext, rungDir)
    ranRungs.add(target)
    rungs.push({ at: new Date().toISOString(), index: target, suite: rung.suite, repeat: rung.repeat, verdict: current.verdict, baselineSummary: baseNext, candidateSummary: candNext, spentTokens })
    console.log(`台阶 ${target} 结论：${current.verdict} · ${current.reason}`)
    index = target
    // 下一轮必须用刚跑出来的那份同口径基线，拿旧低 repeat 摘要去比新高 repeat 均值会让差异一半是噪声
    options.baseline = baseNext
    candSummary = candNext
    return true
  }

  while (true) {
    // 起算台阶本身没真跑过（旧摘要只有 3 道共同题，而这一级是 13 道）：
    // 「加题」就是这一级自己。以前直接看台阶表升到 all × 5——题面一样、repeat 更高、
    // 贵一倍却并不是在加题；面板上就表现为「说是继续加题，跑完还是那 3 道」。
    const coverage = Array.isArray(current.comparable) ? current.comparable.length : 0
    const rungTasks = ESCALATION_LADDER[index].tasks
    // 补跑比「升阶」优先：已到顶（台阶表最后一级）时 decideEscalation 会直接说 stop，
    // 但起算台阶本身只考了 3 道题时，“到顶”并不成立——这一级真正该跑的那 13 道题一次没跑过。
    // 以前这段判断放在 decision 之后，于是 `--max-index 2` 下直接判「已到题集上限」，
    // 面板上就是“说会继续对比，实际一次没接着跑”。
    const rungUnrun = current.verdict === 'hold' && rungNeedsOwnRun({ coverage, tasks: rungTasks, alreadyRan: ranRungs.has(index) })
    const decision = decideEscalation({ verdict: current.verdict, index, tokenBudget: options.budgetTokens, spentTokens, avgTokensPerRun, maxIndex })
    if (!rungUnrun && decision.action !== 'escalate') {
      // 预算拦住时 decideEscalation 的文案是「预算不够」：那是没测完，不是结论。
      stopAt(decision.reason, /预算不够/.test(decision.reason) ? 'budget' : 'ceiling')
      break
    }
    const target = rungUnrun ? index : decision.nextIndex
    const cost = rungUnrun ? estimateRungTokens(index, avgTokensPerRun) : decision.cost
    if (options.budgetTokens > 0 && spentTokens + cost > options.budgetTokens) {
      stopAt(`预算不够：台阶 ${target} 约 ${cost} token，已用 ${spentTokens} / 上限 ${options.budgetTokens}`, 'budget')
      break
    }
    if (rungUnrun) console.log(`台阶 ${index} 还没真正跑过（现有摘要只有 ${coverage} 道共同题，这一级 ${rungTasks} 道）：先把这一级跑出来`)
    console.log(`预估 ${cost} token`)
    if (!runRung(target)) break
    if (current.verdict !== 'hold') break
  }

  const stopKind = String(rungs[rungs.length - 1]?.stopKind ?? '')
  // 只有 ceiling（题集到顶）才是真结论；budget / failed 都是「还没测」，state 里必须分开记，
  // 否则面板与邮件会把“没跑的题库”说成“又比了一次仍是平手”。
  const incomplete = stopKind === 'budget' || stopKind === 'failed'
  const report = {
    at: new Date().toISOString(),
    candidateId: candidate.id,
    startIndex,
    finalIndex: index,
    verdict: current.verdict,
    reason: current.reason,
    stopKind,
    incomplete,
    stop: String(rungs[rungs.length - 1]?.stop ?? ''),
    spentTokens,
    budgetTokens: options.budgetTokens,
    rungs,
  }
  writeJson(join(dir, 'escalate.json'), report)
  // 扩题结论要能从面板看到：只写在 tmp 里的 escalate.json，人得回电脑翻文件才知道「到底跑没跑」。
  const tail = rungs[rungs.length - 1] ?? null
  const recordState = loadState(options.out)
  const entry = recordState.candidates[candidate.id]
  if (entry) {
    const at = new Date().toISOString()
    const rung = ESCALATION_LADDER[index]
    // 面板按 verdict 选词：hold 会被说成「已加题再判一次，仍是平手」。
    // 题库没跑成 / 预算拦住时都不是这个意思，换成 blocked / stopped 并带上原因。
    entry.escalation = {
      at,
      startIndex: report.startIndex,
      finalIndex: index,
      suite: rung.suite,
      repeat: rung.repeat,
      verdict: stopKind === 'failed' ? 'blocked' : stopKind === 'budget' ? 'stopped' : report.verdict,
      stopKind,
      reason: report.reason,
      stop: String(tail?.stop ?? '').slice(0, 300),
      why: stopKind === 'failed' ? String(tail?.stop ?? '').slice(0, 300) : '',
      spentTokens,
      rungs: rungs.length,
      file: join(dir, 'escalate.json'),
    }
    entry.history = [
      ...(entry.history ?? []),
      {
        at,
        event: stopKind === 'failed' ? 'escalation-blocked' : 'escalated',
        note: `扩到台阶 ${index}（${rung.suite} × ${rung.repeat}）：${incomplete ? `没跑完（${stopKind}）` : report.verdict}${tail?.stop ? ` — ${String(tail.stop).slice(0, 120)}` : ''}`,
      },
    ]
    entry.updatedAt = at
    saveState(recordState, options.out)
  }
  console.log('')
  console.log(`扩题记录：${join(dir, 'escalate.json')}`)
  if (current.verdict === 'accept') {
    // 扩题胜出后不再让人回电脑手敲一遍 gate：把新口径摘摘要记回候选，直接用同一份
    // 基线跑门禁。否则「自动扩题」只把结论送到门口，最后一步又推回给人。
    const state = loadState(options.out)
    const entry = state.candidates[candidate.id]
    if (entry) {
      entry.bench = {
        ...(entry.bench ?? {}),
        summaryFile: candSummary,
        suite: ESCALATION_LADDER[index].suite,
        repeat: ESCALATION_LADDER[index].repeat,
      }
      saveState(state, options.out)
    }
    console.log('')
    console.log('高分辨率下胜出，接着跑门禁（同一份基线 + 新的候选摘要）')
    return gateMode({ ...options, candidate: candSummary, suite: ESCALATION_LADDER[index].suite, repeat: ESCALATION_LADDER[index].repeat })
  }
  console.log(`结果：${current.verdict} — 不发布（${current.reason}）`)
  if (incomplete) {
    // 这句是给人看的交接：没跑完时要告他下一步会怎样，而不是只报一个 hold。
    console.log(
      stopKind === 'budget'
        ? '扩题被预算拦住（没跑完，不算平手）：去掉 --budget-tokens 再跑一次会一直加到题集上限。'
        : '扩题时题库没跑成（等于没测）：修好上面的原因后重跑 escalate 会接着这一级跑。',
    )
  }
  if (current.verdict === 'hold' && index >= maxIndex) {
    console.log('')
    console.log('本地题集已经到头：继续加 repeat 只会把噪声测得更细。换题源：')
    console.log('  node pilot/scripts/evolve-loop.mjs corpus')
  }
  // 没跑完一律返回 1：auto 只有拿到 3 才会去换题源，不能让“预算不够”被当成“题集到头”。
  if (incomplete) return 1
  return current.verdict === 'hold' ? 3 : 1
}

// ---------------------------------------------------------------------------
// 命令：review / release / revert / status / clean
// ---------------------------------------------------------------------------

function reviewMode(options) {
  const state = loadState(options.out)
  const candidate = resolveCandidate(state, options.id)
  // 规则层候选（profile / 技能 / AGENTS.md）不产出二进制：跑题库只能得到「没变化」，
  // 所以它的验收方式是观察期同口径指标，而不是 gate。两条路都在这里汇成同一份 review 包，
  // 但谁有资格进来由状态机决定（guarded→rule-reviewed / gated→reviewed），不靠这里的 if。
  const ruleLevel = candidate.layer === 'rule'
  const readyStatuses = ruleLevel ? ['guarded', 'rule-reviewed'] : ['gated', 'reviewed']
  if (!readyStatuses.includes(candidate.status)) {
    console.error(
      `候选 ${candidate.id} 当前状态 ${candidate.status}，还不能 review：` +
        (ruleLevel ? '规则层需要先通过 guard（status=guarded）' : '代码层需要先跑 bench + gate（status=gated）'),
    )
    return 2
  }
  const dir = join(options.out, 'candidates', candidate.id)
  const guard = readJson(join(dir, 'guard.json'), null)
  const gate = candidate.gate ? readJson(candidate.gate.file, null) : null
  const diff = existsSync(join(dir, 'candidate.diff')) ? readFileSync(join(dir, 'candidate.diff'), 'utf8') : ''
  const md = [
    `# 候选 review：${candidate.title}`,
    '',
    `- 候选：\`${candidate.id}\`（状态 ${candidate.status}，${ruleLevel ? '规则层' : '代码层'}）`,
    `- 源码树：${candidate.tree}`,
    `- 基提交：${candidate.baseCommit}`,
    '',
    '## 改动',
    '',
    `- 文件：${(guard?.files ?? []).join(', ') || '(无)'}`,
    `- 行数：${guard?.lines ?? 0}`,
    '',
    '## 门禁',
    '',
    ruleLevel
      ? '- 规则层候选不走题库与健康步骤：它不产出二进制，「版本是否变强」无从谈起'
      : gate
        ? `- ${gate.verdict} · health.verified=${gate.health?.verified} · ${gate.reason ?? ''}`
        : '- 未跑门禁',
    !ruleLevel && gate?.comparison
      ? `- 通过率 ${Math.round((gate.comparison.baseline.validPassRate ?? 0) * 100)}% → ${Math.round((gate.comparison.candidate.validPassRate ?? 0) * 100)}%，提升 ${gate.comparison.gained?.length ?? 0}、回退 ${gate.comparison.regressed?.length ?? 0}`
      : '',
    ruleLevel ? '- 验收：合并后 `observe` 累积同一口径样本 ≥ 20 次运行，恶化 ≥ 20% 才回退' : '',
    '',
    '## 人工检查清单',
    '',
    '- [ ] 根因写清了（引用 file:line），不是「改完看起来好一点」',
    '- [ ] 改动只落在计划允许的文件里，没有顺手重构',
    ruleLevel
      ? '- [ ] 规则写的是可执行动作（何时做什么），不是「要小心一点」这类无法检验的话'
      : '- [ ] 门禁是 accept 且 health.verified=true（不是 --gate-skip）',
    ruleLevel ? '- [ ] 合并后没有第二个地方重复表述同一条规则（重复会互相稀释）' : '- [ ] 新增/改动的测试确实断言了新行为',
    '',
    '## diff',
    '',
    diff ? '```diff\n' + diff.trimEnd() + '\n```' : '(无 diff 文件；新增文件不在 git diff 里，需 `git status` 另看)',
    '',
  ]
    .filter((line) => line !== '')
    .join('\n')
  const file = join(dir, 'review.md')
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, md)
  // 五节报告：素材来源 / 新旧对比 / 特异性题 / 预期效果 / 版本对照。
  // review.md 里的 diff 与清单只是留档，给人看的是这份。
  const bundle = writeReport({ out: options.out, id: candidate.id, json: true })
  if (bundle) candidate.report = { at: new Date().toISOString(), file: bundle.file }
  if (candidate.status === 'gated' || candidate.status === 'guarded') {
    const event = ruleLevel ? 'rule-reviewed' : 'reviewed'
    advance(state, candidate.id, event, `review 包 ${file}`, options.out)
  } else {
    saveState(state, options.out)
  }
  console.log(`review 包：${file}`)
  if (bundle) {
    console.log(bundle.text)
    console.log(`报告已写入：${bundle.file}`)
  } else {
    console.log('报告没生成（状态里读不到这个候选）：只有 review.md 可用')
  }
  console.log(`合并（人工确认后，在主工作区）：git -C ${candidate.tree} diff HEAD | git apply -`)
  if (ruleLevel) {
    console.log('规则改完即生效（无需发版）；合并后进观察期：node pilot/scripts/evolve-loop.mjs observe')
    console.log('观察期样本 ≥ 20 次运行后再判定，恶化 ≥ 20% 就把这条规则撤掉（不算回退版本）')
  } else {
    console.log(`发版：node pilot/scripts/evolve-loop.mjs release --id ${candidate.id}`)
  }
  return 0
}

/**
 * 发布不在这里执行：凭据不在 Agent 手里，而且这是唯一一步「错了会影响所有用户」的动作。
 * 这里只把命令按顺序拼好，人按回车。
 */
/**
 * 发布是版本对照表唯一应该新增行的时刻：没上线的东西不该出现在「可回退版本」里。
 * release（只拼命令）与 publish（真正上线）两条路都写，写的是同一行，重跑只是重写。
 */
function recordVersionRow(options, id, version) {
  const recorded = recordForVersion({ out: options.out, id, version })
  if (!recorded) {
    console.log(`版本对照没写成（候选 ${id} 的状态读不到），可稍后补：node pilot/scripts/evolve-report.mjs --record --id ${id} --version ${version}`)
    return null
  }
  const state = loadState(options.out)
  if (state.candidates[id]) {
    state.candidates[id].versionRow = { version, at: new Date().toISOString(), file: recorded.file }
    saveState(state, options.out)
  }
  console.log(`版本对照已记下：${version} → ${recorded.file}`)
  return recorded
}

/**
 * 发布前置：门禁的三份证据必须都还在记录里。
 *
 * 这里只读 state，不重跑任何东西，所以它防的是「旧 state 或被人手改过的 state」：
 * 字段缺失时宁可拒绝也不默认通过。规则层没有 diff 可测，豁免。
 * 与 gateDecision 分开的理由：那个管「现在能不能进入 gated」，这个管「当初凭什么进的 gated」。
 */
export function releaseGateError(candidate) {
  if (candidate?.layer === 'rule') return null
  if (candidate?.gate?.verdict !== 'accept') return '拒绝：门禁结论不是 accept，不能发布'
  if (candidate?.gate?.healthVerified !== true) return '拒绝：健康步骤被跳过（--gate-skip 不算通过），不能发布'
  if (candidate?.gate?.specificOk !== true) return '拒绝：特异性题没有证成（这次改动没兑现声称的效果），不能发布'
  return null
}

function releaseMode(options) {
  const state = loadState(options.out)
  const candidate = resolveCandidate(state, options.id)
  const blocked = releaseGateError(candidate)
  if (blocked) {
    console.error(blocked)
    return 1
  }
  const version = readJson(join(repoRoot, 'pilot', 'pilot', 'package.json'), {})?.version ?? '(读不到版本)'
  const next = bumpPatch(version)
  const lines = [
    `候选 ${candidate.id} 具备发布条件（gate accept / health.verified=true，当前 ${version}）。`,
    '',
    '1) 在主工作区合并候选改动并提交：',
    `   git -C ${candidate.tree} diff HEAD | git apply -`,
    `   git add -A && git commit -m "feat: ${candidate.title.slice(0, 60)}"`,
    '',
    '2) 升版本并打包（会覆盖 pilot/release 产物，先确认没有待发的包）：',
    `   cd pilot/pilot && pnpm version ${next} --no-git-tag-version && pnpm package:win`,
    '',
    '3) 只读校验后再上传：',
    '   node pilot/scripts/verify-release.mjs',
    `   powershell -NoProfile -ExecutionPolicy Bypass -File pilot/scripts/deploy-desktop-release.ps1 -Version ${next} -Channel stable`,
    '',
    '4) 上传后再验一次线上：',
    '   node pilot/scripts/verify-release.mjs --remote',
    '',
    '5) 观察期（≥20 次运行）后确认没有恶化，再把它当作新基线：',
    '   node pilot/scripts/evolve-loop.mjs observe',
  ]
  console.log(lines.join('\n'))
  if (!options.confirm) {
    console.log('')
    console.log('（状态未推进：确认已按上面发布后，加 --confirm 再跑一次把状态记为 released）')
    return 0
  }
  advance(state, candidate.id, 'released', `发布 ${next}`, options.out)
  recordVersionRow(options, candidate.id, next)
  console.log(`状态已记为 released（目标版本 ${next}）`)
  return 0
}

// ---------------------------------------------------------------------------
// 命令：merge / publish（把候选真正送进主分支与发布通道）
// ---------------------------------------------------------------------------

/**
 * 候选树 → 主工作区，作为一个独立提交。
 *
 * 为什么不用 `git -C <tree> diff HEAD | git apply -`：那条命令会漏掉新建文件
 * （diff HEAD 不含未跟踪文件），而候选最常见的改动之一就是新增一条测试。
 * 所以先在候选树 `add -A`，再取 `--cached` 的 diff。
 *
 * 为什么主工作区必须干净：合并与回退都靠「一个提交 = 一次进化」才能说清。
 * 混着别人未提交的改动时，revert 会把无关代码一起带走。
 */
function mergeMode(options) {
  const state = loadState(options.out)
  const candidate = resolveCandidate(state, options.id)
  const ready = ['reviewed', 'rule-reviewed'].includes(candidate.status)
  if (!ready) {
    console.error(
      `候选 ${candidate.id} 当前状态 ${candidate.status}，不能合并：` +
        (candidate.layer === 'rule'
          ? '规则层要先过 guard（status=rule-reviewed）'
          : '代码层要先跑 bench + gate + review（status=reviewed）'),
    )
    return 2
  }
  const dirty = dirtyLines()
  if (dirty.length) {
    console.error('主工作区有未提交改动，先提交或 stash 再合并（否则候选改动会与它们混进同一个提交，回退时分不开）：')
    for (const line of dirty.slice(0, 15)) console.error('  ' + line)
    return 2
  }
  if (!candidate.tree || !existsSync(candidate.tree)) {
    // 树可能被清理过：改动已经在候选分支上，按分支重建后再合并。
    const treeState = ensureCandidateTree(state, candidate, options)
    if (!treeState.ok) {
      reportTreeProblem(candidate, treeState)
      return 2
    }
    console.log(`候选树已按分支 ${treeState.branch || candidate.branch} @ ${treeState.head} 重建：${candidate.tree}`)
  }
  // 优先用候选分支上的提交：那是 guard 时落的盘，自带基线点，不受构建产物/工作区干扰。
  // 老候选（脚本改造前建的）才退回「暂存工作区再取 diff」的老路径。
  let patch = ''
  if (candidate.commit && candidate.baseCommit) {
    const diff = git(['diff', String(candidate.baseCommit), String(candidate.commit)], repoRoot)
    if (!diff.ok) {
      console.error(`取候选提交的改动失败：${diff.err.trim()}`)
      return 1
    }
    patch = diff.out
  } else {
    const staged = git(['add', '-A'], candidate.tree)
    if (!staged.ok) {
      console.error(`暂存候选改动失败：${staged.err.trim()}`)
      return 1
    }
    const diff = git(['diff', '--cached', 'HEAD'], candidate.tree)
    patch = diff.out
  }
  if (!patch.trim()) {
    console.error('候选相对基提交没有任何改动，没什么可合并的')
    return 1
  }
  const applied = spawnSync('git', ['apply', '--index', '-'], {
    cwd: repoRoot,
    input: patch,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (applied.status !== 0) {
    // 半应用时把暂存区退回去，别留下一个「改了一半」的主工作区。
    git(['reset', '--hard'], repoRoot)
    console.error(`应用候选改动失败（主分支可能已经改过同一处）：${String(applied.stderr ?? '').trim()}`)
    return 1
  }
  const message =
    `feat: ${String(candidate.title).slice(0, 60)}\n\n` +
    `候选 ${candidate.id}（${candidate.layer === 'rule' ? '规则层' : '代码层'}）\n` +
    `信号：${candidate.signalId}\n` +
    `验收：${candidate.gate ? `gate ${candidate.gate.verdict}${candidate.gate.healthVerified ? ' / health.verified' : ''}` : '规则层观察期'}`
  const committed = git(['commit', '-m', message], repoRoot)
  if (!committed.ok) {
    git(['reset', '--hard'], repoRoot)
    console.error(`提交失败：${committed.err.trim()}`)
    return 1
  }
  const sha = git(['rev-parse', 'HEAD'], repoRoot).out.trim()
  candidate.mergeCommit = sha
  advance(state, candidate.id, 'merged', `合并 ${sha.slice(0, 8)}`, options.out)
  if (options.json) {
    console.log(JSON.stringify({ ok: true, commit: sha, status: 'merged', id: candidate.id }, null, 2))
    return 0
  }
  console.log(`已合并 ${candidate.id} → ${sha.slice(0, 8)}（状态 merged）`)
  console.log(`回退这一笔：node pilot/scripts/evolve-loop.mjs revert --id ${candidate.id} --apply`)
  return 0
}

/**
 * 执行发布链上的一步。
 *
 * Windows 上 pnpm 是 .cmd：直接 spawn 会被 Node 20+ 拒成 EINVAL，status 变 null，
 * 人看到的只有「升版本失败（退出码 null）」，看不出进程根本没起来。所以 pnpm 走 shell，
 * 其余步骤（node 可执行文件、powershell）照旧直连：走 shell 反而会让含空格的路径裂开。
 */
function runStep(step, defaultTimeoutMs) {
  const viaShell = process.platform === 'win32' && /^pnpm(\.cmd)?$/i.test(step.file)
  const args = viaShell ? step.args.map((arg) => (/[\s"]/.test(arg) ? `"${arg}"` : arg)) : step.args
  return spawnSync(viaShell ? 'pnpm' : step.file, args, {
    cwd: step.cwd,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    timeout: step.timeoutMs ?? defaultTimeoutMs,
    // 打包与上传都是控制台程序，Windows 下要藏窗口，否则手机触发会在桌面上弹黑框。
    windowsHide: true,
    shell: viaShell,
  })
}

/**
 * 部署目标：环境变量优先，没有就退回本项目固定的那台。
 *
 * 手机触发时进程里没有交互式 shell 的 `export PILOT_DEPLOY_USER/HOST`，deploy-*
 * 脚本那两个 `$env:` 默认值就是空的，上传会直接报「-User/-Server 必填」——
 * 于是「手机上点发布」永远走不到底。所以这里显式传参兜底。
 */
function deployTarget() {
  return {
    user: process.env.PILOT_DEPLOY_USER || 'root',
    host: process.env.PILOT_DEPLOY_HOST || 'medpilot.cc',
  }
}

/**
 * 发版：升版本 → 打包 → 只读校验 → 上传。
 *
 * 序列不能调整：deploy 脚本要求 `pilot/site/latest.json` 的 version 与 -Version 完全一致，
 * 而那份清单由 package:win 产出；先上传后校验就会发出指向不存在文件的清单。
 * 不给 --confirm 时只打印将要执行的命令，因为这一步会真的产生对外产物。
 *
 * 一次发布里必须成功的步骤；失败即中止，状态不推进（线上不能被标成已发）。
 */
function publishMode(options) {
  const state = loadState(options.out)
  const candidate = resolveCandidate(state, options.id)
  if (candidate.status !== 'merged') {
    console.error(`候选 ${candidate.id} 当前状态 ${candidate.status}，要先 merge（合并进主分支）才能发布`)
    return 2
  }
  const blocked = releaseGateError(candidate)
  if (blocked) {
    console.error(blocked.replace('不能发布', '不能发布（先 merge 到主分支才行）'))
    return 1
  }
  // 发布收尾是 `git add -A` + `chore: release`：工作区里的未提交改动会被写进
  // 发版提交，之后 `revert` 分不开「发版」与「人改的」。所以和 merge 一样先拦下。
  const dirty = dirtyLines()
  if (dirty.length) {
    console.error('主工作区有未提交改动，先提交或 stash 再发布（否则它们会被带进发版提交）：')
    for (const line of dirty.slice(0, 15)) console.error('  ' + line)
    return 2
  }
  const current = readJson(join(repoRoot, 'pilot', 'pilot', 'package.json'), {})?.version ?? '(读不到版本)'
  const next = bumpPatch(current)
  // 只在 Windows 上是 .cmd；runStep 会为它走 shell（直接 spawn .cmd 在 Node 20+ 报 EINVAL）。
  const pnpm = 'pnpm'
  const target = deployTarget()
  const steps = [
    { label: '升版本', file: pnpm, args: ['version', next, '--no-git-tag-version'], cwd: join(repoRoot, 'pilot', 'pilot') },
    { label: '打包', file: pnpm, args: ['run', 'package:win'], cwd: join(repoRoot, 'pilot', 'pilot') },
    // 清单里的 size / sha256 只能从打出来的安装包算，而 deploy-desktop-release.ps1
    // 要求 latest.json 的 version 与 -Version 完全一致——以前这一步靠人临时写脚本
    // 手抄，手机点发布就必然卡在「上传」那一步报版本不一致。
    {
      label: '写清单',
      file: process.execPath,
      args: [join(repoRoot, 'pilot', 'scripts', 'write-desktop-manifest.mjs'), '--version', next],
      cwd: repoRoot,
      timeoutMs: 5 * 60_000,
    },
    { label: '校验产物', file: process.execPath, args: [join(repoRoot, 'pilot', 'scripts', 'verify-release.mjs')], cwd: repoRoot },
    {
      label: '上传',
      file: 'powershell',
      args: [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(repoRoot, 'pilot', 'scripts', 'deploy-desktop-release.ps1'),
        '-Version',
        next,
        '-ResumeUpload',
        '-User',
        target.user,
        '-Server',
        target.host,
      ],
      cwd: repoRoot,
      timeoutMs: 45 * 60_000,
    },
  ]
  // 收尾三步以前要回电脑手动跑（官网、推送 codeup、线上复核）。它们发生在安装包
  // 已经上线之后，失败不回滚也不掩盖：单独一层，报出来但不拦状态推进，否则
  // 「已发但不完整」会被当成「没发」，下一个人会重发一遍。
  const followUps = []
  const skipped = []
  const notices = []
  /**
   * 官网能否直接部署：deploy-site.ps1 的 preflight 要求页面 `softwareVersion`
   * 与清单版本完全一致，且页面里要出现这一个安装包的文件名。写清单那一步会把
   * 这两处一起对齐，所以这里查的是「写完之后页面是否真的指向 next」，而不是
   * 「人有没有补 release note」——note 只影响更新记录那一段文字，不影响能不能装。
   */
  const siteNeedsNote = (() => {
    try {
      const text = readFileSync(join(repoRoot, 'pilot', 'site', 'zh.html'), 'utf8')
      const declared = (text.match(/"softwareVersion": "([\d.]+)"/) || [])[1] ?? ''
      if (declared !== next) return declared || '(读不到)'
      const setup = `Pilot-${next}-x64-setup.exe`
      return text.includes(setup) ? '' : `下载按钮还指向旧安装包（缺 ${setup}）`
    } catch {
      return '(读不到 zh.html)'
    }
  })()
  if (!options.noSite) {
    if (siteNeedsNote) {
      skipped.push(`官网未部署：pilot/site/zh.html 的 ${siteNeedsNote}（写清单那一步会把它对齐到 ${next}；现在对不上说明那一步没成功，deploy-site.ps1 的 preflight 会拦）`)
    } else {
      followUps.push({
        label: '生成英文页',
        file: process.execPath,
        args: [join(repoRoot, 'pilot', 'scripts', 'build-site-en.mjs')],
        cwd: repoRoot,
        timeoutMs: 10 * 60_000,
      })
      followUps.push({
        label: '部署官网',
        file: 'powershell',
        args: [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(repoRoot, 'pilot', 'scripts', 'deploy-site.ps1'),
          '-User',
          target.user,
          '-Server',
          target.host,
        ],
        cwd: repoRoot,
        timeoutMs: 30 * 60_000,
      })
    }
  }
  if (!options.noPush) {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot).out.trim()
    followUps.push({
      label: `推送 ${branch || 'origin'}`,
      file: 'git',
      args: ['push', 'origin', branch || 'HEAD'],
      cwd: repoRoot,
      timeoutMs: 10 * 60_000,
    })
  }
  followUps.push({
    label: '线上复核',
    file: process.execPath,
    args: [join(repoRoot, 'pilot', 'scripts', 'verify-release.mjs'), '--remote'],
    cwd: repoRoot,
    timeoutMs: 10 * 60_000,
  })
  const allSteps = [...steps, ...followUps]
  // 手机面板的按钮在 pilot-link 里，而它靠独立的 wgt 版本线热更：只发桌面安装包
  // 时，手机上永远是旧界面——人就以为「这个按钮不存在」。脚本不发 wgt（版本号
  // 要人决定），但至少要说一声。
  const phoneTouched = (Array.isArray(candidate.guard?.files) ? candidate.guard.files : []).some(
    (path) => String(path).startsWith('pilot/pilot-link/'),
  )
  if (phoneTouched) {
    notices.push(
      '本次改动动了手机端（pilot/pilot-link/）：面板按钮靠 wgt 热更才到手机上，还需要发一个高于当前壳的资源包（pack-app-wgt.mjs 后 deploy-android-release.ps1 -Wgt <版本>）',
    )
  }
  if (!options.confirm || options.dryRun) {
    console.log(`候选 ${candidate.id} 已合并（${String(candidate.mergeCommit ?? '').slice(0, 8)}），具备发布条件：${current} → ${next}`)
    for (const [index, step] of allSteps.entries()) {
      const tag = index < steps.length ? '' : '（收尾，失败不拦状态）'
      console.log(`${index + 1}) ${step.label}${tag}：${step.file} ${step.args.join(' ')}`)
    }
    console.log('\n确认执行：加 --confirm（上传会真的改动线上清单）')
    if (skipped.length) {
      console.log('\n以下收尾会跳过：')
      for (const line of skipped) console.log('  - ' + line)
    }
    for (const line of notices) console.log('  注意：' + line)
    return 0
  }
  for (const step of steps) {
    console.log(`\n=== ${step.label} ===`)
    const run = runStep(step, 20 * 60_000)
    const output = `${String(run.stdout ?? '')}${String(run.stderr ?? '')}`.trim()
    if (output) console.log(output.split('\n').slice(-40).join('\n'))
    if (run.status !== 0) {
      console.error(`\n${step.label}失败（退出码 ${run.status ?? 'null'}），发布中止：主分支已在 ${String(candidate.mergeCommit ?? '').slice(0, 8)}，线上未变`)
      return 1
    }
  }
  // 版本号变更先入库，否则下一次 start 会把工作区判成脏的；也必须排在推送之前，
  // 否则推上去的是「没有这一版改动」的代码。
  candidate.releasedVersion = next
  git(['add', '-A'], repoRoot)
  git(['commit', '-m', `chore: release ${next}`], repoRoot)
  const followUpFailures = [...skipped]
  for (const step of followUps) {
    console.log(`\n=== ${step.label} ===`)
    const run = runStep(step, 10 * 60_000)
    const output = `${String(run.stdout ?? '')}${String(run.stderr ?? '')}`.trim()
    if (output) console.log(output.split('\n').slice(-40).join('\n'))
    if (run.status !== 0) {
      followUpFailures.push(`${step.label}（退出码 ${run.status ?? 'null'}）：${step.file} ${step.args.join(' ')}`)
      console.error(`\n${step.label}失败（退出码 ${run.status ?? 'null'}）：安装包已上线，这一步没做成`)
    }
  }
  advance(state, candidate.id, 'released', `发布 ${next}`, options.out)
  recordVersionRow(options, candidate.id, next)
  if (options.json) {
    console.log(JSON.stringify({ ok: true, version: next, status: 'released', id: candidate.id, followUpFailures }, null, 2))
    return 0
  }
  console.log(`\n已发布 ${next}（状态 released）`)
  if (followUpFailures.length) {
    console.error('\n收尾没全成（安装包已上线，这些可以直接重跑）：')
    for (const line of followUpFailures) console.error('  - ' + line)
  }
  for (const line of notices) console.log('\n注意：' + line)
  console.log(`回退：node pilot/scripts/evolve-loop.mjs revert --id ${candidate.id} --apply，再发一个 ${bumpPatch(next)} hotfix`)
  return 0
}

// ---------------------------------------------------------------------------
// 命令：auto（一键走完整圈）
// ---------------------------------------------------------------------------

/**
 * 一键跑完整圈，但只在两个地方停：写补丁、烧 token。
 *
 * 其余环节（观察、选信号、建工单、开 worktree、闸门、复核）全是机械步骤且可重复执行，
 * 不应该让人逐条抠命令。停下来的两个点不是「做不到」，而是这两件事的代价不可自动承担：
 *   - 改动：脚本不知道要改成什么，只能接受一份现成 diff（`--patch`）；
 *   - 题库：一次 hard × 3 两棵树是千万级 token，必须显式 `--confirm-bench`。
 * 给了这两个参数就是真正的无人值守；不给则跑到那里打印下一步就退出（exit 0）。
 */
function autoMode(options) {
  const step = (name) => console.log(`\n── ${name} ──`)
  const state0 = loadState(options.out)
  const candidateId = options.id
  const resumable =
    candidateId && state0.candidates[candidateId] && !FINAL_STATUSES.includes(state0.candidates[candidateId].status)

  // 1–2 观察与选信号（已存在可续跑的候选则跳过，重跑会再生一份信号表）
  let signalId = options.signal
  if (!resumable) {
    step('1/6 观察')
    const observed = observe(options)
    if (observed !== 0) return observed
    const { data } = latestSignals(options.out, options.signals)
    const signals = Array.isArray(data.signals) ? data.signals : []
    if (!signalId) {
      const busy = Object.values(state0.candidates)
        .filter((item) => !FINAL_STATUSES.includes(item.status))
        .map((item) => item.signalId)
        .filter(Boolean)
      const picked = pickAutoSignal(signals, busy)
      if (!picked) {
        const env = signals.filter((signal) => signal.provenance === 'environment').length
        const held = signals.filter((signal) => signal.provenance !== 'environment' && busy.includes(signal.id)).length
        console.log(
          env > 0
            ? `\n只剩环境类失败（${env} 条：凭据/配额/网络），本仓库改代码修不了：先去 Settings 修好，再重跑。`
            : held > 0
              ? `\n${held} 条信号已有未定案的候选在处理：续跑它，或在手机上先 clean 掉再重开。`
              : '\n没有可行动信号，不建工单。',
        )
        return 0
      }
      signalId = picked.id
      console.log(`选定信号：${picked.title}（${picked.count} 次，${picked.action}）`)
    }

    // 3 工单
    step('2/6 工单')
    const planned = planMode({ ...options, signal: signalId })
    if (planned !== 0) return planned

    // 4 隔离
    step('3/6 隔离候选')
    const started = startMode({ ...options, plan: signalId, json: true })
    if (started !== 0) return started
  } else {
    console.log(`\n继续已有候选：${candidateId}（状态 ${state0.candidates[candidateId].status}）`)
  }

  const state = loadState(options.out)
  const candidate = candidateId
    ? state.candidates[candidateId]
    : Object.values(state.candidates)
        .filter((item) => !FINAL_STATUSES.includes(item.status))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]
  if (!candidate) {
    console.error('没有可续跑的候选：检查 start 是否真的建了 worktree')
    return 2
  }
  options.id = candidate.id

  // 5 改动：只接受现成 diff，不接受「自己决定改什么」
  if (options.patch) {
    step('4/6 应用补丁')
    const patchPath = resolve(options.patch)
    if (!existsSync(patchPath)) {
      console.error(`补丁不存在：${patchPath}`)
      return 2
    }
    const applied = spawnSync('git', ['apply', '--whitespace=nowarn', patchPath], { cwd: candidate.tree, encoding: 'utf8' })
    if (applied.status !== 0) {
      console.error('补丁没打上：' + (applied.stderr || applied.stdout || '').trim())
      return 1
    }
    console.log(`已把 ${patchPath} 应用到 ${candidate.tree}`)
  }

  // 6 闸门
  step('5/6 闸门')
  const guarded = guardMode({ ...options, json: false })
  if (guarded === 1) {
    if (!options.patch) {
      console.log('')
      console.log('候选树还没有改动。请在下面这棵树里改代码，然后重跑同一条 auto 命令续跑：')
      console.log(`  ${candidate.tree}`)
      console.log(`或准备好一份 diff：node pilot/scripts/evolve-loop.mjs auto --id ${candidate.id} --patch <file.diff>`)
      return 0
    }
    return guarded
  }
  if (guarded !== 0) return guarded

  // 7 规则层：免题库，直接复核
  if (candidate.layer === 'rule') {
    step('6/6 复核（规则层）')
    return reviewMode(options)
  }

  // 8 代码层：题库是唯一必须显式确认的环节（代价不在钱，在千万 token 与几十分钟）
  if (!options.confirmBench) {
    console.log('')
    console.log('代码层候选需要跑题库才能判高低（两棵树 ~千万 token），所以不自动开始：')
    console.log('  加 --confirm-bench 即可；没有基线时脚本会用候选的干净基线树自动跑一份同口径的')
    console.log(`  或逐条跑：bench --id ${candidate.id} --suite all --repeat 3`)
    return 0
  }
  // 基线不再要求人先跑一次 bench：手机上点「连题库一起跑」不该再回电脑敲命令。
  if (!options.baseline) {
    const autoBaseline = ensureBaselineSummary(options, candidate)
    if (!autoBaseline) {
      console.error('自动跑基线失败：见上面的原因；也可以显式给 --baseline <summary.json>')
      return 2
    }
    options.baseline = autoBaseline
  }
  step('6/8 题库')
  const benched = benchMode(options)
  if (benched !== 0) return benched
  step('7/8 门禁')
  const gated = gateMode(options)
  if (gated !== 0) {
    // gate 拒绝时只有一种情况值得扩题：题库分辨率不够导致「同集平手」。
    // 已经判过的结论不能靠加题翻案：那是换尺子而不是变强。
    if (gated === 3 && !options.noEscalate) {
      step('7.5/8 扩题（平手才继续）')
      // 用「不低于当前分辨率」的台阶：手机默认 hard × 3 不在台阶表里，
      // 按 ladderIndexFor 会落回 hard × 1，比刚才那次还弱。
      const rung = ESCALATION_LADDER[ladderIndexAtLeast(options.suite, options.repeat)]
      const escalated = escalateMode({ ...options, suite: rung.suite, repeat: rung.repeat })
      // escalate 内部胜出时已经跑完门禁（返回 0，候选处于 gated），
      // 这时直接接复核，不再把人推回命令行。
      if (escalated === 0) {
        step('8/8 复核（代码层）')
        return reviewMode(options)
      }
      // 扩题到顶仍是平手：本地题集耗尽，自动换题源，不让人为了「样本分不出高低」再敲一条命令。
      if (escalated === 3) autoCorpusWhenExhausted(options)
      return escalated
    }
    if (gated === 3) {
      console.log('')
      console.log('结论是平手（不发布也不算失败）。本轮关掉了自动扩题（--no-escalate）：')
      console.log(`  node pilot/scripts/evolve-loop.mjs escalate --id ${candidate.id} --baseline <summary> --baseline-tree <干净 HEAD worktree>`)
      return 3
    }
    return gated
  }
  step('8/8 复核（代码层）')
  return reviewMode(options)
}

// ---------------------------------------------------------------------------
// 命令：corpus（外部题源，只采候选不进题库）
// ---------------------------------------------------------------------------

/**
 * 本地题库到顶后的唯一出路。交出去给 evolve-corpus.mjs 是为了让它能单独跑、单独测，
 * 也让「采外部素材」这件事永远不与「改题库」写在同一个文件里。
 */
/**
 * 外部题源清单可能落在两个地方：循环自己的 `out/corpus`（corpus 命令写的），
 * 或 `tmp/evolve/corpus`（evolve-corpus.mjs 单独跑时的默认值）。
 * 两份都看，否则单独采过一轮之后 observe 还会说「还没采过」。
 */
function corpusFileFor(options) {
  for (const dir of [join(options.out, 'corpus'), join(repoRoot, 'tmp', 'evolve', 'corpus')]) {
    const file = latestCorpusFile(dir)
    if (file) return file
  }
  return ''
}

/**
 * 采到的清单落哪里：与 observe 的搜索顺序（out/corpus → tmp/evolve/corpus）保持一致。
 * 默认出口固定为 tmp/evolve/corpus：否则 `corpus` 写到 tmp/evolve/loop/corpus、
 * `observe` 却先从那里找再回退，两份清单会慢慢走成两条线。
 */
function corpusDirFor(options) {
  return options.out === loopRoot ? join(repoRoot, 'tmp', 'evolve', 'corpus') : join(options.out, 'corpus')
}

function corpusMode(options) {
  const dir = corpusDirFor(options)
  const args = [join(here, 'evolve-corpus.mjs'), '--out', dir]
  // 人审裁决与离线重排都只碰本地清单；不把开关透传下去，--accept 会被当成未知参数。
  if (options.offline) args.push('--offline')
  if (options.limit) args.push('--limit', String(options.limit))
  if (options.only && options.only.length > 0) args.push('--only', options.only.join(','))
  if (options.accept) args.push('--accept', options.accept)
  if (options.reject) args.push('--reject', options.reject)
  if (options.why) args.push('--why', options.why)
  const run = nodeRun(args, repoRoot)
  process.stdout.write(run.out)
  process.stderr.write(run.err)
  if (run.code !== 0) {
    console.error(
      '外部素材没采到：' +
        (run.code === 1 ? '全部来源不可用（网络或限速），或裁决没匹配到 id' : '见上方错误'),
    )
    return run.code === 0 ? 0 : 1
  }
  console.log(`\n候选清单：${dir}（已有清单可用 --offline 重排，不联网）`)
  return 0
}

/**
 * 缺省就从「能下结论」的那一档起跑。
 *
 * 阶梯前两档（hard×1、all×1）的 repeat 低于 minRepeatForConfidence，无论成绩如何都只能判 hold，
 * 接着就要再拉两棵树扩题重跑——同一件事做两遍。所以不要求人先给一套参数、再按反馈调大，
 * 缺省直接站到第一档能出判决的位置。
 */
export const FIRST_CONCLUSIVE_RUNG = 2

/**
 * 本地题集到顶之后的自动动作：采外部素材。
 *
 * 「样本不够」是循环自己的事，不是让读者去调 repeat 的理由：加 repeat 只把噪声测得更细，
 * 真正能加分详率的只有新的真实问题。所以自动跑一次 corpus，人只需要下次看报告。
 */
function autoCorpusWhenExhausted(options) {
  if (options.noCorpus) return false
  console.log('')
  console.log('本地题集已经加到顶，自动去采外部真实问题（不需要人再敲命令）……')
  const code = corpusMode({ ...options })
  if (code !== 0) {
    console.log('外部素材这轮没采到（网络/限速）；本地结论仍是平手，不发布也不算失败')
    return false
  }
  console.log('外部素材已采：下次 observe 会把其中的真实问题并入信号表，评估题经裁决后可进题库')
  return true
}

/**
 * 报告入口：把 `report` 子命令原样转给 evolve-report.mjs。
 *
 * 两个脚本分开的理由与 bench/loop 一样：报告需要单独可跑（看历史、补录版本），
 * 不该为了看一条记录而先把循环起起来。参数不多，直接透传 argv，不复制一套解析。
 */
function reportMode(options, argv) {
  const forwarded = argv.slice(1)
  const args = [join(here, 'evolve-report.mjs')]
  if (!forwarded.includes('--out')) args.push('--out', options.out || loopRoot)
  const run = nodeRun([...args, ...forwarded], repoRoot)
  process.stdout.write(run.out)
  process.stderr.write(run.err)
  return run.code
}

function bumpPatch(version) {
  const parts = String(version).split('.')
  if (parts.length < 3 || parts.some((part) => !/^\d+$/.test(part))) return String(version) + '-next'
  return `${parts[0]}.${parts[1]}.${Number(parts[2]) + 1}`
}

/**
 * 回退：客户端只升不降（updater.ts:295），所以「回退」只能是一条版本号 +1、内容回旧的 hotfix。
 * 这里只打印步骤，不执行。
 */
/**
 * 回退。两条路，区别在于「改了什么」：
 *
 *   1) 候选刚合进主分支（status=merged / released）：`--id <id> --apply` 直接
 *      `git revert` 掉那一个提交，然后把候选树清掉。这是可执行的，也是手机端按钮走的路。
 *   2) 已对外发布的版本有问：客户端只升不降（updater.ts:295），「回退」只能是一条
 *      版本号 +1、内容回旧的 hotfix——这条只能打印步骤，不给 --to 以外的入口。
 */
function revertMode(options) {
  if (options.id) {
    const state = loadState(options.out)
    const candidate = resolveCandidate(state, options.id)
    if (!['merged', 'released'].includes(candidate.status)) {
      console.error(`候选 ${candidate.id} 当前状态 ${candidate.status}，没有可回退的合并（只有 merged / released 能回退）`)
      return 2
    }
    const sha = String(candidate.mergeCommit ?? '')
    if (!sha) {
      console.error(`候选 ${candidate.id} 没记录合并提交（旧数据），只能手动 git revert`)
      return 2
    }
    const dirty = dirtyLines()
    if (dirty.length) {
      console.error('主工作区有未提交改动，先提交或 stash 再回退：')
      for (const line of dirty.slice(0, 10)) console.error('  ' + line)
      return 2
    }
    if (!options.apply) {
      console.log(`将回退提交 ${sha.slice(0, 8)}（${candidate.title}）`)
      console.log(`确认执行：node pilot/scripts/evolve-loop.mjs revert --id ${candidate.id} --apply`)
      return 0
    }
    const reverted = git(['revert', '--no-edit', sha], repoRoot)
    if (!reverted.ok) {
      // revert 冲突时不能强行完成：那是「改动已经和后来的代码纠缠」，需要人看。
      git(['revert', '--abort'], repoRoot)
      console.error(`回退失败（可能与后续提交冲突，已 abort）：${reverted.err.trim()}`)
      console.error(`处理方式：先 git revert ${sha.slice(0, 8)}，解完冲突再跑 clean --id ${candidate.id}`)
      return 1
    }
    const revertSha = git(['rev-parse', 'HEAD'], repoRoot).out.trim()
    // 线上版本不会回退：已发布的用户只能靠下一条 hotfix。这里把事实说清，不假装完成。
    if (candidate.status === 'released') {
      console.log(`已回退源码（${revertSha.slice(0, 8)}），但 ${candidate.releasedVersion ?? '已发布版本'} 已经在线：`)
      console.log('客户端只升不降，必须再发一条版本 +1 的 hotfix 才能真正撤回。')
    } else {
      console.log(`已回退合并提交 ${sha.slice(0, 8)} → ${revertSha.slice(0, 8)}`)
    }
    advance(state, candidate.id, 'reverted', `回退 ${revertSha.slice(0, 8)}`, options.out)
    if (candidate.tree && existsSync(candidate.tree)) {
      git(['worktree', 'remove', '--force', candidate.tree], repoRoot)
      rmSync(candidate.tree, { recursive: true, force: true })
      git(['worktree', 'prune'], repoRoot)
    }
    if (options.json) {
      console.log(JSON.stringify({ ok: true, commit: revertSha, status: 'reverted', id: candidate.id }, null, 2))
    }
    return 0
  }
  if (!options.to) {
    usage('revert 需要 --id <候选id> [--apply]，或 --to <要回到的版本，例如 1.4.2>')
    return 2
  }
  const current = readJson(join(repoRoot, 'pilot', 'pilot', 'package.json'), {})?.version ?? '(读不到版本)'
  const next = bumpPatch(current)
  console.log(
    [
      `回退目标：${options.to}（当前 ${current}，客户端只升不降，所以只能发 ${next}）。`,
      '',
      '1) 用目标版本的内容重建工作树（不要改历史版本号）：',
      `   git log --oneline --all | grep "${options.to}"`,
      '   git checkout <该版本提交> -- pilot/pilot/src pilot/pilot/tests',
      '',
      '2) 版本号 +1 再打包：',
      `   cd pilot/pilot && pnpm version ${next} --no-git-tag-version && pnpm package:win`,
      '',
      '3) 校验并上传（与正常发布同一条链路）：',
      '   node pilot/scripts/verify-release.mjs',
      `   powershell -NoProfile -ExecutionPolicy Bypass -File pilot/scripts/deploy-desktop-release.ps1 -Version ${next} -Channel stable`,
      '',
      '4) 再撤清单只拦住「还没升级的人」，已升级到问题版本的用户只能靠这条 hotfix。',
      '',
      `实测参考：重编译 27 s；128 MB 包上传几分钟且链路会 reset（self-evolution-loop.md §2 第 4 条）。`,
    ].join('\n'),
  )
  return 0
}

function statusMode(options) {
  const state = loadState(options.out)
  const rows = Object.values(state.candidates).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  if (options.json) {
    console.log(JSON.stringify(rows, null, 2))
    return 0
  }
  if (rows.length === 0) {
    console.log('还没有候选：先 observe → plan --signal <id> → start --plan <signalId>')
    return 0
  }
  console.log('候选                      状态        层     门禁            信号')
  for (const row of rows) {
    const gate = row.gate
      ? `${row.gate.verdict}${row.gate.healthVerified ? '' : '(未验健康)'}`
      : row.layer === 'rule'
        ? '免门禁'
        : '-'
    console.log(
      `${row.id.padEnd(25)}  ${String(row.status).padEnd(13)}  ${String(row.layer ?? '-').padEnd(5)}  ${gate.padEnd(15)}  ${String(row.title ?? '').slice(0, 60)}`,
    )
  }
  return 0
}

/**
 * 命令：restore（把候选树重建回来）
 *
 * 「判定优劣」那一步需要一棵完整可构建的树。树被 clean、被清理工具挪走、
 * 或 checkout 只下来一半时，人以前只能重新 start 一遍。既然 guard 已把改动
 * 提交到`pilot-<日期>` 分支，这里就能原样重建：源码 + 改动 + 依赖链一起回来。
 */
function restoreMode(options) {
  const state = loadState(options.out)
  const candidate = resolveCandidate(state, options.id)
  const before = inspectCandidateTree(candidate)
  const treeState = ensureCandidateTree(state, candidate, options)
  if (!treeState.ok) {
    reportTreeProblem(candidate, treeState)
    return 2
  }
  if (treeState.restored) {
    console.log(`已按分支 ${treeState.branch} @ ${treeState.head} 重建候选树：${candidate.tree}`)
  } else {
    console.log(`候选树本来就在（${before.ok ? '源码与依赖已补齐' : '已修复'}）：${candidate.tree}`)
  }
  console.log(`  状态    ${candidate.status}`)
  console.log(`  改动    ${candidate.commit ? `分支上已有提交 ${String(candidate.commit).slice(0, 8)}` : '还没提交（先跑 guard 才会落盘）'}`)
  if (!candidate.branch) console.log('  注意：这个候选没记录分支，树一旦再丢就只能重新 start')
  if (candidate.layer !== 'rule' && !candidate.bench?.summaryFile) {
    console.log(`下一步：node pilot/scripts/evolve-loop.mjs bench --id ${candidate.id}`)
  }
  return 0
}

function cleanMode(options) {
  const state = loadState(options.out)
  const candidate = resolveCandidate(state, options.id)
  // 候选还在流程中、且改动还没提交到分支时不能 clean：那会把改动直接销毁，
  // 之后 bench/gate 只能报「找不到 bin/pilot.js」。要放弃请用 cancel（人会看到明确提示）。
  if (!FINAL_STATUSES.includes(candidate.status) && !candidate.commit) {
    console.error(
      `候选 ${candidate.id} 还在 ${candidate.status}，改动也没提交到分支（无 commit）：clean 会把改动直接丢掉。\n` +
        `  先跑 guard 把它们提交到 ${candidate.branch || '候选分支'}，或明确用 cancel --id ${candidate.id} 放弃本次升级`,
    )
    return 2
  }
  const removed = git(['worktree', 'remove', '--force', candidate.tree], repoRoot)
  if (!removed.ok) {
    console.error(`移除候选树失败：${removed.err.trim()}`)
    rmSync(candidate.tree, { recursive: true, force: true })
    git(['worktree', 'prune'], repoRoot)
  }
  if (!['released', 'observed', 'reverted', 'abandoned'].includes(candidate.status)) {
    try {
      advance(state, candidate.id, 'abandoned', '候选树已移除', options.out)
    } catch {
      candidate.status = 'abandoned'
      saveState(state, options.out)
    }
  }
  console.log(`已清理候选树：${candidate.tree}`)
  return 0
}

/**
 * 命令：cancel（放弃当前升级）
 *
 * 与 clean 的区别就是「分支去哪了」：clean 只删工作树，保留 `pilot-<日期>` 分支
 * （已合并的候选删干净了也能回头查）；cancel 是用户明确放弃，改动连同分支一起
 * 丢掉，不需要再去 git 里手扫。已进入主干的（merged/released）不允许 cancel，
 * 那种情况只能 revert。
 */
function cancelMode(options) {
  const state = loadState(options.out)
  const candidate = resolveCandidate(state, options.id)
  if (['merged', 'released', 'reverted', 'abandoned'].includes(candidate.status)) {
    console.error(`候选 ${candidate.id} 已是 ${candidate.status}，不能取消；已进主干的改动请用 revert`)
    return 2
  }
  // 分支名以状态里记的为准；只有脚本改造前建的、没记 branch 的老候选才按旧规则补。
  const branch = String(candidate.branch ?? `evolve/${candidate.id}`)
  const removed = git(['worktree', 'remove', '--force', candidate.tree], repoRoot)
  if (!removed.ok) {
    rmSync(candidate.tree, { recursive: true, force: true })
    git(['worktree', 'prune'], repoRoot)
  }
  // 取消就是丢弃：分支上未合并的提交也一并删掉，不用 -d 那种「会报错」的形式。
  const deleted = git(['branch', '-D', branch], repoRoot)
  if (!deleted.ok && !/not found/i.test(deleted.err + deleted.out)) {
    console.error(`删除分支失败：${deleted.err.trim() || deleted.out.trim()}`)
  }
  try {
    advance(state, candidate.id, 'abandoned', '用户取消，候选树与分支已删除', options.out)
  } catch {
    candidate.status = 'abandoned'
    saveState(state, options.out)
  }
  console.log(`已取消：${candidate.id}`)
  console.log(`  已删工作树  ${candidate.tree}`)
  console.log(`  已删分支    ${branch}`)
  return 0
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage(message) {
  if (message) console.error('错误：' + message)
  console.error(
    '用法：node pilot/scripts/evolve-loop.mjs <observe|plan|start|guard|bench|gate|escalate|review|release|revert|status|restore|clean|auto|corpus|report> [参数]\n' +
      '  auto   [--id <id>] [--signal <id>] [--patch <file.diff>] [--confirm-bench [--baseline <summary.json>]]\n' +
      '         一条命令走完整圈；只停在「写改动」（改候选树或给 --patch）与「烧 token」（--confirm-bench）两处\n' +
      '         闸门当场跑特异性题（不烧 token）；平手自动逐级扩题，本地题集到顶自动去采外部素材\n' +
      '  observe [--data-dir <目录>] [--out <目录>] [--no-source] [--no-corpus]\n' +
      '  plan --signal <id> [--signals <signals.json>]\n' +
      '  start --plan <signalId> [--id <候选id>]   同时按基提交建一棵干净基线树，扩题时自动用它\n' +
      '  guard --id <id> [--changes <改动清单.json>]   过闸后当场出特异性题（候选改不动它声称改的东西就退回）\n' +
      '  bench --id <id> [--suite all|hard|simple|smoke] [--only a,b] [--repeat n]\n' +
      `         缺省 suite=${ESCALATION_LADDER[FIRST_CONCLUSIVE_RUNG].suite} repeat=${ESCALATION_LADDER[FIRST_CONCLUSIVE_RUNG].repeat}：第一轮就能出判决的档位，不用人调参数\n` +
      '  gate  --id <id> [--baseline <summary.json>] [--candidate <summary.json>] [--skip-bench]\n' +
      '  escalate --id <id> [--baseline <summary.json>] [--baseline-tree <干净 HEAD 的 worktree>] [--suite all] [--repeat 1] [--max-index n] [--budget-tokens n] [--dry-run 只预检不跑题库]\n' +
      '         平手时逐级加题再加 repeat，直到分出高低、题目到顶或超预算\n' +
      '  review --id <id>   代码层需 status=gated；规则层（layer=rule）guard 通过即可\n' +
      '         同时写出五节报告：素材来源 / 新旧对比分 / 特异性题 / 预期效果 / 版本对照\n' +
      '  report [--id <id>] [--md <输出.md>] [--json] | report --versions | report --record --id <id> --version <版本>\n' +
      '         随时看改进记录：--versions 打印版本→改动→成绩→回退命令的对照表\n' +
      '  merge --id <id> [--json]        候选树 → 主分支一个提交（要求 status=reviewed|rule-reviewed、主工作区干净）\n' +
      '  publish --id <id> [--confirm] [--dry-run] [--no-site] [--no-push]\n' +
      '         升版本 → 打包 → 校验 → 上传 → 官网 → 推送 codeup → 线上复核；--confirm 后自动写版本对照表\n' +
      '  revert --id <id> [--apply] | revert --to <版本>   --id 回退那一个合并提交，--to 只打印 hotfix 步骤\n' +
      '  corpus [--out <目录>] [--limit n] [--offline] [--accept <id> | --reject <id> [--why <理由>]]\n' +
      '         拉外部可信素材（评估题 / 带复现的 issue / 论文判据）→ 真实问题进信号表，评估题只换尺子\n' +
      '  status [--json] | restore --id <id> | clean --id <id> | cancel --id <id>\n' +
      '          restore 按候选分支重建源码树（树被清掉/不完整时用）；\n' +
      '          clean 只删工作树（保留 pilot-<日期> 分支可查，未提交的候选拒绝清理）；cancel 是放弃升级，工作树与分支一起丢掉\n' +
      '\n退出码：0 = 本动作成功；1 = 候选被拦下（越权改动 / 门禁拒绝）；2 = 用法或前置条件缺失；3 = 打平（不发布也不算失败）',
  )
  process.exitCode = 2
}

function parseArgv(argv) {
  const out = {
    command: '',
    dataDir: (process.env['PILOT_USER_DATA_DIR'] ?? '').trim(),
    out: '',
    signals: '',
    signal: '',
    plan: '',
    id: '',
    baseline: '',
    candidate: '',
    changes: '',
    suite: ESCALATION_LADDER[FIRST_CONCLUSIVE_RUNG].suite,
    // 显式给的才覆盖候选自己的口径：门禁默认值 all × 3 会把「候选跑的是 smoke × 3」盖掉，
    // 于是拿一份 13 题 × 3 的基线去比 3 题 × 3 的候选，结论对不上。
    suiteExplicit: false,
    repeatExplicit: false,
    only: [],
    repeat: ESCALATION_LADDER[FIRST_CONCLUSIVE_RUNG].repeat,
    model: '',
    skipBench: false,
    confirm: false,
    apply: false,
    dryRun: false,
    json: false,
    to: '',
    help: false,
    patch: '',
    baselineTree: '',
    confirmBench: false,
    noEscalate: false,
    noSource: false,
    noCorpus: false,
    maxIndex: -1,
    budgetTokens: 0,
  }
  const rest = []
  const value = (index) => {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('-')) throw new Error(`${argv[index]} 需要一个值`)
    return next
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    switch (arg) {
      case '--data-dir':
        out.dataDir = resolve(value(index))
        index += 1
        break
      case '--out':
        out.out = resolve(value(index))
        index += 1
        break
      case '--signals':
        out.signals = resolve(value(index))
        index += 1
        break
      case '--signal':
        out.signal = value(index)
        index += 1
        break
      case '--plan':
        out.plan = value(index)
        index += 1
        break
      case '--id':
        out.id = value(index)
        index += 1
        break
      case '--baseline':
        out.baseline = resolve(value(index))
        index += 1
        break
      case '--candidate':
        out.candidate = resolve(value(index))
        index += 1
        break
      case '--changes':
        out.changes = resolve(value(index))
        index += 1
        break
      case '--suite':
        out.suite = value(index)
        out.suiteExplicit = true
        index += 1
        break
      case '--only':
        out.only = value(index)
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
        index += 1
        break
      case '--repeat':
        out.repeat = Math.max(1, Number(value(index)) || 1)
        out.repeatExplicit = true
        index += 1
        break
      case '--model':
        out.model = value(index)
        index += 1
        break
      case '--to':
        out.to = value(index)
        index += 1
        break
      case '--skip-bench':
        out.skipBench = true
        break
      case '--confirm':
        out.confirm = true
        break
      case '--apply':
        out.apply = true
        break
      case '--dry-run':
        out.dryRun = true
        break
      case '--patch':
        out.patch = resolve(value(index))
        index += 1
        break
      case '--baseline-tree':
        out.baselineTree = resolve(value(index))
        index += 1
        break
      case '--confirm-bench':
        out.confirmBench = true
        break
      case '--no-escalate':
        out.noEscalate = true
        break
      case '--dry-run':
        // 只做预检（树在不在、基线摘要能不能用、下一步会跑哪个台阶），不烧 token。
        // 没有它的时候，「流程能不能跑」只能靠真跑一轮来证明，每查一次就是千万 token。
        out.dryRun = true
        break
      case '--no-source':
        out.noSource = true
        break
      case '--no-corpus':
        out.noCorpus = true
        break
      case '--no-site':
        out.noSite = true
        break
      case '--no-push':
        out.noPush = true
        break
      case '--offline':
        out.offline = true
        break
      case '--limit':
        out.limit = Math.max(1, Math.min(50, Number(value(index)) || 12))
        index += 1
        break
      case '--accept':
        out.accept = value(index)
        index += 1
        break
      case '--reject':
        out.reject = value(index)
        index += 1
        break
      case '--why':
        out.why = value(index)
        index += 1
        break
      case '--max-index':
        out.maxIndex = Math.max(0, Number(value(index)) || 0)
        index += 1
        break
      case '--budget-tokens': {
        // 上限比一级台阶还小就毫无意义：以前没人拦，"--budget-tokens 1" 会让预检秒退，
        // 还把那一秒写进 state 的 escalation，面板于是多出一次"已加题再判"的记录。
        // 小到连一级都跑不完的值当"没给"处理，并明说一声。
        const raw = Math.max(0, Number(value(index)) || 0)
        if (raw > 0 && raw < MIN_BUDGET_TOKENS) {
          console.warn(`--budget-tokens ${raw} 连一级台阶（百万级 token）都跑不完，按不限预算跑；真要卡上限就给一个够跑完一级的值`)
          out.budgetTokens = 0
        } else {
          out.budgetTokens = raw
        }
        index += 1
        break
      }
      case '--json':
        out.json = true
        break
      case '-h':
      case '--help':
        out.help = true
        break
      default:
        if (arg.startsWith('-')) throw new Error('未知参数：' + arg)
        rest.push(arg)
    }
  }
  out.command = rest[0] ?? ''
  if (rest.length > 1) throw new Error('多余的参数：' + rest.slice(1).join(' '))
  if (!out.dataDir) out.dataDir = defaultDataDir()
  out.out = out.out || loopRoot
  return out
}

/**
 * 真实运行数据目录。
 *
 * Electron 的 userData 目录名是 package.json 的 name（`pilot-agent`），不是产品名「Pilot」。
 * 硬编码「Pilot」会读到上一个版本留下的旧目录：那里也有 pilot-core.json，也能读到 model，
 * 但 Key 与当前实例不是同一份——题库于是报「模型拒绝了这个 Key」，人怎么重配都没用。
 * 所以按「有 pilot-core.json 的那个」依次试，先 name 再旧名。
 */
export function datadirBase() {
  return process.platform === 'win32'
    ? process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming')
    : process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : process.env['XDG_CONFIG_HOME'] || join(homedir(), '.config')
}

export function defaultDataDir() {
  const base = datadirBase()
  const names = [appDataDirName(), 'Pilot'].filter(Boolean)
  const dirs = names.map((name) => join(base, name))
  // 必须挑「真能解开 Key」的那个：桌面端的 userData 名是 pilot-agent，但它的 Key
  // 由系统钥匙串（DPAPI）封存，纯 Node 的 shim 读不了；带 secure-storage.key 的目录
  // （pilot serve / 旧版留下的）才能直接用。两者都在时以前者优先。
  for (const dir of dirs) {
    if (existsSync(join(dir, 'secure-storage.key')) && existsSync(join(dir, 'pilot-core.json'))) return dir
  }
  for (const dir of dirs) {
    if (existsSync(join(dir, 'pilot-core.json'))) return dir
  }
  return dirs[0] ?? join(base, 'Pilot')
}

/** 桌面端 package.json 的 name：Electron 用它拼 userData 目录。 */
function appDataDirName() {
  const pkg = readJson(join(repoRoot, 'pilot', 'pilot', 'package.json'), null)
  const name = typeof pkg?.name === 'string' ? pkg.name.trim() : ''
  return name || ''
}

function main(argv = process.argv.slice(2)) {
  // report 的开关属于 evolve-report.mjs（--versions / --md / --record / --self-test），
  // 在这里先接住并原样转发：不复制一套解析，就不会出现「脚本支持但套层不认」的参差。
  if (String(argv[0] ?? '') === 'report') return reportMode({ out: '', id: '' }, argv)
  let options
  try {
    options = parseArgv(argv)
  } catch (error) {
    usage(error instanceof Error ? error.message : String(error))
    return 2
  }
  if (options.help) {
    usage()
    return options.command ? 2 : 0
  }
  const commands = {
    observe: () => observe(options),
    plan: () => planMode(options),
    start: () => startMode(options),
    guard: () => guardMode(options),
    bench: () => benchMode(options),
    gate: () => gateMode(options),
    escalate: () => escalateMode(options),
    review: () => reviewMode(options),
    release: () => releaseMode(options),
    revert: () => revertMode(options),
    status: () => statusMode(options),
    restore: () => restoreMode(options),
    clean: () => cleanMode(options),
    cancel: () => cancelMode(options),
    auto: () => autoMode(options),
    corpus: () => corpusMode(options),
    merge: () => mergeMode(options),
    publish: () => publishMode(options),
    report: () => reportMode(options, argv),
  }
  const handler = commands[options.command]
  if (!handler) {
    usage(options.command ? `未知命令：${options.command}` : '')
    return 2
  }
  try {
    return handler()
  } catch (error) {
    console.error('错误：' + (error instanceof Error ? error.message : String(error)))
    return 2
  }
}

const invokedDirectly = process.argv[1] ? resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)) : false
if (invokedDirectly) {
  process.exitCode = main()
}


