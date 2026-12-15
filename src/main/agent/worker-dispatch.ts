// 控制面派的单要落到「目标工作区里的一条执行会话」。
//
// 专员的对话会话是控制面：长任务在这里跑会把对话堵住（用户下一句只能排队），
// 所以派单不是「在当前会话自己干」，而是三步：
//   1. 目标工作区必须是已打开的（没打开就先注册，相当于替用户点了一次「打开工作区」）；
//   2. 在那条工作区里挑一条会话：已有且空闲的优先复用，全都繁忙就排队，
//      一条会话都没有才新建；
//   3. 把任务正文发进去，编排层再给对话旁的看板留一条派单记录。
//
// 选会话的规则是纯函数（`dispatchTitleScore` / `pickReusableSession` / `pickDispatchSession`），
// 单测能直接喂一组候选；文件里唯一会动状态的是 `dispatchWorkerTask`，它的依赖全部由调用方注入。
import { resolve } from 'node:path'
import type { SpecialistCapacity } from '../../shared/types'

/** 一条可以接活的会话：调用方负责先排除专员自己的工作台与评审会话。 */
export interface WorkerSessionCandidate {
  id: string
  title: string
  /** ISO 时间；分数相同时取更新的那条。 */
  updatedAt?: string
  /** 正在跑：允许排队（run 结束后接着执行），但回执要说明。 */
  running?: boolean
}

export interface DispatchWorkerRequest {
  /** 任务正文：交给执行会话原样发出，不在控制面截断语义。 */
  text: string
  /**
   * 目标工作区绝对路径。省略时由派单自己按任务内容在已知工作区里选：
   * 已有「同一件事」的会话优先，其次工作区名/路径命中任务，都对不上才落到
   * 专员自己的主仓库/工位。显式给了就只在那一个工作区里落，不再猜。
   */
  workspacePath?: string
  /**
   * 显式指定落点会话；省略就按 `pickDispatchSession` 挑：该工作区里已有且空闲
   * 的会话优先，全都繁忙就排队，一条会话都没有才新建。
   */
  sessionId?: string
  /** 新建会话时的标题；省略取任务首行前 40 字。 */
  title?: string
}

export interface DispatchWorkerResult {
  sessionId: string
  workspacePath: string
  sessionTitle: string
  /** true = 为这次派单新建了一条会话。 */
  created: boolean
  /** 落点会话正在跑别的任务，这条已排队。 */
  running: boolean
  /** 目标工作区是怎么定下来的，回执拿它解释「为什么落在这里」。 */
  chosenBy?: DispatchWorkspaceReason
  /** 落点会话是怎么定下来的；显式给了 sessionId 时没有这一项。 */
  reuse?: DispatchSessionReason
  /**
   * true = 专员没有余量，这条只登记成了排队项，还没落到任何会话。
   * 此时 sessionId / workspacePath / sessionTitle 全是空串，调用方不能拿它们去找会话。
   */
  queued?: boolean
  /** 这一次派单（或排队）之后专员的余量快照，回执用它向用户交代资源情况。 */
  capacity?: SpecialistCapacity
}

/** 一个可以接派单的工作区：显示名 + 路径 + 它下面能接活的会话。 */
export interface DispatchWorkspaceCandidate {
  path: string
  name: string
  sessions: WorkerSessionCandidate[]
  /** 专员自己的主仓库 / 专员工位：任务对不上任何工作区时的默认落点。 */
  preferred?: boolean
}

/** 目标工作区是怎么定下来的。 */
export type DispatchWorkspaceReason =
  /** 调用方显式给了 workspacePath。 */
  | 'explicit'
  /** 该工作区里已有「同一件事」的会话。 */
  | 'session'
  /** 工作区名或路径命中了任务文本。 */
  | 'path'
  /** 都不命中，落到专员自己的主仓库 / 工位。 */
  | 'preferred'
  /** 只有一个工作区可用。 */
  | 'only'

export interface DispatchWorkspaceChoice {
  workspace: DispatchWorkspaceCandidate
  /** 该工作区里能直接复用的会话；null = 需要新建。 */
  session: WorkerSessionCandidate | null
  score: number
  why: DispatchWorkspaceReason
}

/** 落点会话是怎么定下来的。 */
export type DispatchSessionReason =
  /** 该会话空闲，且标题说的就是这件事。 */
  | 'title'
  /** 该会话空闲，但标题对不上——仍然复用它，不再新开一条。 */
  | 'idle'
  /** 该工作区里的会话都在跑：挑最合适的一条排队。 */
  | 'busy'

