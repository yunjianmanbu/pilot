#!/usr/bin/env node
/**
 * evolve-corpus.mjs —— 自升级循环的「外部题源」采集器。
 *
 * 为什么需要它：本地题库只有 13 题，`--suite all --repeat 5` 之后就再没有分辨率了。
 * 那时还看不出高低，不等于两个版本等价，只说明尺子到头了。继续提高分辨率只有两条路：
 * 加题（外部真实问题 / 公开评估题），或换判据（论文里的评估方法）。本脚本只做前者，
 * 并且**只采集候选**。
 *
 * 四类来源，可信度依次来自「谁替我们验证过」：
 *   eval-task  公开评估题（HumanEval，MIT）：自带 test 与参考解 —— 唯一不用人补判据的题源
 *   issue-has-repro  GitHub 上带复现报告的缺陷（标签 has repro）—— 作者已写出 expected/actual
 *   issue-confirmed  维护者确认过的真实缺陷（例：nodejs/node 的 confirmed-bug）—— 现实问题
 *   paper      论文摘要 —— 只能借「怎么判分」，题目要自己造
 *
 * 三条硬约束，缺一条就会把循环变成「抄网上的题来骗自己」：
 *   1. 只读：只发 GET，不带 body，不把工作区任何内容放进 URL 或查询串。查询词是固定常量。
 *   2. 只采候选，不进题库：产物落在 tmp/evolve/corpus/，每条 review=pending。
 *      题目必须人工审过（能否复现、隐藏测试怎么写、许可证是否允许）后手工写进
 *      pilot/scripts/agent-bench/hard/tasks/<name>/，否则「题」本身就成了不可信变量。
 *   3. 先分层再排序：许可证宽松 + 自带判据的排前面；copyleft 与论文一律 reference-only。
 *
 * 用法（仓库根目录）：
 *   node pilot/scripts/evolve-corpus.mjs                          # 全部来源，落 tmp/evolve/corpus
 *   node pilot/scripts/evolve-corpus.mjs --only humaneval --limit 5
 *   node pilot/scripts/evolve-corpus.mjs --offline                # 只重排已有清单，不联网
 *   node pilot/scripts/evolve-corpus.mjs --list                   # 只列来源与限速，不发请求
 *
 * 退出码：0 = 有候选产出；1 = 全部来源都取不到（网络或限速）；2 = 用法错误。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const defaultOut = join(repoRoot, 'tmp', 'evolve', 'corpus')

/**
 * 允许直接当题的许可证。判断依据是 SPDX id，不是仓库自己的说法。
 * copyleft（GPL/AGPL）不是「不能用」，而是「把题目搬进本仓库后许可证会传染」，
 * 所以一律降到 reference-only：可以照着它自己造一道等价题。
 */
export const PERMISSIVE_LICENSES = [
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  '0BSD',
  'CC0-1.0',
  'Unlicense',
]

/** 正文里有这些词，说明作者已经把「应该是什么、实际是什么」写清楚了。 */
const REPRO_HINTS = [
  /\bexpected\b/i,
  /\bactual\b/i,
  /\breproduc/i,
  /\bstack trace\b/i,
  /\bsteps to reproduce\b/i,
  /\bfailing test\b/i,
  /\bassert/i,
]

/** 最短正文：短于这个长度的问题描述通常只是一句「它不工作了」。 */
export const MIN_BODY_CHARS = 240

/** 一次 collect 最多回查多少个仓库的许可证：未认证 core API 限 60 次/小时。 */
export const MAX_LICENSE_LOOKUPS = 6

export function licenseTier(license) {
  const id = String(license ?? '').trim()
  if (!id) return 'unknown'
  if (PERMISSIVE_LICENSES.includes(id)) return 'permissive'
  if (/^(GPL|AGPL|LGPL|MPL|EPL)/i.test(id)) return 'copyleft'
  return 'unknown'
}

/**
 * 一条 issue 能不能当题。三件事分开判，不能用一个「未知」把真题埋掉：
 *   正文够不够还原问题 → 有没有 expected/actual 之类的判据线索 → 许可证是否允许搬进本仓库
 * 许可证拿不到 SPDX（NOASSERTION / 404）时不能假装宽松，也不能一删了之：
 * 它是 needs-license-check——出题前人看一眼 LICENSE 就能定，比「未知、跳过」有用得多。
 */
