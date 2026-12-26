/**
 * 侧栏里的一行会话。
 *
 * 本地工作区的会话与远程电脑上的会话在这里是同一份 DOM：标题、徽标、运行点、
 * 计划进度、待办/排队计数、时间、删除按钮都走同一套 `session-*` 类名。远程那
 * 边只多一个「远程」徽标：工作区名不进这一行，它由组头说（机器组里面按工作区
 * 又收了一层组）。此前远程行额外盯一行工作区小字、又少了计划与计数，同一份会话
 * 在两台电脑上看起来像两个不同的东西。
 */
import type { ReactElement } from 'react'
import type { Plan, SessionSummary } from '../../../shared/types'
import { EyeIcon, ListCheckIcon, PauseIcon, TrashIcon } from '../icons'
import { formatElapsedSince, formatRelative } from '../ui'
import { t } from '../i18n'
import { Highlighted, excerptAround } from '../search-highlight'

/**
 * 会话行里只有标题和工作区路径参与过滤，而路径平时不显示。
 *
 * 按路径搜到一条会话时，这一行会一个字都不高亮，看着像搜错了；命中路径时把
 * 摘要补在时间前面。标题已命中就不再重复（分组头也会自己高亮工作区名）。
 */
export function sessionPathHit(
  title: string,
  workspacePath: string,
  needle: string,
): string | null {
  if (!needle) return null
  if (title.toLowerCase().includes(needle)) return null
  if (!workspacePath.toLowerCase().includes(needle)) return null
  return excerptAround(workspacePath, needle, 44)
}

const PLAN_MARKS_LIMIT = 5
/** 超过上限时实际画几个点：当前步为中心最多 3 个，窄侧栏也放得下。 */
const PLAN_MARKS_WINDOW = 3

/**
 * Plan progress inside a session row: step numbers only, no item text, with the
 * digit's colour carrying the state (green done, amber running, grey untouched).
 * The full plan stays in the chat panel; this row only answers "is this task's
 * plan moving?" without repeating it.
 */
export function PlanMarks({ plan, running }: { plan: Plan; running: boolean }): ReactElement | null {
  const total = plan.items.length
  if (total === 0) return null
  const done = plan.items.filter((item) => item.status === 'done').length
  const label = t('计划 {v1}/{v2} 完成', { v1: done, v2: total })
  // 执行完就不再报步骤序号（移动端也是这样）：只留完成数；
  // 还在跑时才把每一步画成彩色圆点，当前步呼吸。
  const activeIndex = plan.items.findIndex((item) => item.status === 'in_progress')
  // 步骤多的计划不再从头铺一排点位：窄侧栏放不下，整排会被 overflow 裁掉，
  // 而用户最想看的「现在跑到第几步」往往正好落在被裁的那侧。超过上限时
  // 改成以当前步为中心的滑动窗口（最多 3 个点），两侧用 +N 折叠，
  // 当前步永远在窗口里，不会被裁掉。
  if (running && total > PLAN_MARKS_LIMIT) {
    const current = activeIndex >= 0 ? activeIndex : Math.min(done, total - 1)
    const start = Math.min(
      Math.max(current - Math.floor(PLAN_MARKS_WINDOW / 2), 0),
      Math.max(total - PLAN_MARKS_WINDOW, 0),
    )
    const windowItems = plan.items.slice(start, start + PLAN_MARKS_WINDOW)
    return (
      <span className="session-plan" role="img" aria-label={label} title={label}>
        {start > 0 ? <i className="session-plan-more">+{start}</i> : null}
        {windowItems.map((item, offset) => {
          const index = start + offset
          const state =
            item.status === 'done'
              ? 'done'
              : item.status === 'in_progress' || index === current
                ? 'active'
                : 'pending'
          return (
            <i
              key={item.id}
              className={`session-plan-dot is-${state}${index === current ? ' is-current' : ''}`}
            >
              {index + 1}
            </i>
          )
        })}
        {start + windowItems.length < total ? (
          <i className="session-plan-more">+{total - start - windowItems.length}</i>
        ) : null}
        <b className="session-plan-count">
          {done}/{total}
        </b>
      </span>
    )
  }
  return (
    <span className="session-plan" role="img" aria-label={label} title={label}>
      {running
        ? plan.items.map((item, index) => {
            const state =
              item.status === 'done'
                ? 'done'
                : item.status === 'in_progress'
                  ? 'active'
                  : 'pending'
            return (
              <i key={item.id} className={`session-plan-dot is-${state}`}>
                {index + 1}
              </i>
            )
          })
        : null}
      <b className="session-plan-count">
        {done}/{total}
      </b>
    </span>
  )
}

