/**
 * 一条远程会话的执行界面：A 端（这台电脑）只负责显示与输入，模型、工具、
 * 文件读写全部发生在 B 端。所以这里刻意不接本机的 ChatView：那边的待办、
 * 计划、审批、进程条都属于「本机这台机器」，在远程会话里显示会给出错误的归属。
 *
 * 协议层没有为「另一台 Pilot 接入」新增方法：取历史用 `sessions.get` /
 * `sessions.history`，发消息用 `chat.send`，停下用 `chat.stop`，与手机端同一份表。
 * 因此这里的刷新策略也和手机端一致——会话在跑时按固定间隔重新取一次历史。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { RemoteHostView, Session } from '../../../shared/types'
import { buildTranscript, type UIMessage } from '../ui'
import { Markdown } from './Markdown'
import { GlobeIcon, SendIcon, StopIcon } from '../icons'
import { t } from '../i18n'

/** 远程会话在跑时的刷新间隔：比本机的流式事件粗，但一次请求只取一页历史。 */
const POLL_MS = 2500

/**
 * 中继只保证「这是一个 JSON 对象」，类型收窄要在这里做。
 * `sessions.get` 与 `sessions.history` 是同一份回包（`companion/handlers/views.ts:62`），
 * 外层都是 `{ session, hasMore, ... }`，所以两个键按同一形状读。
 */
function pickRemoteSession(raw: unknown): Session | null {
  const payload = (raw ?? {}) as { session?: unknown; history?: unknown }
  for (const candidate of [payload.history, payload.session]) {
    const outer = (candidate ?? {}) as { session?: unknown }
    const value = outer.session as Session | null | undefined
    if (value && typeof value.id === 'string' && Array.isArray(value.messages)) return value
  }
  return null
}

interface RemoteChatViewProps {
  host: RemoteHostView
  sessionId: string
  /** 侧栏点进来时的标题，远程历史还没到就先显示它，避免标题闪一下。 */
  title: string
  onBack: () => void
  onDisconnect: () => void
  onError: (message: string) => void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function stateText(host: RemoteHostView): string {
  if (host.state === 'online') return t('已连接')
  if (host.state === 'connecting') return t('连接中…')
  if (host.state === 'error') return host.error || t('连接失败')
  return t('未连接')
}

export function RemoteChatView({
  host,
  sessionId,
  title,
  onBack,
  onDisconnect,
  onError,
}: RemoteChatViewProps): ReactElement {
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)

