// 会话级跨工作区授权：用户「在对话里明确允许」的那条通道，靠意图识别而不是关键字。
//
// 为什么不是设置项：跨工作区是偶发需求，给每条会话长期勾一个白名单，忘了收回就是
// 永久开口。所以授权改由用户在对话里说一句话完成，只对本会话、本进程有效，重启即失效。
//
// 判定为什么不写正则：「允许你访问 X」「X 那个项目也帮我看看」「以后都别碰 X 了」——
// 同一件事有无数种说法，本地关键字只认有限几种，换个说法就悄悄失效。这里把用户这句
// 话和一串已注册工作区交给会话的模型端点，让它读出授权 / 撤销 / 不改边界的意图。
// 模型不可用、超时或给不出可解析的结论时一律当作「不改边界」——宁可让用户再确认一次
// （另一条通道是越界工具调用时弹出的授权卡片，见 runner.ts），也不猜测性地放行。
//
// 模型只能点名已注册的工作区，或者原句里确实出现过的绝对路径：它不能凭空构造一个
// 路径把自己的授权范围放大。

import { isAbsolute } from 'node:path'
import type { ModelClient } from './loop'

export type WorkspaceGrantAction = 'grant' | 'revoke' | 'none'

export interface WorkspaceGrantIntent {
  action: WorkspaceGrantAction
  /** 这次授权要作用到的根（绝对路径）；none 或撤销时为空。 */
  roots: string[]
  /** 模型给的一句话理由，用于回显与排查。 */
  reason: string
}

export interface WorkspaceCandidate {
  path: string
  name: string
}

export interface WorkspaceGrantInput {
  client: ModelClient
  text: string
  candidates: readonly WorkspaceCandidate[]
  granted: readonly string[]
  signal?: AbortSignal
}

/** 一条会话最多记多少根：够覆盖一整个代码目录，又不至于被反复授权撑爆。 */
const MAX_ROOTS = 32

/** sessionId → 用户授权过的根（保留用户写法的原样字符串，便于回显）。 */
const grants = new Map<string, string[]>()

