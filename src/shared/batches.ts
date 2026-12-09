/**
 * 分批计划的纯函数层：归一、结算、找下一批、算进度。
 *
 * 不读文件、不碰 Electron，因此 store（落盘）、主进程控制器（自动推进）和
 * 单测共用同一套判据。批次运行的副作用留在调用方。
 */
import type {
  BatchItem,
  BatchPlan,
  BatchPlanInput,
  BatchStatus,
} from './types'

/** 一条计划最多多少批：十几批是真实项目量级，40 留出余量又不至于误建巨大计划。 */
export const BATCH_LIMIT = 40
const TITLE_MAX = 80
const CONTENT_MAX = 12_000
const PAGES_MAX = 120
const PAGE_NAME_MAX = 120

const STATUSES: BatchStatus[] = ['pending', 'running', 'done', 'failed', 'skipped']

/** 一次运行的结果，来自 StepBudget / runner 的 finalStatus。 */
export type BatchOutcome =
  | 'completed'
  | 'failed'
  | 'max_steps'
  | 'paused'
  | 'cancelled'
  | 'interrupted'

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim().slice(0, max) : ''
}

function cleanPages(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const pages = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim().slice(0, PAGE_NAME_MAX))
    .filter(Boolean)
    .slice(0, PAGES_MAX)
  return pages.length > 0 ? pages : undefined
}

function cleanStatus(value: unknown): BatchStatus {
  return STATUSES.includes(value as BatchStatus) ? (value as BatchStatus) : 'pending'
}

/**
 * 把磁盘上读回来的未知 JSON 收敛成一份计划。
 *
 * 两条会让界面说谎的规则在这里收口：
 * - `running` 归回 `pending`：进程已经重启，没有谁在跑它了。
 * - 没有指令的条目直接丢掉：它永远跑不起来，留着只会让「还剩 3 批」骗人。
 */
export function sanitizeBatchPlan(raw: unknown): BatchPlan | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const rawItems = Array.isArray(record['items']) ? record['items'] : []
  const items: BatchItem[] = []
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    const content = cleanText(item['content'], CONTENT_MAX)
    if (!content) continue
    const id = cleanText(item['id'], 120) || `batch-${items.length + 1}`
    const status = cleanStatus(item['status'])
    const startedAt = cleanText(item['startedAt'], 40)
    const finishedAt = cleanText(item['finishedAt'], 40)
    const runId = cleanText(item['runId'], 120)
    const note = cleanText(item['note'], 300)
    items.push({
      id,
      index: items.length + 1,
      title: cleanText(item['title'], TITLE_MAX) || `第 ${items.length + 1} 批`,
      content,
      ...(cleanPages(item['pages']) ? { pages: cleanPages(item['pages']) } : {}),
      // 重启后没人还在跑：把 running 放回 pending，重试按钮才有意义。
      status: status === 'running' ? 'pending' : status,
      ...(startedAt && status !== 'running' ? { startedAt } : {}),
      ...(finishedAt ? { finishedAt } : {}),
      ...(runId ? { runId } : {}),
      ...(note ? { note } : {}),
    })
    if (items.length >= BATCH_LIMIT) break
  }
  if (items.length === 0) return null
  return {
    id: cleanText(record['id'], 120) || 'plan',
    createdAt: cleanText(record['createdAt'], 40) || new Date(0).toISOString(),
    autoAdvance: record['autoAdvance'] !== false,
    // 待起飞标记同样要读回来：只写不读等于重启即丢，计划就再也起不来。
    ...(record['startOnSettle'] === true ? { startOnSettle: true } : {}),
    items,
  }
}

/** 新建计划：id 与时间由调用方给，序号按传入顺序重排。 */
export function buildBatchPlan(
  input: BatchPlanInput,
  ids: string[],
  planId: string,
  at: string,
): BatchPlan | null {
  const items: BatchItem[] = []
  for (const entry of Array.isArray(input.items) ? input.items : []) {
    const content = cleanText(entry?.content, CONTENT_MAX)
    if (!content) continue
    const pages = cleanPages(entry?.pages)
    items.push({
      id: ids[items.length] ?? `batch-${items.length + 1}`,
      index: items.length + 1,
      title: cleanText(entry?.title, TITLE_MAX) || `第 ${items.length + 1} 批`,
      content,
      ...(pages ? { pages } : {}),
      status: 'pending',
    })
    if (items.length >= BATCH_LIMIT) break
  }
  if (items.length === 0) return null
  return {
    id: planId,
    createdAt: at,
    autoAdvance: input.autoAdvance !== false,
    ...(input.startOnSettle ? { startOnSettle: true } : {}),
    items,
  }
}

export interface BatchSettlement {
  plan: BatchPlan
  /** 是否真的改了东西：没匹配到批次时调用方不该广播、也不该推进。 */
  changed: boolean
  settled: BatchItem | null
}

