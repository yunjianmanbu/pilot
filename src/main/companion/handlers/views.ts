// 手机侧只读投影与会话/工作区操作：会话历史、检索、知识与链接、工具目录、目录浏览，以及会话和工作区的增改删。
// 由 server.ts 的同名方法机械搬出：方法体逐字保留，this 换成 host 参数。
import { mkdir, readdir, realpath, stat } from 'node:fs/promises'
import { join, normalize, resolve } from 'node:path'
import type {
  ApprovalMode,
  KnowledgePair,
  MessageSearchFilter,
  MessageSearchHit,
  Session,
  SessionLink,
  SessionSummary,
  StoredMessage,
  ToolCatalogEntry,
  WorkspaceSummary,
} from '../../../shared/types'
import { resolveLearningPolicy } from '../../agent/learning'
import { filterLearningTools, pilotTools, RUN_SHELL } from '../../agent/tools'
import { buildToolCatalog } from '../../../shared/tools-catalog'
import { collectSessionLinks } from '../../../shared/session-links'
import { dialoguePage, dialogueWindowWants, sessionPage } from '../../session-page'
import type { AgentRunner } from '../../agent/runner'
import { buildKnowledgePairs, clipKnowledgePair } from '../../search'
import { assertInside } from '../../workspace'
import {
  KNOWLEDGE_PAYLOAD_CHARS,
  PHONE_LINK_LIMIT,
  PHONE_LINK_URL_CHARS,
  PHONE_TOOL_DESCRIPTION_CHARS,
  PHONE_TOOL_LIMIT,
  RESERVED_WORKSPACE_NAMES,
  WORKSPACE_NAME_INVALID,
  WORKSPACE_NAME_MAX,
} from '../constants'
import { clampInt, requireString } from '../helpers'
import type { CompanionServer } from '../server'

export function listSessions(
  host: CompanionServer,
): {
    sessions: Array<SessionSummary & { workspaceName: string }>
    workspaces: WorkspaceSummary[]
    roots: string[]
  } {
  const workspaces = host.options.store.workspaces()
  const names = new Map(workspaces.map((workspace) => [workspace.path, workspace.name]))
  // 任务目录（TASK-*）是主工作区下的子工作区：`store.sessions(主工作区)` 已经把它们的
  // 会话一起返回，再按子工作区遍历一遍会把同一个任务列两遍。手机端按主工作区归组，
  // 所以任务会话带的是主工作区的名字，任务目录不再作为独立工作区出现。
  const rootPaths = new Set(
    workspaces.filter((workspace) => !workspace.parentPath).map((workspace) => workspace.path),
  )
  const sessions: Array<SessionSummary & { workspaceName: string }> = []
  for (const workspace of workspaces) {
    if (workspace.parentPath && rootPaths.has(workspace.parentPath)) continue
    for (const session of host.options.store.sessions(workspace.path)) {
      const owner = session.parentWorkspacePath || session.workspacePath
      sessions.push({
        ...session,
        workspaceName: names.get(owner) ?? workspace.name,
      })
    }
  }
  sessions.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  return {
    sessions,
    // 任务目录不作为独立工作区下发（手机端分组靠主工作区），
    // 仍回传主工作区列表，手机端选择器、新建任务落点都靠它。
    workspaces: workspaces.filter((workspace) => !workspace.parentPath),
    roots: host.options.store.phoneRoots(),
  }
}

