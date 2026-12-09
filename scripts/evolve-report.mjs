#!/usr/bin/env node
/**
 * evolve-report.mjs —— 一次改进的对外报告，只回答五个问题。
 *
 * 报告的读者是产品负责人，不是跑脚本的人。所以它固定是这五节，别的都不出现：
 *
 *   1. 改进素材来源   这次改动是冲着哪条真实证据去的（本地运行记录/外部素材/待办/反思）
 *   2. 与现有版本对比 新旧两版在同一套题上的成绩差（通过几题、哪些题变了、代价变化）
 *   3. 特异性题目     只对本次改动有效、在旧代码上不成立的题——这是「真的改对了」的唯一证据
 *   4. 预期效果       这次改动打算让什么变好，以及它凭什么这么认为
 *   5. 版本号对照     版本 → 改动 → 成绩 → 回退命令，确认发布后随时可查
 *
 * 阈值、repeat、样本量这些不是报告内容：它们是本脚本内部的判据。样本不够时脚本自己加考
 * （见 evolve-loop 的 escalate），而不是把参数抛给读者让他决定要不要信。
 *
 * 用法（仓库根目录）：
 *   node pilot/scripts/evolve-report.mjs --id <候选 id> [--out <目录>] [--md <输出.md>]
 *   node pilot/scripts/evolve-report.mjs --versions        只打印版本对照表
 *   node pilot/scripts/evolve-report.mjs --self-test
 *
 * 退出码：0 = 报告生成成功；1 = 缺素材（候选/对比/特异性题缺失，报告会写明缺哪节）；2 = 用法错。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')

/** 版本对照表：入库文件，任何时候都能在仓库里翻到，不依赖 tmp。 */
export const VERSION_LEDGER = join(repoRoot, 'pilot', 'docs', 'evolve-versions.md')

const readJson = (path, fallback = null) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback
  } catch {
    return fallback
  }
}

const latestFile = (dir, test) => {
  try {
    const files = readdirSync(dir)
      .filter(test)
      .sort()
    return files.length > 0 ? join(dir, files[files.length - 1]) : ''
  } catch {
    return ''
  }
}

const pct = (value) => `${Math.round((Number(value) || 0) * 100)}%`

/**
 * 素材来源。分三类，按「这次改动凭什么认定这个问题真实存在」排列：
 *   running  本仓库真实运行记录（最多 3 条样本，带 file:line 或时间）
 *   external 外部素材（题库/issue/论文），必须写清链接
 *   corpus   外部题库里被采纳成可判分题的部分
 */
export function collectSources({ signal = null, corpus = null, runs = 0 } = {}) {
  const sources = []
  if (signal) {
    // 样本的定位线索不止 path/at：bench 失败样本只有 task，工具错误样本只有 text，
    // 待办样本只有 source。只认 path/at 会把这两类来源整段丢成空表，
    // 而「哪几道题挂了 / 哪类报错最多」正是读者最想看的那一行。
    const local = (signal.samples ?? []).filter(
      (sample) => sample && (sample.path || sample.at || sample.task || sample.text || sample.source),
    )
    sources.push({
      kind: signal.provenance === 'external' ? 'external' : 'running',
      label:
        signal.provenance === 'external'
          ? '外部素材（先在本地复现，能复现才动手）'
          : '本仓库真实运行记录',
      detail: `${signal.kind} 类信号，共命中 ${signal.count ?? 0} 次`,
      samples: local.slice(0, 3).map((sample) => ({
        path: sample.path ?? '',
        line: sample.line ?? 0,
        at: sample.at ?? '',
        url: sample.url ?? '',
        // 没有文件路径时的替代定位线索（任务名 / 报错原文 / 待办来源）。
        label: String(sample.task ?? sample.text ?? sample.source ?? '').slice(0, 80),
      })),
    })
    if (signal.provenance === 'external' && signal.signature) {
      sources.push({ kind: 'external', label: '外部链接', detail: String(signal.signature).slice(0, 300), samples: [] })
    }
  }
  if (runs > 0) {
    sources.push({ kind: 'running', label: '参与统计的运行数', detail: `${runs} 次运行`, samples: [] })
  }
  if (corpus && Array.isArray(corpus.items) && corpus.items.length > 0) {
    const usable = corpus.items.filter((item) => item && item.usable === true)
    sources.push({
      kind: 'corpus',
      label: '外部题库素材',
      detail: `采到 ${corpus.items.length} 条，其中 ${usable.length} 条已能判分`,
      samples: corpus.items.slice(0, 3).map((item) => ({ path: item.id ?? '', url: item.url ?? '' })),
    })
  }
  return sources
}