/**
 * 一次运行结束后结算它对应的批次。
 *
 * 判定口径：
 * - completed → done
 * - max_steps / failed → failed（这一批没做完，停下等人决定，不自动跳下一批）
 * - paused / cancelled / interrupted → 回到 pending（用户主动停，不算做错）
 *
 * `runId` 传 undefined 表示调用方不知道是哪一次运行：这种情况下只匹配
 * 「正在跑且还没绑定 runId」的批次，不会误伤用户手动发起的对话。
 */
export function settleBatch(
  plan: BatchPlan,
  runId: string | undefined,
  outcome: BatchOutcome,
  at: string,
): BatchSettlement {
  const target = plan.items.find(
    (item) =>
      item.status === 'running' && (runId === undefined ? !item.runId : item.runId === runId),
  )
  if (!target) return { plan, changed: false, settled: null }

  const next = (patch: Partial<BatchItem>): BatchPlan => ({
    ...plan,
    items: plan.items.map((item) => (item.id === target.id ? { ...item, ...patch } : item)),
  })

  if (outcome === 'completed') {
    return {
      plan: next({ status: 'done', finishedAt: at }),
      changed: true,
      settled: { ...target, status: 'done', finishedAt: at },
    }
  }
  if (outcome === 'max_steps') {
    const note = '步数上限已用完，这一批没做完；可以重试，或拆小后重排'
    return {
      plan: next({ status: 'failed', finishedAt: at, note }),
      changed: true,
      settled: { ...target, status: 'failed', finishedAt: at, note },
    }
  }
  if (outcome === 'failed') {
    const note = '这一轮以失败结束，修好原因后重试这一批'
    return {
      plan: next({ status: 'failed', finishedAt: at, note }),
      changed: true,
      settled: { ...target, status: 'failed', finishedAt: at, note },
    }
  }
  // paused / cancelled / interrupted：用户或进程停的，这一批退回待跑。
  const note = '被中断，这一批还没跑完'
  return {
    plan: next({ status: 'pending', finishedAt: undefined, note }),
    changed: true,
    settled: { ...target, status: 'pending', finishedAt: undefined, note },
  }
}

/** 第一个还能跑的批次：pending 优先。 */
export function nextPendingBatch(plan: BatchPlan | null): BatchItem | null {
  if (!plan) return null
  return plan.items.find((item) => item.status === 'pending') ?? null
}

export interface BatchProgress {
  total: number
  done: number
  failed: number
  skipped: number
  pending: number
  running: number
  /** 正在跑的那一批序号（1 起），没有则为 0。 */
  currentIndex: number
  /** 已完成比例 0..1，只算 done；失败与跳过不算完成。 */
  ratio: number
}

export function batchProgress(plan: BatchPlan | null): BatchProgress {
  const items = plan?.items ?? []
  const count = (status: BatchStatus): number => items.filter((item) => item.status === status).length
  const done = count('done')
  const running = items.find((item) => item.status === 'running')
  return {
    total: items.length,
    done,
    failed: count('failed'),
    skipped: count('skipped'),
    pending: count('pending'),
    running: count('running'),
    currentIndex: running?.index ?? 0,
    ratio: items.length > 0 ? done / items.length : 0,
  }
}

/**
 * 建计划时用了 startNow=false 时写在第一批上的说明。
 *
 * 这段文案是 resumeTarget 的判据之一（「等人点」与「标记被吃掉」的唯一区分），
 * 写入与判定必须共用同一个常量，否则改一次措辞就会让等人点的计划在重启后被
 * 自动跑起来。
 */
export const START_NOW_FALSE_NOTE =
  '计划已保存但不会自动启动：建计划时用了 startNow=false（等用户手点）。点「开始下一批」开始，或让它用默认 startNow=true 重建计划'

/**
 * 重启后该自动接上哪一批。
 *
 * 关窗、重启、隔天回来之后，计划停在 pending 上就是「分批」和「人工接力」的
 * 分界：不接上，十几批要人守十几轮。但也不能无条件接：
 * - 用户关过自动推进（autoAdvance=false）：节奏由他自己控。
 * - 有失败批：失败要人先看一眼，自动往下跑很可能连着踩同一个坑。
 * - 从没跑过（没有任何批次带上 runId）：这是刚拆好、还没开始的一份计划，
 *   开机自动点「开始」等于替用户做决定。
 */
export function resumeTarget(
  plan: BatchPlan | null,
  state: { paused: boolean; running: boolean },
): BatchItem | null {
  if (!plan || plan.items.length === 0) return null
  if (plan.autoAdvance === false) return null
  if (state.paused || state.running) return null
  if (plan.items.some((item) => item.status === 'failed' || item.status === 'running')) {
    return null
  }
  const neverStarted = !plan.items.some((item) => Boolean(item.runId) || item.status === 'done')
  if (neverStarted && plan.startOnSettle !== true) {
    // 标记已经不在了、却一批都没跑过：只有一种来源是「用户的选择」——建计划时
    // 用了 startNow=false，settle 会把 START_NOW_FALSE_NOTE 写到第一批上说明在
    // 等人点。没有这句说明，就是标记被吃掉的坏状态：旧版 startNext 先清标记再
    // 判「会话还忙」，用户在跑着的时候点一下，整份计划就再也不会起飞
    // （jiangnanjinzu 会话 95dc14ab 就是这样停在 3 批全 pending）。
    const first = plan.items[0]
    const waitingForUser = typeof first?.note === 'string' && first.note.includes('startNow=false')
    if (waitingForUser) return null
  }
  return nextPendingBatch(plan)
}