  const load = useCallback(async (): Promise<void> => {
    try {
      const raw = await window.pilot.openRemoteSession(host.id, sessionId)
      const next = pickRemoteSession(raw)
      if (next) setSession(next)
      setLoadError('')
    } catch (error) {
      setLoadError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [host.id, sessionId])

  useEffect(() => {
    setLoading(true)
    setSession(null)
    stickToBottom.current = true
    void load()
  }, [load])

  // 会话在跑的时候才轮询：跑完就停，空闲的远程会话不产生任何流量。
  useEffect(() => {
    if (!session?.running) return
    const timer = window.setTimeout(() => void load(), POLL_MS)
    return () => window.clearTimeout(timer)
  }, [session, load])

  const rows = useMemo(
    () => (session ? buildTranscript(session.messages) : []),
    [session],
  )

  useEffect(() => {
    const node = scrollRef.current
    if (!node || !stickToBottom.current) return
    node.scrollTop = node.scrollHeight
  }, [rows])

  const send = async (): Promise<void> => {
    const text = draft.trim()
    if (!text || sending) return
    setSending(true)
    try {
      await window.pilot.sendRemoteMessage(host.id, sessionId, text)
      setDraft('')
      stickToBottom.current = true
      await load()
    } catch (error) {
      onError(errorMessage(error))
    } finally {
      setSending(false)
    }
  }

  const stop = async (): Promise<void> => {
    try {
      await window.pilot.stopRemoteSession(host.id, sessionId)
      await load()
    } catch (error) {
      onError(errorMessage(error))
    }
  }

  const heading = session?.title || title || t('远程会话')
  const running = Boolean(session?.running)
  const ready = host.state === 'online'

  return (
    <div className="remote-chat">
      {/* 机器身份条：远程会话里每一步都在另一台电脑上执行，这条带子全程可见，
          免得用户把对方的输出当成本机结果。 */}
      <header className="remote-identity">
        <button type="button" className="remote-identity-back" onClick={onBack}>
          ← {t('本机会话')}
        </button>
        <span className={`remote-identity-dot is-${host.state}`} aria-hidden="true" />
        <span className="remote-identity-name" title={host.deviceName}>
          {host.deviceName}
        </span>
        <span className="remote-identity-relay" title={host.relayHost}>
          <GlobeIcon width={11} height={11} /> {host.relayHost}
        </span>
        <span className={`remote-identity-state is-${host.state}`}>{stateText(host)}</span>
        <span className="remote-identity-spacer" />
        <span className="remote-identity-title" title={heading}>
          {heading}
        </span>
        <button type="button" className="link-btn" onClick={onDisconnect}>
          {t('断开')}
        </button>
      </header>

      <div
        className="remote-messages"
        ref={scrollRef}
        onScroll={(event) => {
          const node = event.currentTarget
          stickToBottom.current =
            node.scrollHeight - node.scrollTop - node.clientHeight < 48
        }}
      >
        {!ready ? (
          <div className="remote-hint">
            {t('还没有连上 {v1}，连上之后才能读取对方的会话。', { v1: host.deviceName })}
            {host.error ? <span className="remote-hint-error">{host.error}</span> : null}
          </div>
        ) : loading && !session ? (
          <div className="remote-hint">
            <i className="spinner small" /> {t('正在读取远程会话…')}
          </div>
        ) : loadError ? (
          <div className="remote-hint is-error">{loadError}</div>
        ) : rows.length === 0 ? (
          <div className="remote-hint">{t('这条会话还没有内容，在下面输入第一句。')}</div>
        ) : (
          rows.map((row) => <RemoteRow key={row.id} row={row} />)
        )}
      </div>

      <div className="remote-composer">
        <textarea
          className="remote-composer-input"
          rows={1}
          value={draft}
          placeholder={
            ready
              ? t('在 {v1} 上继续这条任务…', { v1: host.deviceName })
              : t('连接断开后不能发送消息')
          }
          disabled={!ready || sending}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void send()
            }
          }}
        />
        {running ? (
          <button
            type="button"
            className="button ghost remote-send"
            onClick={() => void stop()}
            title={t('停止远程执行')}
          >
            <StopIcon width={13} height={13} /> {t('停止')}
          </button>
        ) : (
          <button
            type="button"
            className="button primary remote-send"
            onClick={() => void send()}
            disabled={!ready || sending || !draft.trim()}
          >
            {sending ? <i className="spinner small" /> : <SendIcon width={13} height={13} />}
            {t('发送')}
          </button>
        )}
      </div>
      <p className="remote-footnote">
        {t('任务在 {v1}（{v2}）上执行，本机只显示结果。', {
          v1: host.deviceName,
          v2: host.relayHost,
        })}
      </p>
    </div>
  )
}

/** 三种行：用户输入、Pilot 回答、以及折叠起来的执行过程。 */
function RemoteRow({ row }: { row: UIMessage }): ReactElement {
  if (row.kind === 'user') {
    return (
      <div className="message user-message">
        <div className="user-bubble">
          {row.content.trim() ? <div className="user-text">{row.content}</div> : null}
        </div>
      </div>
    )
  }
  if (row.kind === 'assistant') {
    return (
      <div className="message assistant-message">
        <div className="message-head">
          <span className="message-author">Pilot</span>
        </div>
        <Markdown content={row.content} />
      </div>
    )
  }
  const steps = row.tools.length
  return (
    <details className="remote-process">
      <summary>
        {t('执行过程 · {v1} 步', { v1: String(steps) })}
        {row.error ? <span className="remote-process-error">{row.error}</span> : null}
      </summary>
      <ul>
        {row.tools.map((tool) => (
          <li key={tool.id} className={`is-${tool.status}`}>
            <span className="remote-tool-name">{tool.name}</span>
            {tool.result?.error ? (
              <span className="remote-tool-error">{tool.result.error}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  )
}
