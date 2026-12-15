/**
 * 导入端的合并规则：会话 id 怎么重映射、包内会话怎么落成本机记录。
 *
 * 全部是纯函数，跑在 `Store.applyWorkspacePack` 里。设置、密钥、快速指令与反思报告
 * 属于本机系统参数：导出不写进包，导入时 `Store.applyWorkspacePack` 也一律忽略，
 * 所以这里不再有「可移植设置白名单」——导入别人的工作区不能改掉本机任何配置。
 */
import { randomUUID } from 'node:crypto'
import type { Session } from '../shared/types'
import type { WorkspacePackManifest, WorkspaceSecrets } from '../shared/workspace-pack'
import { sanitizeSession } from './store-schema'

/** 包里 `pilot-data/sessions/<id>.json` 与 `.messages.jsonl` 拼回来的样子。 */
export interface PackSessionPayload {
  id: string
  meta: Record<string, unknown>
  messages: unknown[]
}

export interface SessionImportPlan {
  sessions: Session[]
  /** 包内 id → 导入端 id（未改动的 id 也在这张表里）。 */
  idMap: Record<string, string>
  skipped: string[]
}

export interface SessionImportInput {
  payloads: PackSessionPayload[]
  fromPath: string
  toPath: string
  /** 导入端已占用的会话 id。 */
  taken: Set<string>
}

/**
 * 把包里的会话落成可直接进 `state.sessions` 的对象。
 *
 * 三件事：id 撞了换新（否则会覆盖本机同名会话）、`workspacePath` 换成导入端路径、
 * 每条记录都过一遍 `sanitizeSession`（包是外部文件，字段可能被手改）。
 * 计划、待办、摘要、`memoryIds` 都随之保留，只把「正在运行」相关的瞬时状态清掉。
 */
export function planSessionImport(input: SessionImportInput): SessionImportPlan {
  const plan: SessionImportPlan = { sessions: [], idMap: {}, skipped: [] }
  for (const payload of input.payloads) {
    const sourceId = typeof payload.id === 'string' ? payload.id : ''
    if (!sourceId) {
      plan.skipped.push('(无 id 的会话)')
      continue
    }
    const id = input.taken.has(sourceId) ? randomUUID() : sourceId
    const raw = {
      ...payload.meta,
      id,
      workspacePath: input.toPath,
      messages: payload.messages,
      // 包里的 `running` 只是导出那一刻的快照，导入端没有对应的子进程。
      running: false,
      runningSince: undefined,
      paused: false,
    }
    const session = sanitizeSession(raw)
    if (!session) {
      plan.skipped.push(sourceId)
      continue
    }
    input.taken.add(id)
    plan.idMap[sourceId] = id
    plan.sessions.push(session)
  }
  return plan
}

/** 包内密钥表的 key 跟着 id 重映射走；映射不到的原样保留，交给上层决定是否忽略。 */
export function remapSecretKeys(
  secrets: Record<string, string>,
  idMap: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [id, value] of Object.entries(secrets)) {
    out[idMap[id] ?? id] = value
  }
  return out
}

export interface WorkspacePackImportInput {
  manifest: WorkspacePackManifest
  core: Record<string, unknown>
  sessions: PackSessionPayload[]
  secrets: WorkspaceSecrets | null
  /** 导入端落地的绝对路径。 */
  workspacePath: string
  workspaceName: string
}

export interface WorkspacePackImportOutcome {
  sessions: number
  scheduled: number
  files: number
  checkpoints: number
  /** 重新加密并写回本机的密钥条数。 */
  secretsApplied: number
  settingsApplied: boolean
  warnings: string[]
}