export interface DispatchSessionChoice {
  session: WorkerSessionCandidate
  reason: DispatchSessionReason
  /** true = 那条会话正在跑别的任务，这条消息排在它后面。 */
  queued: boolean
}

export interface DispatchWorkerDeps {
  /** 目标工作区没打开就先注册；返回真实路径与显示名。 */
  ensureWorkspace(rawPath: string): Promise<{ path: string; name: string }>
  /**
   * 可以派活的工作区（已经按专员范围过滤过）。派单要自己选目标工作区时读它。
   * `preferred` 标在专员自己的主仓库/工位上：任务对不上任何工作区时落那里。
   */
  workspaces(): DispatchWorkspaceCandidate[]
  /** 目标工作区里已有的会话（调用方不做过滤，这里按 id 排除专员会话）。 */
  sessions(workspacePath: string): WorkerSessionCandidate[]
  session(id: string): { id: string; title: string; workspacePath: string; running: boolean } | null
  createSession(workspacePath: string, title: string): Promise<{ id: string; title: string }>
  /** 真实实现是 runner.sendMessage(id, content, 'queue')。 */
  send(sessionId: string, content: string): Promise<void>
  /** 这条会话是不是某个专员自己的工作台（控制面）——是就不能塞任务。 */
  isSpecialistSession(sessionId: string): boolean
}

/** 任务正文的长度上限：与会话队列的内容上限同一量级，超出截断而不是整条失败。 */
export const WORKER_CONTENT_LIMIT = 4000

/** 复用会话的最小命中数：一个词相同就复用会把它塞进不相干的会话。 */
export const MIN_REUSE_SCORE = 3

/** 复用会话的最小命中比例：标题里只有一小段对得上也不算同一条任务。 */
export const MIN_REUSE_RATIO = 0.5

/** 新会话标题取任务首行，超出这个长度截断。 */
export const WORKER_TITLE_LIMIT = 40

/** Windows 路径大小写不敏感；其它平台按原样比。 */
export function sameDispatchPath(left: string, right: string): boolean {
  if (!left || !right) return false
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * 切词：英文/数字取整词，中文按两字滑窗。
 *
 * 不引分词库：派单只用来判「标题和这次任务说的是不是同一件事」，两字滑窗已经够，
 * 而中文按词精确切分需要词典，会把这个判断变成一次依赖升级。
 */
function titleTokens(title: string): string[] {
  const text = title.toLowerCase()
  const tokens = new Set<string>()
  for (const match of text.matchAll(/[a-z0-9][a-z0-9_-]{2,}/g)) tokens.add(match[0])
  for (const match of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0]
    for (let index = 0; index + 2 <= run.length; index += 1) {
      tokens.add(run.slice(index, index + 2))
    }
  }
  return [...tokens]
}

/** 任务正文里命中了标题多少个词。0 表示两句话不是同一件事。 */
export function dispatchTitleScore(taskText: string, title: string): number {
  const tokens = titleTokens(title)
  if (tokens.length === 0) return 0
  const haystack = taskText.toLowerCase()
  let hits = 0
  for (const token of tokens) if (haystack.includes(token)) hits += 1
  return hits
}

function newer(left: WorkerSessionCandidate, right: WorkerSessionCandidate): boolean {
  return (left.updatedAt ?? '') > (right.updatedAt ?? '')
}

/** 最近更新的一条：同为「空闲」时，用户刚用过的那条上下文最热。 */
function freshest(sessions: WorkerSessionCandidate[]): WorkerSessionCandidate | null {
  let best: WorkerSessionCandidate | null = null
  for (const session of sessions) {
    if (!best || newer(session, best)) best = session
  }
  return best
}

/**
 * 在目标工作区里挑一条「说的就是这件事」的会话。
 *
 * 返回 null 表示没有可信的落点，调用方会新建一条——新建比塞进一条不相干的会话安全：
 * 用户打开那条会话时，看到的是自己的上下文里多了一段不属于它的任务。
 */
export function pickReusableSession(
  taskText: string,
  sessions: WorkerSessionCandidate[],
): WorkerSessionCandidate | null {
  let best: { session: WorkerSessionCandidate; score: number } | null = null
  for (const session of sessions) {
    const tokens = titleTokens(session.title).length
    if (tokens === 0) continue
    const score = dispatchTitleScore(taskText, session.title)
    if (score < Math.min(MIN_REUSE_SCORE, tokens)) continue
    if (score / tokens < MIN_REUSE_RATIO) continue
    if (!best || score > best.score || (score === best.score && newer(session, best.session))) {
      best = { session, score }
    }
  }
  return best?.session ?? null
}