export function getSession(
  host: CompanionServer,
  params: Record<string, unknown>,
): {
    session: Session
    hasMore: boolean
    hasNewer: boolean
    pendingApprovals: ReturnType<AgentRunner['pendingApprovalList']>
    activeRun: ReturnType<AgentRunner['activeRun']>
    workspaceName: string
  } {
  const sessionId = requireString(params['sessionId'], '会话', 80)
  const limit = clampInt(params['limit'], 120, 1, 300)
  const around = typeof params['around'] === 'string' ? params['around'] : ''
  const before = typeof params['before'] === 'string' ? params['before'] : ''
  // 手机端「加载更早」按对话正文分页：一页该是 25 条问答，而不是 25 条原始消息。
  // 原始消息里绝大多数是工具调用与工具结果（实测正文只占 1–17%），按条数切页
  // 会让一次点击常常翻不回任何正文，用户要连点很多次才看到上一轮问答。
  const conversation = params['conversation'] === true && !around
  // 手机端轮询队列、补工作区路径时只读会话元数据（queue/cwd/todos），不需要正文。
  // 以前这类 limit:1 的请求也会走 `store.session()` 把整份转写读进内存（223 MB 的
  // 会话实测 2.2 s），正好和定时轮询叠在一起。现在回 `messages: []`，只读元数据分片。
  const metaOnly = params['messages'] === false && !around
  // 正文没加载过的会话，手机翻页不应该把它整个读进内存：30–210 MB 的转写实测
  // 要 0.85–2 s（同步读盘 + parse + 清洗），期间 Electron 主进程连其它手机请求
  // 一起卡住。正文分页只需要文件尾部那一页，其余路径（拉整段/定位命中）保持原样。
  const store = host.options.store
  const session = conversation || metaOnly ? store.sessionHead(sessionId) : store.session(sessionId)
  if (!session) throw new Error('会话不存在')
  let slice: StoredMessage[]
  let hasMore: boolean
  let hasNewer = false
  let messageCount = session.messages.length
  if (metaOnly) {
    slice = []
    hasMore = false
    messageCount = session.messageCount
  } else if (conversation) {
    const window = store.tailMessages(sessionId, dialogueWindowWants(limit, before || undefined))
    if (!window) throw new Error('会话不存在')
    const page = dialoguePage({ ...session, messages: window.messages }, before || undefined, limit)
    const rows = page.session.messages
    // 窗口读完整个转写（或正文本来就在内存里）时 hasMore 就是全文口径；
    // 只读到尾部则一定还有更早的正文。
    hasMore = window.atStart ? page.hasMore : true
    hasNewer = Boolean(before)
    // 首屏（没有 before）除了这一页正文，还要把最后一条正文之后的原始消息带上：
    // 手机端靠它们显示最新一轮的执行过程，否则打开会话只看得到文字，看不到还在跑的步骤。
    // 「加载更早」只给正文，避免一页把中间几十条工具消息一起拖回来。
    slice = before ? rows : withTailSteps(window.messages, rows, limit)
    // 只读了尾部时总条数用索引里记的（索引在每次保存时同步写）；读到全文时用实际条数。
    messageCount = window.atStart ? window.messages.length : session.messageCount
  } else if (around) {
    // 知识库检索命中较旧的消息时，返回以命中项为中心的窗口。
    let start = Math.max(0, session.messages.length - limit)
    let end = session.messages.length
    const index = session.messages.findIndex((message) => message.id === around)
    if (index >= 0) {
      start = Math.max(0, Math.min(index - Math.floor(limit / 2), session.messages.length - limit))
      end = Math.min(session.messages.length, start + limit)
      hasNewer = end < session.messages.length
    }
    slice = session.messages.slice(start, end)
    hasMore = start > 0
  } else {
    // 尾部页按整轮执行过程切，别让手机打开一个长会话时从一个 run 的中间开始。
    const page = sessionPage(session, before || undefined, limit)
    slice = page.session.messages
    hasMore = page.hasMore
    hasNewer = Boolean(before)
  }
  const messages = host.phoneSafeMessages(slice)
  const queue = phoneSafeQueue(session.queue)
  const workspace = store
    .workspaces()
    .find((entry) => entry.path === (session.parentWorkspacePath || session.workspacePath))
  return {
    session: {
      ...session,
      messages,
      queue,
      running: host.options.runner.isRunning(session.id),
      messageCount,
      queueCount: session.queue.length,
    },
    hasMore,
    hasNewer,
    pendingApprovals: host.options.runner.pendingApprovalList(session.id),
    activeRun: host.options.runner.activeRun(session.id),
    workspaceName: workspace?.name ?? session.workspacePath,
  }
}

