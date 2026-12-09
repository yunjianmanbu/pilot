import { useEffect, useMemo, useState } from 'react'
import type { ChangeComment, ChangeCommentSide, Session, SessionChange } from '../../../shared/types'
import {
  commentAnchor,
  commentsForLine,
  commentsToMarkdown,
  matchComments,
  parseDiffLines,
  type DiffLine,
} from '../../../shared/change-comments'
import {
  CheckIcon,
  DiffIcon,
  FileIcon,
  InfoIcon,
  RefreshIcon,
  XIcon,
} from '../icons'
import { t } from '../i18n'
import { useEscapeClose } from './useEscapeClose'

const STATUS_LABELS: Record<SessionChange['status'], string> = {
  modified: t("修改"),
  added: t("新增"),
  deleted: t("删除"),
  unreadable: t("无法预览"),
}

const SIDE_LABELS: Record<ChangeCommentSide, string> = {
  add: t("新增行"),
  del: t("删除行"),
  ctx: t("上下文行"),
}

function anchorOf(line: DiffLine): string {
  return commentAnchor({ side: line.kind as ChangeCommentSide, line: line.text, occurrence: line.occurrence })
}

/**
 * Comments are anchored to the text of a line, not to its number, so a diff
 * that changed elsewhere keeps them and a diff that lost the line reports them
 * as 未定位 instead of silently attaching them to the wrong place.
 */