export function tierForIssue({ licenseClass, license, longEnough, hints = 0, confirmed = false }) {
  if (!longEnough) return { tier: 'reference-only', why: '正文太短，不足以还原问题' }
  if (hints === 0) return { tier: 'reference-only', why: '没找到 expected/actual/reproduce 之类线索' }
  const detail = `${hints} 条可复现线索${confirmed ? ' + 维护者确认' : ''}`
  if (licenseClass === 'permissive') return { tier: 'adoptable', why: `许可证 ${license} + ${detail}` }
  if (licenseClass === 'copyleft') {
    return { tier: 'reference-only', why: `许可证 ${license} 会传染：只能照着它自己造一道等价题` }
  }
  return {
    tier: 'needs-license-check',
    why: `判据齐全（${detail}），但拿不到 SPDX（NOASSERTION 或无 LICENSE）：出题前人工核对许可证`,
  }
}

/**
 * 把一条外部原始记录归一化成候选。纯函数：不联网、不读文件，方便直接断言。
 *
 * `kind` 决定它能被怎么用：
 *   eval-task —— 自带 prompt + test，可直接落成本地题（仍要人写隐藏测试的边界）
 *   issue     —— 真实缺陷，有机会变成一道题（要人补隐藏测试）
 *   paper     —— 只能借用它衡量「什么」的方法，不能当题
 *   doc       —— 只能借用接口语义，不能当题
 */
export function normalizeCorpusCandidate(raw, source) {
  const kind = raw.kind ?? source?.kind ?? 'issue'
  const title = clean(raw.title, 200)
  const body = clean(raw.body, 4000)
  const license = raw.license ?? null
  const licenseClass = licenseTier(license)
  const url = String(raw.url ?? '').trim()
  const repo = String(raw.repo ?? '').trim()
  const labels = Array.isArray(raw.labels) ? raw.labels.map((label) => String(label)) : []
  // 统计出现次数而不是「命中了哪几类」：一个把 expected/actual/assert 都写全的 issue
  // 比只提了一句 reproduce 的更可能是真题，排序需要这个差别。
  const hints = REPRO_HINTS.reduce((total, pattern) => total + (String(body).match(new RegExp(pattern.source, 'gi')) ?? []).length, 0)
  const longEnough = body.length >= MIN_BODY_CHARS
  const confirmed = labels.some((label) => /^(confirmed|has repro|reproduced|needs testcase)/i.test(label))

  let tier = 'reference-only'
  let why = ''
  if (kind === 'eval-task') {
    if (!raw.prompt || !raw.test) {
      tier = 'reject'
      why = '缺 prompt 或 test：公开评估题的价值全在自带判据上'
    } else {
      tier = 'adoptable'
      why = `自带 test 与参考解（${license}）`
    }
  } else if (kind !== 'issue') {
    why = `${kind} 只能借方法，不能当题`
  } else if (!url || !title || !body) {
    tier = 'reject'
    why = '缺标题、正文或链接：无法定位问题'
  } else {
    const verdict = tierForIssue({ licenseClass, license, longEnough, hints, confirmed })
    tier = verdict.tier
    why = verdict.why
  }

  return {
    id: `${source?.id ?? 'unknown'}:${raw.key ?? hashOf(url || title)}`,
    sourceId: source?.id ?? 'unknown',
    sourceHost: source?.host ?? '',
    kind,
    title,
    repo,
    url,
    labels,
    license,
    licenseClass,
    reproHints: hints,
    bodyChars: body.length,
    /** 原文字段要留着：造题要读原文，只留一个长度等于把材料丢了。 */
    body,
    /** 自带判据的来源把 prompt/test 留下：造题时要用原文，不能只剩一句摘要。 */
    prompt: raw.prompt ? clean(raw.prompt, 3000) : null,
    test: raw.test ? clean(raw.test, 4000) : null,
    tier,
    why,
    /** 采集器永远不会替人通过：只有人改了这个字段，才能把它搬进题库。 */
    review: 'pending',
    collectedAt: new Date().toISOString(),
  }
}

