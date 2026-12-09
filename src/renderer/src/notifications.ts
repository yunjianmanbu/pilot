import type { NoticeTopic } from '../../shared/types'

/**
 * 通知中心的数据层。
 *
 * 所有提示都只投递到这里，不再浮在界面上：以前每条提示同时弹一个 toast，
 * 它固定在右下角，正好压住设置弹窗的保存按钮。现在只留这份有上限的历史，
 * 顶栏铃铛的未读数、面板里的列表都只读这份数组，归约逻辑做成纯函数，
 * 渲染层不自己算未读，测试也不用起 React。
 */

export type NoticeLevel = 'info' | 'warn' | 'error'

/**
 * 通知来源。只用于面板上的标签，不参与任何业务判断：同一条提示无论来自
 * 审批、定时任务还是更新提醒，行为完全一致。
 */
export type NoticeSource = 'app' | 'session' | 'notice' | 'approval' | 'update' | 'quality'

/**
 * 「这条通知说的是哪一页」。有目标的那一条在面板里可点，点了关掉面板并跳到
 * 那个页面；说不出该去哪的通知（已复制、设置已保存）不带目标，保持纯文本。
 *
 * 这里只写「去哪」，不写怎么去：跳转动作由 App 提供，数据层不认识路由。
 */
export type NoticeTarget =
  | { kind: 'session'; sessionId: string }
  | { kind: 'schedules' }
  | { kind: 'accounts' }
  | { kind: 'quality' }
  | { kind: 'todos' }
  | { kind: 'memory' }
  /** 用户画像：跟着人走的长期偏好，运行中模型补充条目后可以去这一页看。 */
  | { kind: 'user-profile' }
  | { kind: 'settings' }
  /** 自愈提案：失败那一刻只留一条提醒，点它直接到「设置 → 进化 → 自愈记录」。 */
  | { kind: 'self-heal' }
  | { kind: 'update' }

/**
 * 后台任务（`RunEvent.notice` 的 topic）落到哪一页。
 *
 * 只有说得出「去哪看」的那个才带目标：定时任务去定时任务页，产出质量去裁决
 * 面板，进化/自检/自主优化去设置面板。反思只产出一份会话内的报告，没有独立
 * 页面，因此保持纯文本——点了跳不动比跳错页更糟。
 */
export function noticeTargetForTopic(topic?: NoticeTopic): NoticeTarget | undefined {
  switch (topic) {
    case 'schedule':
      return { kind: 'schedules' }
    case 'quality':
      return { kind: 'quality' }
    case 'evolve':
    case 'supervisor':
    case 'module-check':
      return { kind: 'settings' }
    default:
      return undefined
  }
}

export interface NoticeEntry {
  /** 与内部自增 id 共用同一个序号，重开 App 前用于去重与渲染 key。 */
  id: number
  message: string
  level: NoticeLevel
  /** 毫秒时间戳：面板按它倒序，重开 App 前后都能正常排序。 */
  at: number
  source: NoticeSource
  read: boolean
  /** 省略表示这条通知没有对应页面，点了不会跳转。 */
  target?: NoticeTarget
}

/**
 * 历史上限。通知是「最近发生了什么」的旁路记录，不是日志：
 * 超过这个数只淘汰最旧的，避免长时间运行把内存拖成无界数组。
 */
export const NOTICE_LIMIT = 200

/** 新通知放最前面；超出上限时丢最旧的。 */
export function pushNotice(list: NoticeEntry[], entry: NoticeEntry): NoticeEntry[] {
  const next = [entry, ...list]
  return next.length > NOTICE_LIMIT ? next.slice(0, NOTICE_LIMIT) : next
}

export function unreadCount(list: NoticeEntry[]): number {
  return list.reduce((total, entry) => (entry.read ? total : total + 1), 0)
}

/** 只标一条：点了某条通知并跳走后，那条不该继续算未读。 */
export function markNoticeRead(list: NoticeEntry[], id: number): NoticeEntry[] {
  const found = list.find((entry) => entry.id === id)
  if (!found || found.read) return list
  return list.map((entry) => (entry.id === id ? { ...entry, read: true } : entry))
}

export function markAllRead(list: NoticeEntry[]): NoticeEntry[] {
  return list.some((entry) => !entry.read)
    ? list.map((entry) => (entry.read ? entry : { ...entry, read: true }))
    : list
}

/**
 * 面板里的时间：今天只给时分，跨天补上日期。完整时间在 title 里，
 * 面板宽度有限，塞进秒和年份只会把文案挤没。
 */
export function noticeClock(at: number, now: number = Date.now()): string {
  const when = new Date(at)
  const today = new Date(now)
  const hh = String(when.getHours()).padStart(2, '0')
  const mm = String(when.getMinutes()).padStart(2, '0')
  const sameDay =
    when.getFullYear() === today.getFullYear() &&
    when.getMonth() === today.getMonth() &&
    when.getDate() === today.getDate()
  if (sameDay) return `${hh}:${mm}`
  const month = String(when.getMonth() + 1).padStart(2, '0')
  const day = String(when.getDate()).padStart(2, '0')
  return `${month}-${day} ${hh}:${mm}`
}

/** 悬浮提示里的完整时间戳，用本地时区，和面板里的时间口径一致。 */
export function noticeStamp(at: number): string {
  const when = new Date(at)
  const date = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(
    when.getDate(),
  ).padStart(2, '0')}`
  const hh = String(when.getHours()).padStart(2, '0')
  const mm = String(when.getMinutes()).padStart(2, '0')
  return `${date} ${hh}:${mm}`
}
