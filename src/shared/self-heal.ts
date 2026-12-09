// 自愈（self-heal）：把「一次失败 → 一句诊断 → 一份修复计划 → 用户确认 →
// 修复会话 → 结果」收敛成一条可落盘、可在进化页复盘的记录。
//
// 这里只放纯逻辑与类型：判定一次失败值不值得提自愈、错误归属哪一类、
// 没有模型时用什么规则做诊断、交给修复会话的指令长什么样。
// 主进程（`main/self-heal.ts`）只做 IO 与编排，渲染层只做展示与确认。
// 规则放在这里是为了能被 tests/self-heal.test.ts 直接覆盖。
import { failureAction, fatalProviderText } from './run-failure'

export const MAX_SELF_HEAL_RECORDS = 30

/** 一条自愈记录的生命周期。pending 是「等用户确认」。 */
export type SelfHealStatus = 'pending' | 'running' | 'healed' | 'failed' | 'declined' | 'skipped'

/** 失败归属，用来挑诊断模板与验证命令。 */
export type SelfHealKind = 'test' | 'build' | 'type' | 'lint' | 'tool' | 'runtime' | 'unknown'

export interface SelfHealRecord {
  id: string
  /** ISO 时间。 */
  at: string
  workspacePath: string
  /** 目录名，手机端与列表里只显示它。 */
  workspace: string
  /** 出错的那一轮（会话 + 运行）。 */
  sessionId: string
  runId: string
  /** 失败原文（已截断，给人看的那一句）。 */
  error: string
  kind: SelfHealKind
  /** 一句话根因。 */
  diagnose: string
  /** 修复步骤，按顺序执行。 */
  plan: string[]
  /** 建议先看的文件（从错误文本里提取，可能为空）。 */
  files: string[]
  status: SelfHealStatus
  /** 用户确认后开的那一轮修复会话。 */
  healSessionId?: string
  /** 已经尝试过几次修复。 */
  attempts: number
  finishedAt?: string
  /** 结束结论：修好了怎么证明 / 没修好卡在哪。 */
  outcome?: string
  /** 失败工具调用的摘录（名称 + 错误），修复会话与进化页都用它做证据。 */
  evidence: string[]
  /** 谁提出来的：运行失败自动提出，或用户手动。 */
  source: 'runner' | 'manual'
}

export interface HealVerdict {
  healable: boolean
  /** 不可自愈时说明原因；可自愈时说明依据。 */
  reason: string
  kind: SelfHealKind
}

export interface HealDiagnosis {
  diagnose: string
  plan: string[]
  files: string[]
}

/** 归一错误文本：折叠空白、截断，避免同一条错误因长度差异被判成两条。 */
export function normalizeHealError(value: unknown, max = 600): string {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.replace(/\s+/g, ' ').trim().slice(0, max)
}

