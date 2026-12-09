import { useEffect, useRef, type ReactElement } from 'react'
import { t } from '../i18n'
import { BellIcon, CheckIcon, ChevronIcon, InfoIcon, XIcon } from '../icons'
import {
  noticeClock,
  noticeStamp,
  unreadCount,
  type NoticeEntry,
  type NoticeSource,
  type NoticeTarget,
} from '../notifications'

/**
 * 来源标签。写成字面量 t() 调用而不是查表：英文词典的覆盖测试只认字面量，
 * 用 `t(TABLE[source])` 这类变量形式会把这几条文案漏出检查之外。
 */
function sourceLabel(source: NoticeSource): string {
  switch (source) {
    case 'session':
      return t('会话')
    case 'notice':
      return t('后台任务')
    case 'approval':
      return t('审批')
    case 'update':
      return t('更新')
    case 'quality':
      return t('产出质量')
    case 'app':
    default:
      return t('应用')
  }
}

export interface NotificationCenterProps {
  open: boolean
  notices: NoticeEntry[]
  /** 正在等用户决定的工具调用条数；它们的审批卡在会话里，这里只做汇总提醒。 */
  pendingApprovals: number
  /**
   * 待确认的进化草稿条数。
   *
   * 它原来挂在设置齿轮的角标上，但齿轮在最右侧，角标必然挤在相邻按钮上方；
   * 而「有几件事等你处理」本来只该有一个出口，所以计数并进铃铛，
   * 面板里再给一条能跳到设置的路。
   */
  pendingDrafts?: number
  /** 点了草稿那一条：打开设置。没给就只做文字提醒，按钮不渲染成可点。 */
  onOpenDrafts?: () => void
  onOpenChange: (open: boolean) => void
  onMarkAllRead: () => void
  onClear: () => void
  /** 点了带目标的提醒：关掉面板并跳到对应页面。跳转动作由 App 决定。 */
  onOpenTarget: (entry: NoticeEntry) => void
  /**
   * 点了「等待你审批」那一条：跳到最早一条待审批调用所在的会话。
   *
   * 审批卡长在会话里，光告诉「有 2 个在等」而不给路，用户还是得自己找。
   * 没有待审批时不渲染这个按钮，所以选填也能安全缺省。
   */
  onOpenApprovals?: () => void
}

/**
 * 带目标的那一条是不是人都看得出来一点会去哪。
 *
 * 统一写一句「打开这条提醒对应的页面」等于没说：定时任务的提醒和质量的提醒
 * 长得很像，点之前该知道落到哪一页。这里按目标逐条给名字，同时也是按钮的
 * 无障碍名称（屏幕阅读器念的就是这一句）。
 */
export function noticeTargetLabel(target: NoticeTarget): string {
  switch (target.kind) {
    case 'session':
      return t('打开这条提醒对应的会话')
    case 'schedules':
      return t('打开定时任务')
    case 'todos':
      return t('打开待办')
    case 'memory':
      return t('打开项目记忆')
    case 'user-profile':
      return t('打开用户画像')
    case 'accounts':
      return t('打开账号管理')
    case 'quality':
      return t('打开产出质量')
    case 'settings':
      return t('打开设置')
    case 'self-heal':
      return t('打开自愈记录')
    case 'update':
      return t('打开更新')
  }
}

/**
 * 顶栏的小铃铛 = 通知中心，只回答「刚才发生过什么」。
 *
 * 这里是提醒的唯一出口：界面上不再浮 toast，所以不会再出现「通知盖在设置弹窗
 * 的保存按钮上」这类遮挡。带目标的提醒在列表里可点，点了就跳到对应页面
 * （会话、定时任务、账号、更新……），不带目标的保持纯文本。
 *
 * 产出质量的裁决面板不在这里：它由顶栏「三个点」菜单打开（`QualityDialog`）。
 * 通知是「已经发生的事实」，裁决是「要不要接受这份产出」，两者混在一个弹层里
 * 会让人把裁决当成又一条可以划走的提醒。
 */
