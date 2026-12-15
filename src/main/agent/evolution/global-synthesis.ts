import type {
  GlobalSynthesisReport,
  ProfileEvidence,
  ProfileVersion,
  RunRecord,
} from '../../../shared/types'
import { extractJsonObject } from '../json'
import { CHINESE_OUTPUT_RULE, isFailedRun, runEvidence, scrub } from './evidence'

/**
 * 跨工作区提炼的分段实现。
 *
 * 一次调用直接出规则的做法只能看到规则文本，看不到「这条规则在真实运行里到底
 * 起作用没有」。这里拆成三段，每段都必须由模型基于真实运行记录作答：
 *   1. 分析：逐区读运行记录、失败原文、验证缺失，得出有证据支撑/无支撑的结论。
 *   2. 反思：质疑第一段的结论——哪些只是单项目噪音、哪些样本不足。
 *   3. 成文：只把反思后保留的信号写成规则，并附一份人能读懂的报告。
 */

/** 每区最多带多少条运行记录进提示词：再多就是重复信息，只增成本。 */
const RUNS_PER_SOURCE = 10
/** 单区规则文本进提示词的上限，避免一个超长档位挤掉其他工作区。 */
const ADDENDUM_LIMIT = 1600
/** 来源上限：超出的工作区按运行数排序丢弃，并在报告里写明。 */
const MAX_SOURCES = 12

export interface SynthesisSource {
  name: string
  version: number
  addendum: string
  rationale: string
  evidence: ProfileEvidence
  runs: RunRecord[]
}

export interface SynthesisAnalysis {
  workspaces: Array<{ workspace: string; version: number; findings: string[]; gaps: string[] }>
  crossWorkspaceSignals: Array<{ signal: string; workspaces: string[]; why: string }>
  singleProjectOnly: Array<{ signal: string; workspace: string; why: string }>
  notes: string
}

export type SynthesisConfidence = 'high' | 'medium' | 'low'

export interface SynthesisReflection {
  kept: Array<{ signal: string; workspaces: string[]; confidence: SynthesisConfidence; why: string }>
  dropped: Array<{ signal: string; why: string }>
  evidenceGaps: string[]
  reflection: string
}

export const SYNTHESIS_ANALYST_SYSTEM = [
  'You are analysing how a coding agent actually behaved in several unrelated projects.',
  'You are given, for each workspace, the operating rules that were in force and the recorded runs made under them: status, steps, tokens, tool errors, whether files were changed and whether the change was verified, the user feedback that exists, and the literal error text of failed runs.',
  '',
  'Your job in THIS step is analysis only. Do not write rules yet.',
  'For every workspace, state what the runs actually show: what went wrong, what recurred, and which stated rule is supported or contradicted by the run records.',
  'Then separate the rules that several unrelated projects arrived at independently from the ones that only make sense for one project, and say why.',
  '',
  'Hard requirements:',
  '- Every finding must cite something observable in the records (a repeated failure, a tool that kept erroring, runs that ended at the step cap, edits that were never verified, feedback that exists). Never infer from the rule wording alone.',
  '- A rule repeated in the rule text is NOT evidence. Evidence is what the runs show.',
  '- When the records are too thin to support a conclusion, say so instead of guessing. Sample sizes matter: two runs prove nothing.',
  '- Do not mention that you are an AI, do not describe this meta task, never include credentials.',
  '',
  'Return JSON only, with this shape:',
  '{"workspaces":[{"workspace":"<name>","version":<int>,"findings":["..."],"gaps":["..."]}],',
  ' "crossWorkspaceSignals":[{"signal":"...","workspaces":["<name>",...],"why":"..."}],',
  ' "singleProjectOnly":[{"signal":"...","workspace":"<name>","why":"..."}],',
  ' "notes":"one paragraph on how much this evidence can support"}',
  '',
  CHINESE_OUTPUT_RULE,
].join('\n')