/**
 * 空闲为上的落点选择：已有且空闲的会话优先，没有会话才新建，全忙则排队。
 *
 * 为什么要先空闲再标题：按标题精确匹配时，几乎每条新任务都对不上任何旧标题，
 * 于是每次派单都新开一条会话，同一个工作区很快堆成一列只跑过一次的会话。用户的
 * 要求是「在对应工作区已有且空闲的会话里执行」，所以空闲是硬条件，标题匹配只用来
 * 在几条空闲会话之间排序：
 *   1. 空闲 + 标题对得上 → 复用（`title`）；
 *   2. 有空闲但对不上 → 复用最近更新的那条（`idle`），不新开；
 *   3. 全都繁忙 → 挑标题对得上的（否则最近更新的）排进去（`busy`，回执要说清在等）；
 *   4. 一条会话都没有 → null，调用方新建。
 */
export function pickDispatchSession(
  taskText: string,
  sessions: WorkerSessionCandidate[],
): DispatchSessionChoice | null {
  const idle = sessions.filter((session) => session.running !== true)
  const titledIdle = pickReusableSession(taskText, idle)
  if (titledIdle) return { session: titledIdle, reason: 'title', queued: false }
  const anyIdle = freshest(idle)
  if (anyIdle) return { session: anyIdle, reason: 'idle', queued: false }
  const busy = pickReusableSession(taskText, sessions) ?? freshest(sessions)
  if (busy) return { session: busy, reason: 'busy', queued: true }
  return null
}

/**
 * 一条工作区与这条任务有多对得上。
 *
 * 两个信号：该工作区里已经有「同一件事」的会话（最强——说明这个任务本来就
 * 长在这里），以及任务文本里提到了这个工作区的名字或路径片段。
 */
export function dispatchWorkspaceScore(
  taskText: string,
  workspace: DispatchWorkspaceCandidate,
): number {
  const haystack = taskText.toLowerCase()
  let score = 0
  // 整名命中优先：中文工作区名通常是两三个字（「营销后台」），两字滑窗切出来的
  // token 长度恒为 2，用下面的长度门槛永远命中不了，所以整段比一次。
  const name = workspace.name.trim().toLowerCase()
  if (name.length >= 2 && haystack.includes(name)) {
    score += 4
  } else {
    for (const token of titleTokens(workspace.name)) {
      if (token.length >= 4 && haystack.includes(token)) score += 2
    }
  }
  for (const segment of workspace.path.split(/[\\/]+/)) {
    const token = segment.toLowerCase()
    if (token.length >= 4 && haystack.includes(token)) score += 2
  }
  const reuse = pickReusableSession(taskText, workspace.sessions)
  if (reuse) score += MIN_REUSE_SCORE + dispatchTitleScore(taskText, reuse.title)
  return score
}

/**
 * 按任务内容选目标工作区（以及能直接复用的会话）。
 *
 * 顺序：命中任务的最高分工作区 → 专员自己的主仓库/工位 → 唯一一个工作区。
 * 多个工作区都没命中时返回 null：替用户在两个仓库之间猜一个，比让模型先问一句更错。
 */
export function pickDispatchWorkspace(
  taskText: string,
  candidates: DispatchWorkspaceCandidate[],
): DispatchWorkspaceChoice | null {
  if (candidates.length === 0) return null
  const ranked = candidates
    .map((workspace) => ({ workspace, score: dispatchWorkspaceScore(taskText, workspace) }))
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score
      return Number(Boolean(right.workspace.preferred)) - Number(Boolean(left.workspace.preferred))
    })
  const top = ranked[0]
  if (!top) return null
  if (top.score > 0) {
    const session = pickReusableSession(taskText, top.workspace.sessions)
    return {
      workspace: top.workspace,
      session,
      score: top.score,
      why: session ? 'session' : 'path',
    }
  }
  const preferred = candidates.find((workspace) => workspace.preferred)
  if (preferred) {
    return {
      workspace: preferred,
      session: pickReusableSession(taskText, preferred.sessions),
      score: 0,
      why: 'preferred',
    }
  }
  if (candidates.length === 1) {
    const only = candidates[0]!
    return { workspace: only, session: pickReusableSession(taskText, only.sessions), score: 0, why: 'only' }
  }
  return null
}

