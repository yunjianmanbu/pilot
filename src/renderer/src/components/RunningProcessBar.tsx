import { useEffect, useState } from 'react'
import type { RunningProcessSummary } from '../../../shared/types'
import { TerminalIcon, XIcon } from '../icons'
import { t } from '../i18n'

export interface RunningProcessBarProps {
  /** 本会话仍然活着的进程；会话结束后它们继续运行，直到用户关闭或 Pilot 退出。 */
  processes: RunningProcessSummary[]
  /** 正在关闭的那个进程 id：按钮置灰，避免连点。 */
  closing?: string | null
  onClose(processId: string): void
}

/**
 * 进程条显示 Pilot 里所有活着的长驻进程，只把当前会话启动的排前面。
 * 不按会话过滤是有原因的：用户切到另一个会话（或新开一个空会话）时，之前启动的
 * dev server 还在跑，如果它从界面上消失，看起来就跟「程序被关掉了」一样，而这正是
 * 这套机制要消除的困惑。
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

/** 「已运行 3 分钟」：只给一个粗粒度，不值得每秒重画。 */
function elapsedLabel(startedAt: string, now: number): string {
  const started = Date.parse(startedAt)
  if (!Number.isFinite(started)) return ''
  const seconds = Math.max(0, Math.round((now - started) / 1000))
  if (seconds < 60) return t('刚刚启动')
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
 */
export function RunningProcessBar({ processes, closing, onClose }: RunningProcessBarProps) {
  const [now, setNow] = useState(() => Date.now())

  // 运行时长每 30 秒刷新一次；进程集合变化由 App 的事件驱动。
  useEffect(() => {
    if (processes.length === 0) return
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [processes.length])

  if (processes.length === 0) return null

  return (
    <div className="running-process-bar" role="region" aria-label={t('运行中的进程')}>
      <span className="running-process-bar-title">
        <TerminalIcon width={13} height={13} />
        {t('运行中')}
        <span className="running-process-count">{processes.length}</span>
      </span>
      <ul className="running-process-list">
        {processes.map((process) => {
          const busy = closing === process.processId
          const elapsed = elapsedLabel(process.startedAt, now)
          const detail = [process.command, ...process.args].join(' ')
          return (
            <li
              key={process.processId}
              className={`running-process-chip${process.ready ? '' : ' pending'}`}
              title={`${detail}${process.cwd ? `\n${process.cwd}` : ''}`}
            >
              <span className={`running-process-dot${process.ready ? ' live' : ''}`} aria-hidden />
              <span className="running-process-name">{process.label}</span>
              <span className="running-process-meta">
                {process.pid ? `PID ${process.pid}` : ''}
                {process.pid && elapsed ? ' · ' : ''}
                {elapsed ? t('已运行 {time}', { time: elapsed }) : ''}
              </span>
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
  )
}