/**
 * 首屏一侧最多带多少条最新执行步骤。
 *
 * 正在跑的一轮可能有几百步（每步一条工具调用 + 一条工具结果），全塞进首屏会让手机
 * 一次收到上 MB。手机端一轮只展示最近 5 项步骤，所以超过这个数就只留最后一段。
 */
const FIRST_PAGE_TAIL_LIMIT = 240

/**
 * 首屏尾部步骤的字节预算（实测 240 条可达 800 KB）。
 *
 * 手机端一轮只显示最近 5 项步骤，带回去的却常常是整轮几十万字符的思考与工具输出；
 * 再叠上正文里的图片预算（300 KB），一帧就可能越过中继 1 MiB 的上限被整帧丢掉，
 * 手机看到的是「刷新会话失败」。所以尾部按字节收口：只留最近几组调用，
 * 更早的执行过程跟着「加载更早」走，不在首屏里一次带全。
 */
const FIRST_PAGE_TAIL_BYTES = 64_000

/** 从尾部往前留到预算用完，不要把「工具结果」和它的调用切开。 */
function tailWithinBudget(tail: StoredMessage[], budget = FIRST_PAGE_TAIL_BYTES): StoredMessage[] {
  let used = 0
  let start = tail.length
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const size = Buffer.byteLength(JSON.stringify(tail[index]), 'utf8')
    // 最后一条无论多大都留着：空尾部会让手机看不到正在跑的那一步。
    if (start < tail.length && used + size > budget) break
    used += size
    start = index
  }
  // 只剩工具结果、它的调用已被切掉时，手机端会画成一条孤立的「结果」，整组丢掉。
  while (start < tail.length && tail[start]!.role === 'tool') start += 1
  return tail.slice(start)
}
/**
 * 正文页后面接着最新一轮的原始步骤（工具调用与工具结果）。
 *
 * 手机端首屏既要有足够多的问答，又要在最新一轮还在执行时看到步骤，所以两种情况
 * 共用一次请求：一页正文 + 尾部的原始消息。正文页和尾部之间的更早执行过程仍然
 * 留在「加载更早」后面，不在这里展开，避免一页拖回整段工具历史。
 */
export function withTailSteps(
  all: StoredMessage[],
  rows: StoredMessage[],
  fallback = 25,
): StoredMessage[] {
  // 整段会话只剩工具消息（没有正文）时退回尾部原始窗口：手机端宁可看到执行过程，
  // 也不要拿到空页——空页在手机上画的是欢迎页，看起来像会话丢了。
  if (rows.length === 0) return all.slice(-Math.max(1, fallback))
  const last = rows[rows.length - 1]!
  const index = all.findIndex((message) => message.id === last.id)
  if (index < 0) return rows
  const tail = all.slice(index + 1)
  if (tail.length === 0) return rows
  const capped = tail.length > FIRST_PAGE_TAIL_LIMIT ? tail.slice(-FIRST_PAGE_TAIL_LIMIT) : tail
  return [...rows, ...tailWithinBudget(capped)]
}

/**
 * 排队项上的图片预算（手机侧）。
 *
 * 电脑端排队里现在能放十张满额图，而 `session` 这一帧同时带着正文页、尾部步骤
 * （各自已有预算）和整条队列：中继单帧 1 MiB 是硬上限，越过去是整帧被丢、手机
 * 只看到「刷新会话失败」，比少几张缩略图严重得多。所以从队首往后留，预算用完的
 * 排队项只带文字（脚本、待办、位置都不受影响，手机端也只是少画几张缩略图）。
 * 队首是下一条要跑的任务，优先保住它的图。
 */
export const PHONE_QUEUE_IMAGE_CHARS = 120_000

export function phoneSafeQueue<T extends { images?: string[] }>(
  queue: T[],
  budget = PHONE_QUEUE_IMAGE_CHARS,
): T[] {
  let used = 0
  return queue.map((task) => {
    const images = task.images
    if (!images || images.length === 0) return task
    const size = images.reduce((total, url) => total + url.length, 0)
    if (used + size <= budget) {
      used += size
      return task
    }
    return { ...task, images: [] }
  })
}