/** 新建会话的标题：任务首行，去掉换行与多余空白。 */
export function workerSessionTitle(text: string): string {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim()) ?? ''
  const cleaned = firstLine.replace(/\s+/g, ' ').trim()
  if (!cleaned) return '派单任务'
  return cleaned.length <= WORKER_TITLE_LIMIT
    ? cleaned
    : `${cleaned.slice(0, WORKER_TITLE_LIMIT - 1)}…`
}

/** 把任务正文整成一条消息：压掉换行以外的排版噪音，超长截断。 */
export function workerTaskContent(text: string): string {
  return text.replace(/\r\n/g, '\n').trim().slice(0, WORKER_CONTENT_LIMIT)
}

/**
 * 派单：选目标工作区 → 选/建一条执行会话 → 把任务发进去。
 *
 * 目标工作区可以由调用方显式指定，也可以省略——省略时按任务内容自己挑
 * （`pickDispatchWorkspace`）：这是「根据任务选定目标工作区下的某个会话」
 * 这条要求的执行面。落点会话由 `pickDispatchSession` 决定：已有且空闲的优先，
 * 全忙就排到最合适的那条后面，工作区里一条会话都没有才新建。
 *
 * 失败一律抛可读原因：目标工作区不存在、指定的会话不在目标工作区、指定的会话是
 * 专员自己的工位——这三条都是模型能改对方向的错误，不该被吞成「派单失败」。
 */
export async function dispatchWorkerTask(
  request: DispatchWorkerRequest,
  deps: DispatchWorkerDeps,
): Promise<DispatchWorkerResult> {
  const content = workerTaskContent(request.text)
  if (!content) throw new Error('派单内容不能为空')
  const rawPath = (request.workspacePath ?? '').trim()
  const auto = rawPath ? null : pickDispatchWorkspace(content, deps.workspaces())
  if (!rawPath && !auto) {
    throw new Error(
      '没有工作区与这条任务对得上：现有几个工作区都看不出关联。' +
        '先用 pilot_app action=list-workspaces 看一眼，再把目标工作区绝对路径作为 workspacePath 传进来。',
    )
  }
  const workspace = rawPath
    ? await deps.ensureWorkspace(rawPath)
    : { path: auto!.workspace.path, name: auto!.workspace.name }
  const chosenBy: DispatchWorkspaceReason = rawPath ? 'explicit' : auto!.why

  const explicit = request.sessionId?.trim() ?? ''
  if (explicit) {
    const session = deps.session(explicit)
    if (!session) throw new Error(`会话不存在：${explicit}`)
    if (!sameDispatchPath(session.workspacePath, workspace.path)) {
      throw new Error(
        `会话 ${explicit} 不在目标工作区 ${workspace.path} 里（它在 ${session.workspacePath}）——` +
          '要么换一条属于该工作区的会话，要么不传 sessionId 让派单自己挑。',
      )
    }
    if (deps.isSpecialistSession(session.id)) {
      throw new Error(
        '那条会话是专员自己的工作台（控制面），塞进去就又变成自己执行了；' +
          '换成目标工作区里的一条执行会话，或不传 sessionId。',
      )
    }
    await deps.send(session.id, content)
    return {
      sessionId: session.id,
      workspacePath: workspace.path,
      sessionTitle: session.title,
      created: false,
      running: session.running,
      chosenBy,
    }
  }

  // 自动选路时也要过一遍专员会话过滤：候选来自 workspaces()，调用方可能已经
  // 在 routes 里混进了工位会话，不能因为「自动选中了这个工作区」就跳过检查。
  const candidates = (auto ? auto.workspace.sessions : deps.sessions(workspace.path)).filter(
    (session) => !deps.isSpecialistSession(session.id),
  )
  const choice = pickDispatchSession(content, candidates)
  if (choice) {
    await deps.send(choice.session.id, content)
    return {
      sessionId: choice.session.id,
      workspacePath: workspace.path,
      sessionTitle: choice.session.title,
      created: false,
      running: choice.queued,
      chosenBy,
      reuse: choice.reason,
    }
  }

  const title = request.title?.trim() || workerSessionTitle(content)
  const created = await deps.createSession(workspace.path, title)
  await deps.send(created.id, content)
  return {
    sessionId: created.id,
    workspacePath: workspace.path,
    sessionTitle: created.title,
    created: true,
    running: false,
    chosenBy,
  }
}
