// 工作区导出包（`.pilotpack.zip`）的导出与导入。
//
// 这里只做三件事：弹对话框拿路径、把主进程的读写拼起来、把握手结果转成
// 界面能直接显示的计数。格式定义在 `shared/workspace-pack.ts`，落盘在
// `main/workspace-pack.ts`，密钥重新加密在 `store.applyWorkspacePack`。
import { app, dialog } from 'electron'
import { hostname } from 'node:os'
import { join } from 'node:path'
import type { IpcContext } from '../ipc-context'
import {
  normalizePackScope,
  packFileName,
  scopeIsEmpty,
  type WorkspacePackScope,
} from '../../shared/workspace-pack'
import { writeWorkspacePack, estimateWorkspacePack } from '../workspace-pack'
import { cancelledImport, importWorkspacePackFromFile } from '../workspace-pack-import'
import type { WorkspacePackOverwriteOverview } from '../workspace-pack-import'

/** 把覆盖预检结果写成确认框里的明细行。 */
export function packOverwriteDetail(overview: WorkspacePackOverwriteOverview): string {
  const lines: string[] = []
  if (overview.overwrittenFiles > 0) {
    const samples = overview.overwrittenSamples
    const extra = overview.overwrittenFiles > samples.length ? ` 等 ${overview.overwrittenFiles} 个` : ''
    lines.push(`· 覆盖目标目录里的 ${overview.overwrittenFiles} 个同名文件：${samples.join('、')}${extra}`)
  }
  if (overview.overwrittenCheckpoints > 0) {
    lines.push(`· 覆盖 ${overview.overwrittenCheckpoints} 个同名检查点快照文件`)
  }
  if (overview.settings || overview.quickCommands) {
    lines.push('· 包里的设置与快速指令属于本机系统参数，会被忽略，不改动本机')
  }
  lines.push('')
  lines.push(
    `不会覆盖：包里的 ${overview.incomingSessions} 个会话按 id 去重追加；本机的模型资源与密钥不会被替换（导出包不带模型资源）。`,
  )
  return lines.join('\n')
}

export function registerPackIpc(ctx: IpcContext): void {
  /**
   * 导出：范围由界面勾选后传入，缺省按 `DEFAULT_PACK_SCOPE`。
   *
   * 密钥在这一步被解成明文写进 zip（见 `store.workspacePackSnapshot`），
   * 所以返回结果只报条数，不回传任何值与路径以外的信息。
   */
  ctx.handle(
    'pilot:pack-export',
    async (workspacePath: string, rawScope?: Partial<WorkspacePackScope>) => {
      const detail = ctx.store.workspaceDetail(workspacePath)
      const scope = normalizePackScope(rawScope)
      if (scopeIsEmpty(scope)) throw new Error('至少需要勾选一项导出内容')

      const options = {
        title: '导出工作区',
        defaultPath: join(app.getPath('documents'), packFileName(detail.workspace.name)),
        filters: [{ name: 'Pilot 工作区包', extensions: ['zip'] }],
      }
      const picked = ctx.mainWindow
        ? await dialog.showSaveDialog(ctx.mainWindow, options)
        : await dialog.showSaveDialog(options)
      if (picked.canceled || !picked.filePath) {
        return { path: null, manifest: null, secretCount: 0 }
      }

      const snapshot = ctx.store.workspacePackSnapshot(workspacePath, scope)
      const written = await writeWorkspacePack({
        snapshot,
        scope,
        manifest: {
          createdAt: new Date().toISOString(),
          appVersion: app.getVersion(),
          platform: process.platform,
          workspace: { name: detail.workspace.name, path: workspacePath },
          origin: hostname(),
        },
        workspacePath,
        checkpointRoot: join(app.getPath('userData'), 'checkpoints'),
        target: picked.filePath,
        onProgress: (progress) => ctx.broadcast({ type: 'pack.progress', ...progress }),
      })
      return {
        path: picked.filePath,
        manifest: written.manifest,
        secretCount: written.secretCount,
      }
    },
  )

  /**
   * 预估：只是为了在导出前告诉用户「这个包大概多大」。
   *
   * 不写任何文件、不弹对话框；范围与导出界面当前勾选一致，切勾选时重算。
   * 工作区不存在时直接报错，界面据此显示「无法估算」。
   */
  ctx.handle(
    'pilot:pack-estimate',
    async (workspacePath: string, rawScope?: Partial<WorkspacePackScope>) => {
      const detail = ctx.store.workspaceDetail(workspacePath)
      const scope = normalizePackScope(rawScope)
      // 全部取消勾选时 estimate 自己会短路返回 0，不必在这里另开一条分支。
      const snapshot = ctx.store.workspacePackSnapshot(workspacePath, scope)
      return estimateWorkspacePack({
        snapshot,
        scope,
        workspacePath,
        workspaceName: detail.workspace.name,
        checkpointRoot: join(app.getPath('userData'), 'checkpoints'),
      })
    },
  )

  /**
   * 导入：选包 → （可选）选目标目录 → 落文件 → 合并进本机。
   *
   * 目标目录在读到 manifest 之后才问，这样对话框标题能带上包里的工作区名与
   * 是否含密钥，用户勾选时就知道会覆盖什么。任何失败都返回 `ok:false`，
   * 界面据此保留对话框并显示原因。
   */
  ctx.handle('pilot:pack-import', async (targetPath?: string) => {
    const picked = ctx.mainWindow
      ? await dialog.showOpenDialog(ctx.mainWindow, {
          title: '导入 Pilot 工作区包',
          properties: ['openFile'],
          filters: [{ name: 'Pilot 工作区包', extensions: ['zip'] }],
        })
      : await dialog.showOpenDialog({
          title: '导入 Pilot 工作区包',
          properties: ['openFile'],
          filters: [{ name: 'Pilot 工作区包', extensions: ['zip'] }],
        })
    if (picked.canceled || !picked.filePaths[0]) return cancelledImport()

    // 目标目录已经由调用方给定时不再追问；否则读到 manifest 之后再问，标题能带上
    // 包里的工作区名与是否含密钥，用户勾选时就知道会覆盖什么。
    const preset = targetPath ?? ''
    return importWorkspacePackFromFile(
      {
        store: ctx.store,
        checkpointRoot: join(app.getPath('userData'), 'checkpoints'),
        broadcast: ctx.broadcast,
        confirmOverwrite: async (overview) => {
          const options = {
            type: 'warning' as const,
            title: '导入会覆盖已有内容',
            message: '导入会覆盖目标工作区里的已有内容，是否继续？',
            detail: packOverwriteDetail(overview),
            buttons: ['继续导入', '取消'],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
          }
          const pickedChoice = ctx.mainWindow
            ? await dialog.showMessageBox(ctx.mainWindow, options)
            : await dialog.showMessageBox(options)
          return pickedChoice.response === 0
        },
      },
      picked.filePaths[0],
      async (incoming, current) => {
        if (preset) return preset
        if (current) return current
        const title = incoming.includesSecrets
          ? `导入「${incoming.workspace.name}」到…（此包含密钥）`
          : `导入「${incoming.workspace.name}」到…`
        const chosen = ctx.mainWindow
          ? await dialog.showOpenDialog(ctx.mainWindow, {
              title,
              defaultPath: app.getPath('documents'),
              properties: ['openDirectory', 'createDirectory'],
            })
          : await dialog.showOpenDialog({
              title,
              defaultPath: app.getPath('documents'),
              properties: ['openDirectory', 'createDirectory'],
            })
        return chosen.canceled ? null : (chosen.filePaths[0] ?? null)
      },
    )
  })
}
