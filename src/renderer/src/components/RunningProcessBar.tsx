import { useEffect, useRef, useState } from 'react'
import type { RunningProcessSummary } from '../../../shared/types'
import { ChevronDownIcon, TerminalIcon, XIcon } from '../icons'
import { t } from '../i18n'
import { workspaceKey } from '../session-merge'
import { ProcessDetailDialog } from './ProcessDetailDialog'

export interface RunningProcessBarProps {
  /** 当前工作区里仍然活着的进程；会话结束后它们继续运行，直到用户关闭或 Pilot 退出。 */
  processes: RunningProcessSummary[]
  /** 正在关闭的那个进程 id：按钮置灰，避免连点。 */
  closing?: string | null
  /** 一上来就展开下方预览面板；默认收起，常态只是一行芯片。 */
  defaultOpen?: boolean
  onClose(processId: string): void
}

/**
 * 进程条按**工作区**限定可见范围，不是按单个会话。
 *
 * 曾经是「Pilot 级全量清单，本会话的排前面」，理由是切换会话时进程不能凭空消失。
 * 但同时开着两个工作区时，这个口径就变成了「A 工作区的会话顶部列着 B 工作区的
 * dev server」，关掉它会打断另一边的活，用户只能靠 cwd 猜。所以改成按工作区
 * 分组：同一个工作区下的会话共享这批进程（切会话仍然不丢），跨工作区互相看不见。
 *
 * 归属口径与侧栏分组一致：任务目录会话（`parentWorkspacePath`）算它的主工作区。
 * 查不到归属的进程（会话已删除、进程还活着）保留显示：从界面上彻底消失比显示
 * 在可能不对的工作区里更容易被当成「进程被关掉了」，而那正是这套机制要消除的事。
 */
export interface ProcessScopeSession {
  id: string
  workspacePath: string
  parentWorkspacePath?: string
}

export function scopeProcessesToWorkspace(
  processes: RunningProcessSummary[],
  sessions: ProcessScopeSession[],
  workspacePath: string | null,
  sessionId: string | null,
): RunningProcessSummary[] {
  let target = workspacePath ? workspaceKey(workspacePath) : ''
  const ownerOf = new Map<string, string>()
  for (const entry of sessions) {
    const key = workspaceKey(entry.parentWorkspacePath || entry.workspacePath)
    ownerOf.set(entry.id, key)
    // 当前会话自己说了算：它可能是一次任务目录会话，归属是主工作区。
    if (sessionId && entry.id === sessionId) target = key
  }
  // 没有工作区上下文（首屏还没拿到会话/工作区）时不做过滤，否则进程条会闪一下空白。
  if (!target) return processes
  return processes.filter((process) => {
    const owner = process.sessionId ? ownerOf.get(process.sessionId) : undefined
    return owner === undefined || owner === target
  })
}

/**
 * 同一个工作区里的多条进程：本会话启动的排前面。
 * 切会话不能让进程消失（那看起来就像被关掉了），但当前会话的那几条最可能是用户
 * 此刻要关的，所以顺序按它调。
 */
export function orderProcessesForSession(
  processes: RunningProcessSummary[],
  sessionId: string | null,
): RunningProcessSummary[] {
  if (!sessionId) return processes
  return [...processes].sort(
    (left, right) =>
      Number(right.sessionId === sessionId) - Number(left.sessionId === sessionId),
  )
}

/** 「已运行 3 分钟」：只给一个粗粒度，不值得每秒重画。详情弹层也用它，两处措辞才一致。 */
export function elapsedLabel(startedAt: string, now: number): string {
  const started = Date.parse(startedAt)
  if (!Number.isFinite(started)) return ''
  const seconds = Math.max(0, Math.round((now - started) / 1000))
  // 用「不到 1 分钟」而不是「刚刚启动」：两处都拼在「已运行 {time}」里，
  // 「已运行 刚刚启动」不成句。
  if (seconds < 60) return t('不到 1 分钟')
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return t('{n} 分钟', { n: minutes })
  const hours = Math.floor(minutes / 60)
  return t('{n} 小时 {m} 分', { n: hours, m: minutes % 60 })
}

/**
 * 聊天区上方的进程条。
 *
 * 存在的理由是一次事故：智能体启动的 dev server 以前挂在「一轮对话」上，run
 * 一结束（哪怕只是暂停或被自己写的第一行结论打断）就在 finally 里被清掉，用户
 * 看到的是「程序莫名其妙没了」。现在进程跟着 Pilot 活，所以界面必须能回答两个
 * 问题：**还有哪些在跑**、**怎么关掉它**。关闭走主进程的 stopProcess，与模型
 * 自己调 stop_process 是同一条路径，并且会通知智能体。
 *
 * 形态：常态就是**一行**芯片（超出横向滚动，不换行、不挤压布局），点标题把更细的
 * 信息在**下方**拉成一块下拉面板，覆盖在正文之上而不是把正文挤短。
 */
