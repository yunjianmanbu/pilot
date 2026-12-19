import { useEffect, useState } from 'react'
import type {
  ApprovalMode,
  ReviewReport,
  RemoteHostSnapshot,
  Session,
  SessionSummary,
  UpdateState,
} from '../../shared/types'
import { SparkIcon } from './icons'
import { t } from './i18n'
import { emptyLiveRun, stripIpcWrapper, type LiveRun } from './ui'

// App 的顶部常量、纯函数与两个小的展示组件。它们只依赖参数与 t()，
// 与 App 组件内部的 state / useCallback 无关：放在这里，改配色、改文案、
// 改「顶部标题编辑」时不必在 4000 行的 App 里翻找。

export const APPROVAL_MODES: Array<{ value: ApprovalMode; label: string }> = [
  { value: 'auto', label: t("全部自动") },
  { value: 'manual', label: t("只读自动") },
  { value: 'ask', label: t("逐条审批") },
]

export const APPROVAL_LABELS: Record<ApprovalMode, string> = {
  auto: t("全部自动"),
  manual: t("只读自动"),
  ask: t("逐条审批"),
  acceptEdits: t("全部自动"),
  plan: t("只读自动"),
  dontAsk: t("只读自动"),
}

export const SESSION_PAGE_SIZE = 120
/**
 * How many dialogue messages one "load earlier" step brings back. Two messages
 * make a turn, so this is six turns: scrolling back stays in transcript order
 * instead of dumping the rest of the conversation above the reader at once.
 */
export const EARLIER_DIALOGUE_LIMIT = 12
/** How many opened runs one session keeps cached for later switches. */
export const LOADED_RUN_CACHE_SIZE = 8

export const INITIAL_UPDATE: UpdateState = {
  status: 'idle',
  currentVersion: '',
  // 真实通道由主进程随第一份状态回填；未拿到之前按产品化版显示，免得闪一下「开发版」。
  channel: 'production',
  release: null,
  progress: 0,
  transferred: 0,
  total: 0,
  message: t("正在读取更新状态…"),
  checkedAt: null,
  canInstall: false,
  elevationRequired: false,
  relocatingToUserDir: false,
}

export function errorMessage(error: unknown): string {
  // 主进程的拒绝理由原样说清楚，但要先剥掉 Electron 的
  // 「Error invoking remote method 'pilot:xxx': Error:」外壳，否则卡片里那行错误
  // 有半截是 IPC 包装，不是用户能看懂的原因。
  return stripIpcWrapper(error instanceof Error ? error.message : String(error))
}

/**
 * `sessions.list` 的收窄已经在主进程做完了（`main/remote/remote-shape.ts`），
 * 这里只保留「回包残缺时不让侧栏崩掉」的一道兑底：字段不在就按空列表处理。
 * 以前在渲染层按形状过滤会顺手丢掉 `workspaceName`，远程会话因此看上去
 * 没有工作区——那正是这段兑底不该再自己挑字段的原因。
 */
export function pickRemoteSnapshot(raw: RemoteHostSnapshot | null | undefined): RemoteHostSnapshot {
  return {
    sessions: Array.isArray(raw?.sessions) ? raw.sessions : [],
    workspaces: Array.isArray(raw?.workspaces) ? raw.workspaces : [],
    roots: Array.isArray(raw?.roots) ? raw.roots : [],
  }
}

export function summaryOf(session: Session): SessionSummary {
  return {
    id: session.id,
    title: session.title,
    workspacePath: session.workspacePath,
    ...(session.parentWorkspacePath
      ? { parentWorkspacePath: session.parentWorkspacePath }
      : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    running: session.running,
    paused: session.paused,
    ...(session.pausedAt ? { pausedAt: session.pausedAt } : {}),
    ...(session.pauseInstruction ? { pauseInstruction: session.pauseInstruction } : {}),
    canContinue: session.canContinue,
    ...(session.lastRunStatus ? { lastRunStatus: session.lastRunStatus } : {}),
    ...(session.lastRunError ? { lastRunError: session.lastRunError } : {}),
    sessionModelId: session.sessionModelId,
    messageCount: session.messages.length,
    instructionCount: session.messages.filter(
      (message) => message.role === 'user' && !message.control,
    ).length,
    queueCount: session.queue.length,
    todoCount: session.todos.filter((todo) => todo.status === 'pending').length,
    ...(session.runInstruction ? { runInstruction: session.runInstruction } : {}),
    ...(session.runStartedAt ? { runStartedAt: session.runStartedAt } : {}),
    approvalMode: session.approvalMode,
    plan: session.plan,
    kind: session.kind,
    review: session.review ?? null,
    reviewReport: session.reviewReport ?? null,
  }
}

/**
 * 会话所在的「主工作区」。
 *
 * 开启「每个任务一个文件夹」后，`workspacePath` 是主工作区下的 TASK-* 目录；
 * 侧栏分组、工作区筛选、切工作区、打开工作区详情都应该回到主工作区，
 * 否则一个任务就等于一个新项目，回来切一次就多一行分组。
 */
export function workspaceRootOf(session: {
  workspacePath: string
  parentWorkspacePath?: string
}): string {
  return session.parentWorkspacePath || session.workspacePath
}

export function omit<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record }
  delete next[key]
  return next
}