/**
 * 排序：能当题的在前，同层里可复现线索多的在前。
 * 不按「看起来新」排：新问题往往还没人复现，反而更难变成可判分的题。
 */
export function rankCorpusCandidates(list) {
  const tierRank = { adoptable: 0, 'needs-license-check': 1, 'reference-only': 2, reject: 3 }
  return [...(list ?? [])].sort((a, b) => {
    const byTier = (tierRank[a.tier] ?? 9) - (tierRank[b.tier] ?? 9)
    if (byTier !== 0) return byTier
    if (b.reproHints !== a.reproHints) return b.reproHints - a.reproHints
    return String(a.title).localeCompare(String(b.title))
  })
}

/**
 * 人审裁决：把候选从「待裁决」改成 accepted / rejected。纯函数，不落盘。
 *
 * 只改 review 不改 tier：tier 是「这条素材本身能不能用」的客观判断（正文、判据、许可证），
 * review 是「人已经看过并做了决定」的事实。合成一个字段后，下次采集就分不清
 * 「没人看」与「看了但判它不能用」——前者该继续提示，后者该闭嘴。
 *
 * 允许用 id 的唯一子串：清单里的 id 形如 `github-has-repro:nodejs/node#66349`，抄全太长。
 * 匹配到多条时全部返回，由调用方提示歧义，绝不替人挑一条。
 */
export function applyReview(corpus, { ids = [], verdict, why = '', at = new Date().toISOString() } = {}) {
  if (verdict !== 'accepted' && verdict !== 'rejected') {
    throw new Error(`裁决只能是 accepted 或 rejected，收到：${String(verdict)}`)
  }
  const rows = Array.isArray(corpus?.candidates) ? corpus.candidates : []
  const wanted = (Array.isArray(ids) ? ids : [ids]).map((id) => String(id ?? '').trim()).filter(Boolean)
  const matched =
    wanted.length === 0
      ? []
      : rows.filter((row) => {
          const id = String(row?.id ?? '')
          return wanted.some((want) => id === want || id.includes(want))
        })
  const next = rows.map((row) => (matched.includes(row) ? { ...row, review: verdict, reviewWhy: why, reviewedAt: at } : row))
  return { matched: matched.map((row) => String(row.id)), rows: next }
}

/** 采完之后的结论：给下一步一个明确动作，而不是一句「有 N 条候选」。 */
export function summarizeCorpus(list) {
  const rows = list ?? []
  const adoptable = rows.filter((row) => row.tier === 'adoptable')
  const needsCheck = rows.filter((row) => row.tier === 'needs-license-check')
  const reference = rows.filter((row) => row.tier === 'reference-only')
  const bySource = {}
  for (const row of rows) bySource[row.sourceId] = (bySource[row.sourceId] ?? 0) + 1
  const builtInTest = adoptable.filter((row) => row.kind === 'eval-task').length
  return {
    total: rows.length,
    adoptable: adoptable.length,
    needsCheck: needsCheck.length,
    referenceOnly: reference.length,
    rejected: rows.filter((row) => row.tier === 'reject').length,
    selfJudging: builtInTest,
    bySource,
    verdict:
      adoptable.length > 0
        ? `有 ${adoptable.length} 条可直接出题（自带判据 ${builtInTest} 条，其余需人补隐藏测试）：${adoptable
            .slice(0, 3)
            .map((row) => row.title.slice(0, 40))
            .join(' / ')}`
        : needsCheck.length > 0
          ? `没有许可证已确认的；${needsCheck.length} 条判据齐全、只差人工核对 LICENSE（比 reference-only 有用）`
          : reference.length > 0
          ? `没有可直接出题的；${reference.length} 条只能借方法（先读它们的判据设计）`
          : '这一轮没采到可用候选：先确认网络与限速，再重跑',
  }
}