export const SYNTHESIS_REFLECTOR_SYSTEM = [
  'You are reviewing an analysis of several coding-agent workspaces before it is turned into shared rules.',
  'The shared rules will apply to EVERY project on this machine, so a mistake here degrades unrelated work.',
  '',
  'Read the analysis critically. For each cross-workspace signal decide:',
  '- keep: several unrelated projects show the same failure or the same demonstrably working practice, and the run records support it.',
  '- drop: it is one project\'s local convention, a single anecdote, a rule that was written but never exercised, or a claim the records cannot distinguish from normal noise.',
  'Also name the evidence gaps: what you would need to see before trusting a conclusion that is currently weak.',
  '',
  'Be genuinely skeptical, not ceremonially skeptical: keep what the data supports, drop the rest, and do not invent a signal to look thorough.',
  'Confidence: "high" only when at least two unrelated workspaces show it in the run records, "medium" when the pattern is visible in one and adjacent in another, "low" for everything else.',
  '',
  'Return JSON only, with this shape:',
  '{"kept":[{"signal":"...","workspaces":["<name>",...],"confidence":"high|medium|low","why":"..."}],',
  ' "dropped":[{"signal":"...","why":"..."}],',
  ' "evidenceGaps":["..."],',
  ' "reflection":"3-5 sentences: where this analysis is most likely to be wrong, and what you deliberately refused to conclude"}',
  '',
  CHINESE_OUTPUT_RULE,
].join('\n')

export const GLOBAL_SYNTHESIZER_SYSTEM = [
  'You write the shared operating profile of Pilot, a coding agent that reads, analyses and edits repositories on the user\'s machine.',
  'This profile applies to every workspace at once, so it may only contain rules that hold regardless of language, framework or project layout.',
  '',
  'You are given: a per-workspace analysis of the recorded runs, and a reflection that already judged which signals survive and which are single-project noise.',
  'Write the rules from the SURVIVING signals only. Do not resurrect a dropped signal, and do not add a rule the reflection did not support.',
  '',
  'Rules for the addendum:',
  '- 3-6 imperative rules, each with an observable trigger and a concrete action. No generic advice, no project names, no file paths from one project.',
  '- Never remove or weaken safety, credential-secrecy, evidence-verification or approval rules.',
  '- Rules must be actionable next week in a project that did not exist when you wrote them.',
  '- Keep promptAddendum under 1200 characters and rationale under 500 characters. The rationale states what the runs showed, not the process you followed.',
  '- Only set maxSteps or temperature when the records support it; otherwise omit them.',
  '',
  'Also return ruleSources: for each final rule, which workspaces the supporting evidence came from and how confident that link is.',
  '',
  'Return JSON only:',
  '{"promptAddendum":"...","rationale":"...","ruleSources":[{"rule":"...","workspaces":["<name>",...],"confidence":"high|medium|low"}],',
  ' "maxSteps":<int, optional>,"temperature":<0-1, optional>}',
  '',
  CHINESE_OUTPUT_RULE,
].join('\n')

function clampText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  return scrub(value, limit)
}

function stringList(value: unknown, limit: number, perItem = 240): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const text = clampText(item, perItem)
    if (text) out.push(text)
    if (out.length >= limit) break
  }
  return out
}

function objectList(value: unknown, limit: number): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .slice(0, limit)
}

function confidenceOf(value: unknown): SynthesisConfidence {
  return value === 'high' || value === 'medium' ? value : 'low'
}

/** 真实运行记录里的可数事实，不是模型判断。 */
export function runFacts(runs: readonly RunRecord[]): {
  runs: number
  failures: number
  toolErrorRuns: number
  unverifiedEdits: number
  stepCapRuns: number
} {
  return {
    runs: runs.length,
    failures: runs.filter((run) => isFailedRun(run)).length,
    toolErrorRuns: runs.filter((run) => run.toolErrors > 0).length,
    unverifiedEdits: runs.filter(
      (run) =>
        run.verification?.filesChanged === true && run.verification.checkedAfterLastEdit !== true,
    ).length,
    stepCapRuns: runs.filter((run) => run.status === 'max_steps').length,
  }
}

function failureLines(runs: readonly RunRecord[]): string[] {
  const lines: string[] = []
  const facts = runFacts(runs)
  if (facts.failures > 0) lines.push(`failed/interrupted/max_steps runs: ${facts.failures}/${facts.runs}`)
  if (facts.stepCapRuns > 0) lines.push(`runs that ended at the step cap: ${facts.stepCapRuns}`)
  if (facts.toolErrorRuns > 0) lines.push(`runs with tool errors: ${facts.toolErrorRuns}`)
  if (facts.unverifiedEdits > 0) {
    lines.push(`runs that changed files but were never verified afterwards: ${facts.unverifiedEdits}`)
  }
  const errors = new Map<string, number>()
  for (const run of runs) {
    const text = run.error ? scrub(run.error, 160) : ''
    if (text) errors.set(text, (errors.get(text) ?? 0) + 1)
  }
  for (const [text, count] of Array.from(errors.entries()).slice(0, 4)) {
    lines.push(`error x${count}: ${text}`)
  }
  return lines
}