/**
 * 新旧对比。只保留读者关心的量：
 * 通过率前后、逐题变化（哪些题由败转胜/由胜转败）、每轮步数与 token 的增减。
 * 阈值不进报告。
 */
export function collectComparison(gate = null) {
  const comparison = gate?.comparison ?? null
  if (!comparison) return null
  const before = comparison.baseline ?? {}
  const after = comparison.candidate ?? {}
  return {
    suite: comparison.suite ?? '',
    tasks: comparison.comparable?.length ?? 0,
    beforeRate: before.validPassRate ?? before.passRate ?? 0,
    afterRate: after.validPassRate ?? after.passRate ?? 0,
    gained: (comparison.gained ?? []).map((item) => ({ task: item.task, before: item.before, after: item.after })),
    regressed: (comparison.regressed ?? []).map((item) => ({ task: item.task, before: item.before, after: item.after })),
    cost: {
      steps: comparison.cost?.stepGrowth ?? 0,
      tokens: comparison.cost?.tokenGrowth ?? 0,
      toolErrors: comparison.cost?.toolErrorGrowth ?? 0,
    },
    verdict: comparison.verdict ?? '',
    reason: comparison.reason ?? '',
  }
}

/** 特异性题：只讲「有几道题只在旧代码上不成立」和「哪道没过」。 */
export function collectSpecific(specific = null) {
  if (!specific || !Array.isArray(specific.items)) return null
  const proven = specific.items.filter((item) => item.discriminating)
  const failed = specific.items.filter((item) => item.hard && !item.candidate)
  return {
    total: specific.total ?? specific.items.length,
    passed: specific.passed ?? 0,
    proven: proven.map((item) => ({ id: item.id, kind: item.kind, title: item.title })),
    failed: failed.map((item) => ({
      id: item.id,
      kind: item.kind,
      title: item.title,
      evidence: item.evidence ?? '',
    })),
    ok: specific.ok !== false,
  }
}

/**
 * 预期效果。三档来源，按可信度排：
 *   1. 计划里人/agent 写下的 expectedEffect（`plan.expectedEffect`），最贴近意图
 *   2. 由 diff 推导：改了哪些文件、新增了什么能力、删掉了什么旧特征
 *   3. 只有信号时：说明「打算让 X 不再发生」，并明确写出这一句是推测
 */
export function summarizeEffect({ plan = null, diff = null, signal = null, specific = null } = {}) {
  if (plan && plan.expectedEffect) {
    return { basis: 'plan', text: String(plan.expectedEffect), inferred: false }
  }
  const parts = []
  if (diff?.files?.length) {
    parts.push(`改动落在 ${diff.files.length} 个文件：${diff.files.slice(0, 4).join('、')}${diff.files.length > 4 ? ' 等' : ''}`)
  }
  if (diff?.added?.length) parts.push(`新增 ${diff.added.length} 个导出符号：${diff.added.slice(0, 4).join('、')}`)
  if (diff?.removedLiterals?.length) parts.push(`移除了 ${diff.removedLiterals.length} 处旧特征`)
  if (specific && specific.total > 0) {
    parts.push(
      specific.proven
        ? `其中 ${specific.proven.length} 条断言在旧代码上不成立、在新代码上成立，说明改动确实生效`
        : '但没有任何断言在旧代码上不成立，说明这次改动可能只换了写法',
    )
  }
  if (parts.length === 0 && signal) {
    return {
      basis: 'signal',
      text: `目标是让「${signal.title}」这类问题不再出现；这句是从信号推导的，改动完成后需要用上面的特异性题核对。`,
      inferred: true,
    }
  }
  return { basis: 'diff', text: parts.join('；'), inferred: true }
}

