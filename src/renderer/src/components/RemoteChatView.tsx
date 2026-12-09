/**
 * 一条远程会话的执行界面：A 端（这台电脑）只负责显示与输入，模型、工具、
 * 文件读写全部发生在 B 端。所以这里不直接接本机的 `ChatView`：那边的待办、
 * 计划、审批、进程条都属于「本机这台机器」，整块搬过来会给出错误的归属。
 *
 * 但**样式**必须同源：消息行（`message` / `user-bubble` / `assistant-message`）
 * 和执行过程都直接用本机那套组件（`ProcessBox`、`ToolCard`），而不是这里另写
 * 一份简化版。之前远程的执行过程是一个自制的 `<details>` + 纯文本工具名，
 * 同一次运行在本机和远程看起来像两个产品。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { RemoteHostView, Session } from '../../../shared/types'
import { buildTranscript, type UIMessage } from '../ui'
import { AssistantMessageRow, UserMessageRow } from './chat/message-rows'
import { ProcessBox } from './ProcessBox'
import { SendIcon, StopIcon } from '../icons'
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
  onError: (message: string) => void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function RemoteChatView({
  host,
  sessionId,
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

  const running = Boolean(session?.running)
  const ready = host.state === 'online'

  return (
    <div className="chat-view remote-chat">
      {/* 这里不再有第二条「身份条」：设备名、连接状态、工作区、会话标题和断开按钮
          都进了本机那条 .topbar（App.tsx）。同一条会话在本机与远程的顶部必须是
          同一个 55px 高的带子，而不是一条 55px 加一条 30px。 */}

      {/* 滚动容器与栏宽都用本机会话那一套（`.messages-scroll` + `.messages-inner`）：
          远程会话的左右边缘、行间距必须和本机会话落在同一条线上，否则同一条记录
          在两台电脑上是两种排版。远程只保留身份条与发送区这两个差异。 */}
      <div
        className="messages-scroll remote-messages"
        ref={scrollRef}
        onScroll={(event) => {
          const node = event.currentTarget
          stickToBottom.current =
            node.scrollHeight - node.scrollTop - node.clientHeight < 48
        }}
      >
        <div className="messages-inner remote-messages-inner">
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
          rows.map((row) => (
            <RemoteRow key={row.id} row={row} running={Boolean(session?.running)} />
          ))
        )}
        </div>
      </div>

      {/* 发送区就是本机那个输入框：外层 `.composer`（圆角 12 / panel 底 / shadow-soft）、
          内层 `.composer-main` + `.composer-input`、底部 `.composer-footer` 左提示右按钮。
          此前远程自己写了一个裸 textarea（1px 实线边、10px 圆角、13px 字号、旁边一颗
          方形按钮），同一条会话在本机与远程的底部是两种控件——「会话区看着不一样」
          最刺眼的一处就在这里。远程不支持图片/文件/参照，所以左下只留一句说明。 */}
      <div className="composer-dock remote-dock">
        <div className="composer-wrap">
          <div className={`composer remote-composer${running ? ' is-running' : ''}`}>
            <div className="composer-main">
              <textarea
                className="composer-input"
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
            </div>
            <div className="composer-footer">
              <div className="composer-left">
                <span
                  className="remote-note"
                  title={t('任务在 {v1}（{v2}）上执行，本机只显示结果。', {
                    v1: host.deviceName,
                    v2: host.relayHost,
                  })}
                >
                  {t('在 {v1} 上执行，本机只显示结果。', { v1: host.deviceName })}
                </span>
              </div>
              <div className="composer-right">
                {running ? (
                  <button
                    type="button"
                    className="composer-stop"
                    onClick={() => void stop()}
                    title={t('停止远程执行')}
                    aria-label={t('停止远程执行')}
                  >
                    <StopIcon width={14} height={14} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="composer-send"
                    onClick={() => void send()}
                    disabled={!ready || sending || !draft.trim()}
                    title={t('发送')}
                    aria-label={t('发送')}
                  >
                    {sending ? <i className="spinner" /> : <SendIcon width={16} height={16} />}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * 三种行：用户输入、Pilot 回答、以及执行过程。
 *
 * 三种都用本机那几个组件，不是自己写一份：`UserMessageRow` / `AssistantMessageRow`
 * 决定了气泡、P 头像、时间、复制按钮与文件变更条的 DOM，`ProcessBox` 决定了
 * 折叠头与工具卡片。自己重写只能凑出「像」，并且会随着本机改版慢慢跑偏。
 *
 * 远程独有的差异用一个开关表达：用户行 `readOnly`（对方的记录不能在这里改），
 * 另外不给 `run`、`files` 和反馈回调——它们背后都指向本机的落盘点，在远程
 * 会话里点了只会记到错误的机器上。
 */
function RemoteRow({ row, running }: { row: UIMessage; running: boolean }): ReactElement {
  if (row.kind === 'user') {
    return (
      <UserMessageRow
        message={row}
        busy={running}
        canDelete={false}
        readOnly
        onEdit={() => Promise.reject(new Error(t('远程会话的历史消息不能在本机修改')))}
        onDelete={() => Promise.resolve()}
      />
    )
  }
  if (row.kind === 'assistant') {
    return (
      <AssistantMessageRow
        message={row}
        files={[]}
        onOpenFile={() => undefined}
        onOpenAll={() => undefined}
        onFeedback={() => undefined}
        onReflect={() => Promise.resolve(0)}
        onRegenerate={() => undefined}
        evolutionEnabled={false}
      />
    )
  }
  return <ProcessBox process={row} />
}
