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
/** hostId / sessionId 的上限：本机登记里的 id 都是短串，超过就是脏数据。 */
const HOST_REF_MAX = 64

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

/** 远程主机引用（hostId / sessionId）：非空字符串截断 64 字，其余一律丢弃。 */
function cleanHostRef(value: unknown): string {
  return cleanText(value, HOST_REF_MAX)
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
    const hostId = cleanHostRef(item['hostId'])
    const sessionId = cleanHostRef(item['sessionId'])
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
      ...(hostId ? { hostId } : {}),
      ...(hostId && sessionId ? { sessionId } : {}),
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
    const hostId = cleanHostRef(entry?.hostId)
    const sessionId = cleanHostRef(entry?.sessionId)
    items.push({
      id: ids[items.length] ?? `batch-${items.length + 1}`,
      index: items.length + 1,
      title: cleanText(entry?.title, TITLE_MAX) || `第 ${items.length + 1} 批`,
      content,
      ...(pages ? { pages } : {}),
      ...(hostId ? { hostId } : {}),
      ...(hostId && sessionId ? { sessionId } : {}),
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

/**
 * 在已有计划末尾追加批次，不碰已有条目。
 *
 * 为什么需要它：`plan_batches` 是全量替换，而一次调用的参数受输出上限约束——
 * 十几批的计划写成一次调用会被截断在 JSON 中间，于是「分几次提交」本应成立，
 * 但全量替换语义下第二次提交会抹掉第一次。补充只追加的语义后，「每批少写一点、
 * 分两次交」才是真的可行路径（jiangnanjinzu 会话 3d9ce94c 连撞六次截断）。
 *
 * 追加保留原有批次的 id / 序号 / 状态 / runId / 时间戳：正在跑的那一批不会
 * 因为后面补了几批而丢失归属。没有旧计划时等同于新建。
 */
export function appendBatchPlan(
  before: BatchPlan | null,
  input: BatchPlanInput,
  ids: string[],
  planId: string,
  at: string,
): BatchPlan | null {
  const existing = before?.items ?? []
  if (existing.length === 0) return buildBatchPlan(input, ids, planId, at)
  const appended: BatchItem[] = []
  for (const entry of Array.isArray(input.items) ? input.items : []) {
    if (existing.length + appended.length >= BATCH_LIMIT) break
    const content = cleanText(entry?.content, CONTENT_MAX)
    if (!content) continue
    const pages = cleanPages(entry?.pages)
    const hostId = cleanHostRef(entry?.hostId)
    const sessionId = cleanHostRef(entry?.sessionId)
    const index = existing.length + appended.length + 1
    appended.push({
      id: ids[appended.length] ?? `batch-${index}`,
      index,
      title: cleanText(entry?.title, TITLE_MAX) || `第 ${index} 批`,
      content,
      ...(pages ? { pages } : {}),
      ...(hostId ? { hostId } : {}),
      ...(hostId && sessionId ? { sessionId } : {}),
      status: 'pending',
    })
  }
  if (appended.length === 0) return null
  // 已经开始跑的链条不再由这次调用决定何时起飞：settle 本来就会推进下一批，
  // 再置一次 startOnSettle 只会让它提前动起来。
  const started = existing.some((item) => Boolean(item.runId) || item.status === 'done')
  // 追加只负责往末尾补批次，不负责把还没起飞的链条掐停：链条没开始时，
  // 旧标记与本次显式 true 只要有一个成立就保留（本次传 false 也不清掉旧标记）。
  // 反面案例 2026-12-15：D-客户端优化-2 先 startNow=true 建了 4 批，再 append
  // 4 批时顺手带 startNow=false，把待起飞标记清掉，8 批全部停在 pending。
  const startOnSettle = started
    ? before?.startOnSettle === true
    : input.startOnSettle === true || before?.startOnSettle === true
  return {
    id: before?.id ?? planId,
    createdAt: before?.createdAt ?? at,
    autoAdvance:
      input.autoAdvance === undefined ? before?.autoAdvance !== false : input.autoAdvance !== false,
    ...(startOnSettle ? { startOnSettle: true } : {}),
    items: [...existing, ...appended],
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

/**
 * 分批链是不是已经停住（再也没有 run 会自己结束来推进它）。
 *
 * 判据与服务端推进闸门对齐：
 * - 还有批次在跑：它结束时会走 settle 推进，链没停。
 * - 还有待跑批次且没有失败：autoAdvance 会把它接上，链也没停。
 * - 有待跑但有失败：失败中止不自动跨过，链停在这一批。
 *
 * 用来决定「该不该把整份分批结果挂到最后一批下面」：只挂最后一批，链还在自
 * 已往前走的时候不挂，否则十几批的任务每条结果下都挂一份越来越长的计划。
 */
export function batchChainStopped(plan: BatchPlan | null): boolean {
  if (!plan || plan.items.length === 0) return false
  if (plan.items.some((item) => item.status === 'running')) return false
  const failed = plan.items.some((item) => item.status === 'failed')
  if (failed) return true
  return !plan.items.some((item) => item.status === 'pending')
}

/**
 * 上一份分批计划还算不算这一轮的。
 *
 * 与「本轮计划」（main/agent/plan.ts 的 shouldResetPlan）同一口径：分批计划跟着
 * 创建它的那条指令记录走——真实用户的新指令开新回合，上一回合留下的批次（跑完
 * 的、停在半路的）都是历史，面板与手机端不该在新的一轮里继续挂着它。续跑
 * （control 消息：暂停后继续、步数用完的同批接力、未完成计划的自动续跑）沿用原
 * 计划；批次自己发出的下一批也不是新指令，那是这份计划在往下走。
 */
export function batchCarriesOver(userMessage: { control?: boolean } | null | undefined): boolean {
  return !userMessage || userMessage.control === true
}

export function shouldArchiveBatches(input: {
  plan: BatchPlan | null
  isReview?: boolean
  userMessage: { control?: boolean } | null | undefined
  /** 这一轮就是计划里某一批的运行（批次自己发出的指令），不是用户新开的活。 */
  batchRun?: boolean
}): boolean {
  const { plan } = input
  if (!plan || plan.items.length === 0) return false
  if (input.isReview) return false
  if (input.batchRun) return false
  return !batchCarriesOver(input.userMessage)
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
  /** 已收尾的批数（done + skipped）：折叠行上的 `x/N`，与进度条口径不同。 */
  finished: number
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
    finished: done + count('skipped'),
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
 * 返回 null。`replace=true` 只放宽「已完成批次被作废」，不能越过正在跑的批次。
 */
export function batchOverwriteRejection(
  before: BatchPlan | null,
  items: { title?: string; content: string }[],
  options: { replace?: boolean } = {},
): string | null {
  if (!before || before.items.length === 0) return null
  // 有 runId 的 running 才是「真在跑的那一批」：这一轮正是它的执行轮，
  // 重写会把「谁在跑」从盘上抹掉。只发出、还没 bind 的那一批不算——它的
  // runId 迁移逻辑仍照旧生效（下面「bind 之前重写」那条用例盖着）。
  // 这条判据放在 replace 之前：replace=true 是「显式重排」的逃生口，但不能
  // 越过在跑的批次把它的 runId 作废（settle 会找不到归属）。
  const running = before.items.find((item) => item.status === 'running' && Boolean(item.runId))
  if (running) {
    return (
      `拒绝重写整份分批计划：第 ${running.index} 批「${running.title}」正在跑，` +
      `重写会把它连同后面 ${Math.max(0, before.items.length - running.index)} 批一起作废。` +
      '这一轮只做本批指令里的内容；要往计划里补批次就用 append=true 只追加；' +
      '确实要整份重排，等它停下后再调一次（replace=true 也不能越过正在跑的批次）。'
    )
  }
  if (options.replace === true) return null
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
      '要往计划里补批次，带上 append=true 只追加（原有批次与进度都保留）；' +
      '确实要整份重排时带上 replace=true 再调一次（没有批次在跑时才允许）。'
    )
  }
  if (before.items.length >= 4 && items.length * 2 < before.items.length) {
    return (
      `拒绝重写整份分批计划：${before.items.length} 批被缩成 ${items.length} 批（不到一半），` +
      '后面的批次会整段消失。要补批次就用 append=true 只追加；确实要缩编时带上 replace=true 再调一次。'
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
export interface BatchDispatchTarget {
  /** true 表示这一批交给远程 Pilot 执行；false 表示本地执行。 */
  remote: boolean
  hostId?: string
  sessionId?: string
}

/**
 * 这一批在哪儿执行：带 hostId 就交给那台远程主机，否则留在本地。
 *
 * 只有 hostId 与 sessionId 成对时 sessionId 才有意义：单独一个 sessionId
 * 说明不了是哪台机器，按无效丢弃，避免把本地会话 id 当成远程会话发出去。
 */
export function batchDispatchTarget(item: Pick<BatchItem, 'hostId' | 'sessionId'>): BatchDispatchTarget {
  const hostId = cleanHostRef(item.hostId)
  if (!hostId) return { remote: false }
  const sessionId = cleanHostRef(item.sessionId)
  return { remote: true, hostId, ...(sessionId ? { sessionId } : {}) }
}

export interface BatchShardStats {
  total: number
  local: number
  remote: number
  /** 每台远程主机各领几批；key 是 hostId。 */
  byHost: Record<string, number>
}

/** 分片统计：一份计划里本地跑几批、每台远程主机各领几批。 */
export function batchShardStats(plan: BatchPlan | null): BatchShardStats {
  const stats: BatchShardStats = { total: 0, local: 0, remote: 0, byHost: {} }
  for (const item of plan?.items ?? []) {
    stats.total += 1
    const target = batchDispatchTarget(item)
    if (!target.remote || !target.hostId) {
      stats.local += 1
      continue
    }
    stats.remote += 1
    stats.byHost[target.hostId] = (stats.byHost[target.hostId] ?? 0) + 1
  }
  return stats
}

/**
 * 批次清单文件：落在会话工作区的 `.pilot/batches/` 下，不进 git。
 *
 * 为什么要有它：分批计划原来只活在批次面板里，用户和后续批次都看不到
 * 「这份计划一共哪几批」。写成工作区里的一份 Markdown，面板之外也能打开。
 */
export const BATCH_MANIFEST_DIR = '.pilot/batches'
const MANIFEST_SNIPPET_MAX = 120

/** 把计划 id 清洗成安全文件名：UUID 原样保留，非法字符换成 -，空则回退到创建时间。 */
function manifestStem(plan: Pick<BatchPlan, 'id' | 'createdAt'>): string {
  const raw = cleanText(plan.id, 120) || cleanText(plan.createdAt, 40)
  const safe = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return safe || 'plan'
}

/** 清单文件相对会话工作区的路径：`.pilot/batches/<planId 或时间>.md`。 */
export function batchManifestRelPath(plan: Pick<BatchPlan, 'id' | 'createdAt'>): string {
  return `${BATCH_MANIFEST_DIR}/${manifestStem(plan)}.md`
}

/** 一批指令的首行摘要：换行与连续空白压成一个空格，最长 limit 字（截断时末尾保留省略号）。 */
export function batchContentDigest(content: string, limit = MANIFEST_SNIPPET_MAX): string {
  const flat = typeof content === 'string' ? content.replace(/\s+/g, ' ').trim() : ''
  const max = Math.max(1, limit)
  if (flat.length <= max) return flat
  return `${flat.slice(0, max - 1)}…`
}

/** 表格单元格：去掉换行并转义竖线，避免把一行拆成两列。 */
function manifestCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
}

/**
 * 整份分批计划的逐项清单（Markdown）：标题、总批数，每批一行
 * 「序号 | 标题 | 首行摘要（限 120 字）| pages」。纯函数，便于单测。
 */
export function batchPlanManifest(plan: BatchPlan): string {
  const total = plan.items.length
  const lines: string[] = [
    `# 分批计划清单（共 ${total} 批）`,
    '',
    `- 计划：${plan.id || '(未命名)'}`,
    `- 创建：${plan.createdAt || '—'}`,
    `- 清单文件：${batchManifestRelPath(plan)}`,
    '',
    '| 序号 | 标题 | 首行摘要 | pages |',
    '| --- | --- | --- | --- |',
  ]
  for (const item of plan.items) {
    const pages = (item.pages ?? []).map(manifestCell).join(', ') || '—'
    lines.push(
      `| ${item.index} | ${manifestCell(item.title)} | ${manifestCell(batchContentDigest(item.content))} | ${pages} |`,
    )
  }
  lines.push('')
  return lines.join('\n')
}

export function batchContextPreamble(plan: BatchPlan, item: BatchItem): string {
  const total = plan.items.length
  const done = plan.items.filter((entry) => entry.status === 'done').length
  const rest = plan.items.filter(
    (entry) => entry.index > item.index && entry.status !== 'done' && entry.status !== 'skipped',
  ).length
  const target = batchDispatchTarget(item)
  return [
    `【分批计划 · 第 ${item.index}/${total} 批：${item.title}】`,
    done > 0 ? `已完成 ${done} 批，本批之后还有 ${rest} 批按顺序执行。` : `本批之后还有 ${rest} 批按顺序执行。`,
    `完整清单：${batchManifestRelPath(plan)}（共 ${total} 批）`,
    '本批只执行下面这一段指令；计划已经建好，不要调用 plan_batches 重建整份计划——重建会作废后面的批次和已有进度。',
    ...(target.remote && target.hostId
      ? [
          `本批指定交给远程 Pilot 执行：调用 remote_pilot action=dispatch 并带上 hostId=${target.hostId}${target.sessionId ? `、sessionId=${target.sessionId}` : ''}，把下面这一段指令原样交给那台远程主机执行；不要再调用 plan_batches，也不要在本地直接执行本批。`,
        ]
      : []),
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

/**
 * 分批链没跑完时，用户的排队任务要不要让行。
 *
 * 判据要与 batches.settle 的推进闸门一致，否则会出现两种相反的坏结果：
 * - 判得比 settle 宽（例如不看 autoAdvance）：用户关掉了自动推进，排队任务却被
 *   一个永远不会自跑的链挡住，只能干等。
 * - 判得比 settle 严：链已经停住（某一批失败、或 startNext 被会话忙拒掉后把那一批
 *   退回 pending），排队任务还继续让行，队列与批次一起饿死：此时没有任何 run 能
 *   结束来再次触发推进，界面上只剩一条永远不动的排队任务。
 *
 * 所以判据是：链已经启动（有 runId、有 running、刚武装、或「计划建好就等这一轮
 * 收尾起飞」的 startOnSettle），且还有待跑批次。建好却一直没点开始的计划
 * （全部 pending、无 runId）不算在跑，不能拿它搪塞用户的排队任务。
 *
 * 停住的出口不在这里猜，而在 batches.startNext：它真的没能把批次跑起来时
 * 会把自动推进关掉（面板上看得到），本函数随之返回 false，队列接手。
 *
 * paused 同理：用户按了暂停，显式意图优先，队列与批次都不该自己跑。
 */
export function batchHoldsQueue(
  plan: BatchPlan | null,
  state: { paused: boolean; armed?: boolean },
): boolean {
  if (!plan || plan.items.length === 0) return false
  if (plan.autoAdvance === false) return false
  if (state.paused) return false
  if (plan.items.some((item) => item.status === 'failed')) return false
  if (!plan.items.some((item) => item.status === 'pending')) return false
  const started =
    state.armed === true ||
    plan.startOnSettle === true ||
    plan.items.some((item) => item.status === 'running' || Boolean(item.runId))
  return started
}