export function NotificationCenter({
  open,
  notices,
  pendingApprovals,
  pendingDrafts = 0,
  onOpenDrafts,
  onOpenChange,
  onMarkAllRead,
  onClear,
  onOpenTarget,
  onOpenApprovals,
}: NotificationCenterProps): ReactElement {
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) onOpenChange(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onOpenChange(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, onOpenChange])

  const unread = unreadCount(notices)
  /** 角标数「还没看过的提醒 + 正在等你的审批 + 待确认的进化草稿」。 */
  const badge = unread + pendingApprovals + pendingDrafts

  return (
    <div className="quality-bell notice-center" ref={rootRef}>
      <button
        type="button"
        className={`titlebar-icon quality-bell-button${badge > 0 ? ' alert' : ''}`}
        onClick={() => onOpenChange(!open)}
        title={
          badge > 0
            ? t('{v1} 项待处理提醒', { v1: badge })
            : pendingApprovals > 0
              ? t('{v1} 个工具调用等待审批', { v1: pendingApprovals })
              : t('通知与提醒')
        }
        aria-label={t('通知与提醒')}
        aria-expanded={open}
      >
        <BellIcon width={16} height={16} />
        {/* 数字与铃铛并排、不叠在它上面：角标压在图标右上角时，两位数就会盖住
            钟身；按钮宽度随数字增长，也不会溢出到旁边的主题按钮上。 */}
        {badge > 0 ? (
          <span className="quality-bell-badge">{badge > 99 ? '99+' : badge}</span>
        ) : null}
      </button>

      {open ? (
        <div className="quality-pop notice-pop" role="dialog" aria-label={t('通知与提醒')}>
          <header className="quality-pop-head">
            <div>
              <strong>{t('通知')}</strong>
              <span className="quality-pop-sub">
                {unread > 0
                  ? t('{v1} 条未读', { v1: unread })
                  : pendingDrafts > 0
                    ? t('{v1} 项进化草稿待确认', { v1: pendingDrafts })
                    : t('没有未读通知：提醒会留在列表里')}
              </span>
            </div>
            <div className="quality-pop-actions">
              <button
                type="button"
                className="button ghost small"
                onClick={onMarkAllRead}
                disabled={unread === 0}
              >
                <CheckIcon width={13} height={13} />
                {t('全部已读')}
              </button>
              <button
                type="button"
                className="button ghost small"
                onClick={onClear}
                disabled={notices.length === 0}
              >
                <XIcon width={13} height={13} />
                {t('清空')}
              </button>
            </div>
          </header>

          {pendingApprovals > 0 ? (
            onOpenApprovals ? (
              <button
                type="button"
                className="notice-pending is-clickable"
                onClick={onOpenApprovals}
                title={t('跳到等待审批的会话')}
              >
                <InfoIcon width={14} height={14} />
                <span>
                  {t('{v1} 个工具调用等待你审批，请在会话里处理。', { v1: pendingApprovals })}
                </span>
                <ChevronIcon width={14} height={14} />
              </button>
            ) : (
              <p className="notice-pending">
                <InfoIcon width={14} height={14} />
                {t('{v1} 个工具调用等待你审批，请在会话里处理。', { v1: pendingApprovals })}
              </p>
            )
          ) : null}
          {pendingDrafts > 0 ? (
            onOpenDrafts ? (
              <button
                type="button"
                className="notice-pending"
                onClick={onOpenDrafts}
                title={t('打开设置里的进化草稿')}
              >
                <InfoIcon width={14} height={14} />
                <span>
                  {t('{v1} 项进化草稿等待你确认，在设置里查看。', { v1: pendingDrafts })}
                </span>
                <ChevronIcon width={14} height={14} />
              </button>
            ) : (
              <p className="notice-pending">
                <InfoIcon width={14} height={14} />
                {t('{v1} 项进化草稿等待你确认，在设置里查看。', { v1: pendingDrafts })}
              </p>
            )
          ) : null}
          {notices.length === 0 ? (
            <p className="quality-empty">
              {t('还没有通知。会话中的提示、更新与后台任务提醒都会留在这里。')}
            </p>
          ) : (
            <div className="notice-list">
              {notices.map((entry) => {
                const className = `notice-item level-${entry.level}${entry.read ? '' : ' is-unread'}`
                const body = (
                  <span className="notice-item-body">
                    <span className="notice-item-head">
                      <span className="notice-source">{sourceLabel(entry.source)}</span>
                      <time className="notice-time" title={noticeStamp(entry.at)}>
                        {noticeClock(entry.at)}
                      </time>
                    </span>
                    <span className="notice-text">{entry.message}</span>
                  </span>
                )
                return entry.target ? (
                  <button
                    key={entry.id}
                    type="button"
                    className={`${className} is-clickable`}
                    onClick={() => onOpenTarget(entry)}
                    title={noticeTargetLabel(entry.target)}
                    aria-label={noticeTargetLabel(entry.target)}
                  >
                    {body}
                    <ChevronIcon width={14} height={14} />
                  </button>
                ) : (
                  <article key={entry.id} className={className}>
                    {body}
                  </article>
                )
              })}
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