export function RunningProcessBar({
  processes,
  closing,
  defaultOpen = false,
  onClose,
}: RunningProcessBarProps) {
  const [now, setNow] = useState(() => Date.now())
  /** 展开态只多出一块下方预览面板：芯片行始终在，不再「收起就整行藏掉」。 */
  const [open, setOpen] = useState(defaultOpen)
  /** 打开详情的是哪个进程。进程退出后它从列表里消失，弹层随之自动收起。 */
  const [detailId, setDetailId] = useState<string | null>(null)
  /** 点面板外部或按 Esc 就收起：下拉面板挡住了正文，用户得有个不看就走的路。 */
  const rootRef = useRef<HTMLDivElement | null>(null)

  // 运行时长每 30 秒刷新一次；进程集合变化由 App 的事件驱动。
  useEffect(() => {
    if (processes.length === 0) return
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [processes.length])

  const detail = detailId
    ? processes.find((process) => process.processId === detailId) ?? null
    : null

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      // 详情弹层挂在 body 上，不在这棵子树里：点它不该把面板关掉。
      if (rootRef.current?.contains(target)) return
      if (target instanceof Element && target.closest('.modal-backdrop')) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      // 详情弹层自己也监听 Esc；它开着时让给弹层，避免一次按两下。
      if (event.key !== 'Escape' || detailId) return
      setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, detailId])

  if (processes.length === 0) return null

  return (
    <div
      ref={rootRef}
      className={`running-process-bar${open ? ' is-open' : ''}`}
      role="region"
      aria-label={t('运行中的进程')}
    >
      <div className="running-process-row">
        <button
          type="button"
          className="running-process-bar-title"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          title={open ? t('收起进程列表') : t('展开进程列表')}
        >
          <TerminalIcon width={13} height={13} />
          {t('运行中')}
          <span className="running-process-count">{processes.length}</span>
          <ChevronDownIcon
            width={12}
            height={12}
            className={`running-process-chevron${open ? ' is-open' : ''}`}
          />
        </button>
        {/* 常态这一行：芯片多了横向滚动，不换行、不往左缩。 */}
        <ul className="running-process-list">
          {processes.map((process) => {
            const busy = closing === process.processId
            const elapsed = elapsedLabel(process.startedAt, now)
            const commandLine = [process.command, ...process.args].join(' ')
            return (
              <li
                key={process.processId}
                className={`running-process-chip${process.ready ? '' : ' pending'}`}
                title={`${commandLine}${process.cwd ? `\n${process.cwd}` : ''}`}
              >
                <button
                  type="button"
                  className="running-process-chip-main"
                  onClick={() => setDetailId(process.processId)}
                  aria-label={t('查看 {label} 的详情', { label: process.label })}
                >
                  <span
                    className={`running-process-dot${process.ready ? ' live' : ''}`}
                    aria-hidden
                  />
                  <span className="running-process-name">{process.label}</span>
                  {/* 芯片行直接露出命令行：只给标签时，用户无从确认跑的是哪条命令。 */}
                  <span className="running-process-command mono" title={commandLine}>
                    {commandLine}
                  </span>
                  <span className="running-process-meta">
                    {process.pid ? `PID ${process.pid}` : ''}
                    {process.pid && elapsed ? ' · ' : ''}
                    {elapsed ? t('已运行 {time}', { time: elapsed }) : ''}
                  </span>
                </button>
                <button
                  type="button"
                  className="running-process-close"
                  onClick={() => onClose(process.processId)}
                  disabled={busy}
                  title={t('关闭这个进程，并通知智能体')}
                  aria-label={t('关闭 {label}', { label: process.label })}
                >
                  {busy ? <i className="spinner" /> : <XIcon width={12} height={12} />}
                </button>
              </li>
            )
          })}
        </ul>
      </div>
      {/* 展开态：在芯片行下方拉出一块预览面板（覆盖正文，不改变会话高度）。 */}
      {open ? (
        <ul className="running-process-panel">
          {processes.map((process) => {
            const busy = closing === process.processId
            const elapsed = elapsedLabel(process.startedAt, now)
            const commandLine = [process.command, ...process.args].join(' ')
            const status = process.running
              ? process.ready
                ? t('已就绪')
                : t('运行中')
              : t('已退出（代码 {code}）', { code: process.exitCode ?? '?' })
            return (
              <li key={process.processId} className="running-process-panel-row">
                <button
                  type="button"
                  className="running-process-panel-main"
                  onClick={() => setDetailId(process.processId)}
                  aria-label={t('查看 {label} 的详情', { label: process.label })}
                >
                  <span className="running-process-panel-line">
                    <span
                      className={`running-process-dot${process.ready ? ' live' : ''}`}
                      aria-hidden
                    />
                    <span className="running-process-panel-name">{process.label}</span>
                    <span className="running-process-panel-meta">
                      {status}
                      {process.pid ? ` · PID ${process.pid}` : ''}
                      {elapsed ? ` · ${t('已运行 {time}', { time: elapsed })}` : ''}
                    </span>
                  </span>
                  <span className="running-process-panel-cmd">
                    <span className="running-process-panel-command mono">{commandLine}</span>
                    {process.cwd ? (
                      <span className="running-process-panel-cwd">{process.cwd}</span>
                    ) : null}
                  </span>
                </button>
                <button
                  type="button"
                  className="running-process-close running-process-panel-close"
                  onClick={() => onClose(process.processId)}
                  disabled={busy}
                  title={t('关闭这个进程，并通知智能体')}
                  aria-label={t('关闭 {label}', { label: process.label })}
                >
                  {busy ? <i className="spinner" /> : <XIcon width={12} height={12} />}
                </button>
              </li>
            )
          })}
        </ul>
      ) : null}
      {detail ? (
        <ProcessDetailDialog
          process={detail}
          closing={closing === detail.processId}
          onClose={() => setDetailId(null)}
          onStop={(processId) => {
            // 关掉之后列表里就没有它了，弹层跟着收起，避免停在一个已失效的进程上。
            setDetailId(null)
            onClose(processId)
          }}
        />
      ) : null}
    </div>
  )
}