/**
 * 把可出题的候选写成一份题稿草稿，落在 tmp/evolve/corpus/drafts/<slug>/ISSUE.md。
 *
 * 为什么仍需人审：草稿只能保证「原料可信」，保证不了「这道题能在本仓库的 fixtures 里跑」。
 * 所以草稿里不是要求句，而是一份造题清单：签名、边界、隐藏测试该盖什么。
 */
export function renderDraft(candidate) {
  const row = candidate ?? {}
  const isEval = row.kind === 'eval-task'
  const lines = [
    `# 题源草稿：${row.title ?? '(无标题)'}`,
    '',
    `- 来源：${row.sourceId ?? 'unknown'}（${row.url ?? '无链接'}）`,
    `- 许可证：${row.license ?? '未知'}（${row.licenseClass ?? 'unknown'}）`,
    `- 采集时间：${row.collectedAt ?? ''}`,
    `- 分层理由：${row.why ?? ''}`,
    `- 审阅状态：review=${row.review ?? 'pending'} —— 这份草稿不是题，未经审阅不得写进 hard/tasks`,
    '',
    '## 原始材料',
    '',
  ]
  if (isEval) {
    lines.push('```text', String(row.prompt ?? '').slice(0, 3000), '```', '', '自带判据（原文）：', '', '```text', String(row.test ?? '').slice(0, 4000), '```')
  } else {
    lines.push('```text', String(row.body ?? '').slice(0, 4000), '```')
  }
  lines.push(
    '',
    '## 造题清单（人工逐条确认）',
    '',
    isEval
      ? '1. 这道题自带 test，但仍要确认它在 fixtures 的项目结构里能单独跑（不能依赖原仓库的全局环境）。'
      : '1. 能不能在本仓库复现：不能复现的外部缺陷只能借它的判据设计，不能当题。',
    '2. 隐藏测试盖住哪些边界：只盖「happy path」的题会被模型猜过去，不会暴露能力差异。',
    '3. 判据必须是机械的（断言/退出码/文件内容），不能是「看起来对不对」。',
    '4. 许可证：宽松许可才能搬原文；copyleft 只能照着它自己造一道等价题。',
    '5. 落库：写 `pilot/scripts/agent-bench/hard/tasks/<name>/ISSUE.md`，再把 id 加进 evolve-bench 的 HARD_IDS。',
    '',
  )
  return lines.join('\n')
}