const KIND_RULES: Array<{ kind: SelfHealKind; pattern: RegExp }> = [
  {
    kind: 'type',
    pattern:
      /\bTS\d{3,5}\b|error TS|Type '.*' is not assignable|类型 .*不匹配|Cannot find name|Property '.*' does not exist/i,
  },
  {
    kind: 'test',
    pattern:
      /\b(FAIL|failed)\b.*\b(test|spec)\b|Test Files\s+\d+ failed|AssertionError|expect\(|toBe\(|toEqual\(|覆盖用例|用例失败/i,
  },
  {
    kind: 'build',
    pattern:
      /\b(build|bundle)\b.*\b(fail|error)\b|vite.*error|webpack.*error|esbuild|cannot resolve|Module not found|构建失败/i,
  },
  {
    kind: 'lint',
    pattern: /\beslint\b|prettier|no-unused-vars|lint(ing)? (fail|error)/i,
  },
  {
    kind: 'tool',
    pattern: /Tool .* (failed|error)|工具.*(失败|报错)|apply_patch|Could not find the full oldText|ENOENT|EACCES|EPERM/i,
  },
]

/**
 * 判一次失败值不值得提自愈。
 *
 * 排除的四类都不该自动提案：用户自己停的、已经暂停的（点继续就行）、
 * 模型侧致命错误（重试与改代码都不会改变结果）、配额/长度类错误（那是配置问题）。
 */
export function classifyHealable(input: {
  error: unknown
  cancelled?: boolean
  paused?: boolean
  fatal?: boolean
  sessionKind?: string
  toolErrors?: number
}): HealVerdict {
  const error = normalizeHealError(input.error)
  if (input.cancelled) return { healable: false, reason: '用户取消了这一轮', kind: 'unknown' }
  if (input.paused) return { healable: false, reason: '这一轮被暂停，等待继续', kind: 'unknown' }
  if (input.sessionKind === 'review') {
    return { healable: false, reason: '复盘会话的失败不作为自愈来源', kind: 'unknown' }
  }
  if (input.fatal) return { healable: false, reason: '模型侧错误，改代码不会改变结果', kind: 'unknown' }
  if (!error) return { healable: false, reason: '没有可诊断的错误信息', kind: 'unknown' }
  // 兜底：调用方可能忘了传 `fatal`。密钥/余额/模型权限这类错误的原文自己就
  // 说明了只能改设置，重跑与改码都不会改变结果；不在这里拦下，用户会收到一条
  // 让他「先看日志改代码」的提案，照做只会白烧一轮 token。
  if (fatalProviderText(error)) {
    return {
      healable: false,
      reason: `模型侧错误（${failureAction(error) ?? 'config'}），要改的是设置不是代码`,
      kind: 'unknown',
    }
  }
  if (/token (limit|budget)|context (length|window)|上下文超长|额度|quota/i.test(error)) {
    return { healable: false, reason: '上下文或配额问题，先调大预算而不是改代码', kind: 'unknown' }
  }
  for (const rule of KIND_RULES) {
    if (rule.pattern.test(error)) return { healable: true, reason: `识别为${rule.kind}类失败`, kind: rule.kind }
  }
  if ((input.toolErrors ?? 0) > 0) {
    return { healable: true, reason: '本轮有工具调用失败，按工具故障处理', kind: 'tool' }
  }
  return { healable: true, reason: '运行时错误，按未知类型提议', kind: 'runtime' }
}

const COMMAND_HINTS: Record<SelfHealKind, string> = {
  test: '先跑失败的那一条用例，再跑整个测试文件',
  build: '先复现构建失败，再从第一条报错往上改',
  type: '先跑类型检查（tsc --noEmit），按报错逐个修',
  lint: '先跑 lint，只修本次改动引入的问题',
  tool: '先复现那条工具调用，确认是参数、路径还是权限问题',
  runtime: '先看日志定位抛错的那一行，再决定改哪里',
  unknown: '先复现，再判断要不要改代码',
}

/** 从错误文本里抠出 `path:line` 形式的文件，最多 limit 个。 */
export function extractFiles(error: string, limit = 6): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const pattern = /([A-Za-z]:)?[\\/]?[\w.@\-\\/]+\.[a-z]{1,4}:\d+/g
  for (const match of error.matchAll(pattern)) {
    const file = match[0].replace(/:\d+$/, '').replace(/\\/g, '/')
    if (file.length < 4 || seen.has(file)) continue
    seen.add(file)
    out.push(file)
    if (out.length >= limit) break
  }
  return out
}

/**
 * 引导性文本不是失败证据。策略拒绝、计划门提醒、未注册的工具名都是 harness
 * 在教模型「下一步怎么做」，不是运行时出错。把它们并列成「最近的失败调用」，
 * 会让人（和修复会话）照着去查一条根本没出错的调用：本机 8 条自愈记录全都
 * 被这种噪音占了第一条证据位。
 */
const GUIDANCE_EVIDENCE_PATTERN =
  /denied by policy|受保护路径|计划门|update_plan|unknown tool|not a recognised tool|unrecognized tool/i

/** 从按时间倒序的 evidence 里挑出真正的失败调用，最多 limit 条。 */
export function pickFailureEvidence(evidence: string[] = [], limit = 5): string[] {
  const out: string[] = []
  for (const item of evidence) {
    const text = normalizeHealError(item, 300)
    if (!text) continue
    if (GUIDANCE_EVIDENCE_PATTERN.test(text)) continue
    out.push(text)
    if (out.length >= limit) break
  }
  return out
}

/**
 * 没有模型时也能给出的诊断。它不假装知道根因：只把「哪一类、先做什么、
 * 证据是什么」摆清楚，让人和设备都看得懂。
 */
export function ruleDiagnose(error: unknown, kind: SelfHealKind, evidence: string[] = []): HealDiagnosis {
  const text = normalizeHealError(error)
  const picked = pickFailureEvidence(evidence, 1)[0]
  const first = picked ? `；最近的失败调用：${picked.slice(0, 160)}` : ''
  const diagnose = `按${kind}类失败处理：${text.slice(0, 200) || '错误信息为空'}${first}`
  const plan = [
    COMMAND_HINTS[kind],
    '最小改动修复：只改导致失败的那一处，不顺手重构无关代码',
    '改完必须重跑同一条命令，把输出贴进结论',
    '修不好就停下并说明卡在哪一步，不要反复试同类改法',
  ]
  return { diagnose, plan, files: extractFiles(text) }
}

/** 交给修复会话的指令。它替用户把边界说清楚，避免自愈顺手提交或发布。 */
export function buildHealPrompt(record: SelfHealRecord): string {
  const lines = [
    '【自愈】上一轮运行失败了，请定位并修复，然后重新验证。',
    '',
    `失败原文：${record.error}`,
    `诊断：${record.diagnose}`,
  ]
  if (record.files.length > 0) lines.push(`先看这些文件：${record.files.join('、')}`)
  if (record.evidence.length > 0) {
    lines.push('', '失败的工具调用：')
    for (const item of record.evidence.slice(0, 5)) lines.push(`- ${item}`)
  }
  lines.push('', '修复步骤：')
  record.plan.forEach((step, index) => lines.push(`${index + 1}. ${step}`))
  lines.push(
    '',
    '约束：',
    '- 只改与这次失败相关的代码；不要改无关文件，不要顺手重构。',
    '- 不要提交、不要发布、不要改写版本号，改动留在工作区让人看。',
    '- 修完必须真的跑一遍验证命令，并把输出作为结论证据；跑不通就说清楚卡点。',
    '',
    '最后用一段「自愈结论」说明：根因、改了哪几处、验证命令与结果、是否还有遗留风险。',
  )
  return lines.join('\n')
}

/** 同一工作区 + 同一句错误的指纹，用来做冷却去重。 */
export function healFingerprint(workspacePath: string, error: unknown): string {
  const compact = normalizeHealError(error, 240)
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '<ts>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\d+/g, '<n>')
    .toLowerCase()
  return `${workspacePath}|${compact}`
}

export const SELF_HEAL_STATUS_TEXT: Record<SelfHealStatus, string> = {
  pending: '待确认',
  running: '修复中',
  healed: '已修好',
  failed: '没修好',
  declined: '已忽略',
  skipped: '已跳过',
}

/**
 * 把最近的记录压成一段素材文本，供反思/自主优化引用。
 * 只取结论性内容（诊断、状态、结论），不带文件路径噪音。
 *
 * 同一指纹（工作区 + 同类错误）归并成一行：本机 8 条记录里同一种错误占满了
 * 所有位置，限量 6 条等于把素材浪费在重复行上，而且掩盖了「这不是新问题、
 * 而是同一个问题反复出现」这个关键事实。
 */
export function healSignalText(records: SelfHealRecord[], limit = 8): string {
  const groups = new Map<string, { record: SelfHealRecord; count: number; statuses: Map<SelfHealStatus, number> }>()
  for (const record of records) {
    const fingerprint = healFingerprint(record.workspacePath, record.error || record.diagnose)
    const group = groups.get(fingerprint)
    if (group) {
      group.count += 1
      group.statuses.set(record.status, (group.statuses.get(record.status) ?? 0) + 1)
      continue
    }
    groups.set(fingerprint, {
      record,
      count: 1,
      statuses: new Map([[record.status, 1]]),
    })
  }
  return [...groups.values()]
    .slice(0, limit)
    .map(({ record, count, statuses }) => {
      const statusText = [...statuses.entries()]
        .map(([status, n]) => (count > 1 ? `${SELF_HEAL_STATUS_TEXT[status]}×${n}` : SELF_HEAL_STATUS_TEXT[status]))
        .join(' / ')
      const repeats = count > 1 ? `（同一失败 ${count} 次）` : ''
      return (
        `- [${statusText}] ${record.kind}：${record.diagnose}${repeats}` +
        (record.outcome ? `（结论：${record.outcome}）` : '')
      )
    })
    .join('\n')
}

/**
 * 自愈闭环的汇总指标。原来面板只能逐条看，「提了 8 条、修好 0 条」这种事实
 * 得自己数；这里给出可引用的数字，供面板标题与反思素材使用。
 */
export interface HealOutcomeStats {
  total: number
  pending: number
  running: number
  healed: number
  failed: number
  declined: number
  skipped: number
  /** 已收卷（healed + failed）里修好的占比，四舍五入到百分比；无收卷时为 null。 */
  successRate: number | null
  /** 平均尝试次数，保留一位小数。 */
  averageAttempts: number
  /** 出现次数最多的失败指纹及其次数，用于回答「是不是同一个问题反复出」。 */
  repeats: Array<{ error: string; count: number }>
}

export function healOutcomeStats(records: SelfHealRecord[]): HealOutcomeStats {
  const stats: HealOutcomeStats = {
    total: records.length,
    pending: 0,
    running: 0,
    healed: 0,
    failed: 0,
    declined: 0,
    skipped: 0,
    successRate: null,
    averageAttempts: 0,
    repeats: [],
  }
  const byFingerprint = new Map<string, { error: string; count: number }>()
  let attempts = 0
  for (const record of records) {
    stats[record.status] += 1
    attempts += record.attempts
    const key = healFingerprint(record.workspacePath, record.error || record.diagnose)
    const group = byFingerprint.get(key)
    if (group) group.count += 1
    else byFingerprint.set(key, { error: normalizeHealError(record.error, 160), count: 1 })
  }
  const closed = stats.healed + stats.failed
  stats.successRate = closed === 0 ? null : Math.round((stats.healed / closed) * 100)
  stats.averageAttempts = records.length === 0 ? 0 : Math.round((attempts / records.length) * 10) / 10
  stats.repeats = [...byFingerprint.values()]
    .filter((group) => group.count > 1)
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
  return stats
}

export function isSelfHealStatus(value: unknown): value is SelfHealStatus {
  return (
    value === 'pending' ||
    value === 'running' ||
    value === 'healed' ||
    value === 'failed' ||
    value === 'declined' ||
    value === 'skipped'
  )
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

function textList(value: unknown, max: number, limit: number): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .slice(0, limit)
    .map((item) => item.slice(0, max))
}

/** 存档读回时的清洗：字段缺失就给默认值，越界的截断，整条不合法则丢弃。 */
export function sanitizeSelfHealRecord(value: unknown): SelfHealRecord | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const id = text(raw['id'], 80)
  const workspacePath = text(raw['workspacePath'], 400)
  if (!id || !workspacePath) return null
  const kind = raw['kind']
  const healKinds: SelfHealKind[] = ['test', 'build', 'type', 'lint', 'tool', 'runtime', 'unknown']
  return {
    id,
    at: text(raw['at'], 40) || new Date(0).toISOString(),
    workspacePath,
    workspace: text(raw['workspace'], 120) || workspacePath.split(/[\\/]/).pop() || workspacePath,
    sessionId: text(raw['sessionId'], 120),
    runId: text(raw['runId'], 120),
    error: text(raw['error'], 600),
    kind: healKinds.includes(kind as SelfHealKind) ? (kind as SelfHealKind) : 'unknown',
    diagnose: text(raw['diagnose'], 600),
    plan: textList(raw['plan'], 400, 8),
    files: textList(raw['files'], 400, 8),
    status: isSelfHealStatus(raw['status']) ? raw['status'] : 'pending',
    ...(text(raw['healSessionId'], 120) ? { healSessionId: text(raw['healSessionId'], 120) } : {}),
    attempts: typeof raw['attempts'] === 'number' && raw['attempts'] > 0 ? Math.floor(raw['attempts']) : 0,
    ...(text(raw['finishedAt'], 40) ? { finishedAt: text(raw['finishedAt'], 40) } : {}),
    ...(text(raw['outcome'], 600) ? { outcome: text(raw['outcome'], 600) } : {}),
    evidence: textList(raw['evidence'], 300, 6),
    source: raw['source'] === 'manual' ? 'manual' : 'runner',
  }
}