/**
 * 重写整份批次计划前的机械守卫。
 *
 * `setBatches` 是全量替换：旧计划连同已完成、在跑的批次一起作废。2026-12-08 的
 * 江南金租会话就是这样丢掉 26 批里的 23 批——B01 跑完后，B02 那一轮的 run 只看
 * 得到自己那一段指令，按「这个任务要拆批」又建了一份 3 批的计划，工具回一句
 * "Saved a batch plan with 3 batch(es)"，原计划就被抹平了，面板与模型都看不出。
 *
 * 判据只认盘上的状态，不认模型的自述：返回拒绝理由（直接给模型看），可重写时
 * 返回 null。`replace=true` 是唯一的逃生口，且必须由调用方显式给出。
 */
export function batchOverwriteRejection(
  before: BatchPlan | null,
  items: { title?: string; content: string }[],
  options: { replace?: boolean } = {},
): string | null {
  if (!before || before.items.length === 0) return null
  if (options.replace === true) return null
  // 有 runId 的 running 才是「真在跑的那一批」：这一轮正是它的执行轮，
  // 重写会把「谁在跑」从盘上抹掉。只发出、还没 bind 的那一批不算——它的
  // runId 迁移逻辑仍照旧生效（下面「bind 之前重写」那条用例盖着）。
  const running = before.items.find((item) => item.status === 'running' && Boolean(item.runId))
  if (running) {
    return (
      `拒绝重写整份分批计划：第 ${running.index} 批「${running.title}」正在跑，` +
      `重写会把它连同后面 ${Math.max(0, before.items.length - running.index)} 批一起作废。` +
      '这一轮只做本批指令里的内容；确实要整份重排，等它停下后带上 replace=true 再调一次。'
    )
  }
  const recorded = before.items.filter(
    (item) =>
      item.status === 'done' ||
      item.status === 'failed' ||
      item.status === 'skipped' ||
      Boolean(item.runId),
  )
  const titles = new Set(items.map((entry) => (entry.title ?? '').trim()).filter(Boolean))
  const lost = recorded.filter((item) => {
    const title = item.title.trim()
    // 没有标题的条目只能按数量判：条目变少就当作被抹掉了。
    return title ? !titles.has(title) : items.length < before.items.length
  })
  if (lost.length > 0) {
    return (
      `拒绝重写整份分批计划：现有 ${before.items.length} 批里有 ${lost.length} 批已经有记录` +
      `（例如「${lost[0]?.title ?? '未命名'}」），这份 ${items.length} 批的新计划会把它们和进度一起作废。` +
      '要调整就保留原有批次、只加不删；确实要整份重排时带上 replace=true 再调一次。'
    )
  }
  if (before.items.length >= 4 && items.length * 2 < before.items.length) {
    return (
      `拒绝重写整份分批计划：${before.items.length} 批被缩成 ${items.length} 批（不到一半），` +
      '后面的批次会整段消失。保留原有批次、只加不删；确实要缩编时带上 replace=true 再调一次。'
    )
  }
  return null
}

/**
 * 批次运行时加在指令前面的定位说明。
 *
 * 批次是独立 run：它只看得到自己那一段 content，看不到「这是 26 批里的第 2 批、
 * 后面还有 24 批」。缺了这句，模型会把整份计划当成只包含本批，于是又去
 * plan_batches 重建——江南金租会话 26 批变 3 批正是这样发生的。
 */
export function batchContextPreamble(plan: BatchPlan, item: BatchItem): string {
  const total = plan.items.length
  const done = plan.items.filter((entry) => entry.status === 'done').length
  const rest = plan.items.filter(
    (entry) => entry.index > item.index && entry.status !== 'done' && entry.status !== 'skipped',
  ).length
  return [
    `【分批计划 · 第 ${item.index}/${total} 批：${item.title}】`,
    done > 0 ? `已完成 ${done} 批，本批之后还有 ${rest} 批按顺序执行。` : `本批之后还有 ${rest} 批按顺序执行。`,
    '本批只执行下面这一段指令；计划已经建好，不要调用 plan_batches 重建整份计划——重建会作废后面的批次和已有进度。',
    '本批做不完就按本批范围收尾，并在结尾写明还差什么；推进下一批由主进程负责。',
    '',
    '—— 以下是本批指令 ——',
    '',
  ].join('\n')
}

/** 计划是否已经没有任何可推进的批次（全部 done/failed/skipped 之一）。 */
export function batchPlanSettled(plan: BatchPlan | null): boolean {
  if (!plan || plan.items.length === 0) return true
  return plan.items.every((item) => item.status === 'done' || item.status === 'skipped')
}
