import { useEffect, useState } from 'react'
import type {
  WorkspacePackEstimate,
  WorkspacePackExportResult,
  WorkspacePackImportResult,
  WorkspacePackProgress,
  WorkspacePackScope,
} from '../../../shared/workspace-pack'
import { XIcon, InfoIcon, FolderIcon, FilesIcon } from '../icons'
import { t } from '../i18n'
import {
  PACK_SCOPE_KEYS,
  canStartPackExport,
  formatPackBytes,
  packImportSegments,
  packScopeNeedsSecretAck,
  togglePackScope,
  initialPackScope,
  type PackScopeKey,
} from '../workspace-pack-view'
import { useEscapeClose } from './useEscapeClose'

type PackMode = 'export' | 'import'

/** 每个复选框的标题与说明：文案只在渲染层出现，键是范围字段名。 */
function scopeCopy(key: PackScopeKey): { label: string; hint: string } {
  switch (key) {
    case 'sessions':
      return {
        label: t("会话与任务"),
        hint: t("全部会话、消息、待办、计划、评审报告与定时任务。"),
      }
    case 'files':
      return {
        label: t("工作区文件"),
        hint: t("按 .gitignore 与内置排除规则跳过 node_modules、.git 等目录。"),
      }
    default:
      return {
        label: t("检查点快照"),
        hint: t("可以让导入端回退到导出时的文件状态，体积较大。"),
      }
  }
}

function summaryCounts(result: WorkspacePackImportResult): string[] {
  const names: Record<string, string> = {
    sessions: t("个会话"),
    messages: t("条消息"),
    todos: t("条待办"),
    scheduled: t("个定时任务"),
    files: t("个文件"),
    checkpoints: t("个检查点文件"),
    secrets: t("条密钥"),
  }
  return packImportSegments(result)
    .filter((segment) => segment.count > 0)
    .map((segment) => `${segment.count} ${names[segment.key] ?? segment.key}`)
}

/** 导出/导入进行中的进度条：显示主进程推来的阶段文案与 current / total。 */
function PackProgressView({
  progress,
  fallback,
  hint,
}: {
  progress: WorkspacePackProgress | null
  fallback: string
  hint?: string
}) {
  const total = progress?.total ?? 0
  const current = Math.max(0, progress?.current ?? 0)
  const percent = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : null
  return (
    <div className="pack-progress" role="status" aria-live="polite">
      <div className="pack-progress-head">
        <strong>{progress?.message ?? fallback}</strong>
        {percent !== null ? <span>{percent}%</span> : null}
      </div>
      <div
        className="pack-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
      >
        <i
          className={`pack-progress-bar${percent === null ? ' is-indeterminate' : ''}`}
          style={percent === null ? undefined : { width: `${percent}%` }}
        />
      </div>
      {hint ? <small>{hint}</small> : null}
    </div>
  )
}