export function phoneSafeMessages(
  host: CompanionServer,
  messages: StoredMessage[],
): StoredMessage[] {
  const budget = 300_000
  let used = 0
  const out = [...messages]
  for (let index = out.length - 1; index >= 0; index -= 1) {
    const message = out[index]
    if (!message) continue
    const images = message.images
    if (!images || images.length === 0) continue
    const size = images.reduce((total, url) => total + url.length, 0)
    if (used + size <= budget) {
      used += size
      continue
    }
    out[index] = { ...message, images: [] }
  }
  return out
}

export function searchSessions(
  host: CompanionServer,
  params: Record<string, unknown>,
): { hits: MessageSearchHit[] } {
  const query = requireString(params['query'], '搜索内容', 200)
  const limit = clampInt(params['limit'], 40, 1, 200)
  const filter: MessageSearchFilter = {}
  if (typeof params['workspacePath'] === 'string' && params['workspacePath'].trim()) {
    filter.workspacePath = params['workspacePath'].trim()
  }
  if (typeof params['sessionId'] === 'string' && params['sessionId'].trim()) {
    filter.sessionId = params['sessionId'].trim().slice(0, 80)
  }
  if (params['role'] === 'user' || params['role'] === 'assistant') {
    filter.role = params['role']
  }
  if (typeof params['since'] === 'string' && params['since']) {
    filter.since = params['since']
  }
  return { hits: host.options.store.searchSessions(query, limit, filter) }
}

export function sessionKnowledge(
  host: CompanionServer,
  params: Record<string, unknown>,
): {
    pairs: KnowledgePair[]
    total: number
    hasMore: boolean
  } {
  const sessionId = requireString(params['sessionId'], '会话', 80)
  const session = host.options.store.session(sessionId)
  if (!session) throw new Error('会话不存在')
  const query = typeof params['query'] === 'string' ? params['query'].trim().slice(0, 200) : ''
  const limit = clampInt(params['limit'], 60, 1, 200)
  const all = buildKnowledgePairs(session.messages)
  const needle = query.toLowerCase().replace(/\s+/g, ' ')
  const matched = needle
    ? all.filter((pair) =>
        `${pair.instruction}\n${pair.reply}`
          .toLowerCase()
          .replace(/\s+/g, ' ')
          .includes(needle),
      )
    : all
  // 中继单帧有大小上限，按字符总量从最新往回挑，宁少勿撑爆一帧。
  const selected: KnowledgePair[] = []
  let used = 0
  for (let index = matched.length - 1; index >= 0 && selected.length < limit; index -= 1) {
    const pair = clipKnowledgePair(matched[index]!)
    const size = pair.instruction.length + pair.reply.length
    if (selected.length > 0 && used + size > KNOWLEDGE_PAYLOAD_CHARS) break
    selected.push(pair)
    used += size
  }
  selected.reverse()
  return {
    pairs: selected,
    total: matched.length,
    hasMore: matched.length > selected.length,
  }
}

export function sessionLinks(
  host: CompanionServer,
  params: Record<string, unknown>,
): {
    links: SessionLink[]
    total: number
    hasMore: boolean
  } {
  const sessionId = requireString(params['sessionId'], '会话', 80)
  const session = host.options.store.session(sessionId)
  if (!session) throw new Error('会话不存在')
  const limit = clampInt(params['limit'], PHONE_LINK_LIMIT, 1, 200)
  const all = collectSessionLinks(session.messages)
  return {
    links: all.slice(0, limit).map((link) => ({
      ...link,
      // 极少见的超长 URL 截断到 2000 字符，避免一帧被单条链接撑爆。
      url: link.url.slice(0, PHONE_LINK_URL_CHARS),
    })),
    total: all.length,
    hasMore: all.length > limit,
  }
}