/** 草稿目录名：只用 ASCII 与短哈希，避免中文标题在不同文件系统上变成乱码路径。 */
export function draftSlug(candidate) {
  const base = String(candidate?.title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  const suffix = String(candidate?.id ?? '').split(':').pop() ?? ''
  const tail = suffix.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').slice(-12)
  return [base || 'task', tail].filter(Boolean).join('-').toLowerCase()
}

/** 来源清单。每条都在公开只读主机上，查询词是固定常量——
 * 不允许把工作区内容拼进查询串，否则「采集素材」会变成外泄通道。
 *
 * `shape` 决定怎么解析：search = /search/issues（items）、list = /repos/{r}/issues（数组）、
 * gz = 仓库内 gzip 数据文件（base64）、atom = arXiv 的 Atom 结果。
 */
export const CORPUS_SOURCES = [
  {
    id: 'humaneval',
    host: 'api.github.com',
    kind: 'eval-task',
    shape: 'gz',
    licenseHint: 'MIT',
    url: 'https://api.github.com/repos/openai/human-eval/contents/data/HumanEval.jsonl.gz',
    note: '公开评估题：164 题自带 test 与参考解，是目前唯一不用人补判据的题源（MIT）',
  },
  {
    id: 'github-has-repro',
    host: 'api.github.com',
    kind: 'issue',
    shape: 'search',
    url: 'https://api.github.com/search/issues?q=label%3A%22has+repro%22+state%3Aopen+language%3Atypescript&sort=reactions&order=desc&per_page=20',
    note: 'GitHub 题目：作者已写复现步骤；未认证 search 限 10 次/分钟',
  },
  {
    id: 'nodejs-confirmed',
    host: 'api.github.com',
    kind: 'issue',
    shape: 'list',
    url: 'https://api.github.com/repos/nodejs/node/issues?labels=confirmed-bug&state=open&per_page=10',
    note: '现实问题：维护者确认过的真实缺陷；未认证 core 限 60 次/小时（与许可证回查共用额度）',
  },
  {
    id: 'github-good-first',
    host: 'api.github.com',
    kind: 'issue',
    shape: 'search',
    url: 'https://api.github.com/search/issues?q=label%3A%22good+first+issue%22+state%3Aopen+language%3Atypescript&sort=reactions&order=desc&per_page=20',
    note: 'GitHub 题目：最新手友好，判据最弱，排在最后',
  },
  {
    id: 'arxiv-eval',
    host: 'arxiv.org',
    kind: 'paper',
    shape: 'atom',
    url: 'https://export.arxiv.org/api/query?search_query=all:%22agent%20evaluation%22&start=0&max_results=10&sortBy=submittedDate&sortOrder=descending',
    note: '只用于借「怎么判分」，题目本身仍要自己造',
  },
]

function clean(value, max) {
  return String(value ?? '')
    .replace(/\r/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

function hashOf(text) {
  let hash = 0
  const source = String(text ?? '')
  for (let index = 0; index < source.length; index += 1) {
    hash = (hash * 31 + source.charCodeAt(index)) >>> 0
  }
  return hash.toString(16)
}

function labelsOf(item) {
  const labels = Array.isArray(item?.labels) ? item.labels : []
  return labels.map((label) => (typeof label === 'string' ? label : String(label?.name ?? ''))).filter(Boolean)
}

/**
 * GitHub 搜索返回 items；这里的 license 一律留空，由 collect 事后按仓库补查——
 * search 结果不带许可证，若默认当「未知」处理，GitHub 那两类来源会永远停在 reference-only。
 */
export function issuesFromSearch(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : []
  return items.filter((item) => !item.pull_request).map((item) => ({
    key: String(item.number ?? ''),
    title: item.title,
    body: item.body,
    url: item.html_url,
    repo: repoOf(item),
    labels: labelsOf(item),
    license: null,
    kind: 'issue',
  }))
}

/** /repos/{owner}/{repo}/issues 直接返回数组，且 PR 也在里面，必须剔掉。 */
export function issuesFromList(payload) {
  const items = Array.isArray(payload) ? payload : []
  return items.filter((item) => !item.pull_request).map((item) => ({
    key: String(item.number ?? ''),
    title: item.title,
    body: item.body,
    url: item.html_url,
    repo: repoOf(item),
    labels: labelsOf(item),
    license: null,
    kind: 'issue',
  }))
}

/**
 * 取 `owner/repo`。三个字段都不一定有：list 结果常常只给 html_url，
 * 而 html_url 是 `https://github.com/o/r/issues/3`——直接去掉前缀会得到 `o/r/issues/3`，
 * 拿这个去回查许可证必然是 404（这个错会让所有 issue 永远停在「许可证未知」）。
 */
function repoOf(item) {
  const api = String(item?.repository_url ?? '').replace('https://api.github.com/repos/', '')
  if (/^[\w.-]+\/[\w.-]+$/.test(api)) return api
  const html = String(item?.html_url ?? '')
  const matched = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\//.exec(html)?.[1] ?? ''
  if (matched) return matched
  return String(item?.repository_url ?? html).replace('https://api.github.com/repos/', '')
}

/** arXiv 的 Atom 结果只取标题与摘要：这两样足够判断它的判据设计值不值得抄。 */
export function papersFromAtom(xml) {
  const entries = String(xml ?? '').match(/<entry>[\s\S]*?<\/entry>/g) ?? []
  return entries.map((entry, index) => {
    const title = /<title>([\s\S]*?)<\/title>/.exec(entry)?.[1] ?? ''
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(entry)?.[1] ?? ''
    const link = /<id>([\s\S]*?)<\/id>/.exec(entry)?.[1] ?? ''
    return {
      key: 'p' + index,
      title: title.replace(/\s+/g, ' ').trim(),
      body: summary.replace(/\s+/g, ' ').trim(),
      url: link.trim(),
      repo: '',
      license: null,
      kind: 'paper',
    }
  })
}

/**
 * HumanEval 是 gzip 的 jsonl，GitHub contents API 给的是 base64。
 * 题目文本（prompt + test）拼进 body：这样「正文有多长、有没有 assert」和其他来源同一套判据。
 */
export function evalTasksFromHumanEval(payload) {
  const base64 = payload?.content
  if (!base64) return []
  let text
  try {
    text = gunzipSync(Buffer.from(base64, 'base64')).toString('utf8')
  } catch {
    return []
  }
  const rows = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let item
    try {
      item = JSON.parse(line)
    } catch {
      continue
    }
    const name = /def\s+(\w+)\s*\(/.exec(String(item.prompt ?? ''))?.[1] ?? ''
    rows.push({
      key: String(item.task_id ?? ''),
      title: [item.task_id, name].filter(Boolean).join(' · '),
      body: `${item.prompt ?? ''}\n${item.test ?? ''}`,
      prompt: item.prompt,
      test: item.test,
      canonical: item.canonical_solution,
      url: 'https://github.com/openai/human-eval/blob/master/data/HumanEval.jsonl.gz',
      repo: 'openai/human-eval',
      license: 'MIT',
      kind: 'eval-task',
    })
  }
  return rows
}

/**
 * 缺许可证的仓库（去重，按出现顺序取前 limit 个）。
 * 只给 issue 类补：评估题与论文的许可证由来源声明，不需要回查。
 */
export function reposNeedingLicense(rows, limit = MAX_LICENSE_LOOKUPS) {
  const seen = []
  for (const row of rows ?? []) {
    if (row?.kind !== 'issue' || row.license || !row.repo) continue
    const repo = String(row.repo).replace(/\/+$/, '')
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) continue
    if (!seen.includes(repo)) seen.push(repo)
  }
  return seen.slice(0, limit)
}

/**
 * 把补查到的许可证写回候选，并按同一套判据重算分层——
 * 只写 license 不重算 tier，会让「许可证宽松、可复现」的题永远停在 reference-only。
 * 查不到的保持 null：落到「许可证未知」，而不是假装宽松。
 */
export function applyRepoLicenses(rows, licenses) {
  const map = licenses instanceof Map ? licenses : new Map(Object.entries(licenses ?? {}))
  return (rows ?? []).map((row) => {
    if (row?.kind !== 'issue' || row.license) return row
    const found = map.get(String(row.repo ?? ''))
    if (!found) return row
    const licenseClass = licenseTier(found)
    const bodyChars = Number(row.bodyChars ?? 0)
    const verdict = tierForIssue({
      licenseClass,
      license: found,
      longEnough: bodyChars >= MIN_BODY_CHARS,
      hints: Number(row.reproHints ?? 0),
      confirmed: (row.labels ?? []).some((label) => /^(confirmed|has repro|reproduced|needs testcase)/i.test(String(label))),
    })
    return { ...row, license: found, licenseClass, tier: verdict.tier, why: verdict.why }
  })
}

async function getText(url, timeoutMs = 20000) {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      'user-agent': 'pilot-evolve-corpus',
      accept: 'application/vnd.github+json, application/atom+xml, text/html',
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.text()
}

export function parseByShape(source, text) {
  if (source.shape === 'atom') return papersFromAtom(text)
  if (source.shape === 'gz') return evalTasksFromHumanEval(JSON.parse(text))
  if (source.shape === 'list') return issuesFromList(JSON.parse(text))
  return issuesFromSearch(JSON.parse(text))
}

async function collect(limit, only = '') {
  const rows = []
  const failures = []
  const sources = only ? CORPUS_SOURCES.filter((item) => item.id === only) : CORPUS_SOURCES
  for (const source of sources) {
    try {
      const text = await getText(source.url)
      for (const item of parseByShape(source, text).slice(0, limit)) {
        rows.push(normalizeCorpusCandidate(item, source))
      }
    } catch (error) {
      failures.push(`${source.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 许可证回查：只在缺的时候补，并设上限，避免把 core 额度（60/小时）一次用光。
  const need = reposNeedingLicense(rows)
  const licenses = {}
  for (const repo of need) {
    try {
      const payload = JSON.parse(await getText(`https://api.github.com/repos/${repo}/license`))
      const spdx = payload?.license?.spdx_id ?? null
      if (spdx && spdx !== 'NOASSERTION') licenses[repo] = spdx
    } catch {
      // 查不到就保持未知：这里吞掉错误是有意的，不能让一次 403 毁掉整轮采集。
    }
  }
  return { rows: applyRepoLicenses(rows, licenses), failures, checkedLicenses: Object.keys(licenses).length }
}

function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`
}

function parseArgv(argv) {
  const out = { out: defaultOut, limit: 12, offline: false, help: false, list: false, only: '', drafts: true, accept: [], reject: [], why: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--out') {
      out.out = resolve(argv[index + 1] ?? '')
      index += 1
    } else if (arg === '--limit') {
      out.limit = Math.max(1, Math.min(50, Number(argv[index + 1]) || 12))
      index += 1
    } else if (arg === '--only') {
      const id = String(argv[index + 1] ?? '')
      if (!CORPUS_SOURCES.some((source) => source.id === id)) {
        throw new Error(`未知来源：${id}（可选：${CORPUS_SOURCES.map((source) => source.id).join(' / ')}）`)
      }
      out.only = id
      index += 1
    } else if (arg === '--accept' || arg === '--reject') {
      const id = String(argv[index + 1] ?? '').trim()
      if (!id) throw new Error(`${arg} 需要一个候选 id（或唯一子串）`)
      if (arg === '--accept') out.accept.push(id)
      else out.reject.push(id)
      index += 1
    } else if (arg === '--why') {
      out.why = String(argv[index + 1] ?? '')
      index += 1
    } else if (arg === '--offline') {
      out.offline = true
    } else if (arg === '--no-drafts') {
      out.drafts = false
    } else if (arg === '--list') {
      out.list = true
    } else if (arg === '-h' || arg === '--help') {
      out.help = true
    } else {
      throw new Error('未知参数：' + arg)
    }
  }
  if (out.accept.length > 0 && out.reject.length > 0) {
    throw new Error('一次只能裁决一种结论：--accept 与 --reject 不要同时给')
  }
  return out
}

function latestCorpusFile(out) {
  if (!existsSync(out)) return ''
  const files = readdirSync(out)
    .filter((name) => /^corpus-.*\.json$/.test(name))
    .sort()
  return files.length > 0 ? join(out, files[files.length - 1]) : ''
}

function printSources() {
  console.log('外部题源（只读、只 GET、查询词固定）：')
  for (const source of CORPUS_SOURCES) {
    console.log(`  ${source.id.padEnd(18)} ${source.kind.padEnd(9)} ${source.host}`)
    console.log(`    ${source.note}`)
  }
}

async function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgv(argv)
  } catch (error) {
    console.error('错误：' + (error instanceof Error ? error.message : String(error)))
    console.error('用法：node pilot/scripts/evolve-corpus.mjs [--out <目录>] [--limit n] [--only <来源>] [--offline] [--no-drafts] [--list]')
    console.error('      人审裁决：node pilot/scripts/evolve-corpus.mjs --accept <id> | --reject <id> [--why <理由>]')
    return 2
  }
  if (options.help) {
    console.log('用法：node pilot/scripts/evolve-corpus.mjs [--out <目录>] [--limit n] [--only <来源>] [--offline] [--no-drafts] [--list]')
    console.log('      人审裁决：node pilot/scripts/evolve-corpus.mjs --accept <id> | --reject <id> [--why <理由>]')
    return 0
  }
  if (options.list) {
    printSources()
    return 0
  }
  mkdirSync(options.out, { recursive: true })

  // 人审裁决：只改 review 字段，不改 tier，也不联网。写完就落盘回到同一份清单。
  if (options.accept.length > 0 || options.reject.length > 0) {
    const file = latestCorpusFile(options.out)
    if (!file) {
      console.error('没有清单可裁决：先联网跑一次 collect')
      return 1
    }
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const verdict = options.accept.length > 0 ? 'accepted' : 'rejected'
    const ids = options.accept.length > 0 ? options.accept : options.reject
    const { matched, rows } = applyReview(data, { ids, verdict, why: options.why })
    if (matched.length === 0) {
      console.error(`清单里没有匹配的候选：${ids.join(' / ')}`)
      return 1
    }
    const ranked = rankCorpusCandidates(rows)
    writeFileSync(file, JSON.stringify({ ...data, candidates: ranked, summary: summarizeCorpus(ranked) }, null, 2))
    console.log(`已裁决 ${matched.length} 条为 ${verdict}（${file}）`)
    for (const row of ranked.filter((item) => matched.includes(String(item.id)))) {
      console.log(`  · ${row.kind} / ${row.tier} · ${String(row.title).slice(0, 70)}`)
    }
    console.log(
      verdict === 'accepted'
        ? '下一步：评估题人补隐藏测试后写进 agent-bench/hard/tasks；真实问题进 evolve-loop 信号表，plan 前先在本仓库复现。'
        : '已否决的不会再去 evolve-loop 重复提示；理由用 --why 写进清单，供下次采集参考。',
    )
    return 0
  }

  if (options.offline) {
    const file = latestCorpusFile(options.out)
    if (!file) {
      console.error('还没有任何清单可重排：先联网跑一次')
      return 1
    }
    const rows = rankCorpusCandidates(JSON.parse(readFileSync(file, 'utf8')).candidates ?? [])
    const summary = summarizeCorpus(rows)
    console.log(
      `重排 ${file}：可出题 ${summary.adoptable} / 待核对许可 ${summary.needsCheck} / 仅参考 ${summary.referenceOnly} / 丢弃 ${summary.rejected}`,
    )
    console.log(summary.verdict)
    return 0
  }

  const { rows, failures, checkedLicenses } = await collect(options.limit, options.only)
  const ranked = rankCorpusCandidates(rows)
  const summary = summarizeCorpus(ranked)
  const draftDir = join(options.out, 'drafts')
  const drafts = options.drafts ? ranked.filter((row) => row.tier === 'adoptable' || row.tier === 'needs-license-check') : []
  for (const row of drafts) {
    const dir = join(draftDir, draftSlug(row))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ISSUE.md'), renderDraft(row))
  }
  const file = join(options.out, `corpus-${stamp()}.json`)
  writeFileSync(
    file,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        sources: CORPUS_SOURCES.map((item) => ({ id: item.id, host: item.host, kind: item.kind, url: item.url })),
        checkedLicenses,
        failures,
        summary,
        candidates: ranked,
      },
      null,
      2,
    ),
  )
  console.log(`清单：${file}`)
  console.log(`  ${summary.verdict}`)
  console.log(
    `  可出题 ${summary.adoptable} · 待核对许可 ${summary.needsCheck} · 仅参考 ${summary.referenceOnly} · 丢弃 ${summary.rejected}`,
  )
  const bySource = Object.entries(summary.bySource)
    .map(([id, count]) => `${id} ${count}`)
    .join(' · ')
  if (bySource) console.log(`  按来源：${bySource}（回查许可证 ${checkedLicenses} 次）`)
  if (failures.length > 0) console.log('  取不到的来源：' + failures.join(' | '))
  if (options.drafts && drafts.length > 0) {
    console.log(`  草稿 ${drafts.length} 份（待审，不是题）：${draftDir}`)
  }
  const adoptable = ranked.filter((row) => row.tier === 'adoptable')
  for (const row of adoptable.slice(0, 5)) {
    console.log(`  · ${row.title.slice(0, 70)}（${row.license ?? '许可未知'}，线索 ${row.reproHints}）`)
    console.log(`    ${row.url}`)
  }
  console.log('')
  console.log('下一步不是自动入题库：人工审过（能否复现 / 隐藏测试怎么写）后，把题目写进')
  console.log('  pilot/scripts/agent-bench/hard/tasks/<name>/ISSUE.md，再加进 evolve-bench 的 HARD_IDS。')
  return ranked.length > 0 ? 0 : 1
}

const invokedDirectly = process.argv[1] ? resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)) : false
if (invokedDirectly) {
  main().then((code) => {
    process.exitCode = code
  })
}

export { main, collect, latestCorpusFile }