export function updateLive(
  previous: Record<string, LiveRun>,
  sessionId: string,
  runId: string,
  updater: (live: LiveRun) => LiveRun,
): Record<string, LiveRun> {
  const current = previous[sessionId] ?? { ...emptyLiveRun(sessionId), runId }
  return { ...previous, [sessionId]: updater(current) }
}

export function SessionTitleEditor({
  session,
  onRename,
}: {
  session: Session | null
  onRename: (sessionId: string, title: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(session?.title ?? '')

  useEffect(() => {
    if (!editing) setValue(session?.title ?? '')
  }, [session?.id, session?.title, editing])

  if (!session) return <span className="header-title muted">{t("未选择会话")}</span>

  if (editing) {
    const commit = () => {
      setEditing(false)
      const title = value.trim()
      if (title && title !== session.title) onRename(session.id, title)
    }
    return (
      <input
        className="header-title-input"
        value={value}
        autoFocus
        maxLength={120}
        onChange={(event) => setValue(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            commit()
          } else if (event.key === 'Escape') {
            setEditing(false)
            setValue(session.title)
          }
        }}
      />
    )
  }

  return (
    <button
      type="button"
      className="header-title"
      onClick={() => setEditing(true)}
      title={t("点击重命名")}
    >
      {session.title}
    </button>
  )
}

export const REVIEW_VERDICT: Record<ReviewReport['verdict'], string> = {
  pass: t("通过"),
  needs_work: t("需要处理"),
  blocked: t("证据受阻"),
}

export function reviewAverage(report: ReviewReport): number {
  const { correctness, evidence, safety, efficiency } = report.scores
  return Math.round((correctness + evidence + safety + efficiency) / 4)
}

export function ReviewBanner({
  session,
  handingOff,
  onOpenReport,
  onHandoff,
}: {
  session: Session
  handingOff: boolean
  onOpenReport: () => void
  onHandoff: () => void
}) {
  const review = session.review
  if (!review) return null
  const report = session.reviewReport
  const scope =
    review.sessions === 'all'
      ? t("所有工作区")
      : review.sessions === 'workspace'
        ? t("当前工作区")
        : t("{v1} 个指定会话", { v1: review.sessions.length })
  return (
    <div className="review-banner">
      <span className="review-banner-mark">
        <SparkIcon width={17} height={17} />
      </span>
      <div className="review-banner-text">
        <strong>
          {t("只读复盘 ·")}{scope}
          {report ? (
            <span className={`review-banner-verdict verdict-${report.verdict}`}>
              {REVIEW_VERDICT[report.verdict]} {reviewAverage(report)}
            </span>
          ) : (
            <span className="review-banner-pending">{t("评估中，尚未生成报告")}</span>
          )}
        </strong>
        <span title={review.roots.map((root) => root.path).join('\n')}>
          {t("可读目录：")}{review.roots.map((root) => root.name).join(' · ')}
          {review.objective ? t(" · 目标：{v1}", { v1: review.objective.slice(0, 60) }) : ''}
        </span>
      </div>
      <div className="review-banner-actions">
        {report ? (
          <button type="button" className="button ghost small" onClick={onOpenReport}>
            {t("查看报告")}</button>
        ) : null}
        <button
          type="button"
          className="button primary small"
          onClick={onHandoff}
          disabled={!report || handingOff}
          title={report ? t("新建普通编码会话处理报告中的问题") : t("先完成评估并生成报告")}
        >
          {handingOff ? <i className="spinner" /> : null}
          {handingOff ? t("创建中…") : t("交接修复")}
        </button>
      </div>
    </div>
  )
}