export async function sessionTools(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<{
    tools: Array<{
      name: string
      description: string
      risk: ToolCatalogEntry['risk']
      source: ToolCatalogEntry['source']
      enabled: boolean
      approved?: boolean
      version?: number
    }>
    total: number
    hasMore: boolean
  }> {
  const sessionId = requireString(params['sessionId'], '会话', 80)
  const session = host.options.store.session(sessionId)
  if (!session) throw new Error('会话不存在')
  const settings = host.options.store.settings()
  const builtin = filterLearningTools(
    settings.shellMode
      ? pilotTools
      : pilotTools.filter((tool) => tool.name !== RUN_SHELL),
    resolveLearningPolicy(settings).enabled,
  )
  const catalog = buildToolCatalog({
    builtin,
  })
  const tools = catalog.slice(0, PHONE_TOOL_LIMIT).map((tool) => ({
    name: tool.name,
    description:
      tool.description.length > PHONE_TOOL_DESCRIPTION_CHARS
        ? `${tool.description.slice(0, PHONE_TOOL_DESCRIPTION_CHARS)}…`
        : tool.description,
    // 手机端中文界面用这一句，缺省时回落到上面的英文原文。
    ...(tool.descriptionZh ? { descriptionZh: tool.descriptionZh } : {}),
    risk: tool.risk,
    source: tool.source,
    // 内置工具没有 enabled 字段，出现即代表可用。
    enabled: tool.enabled !== false,
  }))
  return {
    tools,
    total: catalog.length,
    hasMore: catalog.length > tools.length,
  }
}

export async function phoneDirectory(
  host: CompanionServer,
  root: string,
  input: unknown,
): Promise<{ relative: string; path: string; resolved: string }> {
  const display = typeof input === 'string' ? input.trim().replace(/\\/g, '/') : ''
  const relative = display === '.' ? '' : display.replace(/^\/+|\/+$/g, '')
  if (!relative) {
    const resolved = await realpath(root)
    assertInside(root, resolved)
    return { relative: '', path: root, resolved }
  }
  const segments = relative.split('/')
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === '.' ||
        segment === '..' ||
        segment.includes(':') ||
        segment.includes('\0'),
    )
  ) {
    throw new Error('目录不在授权范围内')
  }
  const target = join(root, ...segments)
  try {
    assertInside(root, target)
  } catch {
    throw new Error('目录不在授权范围内')
  }
  let resolved = ''
  try {
    resolved = await realpath(target)
    assertInside(root, resolved)
  } catch {
    throw new Error('目录不在授权范围内')
  }
  const info = await stat(resolved)
  if (!info.isDirectory()) throw new Error('选择的不是文件夹')
  return { relative: segments.join('/'), path: target, resolved }
}

export async function matchPhoneRoot(
  host: CompanionServer,
  requested: string,
  roots: string[],
): Promise<string> {
  const key = (value: string): string => {
    const path = normalize(resolve(value))
    return process.platform === 'win32' ? path.toLowerCase() : path
  }
  const wanted = key(requested)
  for (const root of roots) {
    if (key(root) === wanted) {
      try {
        return await realpath(root)
      } catch {
        return ''
      }
    }
  }
  return ''
}

