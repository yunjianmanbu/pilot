// 会话级跨工作区授权：用户「说一句话授权」的那条通道。
//
// 为什么不是设置项：跨工作区是偶发需求，给每条会话长期勾一个白名单，忘了收回就是
// 永久开口。所以授权改由用户在对话里说一句完成，只对本会话、本进程有效，重启即失效。
//
// 这里的职责只有两件事：
//   1. `readWorkspaceGrant` 把用户那句话解析成「授权某个根 / 撤销全部」；
//   2. `addGrant` / `clearGrants` / `grantRoots` 记住这条会话当前被授权过哪些根。
// 判据在用它的地方（`workspace-boundary.ts`），提示词在 `prompt.ts`，落盘处没有——
// 不写设置、不写磁盘。

import { isAbsolute } from 'node:path'

export type WorkspaceGrantCommand =
  | { action: 'grant'; roots: string[] }
  | { action: 'revoke'; roots: string[] }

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

/** 撤销的动词。收回是安全方向，宁可多收一次。 */
const REVOKE = /(撤销|撤消|取消|收回|吊销|关闭)/
/** 授权动词。缺了它，提到工作区名字（如「工作日志里的日报还没写完」）不算授权。 */
const GRANT = /(授权|允许|准许|放行|开放)/
/** 否定语境：说了「不允许 / 不要 / 不需要」就不是授权。 */
const NEGATIVE = /(不允许|不准|不要|不需要|不用|无需|禁止|不得|别(?:去|访问|碰|动|进))/

/** 命令串里的绝对路径（Windows 盘符或 UNC），中文标点与引号作为边界。 */
const ABSOLUTE_PATH = /(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/])[^\s，。；、,;"'“”‘’（）()【】\[\]]*/g

function uniquePush(list: string[], seen: Set<string>, value: string): void {
  const trimmed = value.trim()
  if (!trimmed) return
  const key = normalize(trimmed)
  if (!key || seen.has(key)) return
  seen.add(key)
  list.push(trimmed)
}

/**
 * 解析用户这一句里的跨工作区意图。
 *
 * 返回 null 表示「这句话不改变边界」——闲聊、否定句、以及说了授权动词却没点名目标的
 * 句子都落在这里。撤销优先于授权：「取消访问 X 的授权」是收回，不是再授权一次。
 */
export function readWorkspaceGrant(
  text: string,
  candidates: readonly { path: string; name: string }[] = [],
): WorkspaceGrantCommand | null {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!raw) return null

  if (REVOKE.test(raw) && (raw.includes('授权') || raw.includes('跨工作区') || raw.includes('访问'))) {
    return { action: 'revoke', roots: [] }
  }
  if (NEGATIVE.test(raw)) return null
  if (!GRANT.test(raw)) return null

  const seen = new Set<string>()
  const roots: string[] = []
  const lowered = raw.toLowerCase()

  // 1) 点名已注册的工作区：用户说名字就够，不必背路径。
  for (const entry of candidates) {
    const path = (entry?.path ?? '').trim()
    if (!path) continue
    const name = (entry?.name ?? '').trim() || path
    if (lowered.includes(name.toLowerCase()) || lowered.includes(path.toLowerCase())) {
      uniquePush(roots, seen, path)
    }
  }

  // 2) 直接给绝对路径：那个目录还没注册成工作区时同样可用，也可能是某个工作区的父目录。
  for (const match of raw.matchAll(ABSOLUTE_PATH)) {
    uniquePush(roots, seen, match[0])
  }

  if (roots.length === 0) return null
  return { action: 'grant', roots }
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