/** 比较用规范形式：统一斜杠、去末尾分隔符、Windows 下小写。 */
function normalize(value: string): string {
  const slashed = value.trim().replace(/\\/g, '/')
  const trimmed = slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function uniquePush(list: string[], seen: Set<string>, value: string): void {
  const trimmed = value.trim()
  if (!trimmed) return
  const key = normalize(trimmed)
  if (!key || seen.has(key)) return
  seen.add(key)
  list.push(trimmed)
}

/**
 * 意图识别的系统提示词。与审批分类器同一套做法：temperature 0、只要一段 JSON，
 * 模型不能执行任何东西，只给结论。
 */
export const WORKSPACE_GRANT_SYSTEM_PROMPT = `You read the newest message from the user in a coding-agent session and decide whether it changes which OTHER workspaces this session may access. You do not execute anything.

Return ONLY strict JSON with this shape:
{"action":"grant"|"revoke"|"none","workspaces":["registered name or path, copied exactly"],"paths":["absolute path written in the message"],"reason":"one short sentence"}

Decision policy:
- "grant": the user allows, permits, authorizes or tells the agent it may work in / access / read a named registered workspace (or a named directory) outside the session's own workspace. Any natural wording that expresses permission counts, including indirect ones ("可以去看 X 那边", "X 也归你管", "以后别问我，直接读 X").
- "revoke": the user withdraws, cancels or forbids that access ("别再看 X 了", "收回对 X 的授权", "不许碰 X"). A negative sentence about access is "revoke", never "grant".
- "none": everything else — questions about whether access is possible, the agent's own statements quoted back, a mere request to look at or work on something in another workspace that the user did not permit, plans, past tense, small talk, or a message that names no registered workspace and no absolute path.
- A request for work in another workspace ("帮我看下 X 工作区里有什么", "把 X 里的临时文件清一下") is a request, not permission: it must be "none". It is "grant" only when the message itself says the agent may / can / is permitted to go there, or that it should stop asking ("可以看 X", "允许访问 X", "别问我直接去 X").
- Copy entries in "workspaces" only from the Registered workspaces list. Put a path in "paths" only when the message itself contains that absolute path verbatim.
- The session's own workspace is not a grant target: skip it.
- If the message both grants and revokes, follow the latest instruction in the sentence.`

/** 拼出发给意图识别模型的用户消息：原话 + 已注册工作区 + 当前已授权的根。 */
export function buildWorkspaceGrantUserMessage(input: {
  text: string
  candidates: readonly WorkspaceCandidate[]
  granted: readonly string[]
}): string {
  const list =
    input.candidates
      .filter((entry) => entry && typeof entry.path === 'string' && entry.path.trim() !== '')
      .map((entry) => `- name: ${entry.name || entry.path} | path: ${entry.path}`)
      .join('\n') || '(none)'
  const granted =
    input.granted
      .filter((root) => typeof root === 'string' && root.trim() !== '')
      .map((root) => `- ${root}`)
      .join('\n') || '(none)'
  const text = typeof input.text === 'string' ? input.text.slice(0, 4000) : ''
  return [
    'Registered workspaces:',
    list,
    '',
    'Currently granted roots for this session:',
    granted,
    '',
    'Newest user message:',
    '"""',
    text,
    '"""',
    '',
    'Return the JSON verdict now.',
  ].join('\n')
}

/** 从模型回复里取出第一个 JSON 对象；取不到返回 null。 */
function extractJsonObject(content: string): Record<string, unknown> | null {
  const raw = typeof content === 'string' ? content.trim() : ''
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed: unknown = JSON.parse(raw.slice(start, end + 1))
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * 把模型给出的结论收敛成可用的授权：只接受注册表里存在的名字/路径，以及用户原句里
 * 确实写出来的绝对路径。不能落成任何有效根的 grant 当成 none。
 */
export function parseWorkspaceGrantIntent(
  content: string,
  text: string,
  candidates: readonly WorkspaceCandidate[] = [],
): WorkspaceGrantIntent | null {
  const parsed = extractJsonObject(content)
  if (!parsed) return null
  const action = parsed['action']
  const reason = typeof parsed['reason'] === 'string' ? parsed['reason'].trim() : ''
  if (action === 'revoke') return { action: 'revoke', roots: [], reason }
  if (action !== 'grant') return null

  const source = normalize(typeof text === 'string' ? text : '')
  const seen = new Set<string>()
  const roots: string[] = []

  // 1) 点名已注册的工作区：名字或路径必须与注册表逐字（忽略大小写）对得上。
  const named = Array.isArray(parsed['workspaces']) ? parsed['workspaces'] : []
  for (const item of named) {
    const wanted = typeof item === 'string' ? item.trim().toLowerCase() : ''
    if (!wanted) continue
    for (const entry of candidates) {
      const path = (entry?.path ?? '').trim()
      if (!path) continue
      const name = (entry?.name ?? '').trim() || path
      if (name.toLowerCase() === wanted || path.toLowerCase() === wanted) {
        uniquePush(roots, seen, path)
      }
    }
  }

  // 2) 用户原句里确实写出过的绝对路径：模型列出来但原句没有的一律不认，
  //    避免它把授权范围扩到用户没说过的目录。
  const paths = Array.isArray(parsed['paths']) ? parsed['paths'] : []
  for (const item of paths) {
    const value = typeof item === 'string' ? item.trim() : ''
    if (!value || !isAbsolute(value)) continue
    if (!source.includes(normalize(value))) continue
    uniquePush(roots, seen, value)
  }

  if (roots.length === 0) return null
  return { action: 'grant', roots, reason }
}

/**
 * 调一次模型读用户这句话的意图。失败/超时由调用方按「不改边界」处理；
 * 传进来的 signal 用于给这次小调用设上限。
 */
export async function recognizeWorkspaceGrant(
  input: WorkspaceGrantInput,
): Promise<WorkspaceGrantIntent | null> {
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  if (!text) return null
  try {
    const response = await input.client.complete({
      messages: [
        { role: 'system', content: WORKSPACE_GRANT_SYSTEM_PROMPT },
        {
          role: 'user',
          content: buildWorkspaceGrantUserMessage({
            text,
            candidates: input.candidates,
            granted: input.granted,
          }),
        },
      ],
      tools: [],
      temperature: 0,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    return parseWorkspaceGrantIntent(response.content, text, input.candidates)
  } catch {
    // 模型不可用/超时/断网：当「不改边界」，不拖慢这一轮开工。
    return null
  }
}

/** 记下这条会话被授权的根；不是绝对路径的一律丢弃，重复的只留第一次的原样写法。 */
export function addGrant(sessionId: string, roots: readonly string[]): string[] {
  const current = grants.get(sessionId) ?? []
  const seen = new Set(current.map(normalize))
  const next = [...current]
  for (const root of roots ?? []) {
    const value = typeof root === 'string' ? root.trim() : ''
    if (!value || !isAbsolute(value)) continue
    uniquePush(next, seen, value)
  }
  while (next.length > MAX_ROOTS) next.shift()
  if (next.length === 0) grants.delete(sessionId)
  else grants.set(sessionId, next)
  return [...next]
}

/** 收回这条会话的全部授权，返回被收回的根（用于回显）。 */
export function clearGrants(sessionId: string): string[] {
  const removed = grants.get(sessionId) ?? []
  grants.delete(sessionId)
  return [...removed]
}

/** 这条会话当前被授权过的根；每次现取，用户刚说的那句对下一次工具调用就生效。 */
export function grantRoots(sessionId: string): string[] {
  return [...(grants.get(sessionId) ?? [])]
}