export async function createWorkspace(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<WorkspaceSummary> {
  const roots = host.options.store.phoneRoots()
  if (roots.length === 0) {
    throw new Error('电脑端还没有配置「手机可创建的工作区」目录')
  }
  const requestedRoot = requireString(params['root'], '授权目录', 1_000)
  const root = await host.matchPhoneRoot(requestedRoot, roots)
  if (!root) throw new Error('只能在自己电脑授权过的目录里新建工作区')
  const name = requireString(params['name'], '工作区名称', WORKSPACE_NAME_MAX)
  if (name === '.' || name === '..' || WORKSPACE_NAME_INVALID.test(name)) {
    throw new Error('工作区名称不能包含 / \\ : * ? " < > | 等字符')
  }
  if (name.endsWith('.') || name.endsWith(' ')) {
    throw new Error('工作区名称不能以点或空格结尾')
  }
  if (RESERVED_WORKSPACE_NAMES.test(name)) {
    throw new Error('这个名称是系统保留名，请换一个')
  }

  // The phone may create the folder at the root or inside the subdirectory
  // it is currently browsing.
  const parent = await host.phoneDirectory(root, params['path'])
  const target = join(parent.resolved, name)
  try {
    assertInside(parent.resolved, target)
  } catch {
    throw new Error('只能在自己电脑授权过的目录里新建工作区')
  }
  const existing = await stat(target).catch(() => null)
  if (existing) {
    if (!existing.isDirectory()) throw new Error('同名文件已存在，请换一个名称')
  } else {
    try {
      await mkdir(target, { recursive: false })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  let resolved = ''
  try {
    resolved = await realpath(target)
    assertInside(parent.resolved, resolved)
  } catch {
    throw new Error('新建的目录不在授权范围内')
  }
  const workspace = await host.options.store.addWorkspace(resolved, { activate: false })
  host.notify({ type: 'workspace.changed', workspacePath: workspace.path })
  return workspace
}

export async function browseWorkspace(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<{
    root: string
    directory: string
    parent: string
    entries: Array<{ name: string; path: string }>
    truncated: boolean
  }> {
  const roots = host.options.store.phoneRoots()
  if (roots.length === 0) {
    throw new Error('电脑端还没有配置「手机可创建的工作区」目录')
  }
  const requestedRoot = requireString(params['root'], '授权目录', 1_000)
  const root = await host.matchPhoneRoot(requestedRoot, roots)
  if (!root) throw new Error('只能浏览自己电脑授权过的目录')
  const directory = await host.phoneDirectory(root, params['path'])
  const dirents = await readdir(directory.path, { withFileTypes: true })
  const entries: Array<{ name: string; path: string }> = []
  let truncated = false
  const sorted = dirents
    .filter((entry) => !entry.name.startsWith('.'))
    .sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of sorted) {
    if (entries.length >= 300) {
      truncated = true
      break
    }
    const child = join(directory.path, entry.name)
    let info
    try {
      info = await stat(child)
    } catch {
      continue
    }
    if (!info.isDirectory()) continue
    // Resolve every directory so junctions/symlinks pointing outside the
    // authorized root never show up in the list.
    try {
      assertInside(root, await realpath(child))
    } catch {
      continue
    }
    entries.push({
      name: entry.name,
      path: directory.relative ? `${directory.relative}/${entry.name}` : entry.name,
    })
  }
  return {
    root,
    directory: directory.relative,
    parent: directory.relative ? directory.relative.split('/').slice(0, -1).join('/') : '',
    entries,
    truncated,
  }
}

export async function openWorkspace(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<WorkspaceSummary> {
  const roots = host.options.store.phoneRoots()
  if (roots.length === 0) {
    throw new Error('电脑端还没有配置「手机可创建的工作区」目录')
  }
  const requestedRoot = requireString(params['root'], '授权目录', 1_000)
  const root = await host.matchPhoneRoot(requestedRoot, roots)
  if (!root) throw new Error('只能把自己电脑授权过的目录作为工作区')
  const directory = await host.phoneDirectory(root, params['path'])
  const workspace = await host.options.store.addWorkspace(directory.resolved, {
    activate: false,
  })
  host.notify({ type: 'workspace.changed', workspacePath: workspace.path })
  return workspace
}

export async function removeWorkspace(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<{ ok: true }> {
  const workspacePath = requireString(params['workspacePath'], '工作区', 2_000)
  host.assertWorkspace(workspacePath)
  if (host.options.store.workspaces().length <= 1) {
    throw new Error('至少要保留一个工作区')
  }
  await host.options.store.removeWorkspace(workspacePath)
  host.notify({ type: 'workspace.changed', workspacePath })
  return { ok: true }
}

/** 删掉一条会话本体、它的回退点，并让两端刷新列表。调用方负责判定能不能删。 */
async function removeSessionRow(host: CompanionServer, sessionId: string): Promise<void> {
  await host.options.store.deleteSession(sessionId)
  await host.options.checkpoints?.removeSession(sessionId)
  host.notify({ type: 'session.changed', sessionId, plan: null })
}

export async function deleteSession(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<{ ok: true }> {
  const sessionId = requireString(params['sessionId'], '会话', 80)
  if (!host.options.store.session(sessionId)) throw new Error('会话不存在')
  if (host.options.runner.isRunning(sessionId)) {
    throw new Error('请先停止正在运行的任务再删除会话')
  }
  await removeSessionRow(host, sessionId)
  return { ok: true }
}

/** 一次最多清这么多条：手机端传上来的列表不该让这一轮请求跑成分钟级。 */
const CLEAR_FINISHED_MAX = 200

/**
 * 兼容闸门：手机上「清空」现在只清本地提醒标记，一条会话记录都不删。
 *
 * 已经发出去的 1.4.1 版手机端仍会调这个方法并传一批 id。这里保留方法但把删除
 * 彻底摘掉：回执里 deleted 恒为 0、deletedIds 恒为空，传上来的 id 全部计入
 * skipped，于是旧版手机端只会提示「0 条清掉」，会话一条不少，任务记录、消息、
 * 回退点都还在。
 *
 * 真删会话只有一条路：手机端会话行长按「删除」→ sessions.delete。
 */
export async function clearFinishedSessions(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<{ deleted: number; skipped: number; deletedIds: string[] }> {
  void host
  const raw = params['sessionIds']
  if (!Array.isArray(raw)) throw new Error('缺少要清空的任务')
  const ids = raw
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map((value) => value.trim().slice(0, 80))
    .slice(0, CLEAR_FINISHED_MAX)
  return { deleted: 0, skipped: new Set(ids).size, deletedIds: [] }
}

export async function createSession(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<Session> {
  const workspaces = host.options.store.workspaces()
  if (workspaces.length === 0) throw new Error('电脑上还没有打开工作区')
  const requested =
    typeof params['workspacePath'] === 'string' ? params['workspacePath'].trim() : ''
  // 手机端点「新建任务」直接发第一条消息时不会带目录：落点是电脑端的默认工作区，
  // 与桌面端「新建任务」同一口径，而不是列表里最近打开的那个（那只是按打开时间
  // 排序，用户可能刚点开看过）。默认工作区失效才退回当前工作区。
  const preferred = host.options.store.defaultWorkspacePath()
  const workspace =
    (requested ? workspaces.find((entry) => entry.path === requested) : undefined) ??
    (preferred ? workspaces.find((entry) => entry.path === preferred) : undefined) ??
    workspaces.find((entry) => entry.path === host.options.store.activeWorkspace()) ??
    workspaces[0]
  if (!workspace) throw new Error('电脑上还没有打开工作区')
  return host.options.store.createSession(workspace.path)
}

export async function renameSession(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<SessionSummary> {
  const sessionId = requireString(params['sessionId'], '会话', 80)
  const title = requireString(params['title'], '标题', 120)
  return host.options.store.updateSession(sessionId, { title })
}

export async function setSessionModel(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<SessionSummary> {
  const sessionId = requireString(params['sessionId'], '会话', 80)
  if (typeof params['modelId'] !== 'string') {
    // 缺参不能当成“清除”，否则用户会以为设置成功却悄悄改回继承模型。
    throw new Error('模型参数格式不正确')
  }
  return host.options.store.setSessionModel(sessionId, params['modelId'].slice(0, 80))
}

export async function setApprovalMode(
  host: CompanionServer,
  params: Record<string, unknown>,
): Promise<SessionSummary> {
  const sessionId = requireString(params['sessionId'], '会话', 80)
  const mode = params['approvalMode']
  if (
    mode !== 'manual' &&
    mode !== 'ask' &&
    mode !== 'auto' &&
    // Legacy names from older app builds are migrated by the store.
    mode !== 'acceptEdits' &&
    mode !== 'plan' &&
    mode !== 'dontAsk'
  ) {
    throw new Error('执行模式不正确')
  }
  const updated = await host.options.store.updateSession(sessionId, {
    approvalMode: mode as ApprovalMode,
  })
  host.options.runner.setApprovalMode(sessionId, updated.approvalMode)
  return updated
}