export interface SessionRowProps {
  session: SessionSummary
  active: boolean
  /** 侧栏搜索词：标题命中要高亮，路径命中要补一行摘要。 */
  query?: string
  /** 远程电脑上的会话：标题后补一个「远程」徽标。 */
  remote?: boolean
  /**
   * 上下键导航用的锚点。只有本地会话行会传：侧栏靠它认出「刚才选中的是哪一行」，
   * 远程行不传，键盘切换就不会把焦点抢到别的分区去。
   */
  dataSessionId?: string
  onSelect: () => void
  /** 不给就不画删除按钮（远程会话目前不在本机删）。 */
  onDelete?: () => void
  /** 打开观察者面板。只在会话运行时才画入口，避免给侧栏添一排用不上的按钮。 */
  onObserve?: () => void
}

export function SessionRow({
  session,
  active,
  query = '',
  remote = false,
  dataSessionId,
  onSelect,
  onDelete,
  onObserve,
}: SessionRowProps): ReactElement {
  const needle = query.trim().toLowerCase()
  const pathHit = sessionPathHit(session.title, session.workspacePath, needle)
  return (
      <div className={`session-item${active ? ' is-active' : ''}${remote ? ' is-remote' : ''}${!active && session.unreadAt ? ' is-unread' : ''}`}>
      <button
        type="button"
        className="session-main"
        data-session-id={dataSessionId}
        title={`${session.title}\n${session.workspacePath}`}
        onClick={onSelect}
      >
        <span className="session-title">
          <span className="session-title-text">
            {session.title ? (
              <Highlighted text={session.title} query={query} />
            ) : (
              t('未命名会话')
            )}
          </span>
          {session.kind === 'review' ? (
            <span className="session-badge review" title={t('只读复盘评估')}>
              {t('复盘')}
            </span>
          ) : null}
          {remote ? (
            <span className="session-badge remote" title={t('在这台远程电脑上执行')}>
              {t('远程')}
            </span>
          ) : null}
          {session.running ? <i className="run-dot" title={t('正在执行')} /> : null}
          {/* 跑完但用户没看过：与手机端同一枚「待查看」徽标。当前正看着的那行不显示，
              免得自己刚看完的会话还挂着“待查看”。 */}
          {!active && session.unreadAt ? (
            <span
              className={`session-badge unread${session.unreadFailed ? ' failed' : ''}`}
              title={
                session.unreadFailed
                  ? t('这一轮以失败结束，点开查看原因')
                  : t('这一轮已完成，点开查看结果')
              }
            >
              {session.unreadFailed ? t('失败待查看') : t('已完成待查看')}
            </span>
          ) : null}
          {session.paused ? (
            <span className="session-badge paused" title={t('任务已暂停，可继续')}>
              <PauseIcon width={9} height={9} />
              {t('暂停')}
            </span>
          ) : null}
        </span>
        {session.running && session.runInstruction ? (
          <span className="session-instruction" title={session.runInstruction}>
            {session.runInstruction}
          </span>
        ) : null}
        <span className="session-meta">
          {pathHit ? (
            <>
              <span className="session-path-hit" title={session.workspacePath}>
                <Highlighted text={pathHit} query={query} />
              </span>
              <span className="session-sep">·</span>
            </>
          ) : null}
          <span className="session-time">
            {session.running && session.runStartedAt
              ? t('已运行 {v1}', { v1: formatElapsedSince(session.runStartedAt) })
              : formatRelative(session.updatedAt)}
          </span>
          {session.plan && session.plan.items.length > 0 ? (
            <>
              <span className="session-sep">·</span>
              <PlanMarks plan={session.plan} running={session.running} />
            </>
          ) : null}
          {session.todoCount > 0 || session.queueCount > 0 ? (
            <span className="session-meta-tail">
              {session.todoCount > 0 ? (
                <span className="session-todo">
                  <ListCheckIcon width={10} height={10} />
                  {session.todoCount}
                </span>
              ) : null}
              {session.queueCount > 0 ? (
                <span className="session-queue">
                  {t('排队')}
                  {session.queueCount}
                </span>
              ) : null}
            </span>
          ) : null}
        </span>
      </button>
      {onObserve && session.running ? (
        <button
          type="button"
          className="session-observe"
          title={t('观察这条运行')}
          aria-label={t('打开「{v1}」的观察者面板', { v1: session.title })}
          onClick={onObserve}
        >
          <EyeIcon width={13} height={13} />
        </button>
      ) : null}
      {onDelete ? (
        <button
          type="button"
          className="session-delete"
          title={t('删除会话')}
          aria-label={t('删除会话「{v1}」', { v1: session.title })}
          onClick={onDelete}
        >
          <TrashIcon width={13} height={13} />
        </button>
      ) : null}
    </div>
  )
}
