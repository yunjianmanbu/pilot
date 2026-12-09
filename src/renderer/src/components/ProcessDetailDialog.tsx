import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { RunningProcessOutput, RunningProcessSummary } from '../../../shared/types'
import { copyText } from '../clipboard'
import { t } from '../i18n'
import { CheckIcon, CopyIcon, RefreshIcon, XIcon } from '../icons'
import { formatClock } from '../ui'
import { elapsedLabel } from './RunningProcessBar'
import { useEscapeClose } from './useEscapeClose'

/**
 * 一条长驻进程的详情：它到底是什么命令、在哪个目录、什么时候起的、现在什么状态，
 * 以及它的输出尾部。
 *
 * 为什么要有这个弹层：进程条上只剩「名字 + 关闭」两个信息，而用户真正想确认的
 * 往往是「端口起来了吗、报错没有」。以前只能让智能体去 `read_process_output`，
 * 这既要花一轮对话，又要求它在跑。
 *
 * 输出是只读快照（`processOutput`），不做订阅：高频广播会把整段输出反复塞进
 * `process.changed`，而详情面板只在打开时看一小段。运行中的进程每秒刷一次，
 * 退出后自动停止轮询。
 */

/** 详情只取尾部这么多行：再多也读不完，而且原文最多 64 000 字符。 */
const TAIL_LINES = 300

/** 轮询节奏。1.5 秒足够看出「服务器起来了」，又不会让主进程一直切字符串。 */
const REFRESH_MS = 1500

export interface ProcessDetailDialogProps {
  process: RunningProcessSummary
  /** 正在终止这个进程：按钮置灰，避免连点。 */
  closing?: boolean
  onClose(): void
  /** 在详情里直接结束进程；关完之后由上层收起弹层。 */
  onStop(processId: string): void
}

export function ProcessDetailDialog({
  process,
  closing,
  onClose,
  onStop,
}: ProcessDetailDialogProps) {
  const [detail, setDetail] = useState<RunningProcessOutput | null>(null)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState<'command' | 'output' | null>(null)
  const [now, setNow] = useState(() => Date.now())
  useEscapeClose(onClose)

  // 时长每 5 秒重算一次就够：它只到「分钟」粒度，逐秒重画只是浪费。
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(timer)
  }, [])

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await window.pilot.processOutput(process.processId, TAIL_LINES)
      setDetail(next)
      setError('')
    } catch (caught) {
      // 进程在弹层打开期间被关掉是最常见的失败：说清楚，别静默留一片空白。
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [process.processId])

  useEffect(() => {
    void load()
  }, [load])

  // 只有还在跑才轮询：已退出的进程不会再有新输出，继续拉就是空转。
  const live = detail?.running ?? process.running
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => void load(), REFRESH_MS)
    return () => clearInterval(timer)
  }, [live, load])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(null), 1500)
    return () => clearTimeout(timer)
  }, [copied])

  const commandLine = [process.command, ...process.args].join(' ').trim()
  const startedClock = formatClock(process.startedAt)
  const status = detail
    ? detail.running
      ? detail.ready
        ? t('已就绪')
        : t('运行中')
      : t('已退出（代码 {code}）', { code: detail.exitCode ?? '?' })
    : t('运行中')

  const copy = async (kind: 'command' | 'output', text: string): Promise<void> => {
    if (await copyText(text)) setCopied(kind)
  }

  return createPortal(
    <div className="modal-backdrop process-detail-backdrop" onMouseDown={onClose}>
      <div
        className="modal process-detail-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('进程详情')}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div className="process-detail-head">
            <h2>
              <span className={`running-process-dot${process.ready ? ' live' : ''}`} aria-hidden />
              {process.label}
            </h2>
            <p>
              {status}
              {detail?.readyDetail ? ` · ${detail.readyDetail}` : ''}
            </p>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label={t('关闭')}>
            <XIcon width={14} height={14} />
          </button>
        </div>

        <div className="modal-body process-detail-body">
          <dl className="process-detail-facts">
            <dt>{t('进程号')}</dt>
            <dd className="mono">{process.pid ?? '—'}</dd>
            <dt>{t('工作目录')}</dt>
            <dd className="mono wrap">{process.cwd}</dd>
            <dt>{t('启动时间')}</dt>
            <dd>
              {startedClock || new Date(process.startedAt).toLocaleString()}
              <span className="process-detail-dim">
                {' · '}
                {t('已运行 {time}', {
                  time: elapsedLabel(detail?.startedAt ?? process.startedAt, now),
                })}
              </span>
            </dd>
            <dt>{t('命令行')}</dt>
            <dd className="mono wrap">
              {commandLine}
              <button
                type="button"
                className="process-detail-copy"
                onClick={() => void copy('command', commandLine)}
                title={t('复制命令')}
                aria-label={t('复制命令')}
              >
                {copied === 'command' ? (
                  <CheckIcon width={12} height={12} />
                ) : (
                  <CopyIcon width={12} height={12} />
                )}
              </button>
            </dd>
          </dl>

          <div className="process-detail-output-head">
            <h3>{t('输出')}</h3>
            {detail && detail.truncated ? (
              <span className="process-detail-dim">
                {t('只显示最后 {n} 行', { n: detail.lineCount })}
              </span>
            ) : null}
            <span className="process-detail-actions">
              <button
                type="button"
                className="process-detail-copy"
                onClick={() => void copy('output', detail?.output ?? '')}
                disabled={!detail}
                title={t('复制输出')}
                aria-label={t('复制输出')}
              >
                {copied === 'output' ? (
                  <CheckIcon width={12} height={12} />
                ) : (
                  <CopyIcon width={12} height={12} />
                )}
              </button>
              <button
                type="button"
                className="process-detail-copy"
                onClick={() => void load()}
                title={t('刷新')}
                aria-label={t('刷新')}
              >
                <RefreshIcon width={12} height={12} />
              </button>
            </span>
          </div>

          {error ? (
            <div className="process-detail-error">{error}</div>
          ) : (
            <pre className="process-detail-output">{detail?.output || t('还没有输出')}</pre>
          )}

          <div className="process-detail-foot">
            <button
              type="button"
              className="button danger process-detail-stop"
              onClick={() => onStop(process.processId)}
              disabled={Boolean(closing)}
            >
              {closing ? <i className="spinner" /> : null}
              {t('结束进程')}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