/**
 * 每个来源工作区的真实数据块。规则文本与运行记录并排放，模型才有机会发现
 * 「写了但没生效」和「没写但一直出错」。
 */
export function buildDossier(
  sources: readonly SynthesisSource[],
  aggregate: ProfileEvidence,
  outcomes: string,
): string {
  const blocks = sources.map((source, index) => {
    const facts = runFacts(source.runs)
    return [
      `--- Workspace ${index + 1}: "${source.name}" (active profile v${source.version}) ---`,
      'Rules that were in force:',
      scrub(source.addendum, ADDENDUM_LIMIT) || '(empty)',
      `Stated rationale: ${scrub(source.rationale, 400) || '(none)'}`,
      `Measured runs (newest first, ${Math.min(source.runs.length, RUNS_PER_SOURCE)} of ${source.runs.length}):`,
      source.runs.length > 0
        ? source.runs
            .slice(0, RUNS_PER_SOURCE)
            .map((run, runIndex) => runEvidence(run, runIndex))
            .join('\n')
        : '(no recorded runs under this profile)',
      'Failure patterns observed:',
      failureLines(source.runs).length > 0 ? failureLines(source.runs).join('\n') : '(none)',
      `Totals under this profile: ${source.evidence.runs} runs, ${source.evidence.failures} failures, ${source.evidence.verified ?? 0} verified deliveries, avgSteps=${source.evidence.avgSteps}, avgTokens=${source.evidence.avgTokens}, feedback +${source.evidence.positive}/-${source.evidence.negative}`,
    ].join('\n')
  })
  return [
    `Workspaces analysed: ${sources.length}`,
    `Aggregate across all workspaces: ${aggregate.runs} runs, ${aggregate.failures} failures, ${aggregate.verified ?? 0} verified deliveries, avgSteps=${aggregate.avgSteps}, avgTokens=${aggregate.avgTokens}, feedback +${aggregate.positive}/-${aggregate.negative}`,
    '',
    'Outcome spread by workspace (names and numbers only; do not copy names into rules):',
    outcomes,
    '',
    blocks.join('\n\n'),
  ].join('\n')
}

export function parseAnalysis(content: string): SynthesisAnalysis | null {
  const parsed = extractJsonObject(content)
  if (!parsed) return null
  const workspaces = objectList(parsed['workspaces'], MAX_SOURCES).map((entry) => ({
    workspace: clampText(entry['workspace'], 80) || 'unknown',
    version: typeof entry['version'] === 'number' ? Math.max(0, Math.round(entry['version'])) : 0,
    findings: stringList(entry['findings'], 4),
    gaps: stringList(entry['gaps'], 3),
  }))
  const crossWorkspaceSignals = objectList(parsed['crossWorkspaceSignals'], 10).map((entry) => ({
    signal: clampText(entry['signal'], 240),
    workspaces: stringList(entry['workspaces'], 6, 80),
    why: clampText(entry['why'], 300),
  }))
  const singleProjectOnly = objectList(parsed['singleProjectOnly'], 10).map((entry) => ({
    signal: clampText(entry['signal'], 240),
    workspace: clampText(entry['workspace'], 80),
    why: clampText(entry['why'], 300),
  }))
  const notes = clampText(parsed['notes'], 600)
  if (workspaces.length === 0 && crossWorkspaceSignals.length === 0 && !notes) return null
  return {
    workspaces: workspaces.filter((entry) => entry.workspace !== 'unknown'),
    crossWorkspaceSignals: crossWorkspaceSignals.filter((entry) => entry.signal),
    singleProjectOnly: singleProjectOnly.filter((entry) => entry.signal),
    notes,
  }
}

