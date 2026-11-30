// 无对话框的工作区包导入：把 `ipc/pack.ts` 里「路径已经拿到之后」的那段逻辑
// 抽成一个进程内函数，供两个入口共用——IPC（对话框选路径）与会话工具
// （`pilot_app` 的 import-pack，显式给路径，不能弹窗）。
//
// 为什么要抽出来：目标目录是「先读 manifest 再问」的，所以选择动作必须能在
// 读到 manifest 之后才发生。这里把它做成 `resolveTarget` 回调，两个入口各自
// 决定（对话框 / 固定路径），落盘、合并、广播只有一份实现。
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { RunEvent } from '../shared/types'
import type { WorkspacePackImportResult, WorkspacePackManifest } from '../shared/workspace-pack'
import type { Store } from './store'
import { readWorkspacePack } from './workspace-pack'

/** 没有选到目标目录（用户取消或调用方放弃）：不是错误，按「取消」返回。 */
export class PackImportCancelled extends Error {}

/** 「取消」结果的统一形状，`cancelled: true` 让界面保留对话框而不是报错。 */
export function cancelledImport(): WorkspacePackImportResult {
  return {
    ok: false,
    workspacePath: null,
    workspaceName: null,
    manifest: null,
    sessions: 0,
    messages: 0,
    todos: 0,
    scheduled: 0,
    files: 0,
    fileBytes: 0,
    checkpoints: 0,
    secretsApplied: 0,
    settingsApplied: false,
    cancelled: true,
    warnings: [],
  }
}

/**
 * 把包内相对路径拼到 `root` 下，并确认结果没有跑到 `root` 外面。
 *
 * 读包那一层已经校验过条目名（拒绝绝对路径、盘符与 `..`），这里是第二道闸：
 * 写盘是唯一不可撤销的动作。
 */
export function resolveInside(root: string, relative: string): string {
  const base = resolve(root)
  const target = resolve(base, ...relative.split('/'))
  if (target !== base && !target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)) {
    throw new Error(`导出包里的路径越界：${relative}`)
  }
  return target
}

export interface ImportPackDeps {
  store: Store
  /** 检查点文件落盘根目录（通常是 `<userData>/checkpoints`）。 */
  checkpointRoot: string
  broadcast: (event: RunEvent) => void
}

/**
 * 决定导入到哪个目录。返回空值表示放弃（按「取消」处理）。
 *
 * `current` 是此前已经定好的目标（第二次回调时非空），实现可以据此跳过重复询问。
 */
export type ResolveImportTarget = (
  manifest: WorkspacePackManifest,
  current: string,
) => Promise<string | null>

/**
 * 从一个 `.pilotpack.zip` 导入工作区与会话，不弹任何对话框。
 *
 * 任何失败都返回 `ok:false` 并带上 `error`，不抛给调用方——导入是用户发起的
 * 一次性动作，界面需要的是「为什么没成」而不是一个异常栈。
 */
export async function importWorkspacePackFromFile(
  deps: ImportPackDeps,
  filePath: string,
  resolveTarget: ResolveImportTarget,
): Promise<WorkspacePackImportResult> {
  let target = ''
  let manifest: WorkspacePackManifest | null = null
  try {
    const read = await readWorkspacePack(filePath, {
      onManifest: async (incoming) => {
        if (manifest) return
        manifest = incoming
        const chosen = await resolveTarget(incoming, target)
        if (!chosen) throw new PackImportCancelled()
        target = resolve(chosen)
      },
      writeWorkspaceFile: async (relative, data) => {
        const file = resolveInside(target, relative)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, data)
      },
      writeCheckpointFile: async (relative, data) => {
        const file = resolveInside(join(deps.checkpointRoot), relative)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, data)
      },
    })
    if (!target) throw new PackImportCancelled()
    await mkdir(target, { recursive: true })
    const workspaceName = basename(target)
    const applied = await deps.store.applyWorkspacePack({
      manifest: read.manifest,
      core: read.core,
      sessions: read.sessions,
      secrets: read.secrets,
      workspacePath: target,
      workspaceName,
    })
    deps.broadcast({ type: 'workspace.changed', workspacePath: target })
    const warnings = [...applied.warnings]
    if (read.skipped.length) warnings.push(`跳过了 ${read.skipped.length} 个无法读取的条目`)
    if (read.manifest.includesSecrets && !read.secrets) {
      warnings.push('包标记含密钥，但没有读到密钥文件')
    }
    return {
      ok: true,
      workspacePath: target,
      workspaceName,
      manifest: read.manifest,
      sessions: applied.sessions,
      messages: read.manifest.counts.messages,
      todos: read.manifest.counts.todos,
      scheduled: applied.scheduled,
      files: read.filesWritten,
      fileBytes: read.manifest.counts.fileBytes,
      checkpoints: read.checkpointFilesWritten,
      secretsApplied: applied.secretsApplied,
      settingsApplied: applied.settingsApplied,
      cancelled: false,
      warnings,
    } satisfies WorkspacePackImportResult
  } catch (error) {
    if (error instanceof PackImportCancelled) return cancelledImport()
    const message = error instanceof Error ? error.message : String(error)
    return {
      ...cancelledImport(),
      ok: false,
      cancelled: false,
      workspacePath: target || null,
      workspaceName: target ? basename(target) : null,
      manifest,
      error: message,
    } satisfies WorkspacePackImportResult
  }
}