/** diff 摘要（只数文件与新增声明，不贴代码——读者不看 diff）。 */
export function summarizeDiff({ files = [], diffText = '' } = {}) {
  const parsed = parseDiffLite(diffText)
  // guard.json 里存的是路径字符串，但历史文件与手写探针里可能是 {path} 对象。
  // 不归一化会直接把「[object Object]」写进报告第 4 节，那比不写还差。
  const norm = (files.length > 0 ? files : parsed.files)
    .map((item) => (typeof item === 'string' ? item : String(item?.path ?? '')))
    .filter(Boolean)
  return {
    files: norm,
    added: parsed.added,
    removedLiterals: parsed.removedLiterals,
    lines: parsed.lines,
  }
}

/** 极简 diff 解析：只取文件路径、新增导出名、删除的字符串字面量、增删行数。 */
export function parseDiffLite(text) {
  const files = []
  const added = []
  const removedLiterals = []
  let lines = 0
  for (const raw of String(text ?? '').split('\n')) {
    const header = raw.match(/^diff --git a\/(.+?) b\/(.+)$/)
    if (header) {
      files.push(header[2].trim())
      continue
    }
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      if (raw.trim() === '+') continue
      lines += 1
      const decl = raw.match(/^\+\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/)
      if (decl) added.push(decl[1])
      continue
    }
    if (raw.startsWith('-') && !raw.startsWith('---')) {
      lines += 1
      for (const match of raw.matchAll(/(['"`])((?:(?!\1).){8,80})\1/g)) {
        const value = match[2]
        if (!/^https?:\/\//.test(value)) removedLiterals.push(value)
      }
    }
  }
  return { files, added: [...new Set(added)], removedLiterals: [...new Set(removedLiterals)], lines }
}

// ---------------------------------------------------------------------------
// 版本号对照表
// ---------------------------------------------------------------------------

/**
 * 一条版本的对照行。回退必须可执行，所以三列都要具体：
 * 版本号、能定位这次改动的候选 id、一条能复制粘贴的回退命令。
 */
export function versionRow(entry = {}) {
  return {
    version: entry.version ?? '(未发布)',
    date: (entry.at ?? new Date().toISOString()).slice(0, 10),
    candidateId: entry.candidateId ?? '',
    title: (entry.title ?? '').replace(/\|/g, '\\|').slice(0, 80),
    general: entry.general ?? '',
    specific: entry.specific ?? '',
    revert: entry.revert ?? '',
    note: (entry.note ?? '').replace(/\|/g, '\\|').slice(0, 120),
  }
}

const LEDGER_HEADER = [
  '# 进化版本对照表',
  '',
  '每次确认发布的改进都在这里留一行，随时可以查「这个版本改了什么、成绩如何、怎么退回去」。',
  '本文件由 `node pilot/scripts/evolve-report.mjs --record` 追加，不要手改表格顺序。',
  '',
  '| 版本 | 日期 | 候选 | 这次改了什么 | 通用题 | 特异性题 | 回退 | 备注 |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
].join('\n')

export function readLedger(file = VERSION_LEDGER) {
  if (!existsSync(file)) return { header: LEDGER_HEADER, rows: [] }
  const text = readFileSync(file, 'utf8')
  const rows = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('| ') || line.startsWith('| 版本') || line.startsWith('| ---')) continue
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
    if (cells.length < 7) continue
    rows.push({
      version: cells[0],
      date: cells[1],
      candidateId: cells[2],
      title: cells[3],
      general: cells[4],
      specific: cells[5],
      revert: cells[6],
      note: cells[7] ?? '',
    })
  }
  return { header: LEDGER_HEADER, rows }
}

/** 追加一行；同一版本重写而不是重复追加（重跑发布不会污染台账）。 */
export function recordVersion(entry = {}, file = VERSION_LEDGER) {
  const row = versionRow(entry)
  const { rows } = readLedger(file)
  const kept = rows.filter((item) => item.version !== row.version)
  kept.push(row)
  kept.sort((a, b) => String(a.version).localeCompare(String(b.version), 'en', { numeric: true }))
  const body = kept
    .map(
      (item) =>
        `| ${item.version} | ${item.date} | ${item.candidateId || '—'} | ${item.title || '—'} | ${item.general || '—'} | ${item.specific || '—'} | ${item.revert || '—'} | ${item.note || ''} |`,
    )
    .join('\n')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${LEDGER_HEADER}\n${body}\n`)
  return { file, row, rows: kept }
}

export function renderLedger(file = VERSION_LEDGER) {
  const { rows } = readLedger(file)
  if (rows.length === 0) return '版本对照表还是空的：第一次确认发布后，这里会出现第一行。'
  return [
    `版本对照表（共 ${rows.length} 个版本，最新 ${rows[rows.length - 1].version}）：`,
    '',
    '| 版本 | 日期 | 这次改了什么 | 通用题 | 特异性题 | 回退 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map(
      (item) =>
        `| ${item.version} | ${item.date} | ${item.title || '—'} | ${item.general || '—'} | ${item.specific || '—'} | ${item.revert || '—'} |`,
    ),
  ].join('\n')
}

// ---------------------------------------------------------------------------
// 五节报告
// ---------------------------------------------------------------------------

/**
 * 把五节拼成人能读的报告。缺哪节就明写缺哪节以及怎么补，不留空白：
 * 一份「看起来完整」但分数来自空数据的报告，比缺一节更危险。
 */
export function renderReport(report) {
  const lines = []
  lines.push(`# 改进报告：${report.title || report.candidateId || '(未命名候选)'}`)
  lines.push('')
  lines.push(`- 候选：\`${report.candidateId}\`（${report.layer === 'rule' ? '规则层，改完即生效，不发版' : '代码层，需发版'}）`)
  lines.push(`- 结论：${report.conclusion}`)
  lines.push('')

  lines.push('## 1. 改进素材来源')
  lines.push('')
  if (!report.sources || report.sources.length === 0) {
    lines.push('这轮没有记录素材来源，无法回答「为什么改这里」。')
  } else {
    for (const source of report.sources) {
      lines.push(`- **${source.label}**：${source.detail}`)
      for (const sample of source.samples ?? []) {
        const where = [sample.path, sample.line ? `:${sample.line}` : '', sample.at].filter(Boolean).join(' ')
        const url = sample.url ? ` ${sample.url}` : ''
        // label 是「没有路径时」的定位线索：只有它也要能印出来，否则这一节只剩一个空破折号。
        if (!where && !url && !sample.label) continue
        lines.push(`  - ${[where || sample.label, url].filter(Boolean).join(' ')}`)
      }
    }
  }
  lines.push('')

  lines.push('## 2. 与现有版本对比')
  lines.push('')
  const comparison = report.comparison
  if (!comparison) {
    lines.push('这轮没有可比的新旧成绩（题库没跑或数据不可用），所以无法给出对比评分。')
  } else {
    lines.push(`同一套 ${comparison.tasks} 道通用题，旧版通过 ${pct(comparison.beforeRate)}，新版通过 ${pct(comparison.afterRate)}。`)
    if (comparison.gained.length > 0) {
      lines.push(`- 由败转胜 ${comparison.gained.length} 道：${comparison.gained.map((item) => item.task).join('、')}`)
    }
    if (comparison.regressed.length > 0) {
      lines.push(`- 由胜转败 ${comparison.regressed.length} 道：${comparison.regressed.map((item) => `${item.task}（${item.before}→${item.after}）`).join('、')}`)
    }
    if (comparison.gained.length === 0 && comparison.regressed.length === 0) {
      lines.push('- 逐题成绩没有变化。')
    }
    const cost = comparison.cost ?? {}
    const costBits = []
    if (Math.abs(cost.steps ?? 0) >= 0.05) costBits.push(`每轮步数 ${cost.steps > 0 ? '+' : ''}${pct(cost.steps)}`)
    if (Math.abs(cost.tokens ?? 0) >= 0.05) costBits.push(`每轮 token ${cost.tokens > 0 ? '+' : ''}${pct(cost.tokens)}`)
    if (Math.abs(cost.toolErrors ?? 0) >= 0.05) costBits.push(`工具报错 ${cost.toolErrors > 0 ? '+' : ''}${pct(cost.toolErrors)}`)
    lines.push(`- 代价：${costBits.length > 0 ? costBits.join('、') : '基本不变'}`)
  }
  lines.push('')

  lines.push('## 3. 针对本次改动的特异性题')
  lines.push('')
  const specific = report.specific
  if (!specific) {
    lines.push('这轮没有生成特异性题（缺少候选 diff 或基线树），所以「改对了」这件事没有独立证据。')
  } else {
    lines.push(`${specific.total} 道题只对本次改动有效，其中 ${specific.proven.length} 道在旧代码上不成立、在新代码上成立：`)
    lines.push('')
    for (const item of specific.proven.slice(0, 12)) lines.push(`- ✅ ${item.title}`)
    if (specific.proven.length === 0) {
      lines.push('- （没有这样的题：改动要么没被题目覆盖，要么只是换写法）')
    }
    if (specific.failed.length > 0) {
      lines.push('')
      lines.push('未通过（阻断发布）：')
      for (const item of specific.failed) lines.push(`- ❌ ${item.title}${item.evidence ? ` —— ${item.evidence}` : ''}`)
    }
  }
  lines.push('')

  lines.push('## 4. 预期效果')
  lines.push('')
  const effect = report.effect
  if (!effect) {
    lines.push('这轮没有写预期效果。')
  } else {
    lines.push(effect.text)
    if (effect.inferred) lines.push('')
    if (effect.inferred) lines.push('（这段是从改动本身推导的，不是事先写下的目标。）')
  }
  lines.push('')

  lines.push('## 5. 版本号对照')
  lines.push('')
  if (report.version) {
    lines.push('已经发布，台账里对应这一行：')
    lines.push('')
    lines.push(`- 版本：${report.version.version}`)
    lines.push(`- 通用题：${report.version.general || '—'}`)
    lines.push(`- 特异性题：${report.version.specific || '—'}`)
    lines.push(`- 回退：\`${report.version.revert || '—'}\``)
  } else if (report.versionPreview) {
    // 未发布也要能回答「发出去之后长什么样、退回来按哪条命令」，否则第 5 节只是一句空话。
    lines.push('确认发布后，这条会写进 `pilot/docs/evolve-versions.md`：')
    lines.push('')
    lines.push(`- 通用题：${report.versionPreview.general || '—'}`)
    lines.push(`- 特异性题：${report.versionPreview.specific || '—'}`)
    lines.push(`- 回退：\`${report.versionPreview.revert}\``)
    lines.push('')
    lines.push('版本号在发布那一刻才定下来（补丁号 +1）。')
  } else {
    lines.push('还没到发布环节，所以这个版本还没有版本号。')
  }
  lines.push('')
  lines.push(renderLedger(report.ledgerFile ?? VERSION_LEDGER))
  return lines.join('\n') + '\n'
}

/** 结论一句话：读者只想知道「能不能发」。 */
export function conclusionOf({ specific = null, comparison = null } = {}) {
  if (specific && specific.ok === false) {
    return `不能发布：特异性题有 ${specific.failed.length} 道没过，说明改动没有解决它声称要解决的问题。`
  }
  if (!comparison) return '还不能下结论：没有跑通用题，无法判断是否引入回退。'
  const regressed = comparison.regressed?.length ?? 0
  if (regressed > 0) return `不能发布：${regressed} 道通用题变差。`
  const gained = comparison.gained?.length ?? 0
  if (gained > 0) return `可以发布：通用题 ${gained} 道由败转胜、无回退。`
  return '可以发布但没有提升：通用题没有变化，特异性题是这次改动唯一的证据。'
}

const conclusionExit = (report) => (report.specific && report.specific.ok === false ? 1 : 0)

/**
 * 把一个版本写进对照表。发布确认后由 evolve-loop 调用，命令行也能补录。
 * 回退命令必须能直接复制执行，所以带上候选 id 与版本号两个定位点。
 */
/**
 * 台账一行的内容。发布前用来预览，发布时用来真正写入——两处必须是同一个函数，
 * 否则报告里让读者确认的那一行与台账里实际记下的那一行会慢慢走成两种说法。
 */
export function versionEntryOf(report, { id = '', version = '', at = '' } = {}) {
  const comparison = report?.comparison
  const specific = report?.specific
  const candidateId = id || report?.candidateId || ''
  const general = comparison
    ? `${pct(comparison.beforeRate)} → ${pct(comparison.afterRate)}（${comparison.tasks} 题）`
    : '未跑通用题'
  const specificText = specific
    ? specific.ok
      ? `${(specific.proven ?? []).length}/${specific.total} 道证明改动生效`
      : `${(specific.failed ?? []).length} 道未过`
    : '未生成'
  return {
    version: version || '(发布时定)',
    at: at || new Date().toISOString(),
    candidateId,
    title: report?.title ?? '',
    general,
    specific: specificText,
    // 回退命令必须能直接粘贴执行：`--id ... --apply` 走的是「撤掉这次合并」这条真路径。
    // 不能写成 `--id X --to 1.4.4`：两个参数同时给时 revertMode 只认 --id，
    // 读者会以为精确回到了那个版本，实际只是撤了一条提交。
    revert: `node pilot/scripts/evolve-loop.mjs revert --id ${candidateId} --apply`,
    // 版本级回退（换到另一个版本的完整内容）是另一条命令，一并给出来避免混润。
    revertToVersion: version ? `node pilot/scripts/evolve-loop.mjs revert --to ${version}` : '',
    note: report?.layer === 'rule' ? '规则层（不发版，回退=撤规则）' : '',
  }
}

export function recordForVersion({ out, id, version, at = '' } = {}) {
  const report = buildReport({ out, id })
  if (!report) return null
  const recorded = recordVersion(versionEntryOf(report, { id, version, at }))
  return { ...recorded, report }
}

export function buildReport({ out, id }) {
  const state = readJson(join(out, 'state.json'), { candidates: {} }) ?? { candidates: {} }
  const candidate = state.candidates?.[id]
  if (!candidate) {
    console.error(`状态里没有候选 ${id}：${join(out, 'state.json')}`)
    return null
  }
  const dir = join(out, 'candidates', id)
  // gate 报告落在 `candidates/<id>/gate/`（gateMode 的 dir），旧位置是候选目录与 out 根。
  // 三个位置都看：报告拿不到 gate 就没有第 2 节，等于白跑了一次题库。
  const gateFile =
    latestFile(join(dir, 'gate'), (name) => name.startsWith('gate-') && name.endsWith('.json')) ||
    latestFile(dir, (name) => name.startsWith('gate-') && name.endsWith('.json')) ||
    latestFile(out, (name) => name.startsWith('gate-') && name.endsWith('.json'))
  const gate = gateFile ? readJson(gateFile) : null
  const specific = readJson(join(dir, 'specificity.json'))
  const guard = readJson(join(dir, 'guard.json'))
  const plan = readJson(join(dir, 'plan.json'))
  const diffFile = join(dir, 'candidate.diff')
  const diffText = existsSync(diffFile) ? readFileSync(diffFile, 'utf8') : ''
  const signalsFile = latestFile(out, (name) => name.startsWith('signals-') && name.endsWith('.json'))
  const signals = signalsFile ? readJson(signalsFile, { signals: [] }) : { signals: [] }
  const signal = (signals.signals ?? []).find((item) => item.id === candidate.signalId) ?? null
  const corpusFile = latestFile(join(out, 'corpus'), (name) => name.startsWith('corpus-') && name.endsWith('.json'))
  const corpus = corpusFile ? readJson(corpusFile) : null
  const diff = summarizeDiff({ files: guard?.files ?? [], diffText })
  const comparison = collectComparison(gate)
  const specificView = collectSpecific(specific)
  const report = {
    candidateId: id,
    title: candidate.title ?? plan?.title ?? signal?.title ?? id,
    layer: candidate.layer ?? plan?.layer ?? 'code',
    status: candidate.status ?? '',
    sources: collectSources({
      signal,
      corpus,
      runs: Number(signals.runs) || Number(signals.stats?.runs) || 0,
    }),
    comparison,
    specific: specificView,
    effect: summarizeEffect({ plan, diff, signal, specific: specificView }),
    ledgerFile: VERSION_LEDGER,
    gateFile,
    specificFile: existsSync(join(dir, 'specificity.json')) ? join(dir, 'specificity.json') : '',
  }
  report.conclusion = conclusionOf({ specific: specificView, comparison })
  // 已发布：台账里找这个候选的行；未发布：现算一行预览，让报告第 5 节永远能回答
  // 「这次发布会长什么样、退回去按哪条命令」。不然第 5 节在发布前只是一句空话。
  const released = readLedger(report.ledgerFile).rows.filter((row) => row.candidateId === id).at(-1)
  report.version = released ?? null
  report.versionPreview = released ? null : versionEntryOf(report, { id })
  return report
}

/**
 * 生成报告并落盘。review 与命令行 `--md` 走同一条路，
 * 保证「人看到的」与「记下来的」是同一份文本。
 */
export function writeReport({ out, id, md = '', json = false } = {}) {
  const report = buildReport({ out, id })
  if (!report) return null
  const text = renderReport(report)
  const file = md || join(out, 'candidates', id, 'report.md')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  if (json) writeFileSync(join(dirname(file), 'report.json'), JSON.stringify(report, null, 2) + '\n')
  return { report, text, file }
}

function selfTest() {
  const problems = []
  const sources = collectSources({
    signal: { kind: 'tool-error', count: 7, provenance: 'local', samples: [{ path: 'src/a.ts', line: 12 }] },
    runs: 42,
  })
  if (sources.length < 2) problems.push('素材来源应有运行记录与运行数两节')
  const comparison = collectComparison({
    comparison: {
      suite: 'hard',
      comparable: ['a', 'b', 'c'],
      baseline: { validPassRate: 0.67 },
      candidate: { validPassRate: 1 },
      gained: [{ task: 'b', before: 0, after: 1 }],
      regressed: [],
      cost: { stepGrowth: 0.02, tokenGrowth: 0.01, toolErrorGrowth: 0 },
      verdict: 'accept',
      reason: 'ok',
    },
  })
  if (comparison.gained.length !== 1) problems.push('对比节没有取到由败转胜的题')
  const specific = collectSpecific({
    total: 3,
    passed: 3,
    ok: true,
    items: [
      { id: 'symbol:x:y', kind: 'symbol', title: 'y 存在', hard: true, candidate: true, baseline: false, discriminating: true },
      { id: 'removed:x:z', kind: 'removed', title: 'z 消失', hard: true, candidate: true, baseline: false, discriminating: true },
      { id: 'wired:x:y', kind: 'wired', title: 'y 已接线', hard: false, candidate: true, baseline: false, discriminating: true },
    ],
  })
  if (specific.proven.length !== 3) problems.push('特异性节没有取到分辨力题')
  const text = renderReport({
    candidateId: 'demo-1',
    title: '演示',
    layer: 'code',
    conclusion: conclusionOf({ specific, comparison }),
    sources,
    comparison,
    specific,
    effect: summarizeEffect({ diff: { files: ['src/a.ts'], added: ['beta'], removedLiterals: ['LEGACY'] }, specific }),
    version: versionRow({ version: '1.4.5', title: '演示改动', general: '3/3', specific: '2 道', revert: 'git revert abc' }),
  })
  for (const heading of ['## 1. 改进素材来源', '## 2. 与现有版本对比', '## 3. 针对本次改动的特异性题', '## 4. 预期效果', '## 5. 版本号对照']) {
    if (!text.includes(heading)) problems.push(`报告缺一節：${heading}`)
  }
  if (/repeat|阈值|threshold|validRuns/i.test(text)) problems.push('报告里出现了不该给读者看的阈值/样本参数')
  if (conclusionOf({ specific: { ok: false, failed: [{ title: 'x' }] }, comparison })) {
    if (!conclusionOf({ specific: { ok: false, failed: [{ title: 'x' }] }, comparison }).includes('不能发布')) {
      problems.push('特异性题失败时结论应为「不能发布」')
    }
  }
  if (problems.length > 0) {
    console.error('自检失败：')
    for (const problem of problems) console.error('  - ' + problem)
    return 1
  }
  console.log(JSON.stringify({ ok: true, sections: 5, sources: sources.length }, null, 2))
  return 0
}

function usage(message) {
  if (message) console.error(message)
  console.error(
    '用法：node pilot/scripts/evolve-report.mjs --id <候选 id> [--out <目录>] [--md <输出.md>] [--json]\n' +
      '      node pilot/scripts/evolve-report.mjs --versions\n' +
      '      node pilot/scripts/evolve-report.mjs --record --id <候选 id> --version <版本号>\n' +
      '      node pilot/scripts/evolve-report.mjs --self-test\n' +
      '退出码：0 成功 / 1 素材不足 / 2 用法错',
  )
  return 2
}

function main(argv = process.argv.slice(2)) {
  const options = { out: join(repoRoot, 'tmp', 'evolve', 'loop') }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--self-test') options.selfTest = true
    else if (arg === '--versions') options.versions = true
    else if (arg === '--record') options.record = true
    else if (arg === '--version') options.version = argv[++index]
    else if (arg === '--id') options.id = argv[++index]
    else if (arg === '--out') options.out = resolve(argv[++index])
    else if (arg === '--md') options.md = resolve(argv[++index])
    else return usage(`未知参数：${arg}`)
  }
  if (options.selfTest) return selfTest()
  if (options.versions) {
    console.log(renderLedger())
    return 0
  }
  if (!options.id) return usage('需要 --id')
  if (options.record) {
    if (!options.version) return usage('--record 需要 --version <版本号>')
    const recorded = recordForVersion({ out: options.out, id: options.id, version: options.version })
    if (!recorded) return 2
    console.log(`已写入版本对照表：${recorded.file}`)
    console.log(renderLedger())
    return 0
  }
  const report = buildReport(options)
  if (!report) return 2
  if (options.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    const text = renderReport(report)
    if (options.md) {
      mkdirSync(dirname(options.md), { recursive: true })
      writeFileSync(options.md, text)
      console.log(`报告：${options.md}`)
    }
    console.log(text)
  }
  return conclusionExit(report)
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main()
}