export function parseReflection(content: string): SynthesisReflection | null {
  const parsed = extractJsonObject(content)
  if (!parsed) return null
  const kept = objectList(parsed['kept'], 10)
    .map((entry) => ({
      signal: clampText(entry['signal'], 240),
      workspaces: stringList(entry['workspaces'], 6, 80),
      confidence: confidenceOf(entry['confidence']),
      why: clampText(entry['why'], 300),
    }))
    .filter((entry) => entry.signal)
  const dropped = objectList(parsed['dropped'], 10)
    .map((entry) => ({
      signal: clampText(entry['signal'], 240),
      why: clampText(entry['why'], 300),
    }))
    .filter((entry) => entry.signal)
  const evidenceGaps = stringList(parsed['evidenceGaps'], 6)
  const reflection = clampText(parsed['reflection'], 900)
  if (kept.length === 0 && dropped.length === 0 && !reflection) return null
  return { kept, dropped, evidenceGaps, reflection }
}

/** 第三段的规则来源；缺失时留空，报告里如实显示「未标注」。 */
export function parseRuleSources(value: unknown): GlobalSynthesisReport['ruleSources'] {
  return objectList(value, 8)
    .map((entry) => ({
      rule: clampText(entry['rule'], 240),
      workspaces: stringList(entry['workspaces'], 6, 80),
      confidence: confidenceOf(entry['confidence']),
    }))
    .filter((entry) => entry.rule)
}

export function buildReport(input: {
  analysis: SynthesisAnalysis
  reflection: SynthesisReflection
  ruleSources: GlobalSynthesisReport['ruleSources']
  coverage: GlobalSynthesisReport['coverage']
  model: string
}): GlobalSynthesisReport {
  return {
    workspaces: input.analysis.workspaces,
    kept: input.reflection.kept,
    dropped: input.reflection.dropped,
    evidenceGaps: input.reflection.evidenceGaps,
    ruleSources: input.ruleSources,
    analysisNotes: input.analysis.notes,
    reflection: input.reflection.reflection,
    coverage: input.coverage,
    model: input.model,
    at: new Date().toISOString(),
  }
}

/**
 * 按运行数排序并截到上限：调用方拿到这份列表就知道到底分析了哪些工作区，
 * 报告里的 coverage 与实际进提示词的来源一致。
 */
export function rankSources(sources: SynthesisSource[]): {
  selected: SynthesisSource[]
  skipped: string[]
} {
  const ranked = [...sources].sort((a, b) => b.evidence.runs - a.evidence.runs)
  return {
    selected: ranked.slice(0, MAX_SOURCES),
    skipped: ranked.slice(MAX_SOURCES).map((source) => source.name),
  }
}

/** 反思结论压成第三段的输入，避免把整份分析再喂一遍。 */
export function reflectionBrief(
  analysis: SynthesisAnalysis,
  reflection: SynthesisReflection,
  activeGlobal: ProfileVersion | null,
): string {
  return [
    'Per-workspace analysis:',
    analysis.workspaces
      .map((entry) =>
        [
          `- ${entry.workspace} (v${entry.version}):`,
          ...entry.findings.map((finding) => `  finding: ${finding}`),
          ...entry.gaps.map((gap) => `  gap: ${gap}`),
        ].join('\n'),
      )
      .join('\n') || '(none)',
    '',
    'Analysis notes:',
    analysis.notes || '(none)',
    '',
    'Signals that survived reflection (write rules from these only):',
    reflection.kept.length > 0
      ? reflection.kept
          .map(
            (entry) =>
              `- [${entry.confidence}] ${entry.signal} (workspaces: ${entry.workspaces.join(', ') || 'unspecified'}) — ${entry.why}`,
          )
          .join('\n')
      : '(none — do not invent rules that no signal supports)',
    '',
    'Signals dropped as single-project noise (never turn these into rules):',
    reflection.dropped.length > 0
      ? reflection.dropped.map((entry) => `- ${entry.signal} — ${entry.why}`).join('\n')
      : '(none)',
    '',
    'Known evidence gaps (state nothing about these):',
    reflection.evidenceGaps.length > 0 ? reflection.evidenceGaps.map((gap) => `- ${gap}`).join('\n') : '(none)',
    '',
    'Your own reflection:',
    reflection.reflection || '(none)',
    '',
    `Active global profile: ${activeGlobal ? `v${activeGlobal.version}` : 'none'}`,
    activeGlobal ? `Active global addendum:\n${scrub(activeGlobal.promptAddendum, 1200) || '(empty)'}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}