export function DiffLines({
  diff,
  comments,
  onAdd,
  onRemove,
}: {
  diff: string
  comments: ChangeComment[]
  onAdd: (line: DiffLine, text: string) => Promise<void>
  onRemove: (commentId: string) => Promise<void>
}) {
  const lines = useMemo(() => parseDiffLines(diff), [diff])
  const match = useMemo(() => matchComments(lines, comments), [lines, comments])
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (line: DiffLine) => {
    const text = draft.trim()
    if (!text || busy) return
    setBusy(true)
    try {
      await onAdd(line, text)
      setDraft('')
      setEditing(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="diff-view diff-view-commentable">
      {lines.map((line, index) => {
        const key = `${index}-${line.kind}-${line.occurrence}`
        const attached = commentsForLine(match, line)
        const open = editing === key
        return (
          <div key={key} className={`diff-row diff-row-${line.kind}`}>
            <div className={`diff-line diff-${line.kind}${line.commentable ? ' is-commentable' : ''}`}>
              {line.commentable ? (
                <button
                  type="button"
                  className="diff-comment-add"
                  title={t("在这一行留评论")}
                  aria-label={t("在这一行留评论")}
                  onClick={() => {
                    setDraft('')
                    setEditing(open ? null : key)
                  }}
                >
                  +
                </button>
              ) : null}
              <span className="diff-line-text">{line.raw || ' '}</span>
              {attached.length > 0 ? (
                <span className="diff-comment-count" title={t("这一行有 {v1} 条评论", { v1: attached.length })}>
                  {attached.length}
                </span>
              ) : null}
            </div>

            {attached.map((comment) => (
              <div key={comment.id} className="diff-comment">
                <div className="diff-comment-head">
                  <span className="diff-comment-where">
                    {SIDE_LABELS[comment.side]}
                    {line.lineNo === null ? '' : ` · ${t("第 {v1} 行", { v1: line.lineNo })}`}
                  </span>
                  <button
                    type="button"
                    className="diff-comment-remove"
                    title={t("删除这条评论")}
                    onClick={() => void onRemove(comment.id)}
                  >
                    <XIcon width={11} height={11} />
                  </button>
                </div>
                <div className="diff-comment-text">{comment.text}</div>
              </div>
            ))}

            {open ? (
              <div className="diff-comment-editor">
                <textarea
                  className="diff-comment-input"
                  autoFocus
                  rows={2}
                  value={draft}
                  placeholder={t("这一行要怎么改？例如：这里少了一个判空，路径可能是 undefined。")}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault()
                      void submit(line)
                    }
                    if (event.key === 'Escape') {
                      event.stopPropagation()
                      setEditing(null)
                    }
                  }}
                />
                <div className="diff-comment-editor-actions">
                  <button
                    type="button"
                    className="button ghost small"
                    onClick={() => setEditing(null)}
                  >
                    {t("取消")}
                  </button>
                  <button
                    type="button"
                    className="button small"
                    disabled={!draft.trim() || busy}
                    onClick={() => void submit(line)}
                  >
                    {busy ? <i className="spinner small" /> : <CheckIcon width={12} height={12} />}
                    {t("添加评论")}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

/**
 * Review every file the agent wrote in this session against the session's
 * earliest checkpoint. Reverting is per-file and refuses paths that are not
 * session artifacts; the main process re-checks the workspace jail.
 *
 * A file's diff can also carry line-level comments. They are stored on the
 * session (a shard body key) so they survive a restart, and they can be copied
 * as Markdown or dropped straight into the composer as the next request.
 */
export function ChangeReviewPanel({
  session,
  onClose,
  onReverted,
  onError,
  onNotice,
  onSendToComposer,
}: {
  session: Session
  onClose: () => void
  onReverted: (path: string) => void
  onError: (message: string) => void
  onNotice: (message: string) => void
  onSendToComposer?: (text: string) => void
}) {
  const [changes, setChanges] = useState<SessionChange[]>([])
  const [comments, setComments] = useState<ChangeComment[]>(session.changeComments ?? [])
  const [loading, setLoading] = useState(true)
  const [reverting, setReverting] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)

  useEscapeClose(onClose)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    window.pilot
      .reviewSessionChanges(session.id)
      .then((list) => {
        if (cancelled) return
        setChanges(list)
        setSelected((current) =>
          current && list.some((change) => change.path === current)
            ? current
            : (list[0]?.path ?? null),
        )
      })
      .catch((error) => {
        if (!cancelled) onError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [session.id, refreshKey, onError])

  useEffect(() => {
    let cancelled = false
    window.pilot
      .listChangeComments(session.id)
      .then((list) => {
        if (!cancelled) setComments(list)
      })
      .catch(() => {
        // 评论读取失败不该挡住审阅本身：面板照常显示，只是没有评论。
      })
    return () => {
      cancelled = true
    }
  }, [session.id])

  const current = changes.find((change) => change.path === selected) ?? null

  const currentLines = useMemo(
    () => (current?.diff ? parseDiffLines(current.diff) : []),
    [current?.diff],
  )

  const currentMatch = useMemo(
    () => matchComments(currentLines, comments),
    [currentLines, comments],
  )

  /** Comments whose line is gone from the currently open diff. */
  const orphans = currentMatch.orphans
  /** Comments on files that are not open right now（数量由列表徽标显示）。 */
  const commentsByPath = useMemo(() => {
    const map = new Map<string, ChangeComment[]>()
    for (const comment of comments) {
      const list = map.get(comment.path)
      if (list) list.push(comment)
      else map.set(comment.path, [comment])
    }
    return map
  }, [comments])

  const addComment = async (line: DiffLine, text: string) => {
    if (!current) return
    try {
      const comment = await window.pilot.addChangeComment(session.id, {
        path: current.path,
        line: line.text,
        side: line.kind as ChangeCommentSide,
        occurrence: line.occurrence,
        text,
      })
      setComments((list) => [comment, ...list])
      onNotice(t("评论已保存。"))
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  const removeComment = async (commentId: string) => {
    try {
      await window.pilot.removeChangeComment(session.id, commentId)
      setComments((list) => list.filter((comment) => comment.id !== commentId))
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error))
    }
  }

  /** Markdown for every comment in this session, in file order. */
  const commentsMarkdown = () =>
    commentsToMarkdown(
      changes
        .filter((change) => (commentsByPath.get(change.path) ?? []).length > 0)
        .map((change) => ({
          path: change.path,
          lines: change.diff ? parseDiffLines(change.diff) : [],
          comments: commentsByPath.get(change.path) ?? [],
        })),
    )

  const copyComments = async () => {
    const text = commentsMarkdown()
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      onNotice(t("已复制 {v1} 条评论。", { v1: comments.length }))
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error))
    }
  }

  const sendComments = () => {
    const text = commentsMarkdown()
    if (!text || !onSendToComposer) return
    onSendToComposer(t("请按下面这些行级意见修改，改完告诉我每一处怎么改的：\n\n{v1}", { v1: text }))
    onClose()
  }

  const revert = async (change: SessionChange) => {
    const label = change.outsideLedger
      ? t(
          "这个文件由终端命令改过，写账本里没有它的内容。撤销会用会话最早的快照整文件覆盖 {v1}，可能冲掉其他会话在这个文件里写的行。继续？",
          { v1: change.path },
        )
      : change.status === 'added'
        ? t("撤销后 {v1} 会被移到回退点的回收目录，而不是直接删除。继续？", { v1: change.path })
        : t("用会话最早的快照覆盖 {v1}？当前内容会被替换。", { v1: change.path })
    if (!window.confirm(t("{v1}\n\n这个操作只处理这一个文件。", { v1: label }))) return
    setReverting(change.path)
    try {
      const result = await window.pilot.revertSessionFile(session.id, change.path)
      onReverted(change.path)
      setRefreshKey((value) => value + 1)
      const action = result.restored ? t("已恢复") : result.removed ? t("已移入回收目录") : t("没有变化")
      const overwritten = Boolean(result.note)
        ? t("（整文件覆盖：其他会话写的行可能已丢失，旧内容在回退点的回收目录里）")
        : ''
      onNotice(
        result.restored || result.removed
          ? t("已撤销 {v1}：{v2}。", { v1: change.path, v2: action + overwritten })
          : t("{v1} 没有可撤销的内容。", { v1: change.path }),
      )
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setReverting(null)
    }
  }

  return (
    <>
      <div className="drawer-backdrop" onMouseDown={onClose} />
      <aside className="files-drawer change-review" aria-label={t("变更审阅")}>
        <div className="drawer-head">
          <div>
            <div className="drawer-eyebrow">
              <DiffIcon width={13} height={13} />
              {t("变更审阅")}</div>
            <h2>{session.title}</h2>
          </div>
          <div className="drawer-head-actions">
            <button
              type="button"
              className="icon-button"
              title={t("刷新")}
              onClick={() => setRefreshKey((value) => value + 1)}
            >
              <RefreshIcon width={15} height={15} />
            </button>
            <button type="button" className="modal-close" onClick={onClose} aria-label={t("关闭")}>
              <XIcon width={17} height={17} />
            </button>
          </div>
        </div>

        <div className="drawer-body">
          {loading ? (
            <div className="drawer-loading">
              <i className="spinner" />
              {t("正在比较文件…")}</div>
          ) : changes.length === 0 ? (
            <div className="empty-panel compact">
              <DiffIcon width={26} height={26} />
              <strong>{t("这个会话没有可审阅的文件变更")}</strong>
              <span>{t("Pilot 写入工作区文件后，这里会显示相对会话起点的差异。")}</span>
            </div>
          ) : (
            <div className="change-review-layout">
              <div className="change-list">
                {changes.map((change) => {
                  const count = (commentsByPath.get(change.path) ?? []).length
                  return (
                    <button
                      type="button"
                      key={change.path}
                      className={`change-row${change.path === selected ? ' is-active' : ''}`}
                      onClick={() => setSelected(change.path)}
                      title={change.path}
                    >
                      <span className={`change-status status-${change.status}`}>
                        {STATUS_LABELS[change.status]}
                        {change.outsideLedger ? ` · ${t("终端")}` : ''}
                      </span>
                      <span className="change-name">{change.name}</span>
                      <span className="change-path">{change.path}</span>
                      <span className="change-counts">
                        {count > 0 ? (
                          <em className="comments" title={t("{v1} 条评论", { v1: count })}>
                            {count}
                          </em>
                        ) : null}
                        {change.added > 0 ? <em className="add">+{change.added}</em> : null}
                        {change.removed > 0 ? <em className="del">-{change.removed}</em> : null}
                      </span>
                    </button>
                  )
                })}
              </div>

              {current ? (
                <div className="change-detail">
                  <div className="change-detail-head">
                    <span className="change-detail-path" title={current.path}>
                      {current.path}
                    </span>
                    <span className={`change-status status-${current.status}`}>
                      {STATUS_LABELS[current.status]}
                      {current.outsideLedger ? ` · ${t("终端")}` : ''}
                    </span>
                    <button
                      type="button"
                      className="button ghost small"
                      disabled={!current.canRevert || reverting === current.path}
                      title={
                        current.canRevert
                          ? current.outsideLedger
                            ? t("这个文件由终端命令修改，撤销会整文件覆盖")
                            : t("用会话最早的快照恢复这个文件")
                          : t("没有可用的基线快照，无法撤销")
                      }
                      onClick={() => void revert(current)}
                    >
                      {reverting === current.path ? (
                        <i className="spinner small" />
                      ) : (
                        <CheckIcon width={13} height={13} />
                      )}
                      {t("撤销此文件")}</button>
                  </div>
                  {current.note ? (
                    <div className="change-note">
                      <InfoIcon width={13} height={13} />
                      {current.note}
                    </div>
                  ) : null}
                  {current.diff ? (
                    <DiffLines
                      diff={current.diff}
                      comments={(commentsByPath.get(current.path) ?? []).slice()}
                      onAdd={addComment}
                      onRemove={removeComment}
                    />
                  ) : (
                    <div className="change-empty-diff">
                      <FileIcon width={18} height={18} />
                      {t("没有可显示的文本差异。")}</div>
                  )}

                  {orphans.length > 0 ? (
                    <div className="change-orphans">
                      <div className="change-orphans-head">
                        <InfoIcon width={13} height={13} />
                        {t("未定位的评论（{v1}）", { v1: orphans.length })}
                      </div>
                      <p className="change-orphans-hint">
                        {t("这些评论所在的行已经不在当前差异里了（文件被撤销或又改过）。意见还留着，只是不再挂在某一行上。")}
                      </p>
                      {orphans.map((comment) => (
                        <div key={comment.id} className="diff-comment is-orphan">
                          <div className="diff-comment-head">
                            <span className="diff-comment-where">
                              {SIDE_LABELS[comment.side]}
                              {comment.line.trim()
                                ? t("行内容：{v1}", { v1: comment.line.trim().slice(0, 80) })
                                : ''}
                            </span>
                            <button
                              type="button"
                              className="diff-comment-remove"
                              title={t("删除这条评论")}
                              onClick={() => void removeComment(comment.id)}
                            >
                              <XIcon width={11} height={11} />
                            </button>
                          </div>
                          <div className="diff-comment-text">{comment.text}</div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </div>

        <div className="drawer-foot">
          <span>
            {comments.length > 0
              ? t("对比基线：本会话最早的保留快照 · 撤销按文件进行 · 已留 {v1} 条行级评论", {
                  v1: comments.length,
                })
              : t("对比基线：本会话最早的保留快照 · 撤销按文件进行 · 鼠标移到差异行上可以留评论")}
          </span>
          {comments.length > 0 ? (
            <span className="drawer-foot-actions">
              <button type="button" className="button ghost small" onClick={() => void copyComments()}>
                {t("复制评论")}
              </button>
              {onSendToComposer ? (
                <button type="button" className="button small" onClick={sendComments}>
                  {t("按评论让 Pilot 继续改")}
                </button>
              ) : null}
            </span>
          ) : null}
        </div>
      </aside>
    </>
  )
}

/** Exported for the panel test: the same anchor rule the renderer uses. */
export { anchorOf }