export function WorkspacePackDialog({
  initialMode = 'export',
  workspacePath,
  workspaceName,
  onClose,
  onImported,
  onError,
}: {
  initialMode?: PackMode
  workspacePath: string | null
  workspaceName: string | null
  onClose: () => void
  onImported: (path: string) => Promise<void>
  onError: (message: string) => void
}) {
  const [mode, setMode] = useState<PackMode>(initialMode)
  const [scope, setScope] = useState<WorkspacePackScope>(initialPackScope)
  const [secretAck, setSecretAck] = useState(false)
  const [busy, setBusy] = useState(false)
  const [exported, setExported] = useState<WorkspacePackExportResult | null>(null)
  const [imported, setImported] = useState<WorkspacePackImportResult | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  /** 预估大小：勾选范围一变就重算，所以它跟着 scope 走而不是只在打开时算一次。 */
  const [estimate, setEstimate] = useState<WorkspacePackEstimate | null>(null)
  const [estimateBusy, setEstimateBusy] = useState(false)
  const [estimateFailed, setEstimateFailed] = useState(false)
  const [progress, setProgress] = useState<WorkspacePackProgress | null>(null)

  // 主进程把导出/导入的当前阶段经 `pack.progress` 推送过来，对话框开着时就订阅。
  useEffect(() => {
    return window.pilot.onEvent((event) => {
      if (event.type !== 'pack.progress') return
      setProgress({
        direction: event.direction,
        phase: event.phase,
        message: event.message,
        current: event.current,
        total: event.total,
      })
    })
  }, [])

  useEffect(() => {
    if (mode !== 'export' || !workspacePath) {
      setEstimate(null)
      setEstimateFailed(false)
      return
    }
    let cancelled = false
    setEstimateBusy(true)
    // 连点几个复选框时不必每次都扫目录：停 250ms 再算。
    const timer = window.setTimeout(() => {
      void window.pilot
        .estimateWorkspacePack(workspacePath, scope)
        .then((value) => {
          if (cancelled) return
          setEstimate(value)
          setEstimateFailed(false)
        })
        .catch(() => {
          if (cancelled) return
          setEstimate(null)
          setEstimateFailed(true)
        })
        .finally(() => {
          if (!cancelled) setEstimateBusy(false)
        })
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [mode, workspacePath, scope])

  useEscapeClose(() => {
    if (!busy) onClose()
  })

  const needsAck = packScopeNeedsSecretAck(scope)
  const canExport = Boolean(workspacePath) && canStartPackExport(scope, secretAck, busy)

  const runExport = async () => {
    if (!workspacePath) return
    setBusy(true)
    setFailure(null)
    setExported(null)
    setProgress(null)
    try {
      const result = await window.pilot.exportWorkspacePack(workspacePath, scope)
      // 用户在保存对话框里点了取消：什么都不提示，保持当前勾选。
      if (!result.path) return
      setExported(result)
    } catch (caught) {
      setFailure(caught instanceof Error ? caught.message : String(caught))
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
      setProgress(null)
    }
  }

  const runImport = async () => {
    setBusy(true)
    setFailure(null)
    setImported(null)
    setProgress(null)
    try {
      const result = await window.pilot.importWorkspacePack()
      if (result.cancelled) return
      if (!result.ok) {
        const message = result.error ?? t("导入失败")
        setFailure(message)
        onError(message)
        return
      }
      setImported(result)
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setFailure(message)
      onError(message)
    } finally {
      setBusy(false)
      setProgress(null)
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={() => (busy ? undefined : onClose())}>
      <div
        className="modal workspace-pack-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("工作区导出与导入")}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <h2>{t("工作区导出与导入")}</h2>
            <p>{t("把整个工作区打成一个 .zip 包，在另一台机器的 Pilot 里完整恢复。")}</p>
          </div>
          <div className="modal-head-actions">
            <button
              type="button"
              className="modal-close"
              onClick={onClose}
              disabled={busy}
              aria-label={t("关闭")}
            >
              <XIcon width={17} height={17} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          <div className="pack-mode-tabs" role="tablist">
            {(['export', 'import'] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={mode === value}
                className={`pack-mode-tab${mode === value ? ' is-active' : ''}`}
                disabled={busy}
                onClick={() => {
                  setMode(value)
                  setFailure(null)
                }}
              >
                {value === 'export' ? t("导出") : t("导入")}
              </button>
            ))}
          </div>

          {mode === 'export' ? (
            <>
              <div className="pack-target">
                <FolderIcon width={15} height={15} />
                {workspacePath ? (
                  <span>
                    <strong>{workspaceName ?? workspacePath}</strong>
                    <code>{workspacePath}</code>
                  </span>
                ) : (
                  <span>{t("还没有打开工作区：先在工作区列表里选一个再导出。")}</span>
                )}
              </div>

              <div className="pack-scopes">
                {PACK_SCOPE_KEYS.map((key) => {
                  const copy = scopeCopy(key)
                  const disabled = busy
                  return (
                    <label
                      key={key}
                      className={`pack-scope-row${disabled ? ' is-disabled' : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={scope[key]}
                        disabled={disabled}
                        onChange={(event) => {
                          const next = togglePackScope(scope, key, event.target.checked)
                          setScope(next)
                          if (!packScopeNeedsSecretAck(next)) setSecretAck(false)
                        }}
                      />
                      <span className="pack-scope-text">
                        <strong>{copy.label}</strong>
                        <small>{copy.hint}</small>
                      </span>
                    </label>
                  )
                })}
              </div>

              <div className="pack-estimate" role="status" aria-live="polite">
                <InfoIcon width={14} height={14} />
                <span>
                  {estimateBusy && !estimate ? (
                    <strong>{t("正在估算导出包大小…")}</strong>
                  ) : estimate ? (
                    <>
                      <strong>
                        {t("预估导出包大小 约 {v1}", {
                          v1: formatPackBytes(estimate.estimatedBytes),
                        })}
                      </strong>
                      <small>
                        {t("{v1} 个文件，未压缩 {v2}", {
                          v1: estimate.files,
                          v2: formatPackBytes(estimate.rawBytes),
                        })}
                        {estimate.truncated
                          ? t("；文件数已到上限，实际包会小一些")
                          : estimate.skippedFiles > 0
                            ? t("；{v1} 个文件因过大被跳过", { v1: estimate.skippedFiles })
                            : ''}
                      </small>
                    </>
                  ) : estimateFailed ? (
                    <strong>{t("估计大小失败，点导出后以实际文件为准")}</strong>
                  ) : (
                    <strong>{t("先勾选要导出的内容")}</strong>
                  )}
                </span>
              </div>

              {needsAck ? (
                <div className="pack-secret-warning">
                  <InfoIcon width={14} height={14} />
                  <div>
                    <strong>{t("这个包会以明文包含密钥")}</strong>
                    <p>
                      {t("SMTP 授权码与测试验证码会以可读文本写进 .zip。任何拿到这个文件的人都能读到它们；导入后会用本机 safeStorage 重新加密。")}
                    </p>
                    <label className="pack-secret-ack">
                      <input
                        type="checkbox"
                        checked={secretAck}
                        disabled={busy}
                        onChange={(event) => setSecretAck(event.target.checked)}
                      />
                      {t("我了解此包含明文密钥，会妥善保管")}
                    </label>
                  </div>
                </div>
              ) : null}

              {busy ? (
                <PackProgressView
                  progress={progress}
                  fallback={t("正在打包…")}
                  hint={t("包较大时可能需要几分钟，请不要关闭窗口。")}
                />
              ) : null}

              {exported ? (
                <div className="pack-result">
                  <FilesIcon width={15} height={15} />
                  <div>
                    <strong>{t("已导出")}</strong>
                    <code>{exported.path}</code>
                    <small>
                      {exported.manifest
                        ? t("包含 {v1} 个会话、{v2} 个文件、{v3}", {
                            v1: exported.manifest.counts.sessions,
                            v2: exported.manifest.counts.files,
                            v3: formatPackBytes(exported.manifest.counts.fileBytes),
                          })
                        : t("已写出导出包")}
                      {exported.secretCount > 0
                        ? t("；其中 {v1} 条密钥为明文", { v1: exported.secretCount })
                        : ''}
                    </small>
                  </div>
                </div>
              ) : null}

              <div className="modal-actions">
                <button type="button" className="button ghost" onClick={onClose} disabled={busy}>
                  {t("关闭")}
                </button>
                <button
                  type="button"
                  className="button primary"
                  disabled={!canExport}
                  onClick={() => void runExport()}
                >
                  {busy ? t("正在打包…") : t("导出为 .zip")}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="pack-import-intro">
                <p>
                  {t("导入会先选一个导出包，再选目标文件夹；包里的文件、会话、待办、定时任务与设置会合并进本机，同名会话按 id 去重。如果会覆盖目标目录里的同名文件或本机同名设置，会先弹窗列出明细让你确认。")}
                </p>
                <p className="pack-import-tip">
                  {t("如果包里带了密钥，导入时会用它重新加密写回本机，包文件本身可以直接删除。")}
                </p>
              </div>

              {busy ? (
                <PackProgressView
                  progress={progress}
                  fallback={t("正在读取导出包…")}
                  hint={t("包较大时可能需要几分钟，请不要关闭窗口。")}
                />
              ) : null}

              {imported ? (
                <div className="pack-result">
                  <FilesIcon width={15} height={15} />
                  <div>
                    <strong>{t("已导入「{v1}」", { v1: imported.workspaceName ?? '' })}</strong>
                    <code>{imported.workspacePath}</code>
                    <small>{summaryCounts(imported).join(' · ') || t("包里没有可导入的内容")}</small>
                    {imported.warnings.length > 0 ? (
                      <ul className="pack-warnings">
                        {imported.warnings.map((warning) => (
                          <li key={warning}>{warning}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {failure ? (
                <div className="pack-failure" role="alert">
                  {failure}
                </div>
              ) : null}

              <div className="modal-actions">
                <button type="button" className="button ghost" onClick={onClose} disabled={busy}>
                  {t("关闭")}
                </button>
                {imported?.workspacePath ? (
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => {
                      const path = imported.workspacePath
                      if (!path) return
                      void onImported(path).then(onClose)
                    }}
                  >
                    {t("打开这个工作区")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="button primary"
                    disabled={busy}
                    onClick={() => void runImport()}
                  >
                    {busy ? t("正在导入…") : t("选择导出包并导入")}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
