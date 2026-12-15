/**
 * 专员会话页的右半：固定显示这个专员的工作台。
 *
 * 为什么不是「点一下才弹出来」：专员的对话只是控制面，真正在干活的是它派出去的
 * 那些会话。用户跟它说话的时候，最想同时看到的是「还能派几个」「派出去的在跑没跑」
 * 「有哪些工作区和远程机器可派」。工作台折叠在面板里就得来回切页，切一次就丢掉
 * 正在读的上下文。
 *
 * 数据都是现成的，这个组件只做装配，不重算规则：
 *   - 余量：主进程 `pilot:specialist-capacity`（判据是 `agent/specialist-capacity.ts`）；
 *   - 派单明细：`SpecialistBoard` 的嵌入式版本（同一份记录、同一套跳转）；
 *   - 可派工作区 / 远程机器 / 批量派单：`SpecialistWorkbench`。
 */
import { useCallback, useEffect, useState } from 'react'
import type {
  RemoteHostView,
  Specialist,
  SpecialistCapacity,
  WorkspaceSummary,
} from '../../../shared/types'
import { t } from '../i18n'
import { SpecialistBoard } from './SpecialistBoard'
import { SpecialistWorkbench } from './SpecialistWorkbench'

/** 余量不是事件驱动的：一轮 run 跑完只会广播会话变化，专员这边的数字得自己捞。 */
const CAPACITY_POLL_MS = 15_000

export interface SpecialistDeskSideProps {
  specialist: Specialist
  /** 它的工作台会话与目录；还没建台时为 null，工作台里会显示「建台」。 */
  desk: { sessionId: string; workspacePath: string } | null
  workspaces: WorkspaceSummary[]
  remoteHosts: RemoteHostView[]
  /** 收起右栏（外层记住这个选择，下次进来保持）。 */
  onCollapse: () => void
  onOpenSession: (sessionId: string, workspacePath: string) => void
  onOpenRemoteSession: (hostId: string, sessionId: string) => void
  onNotice?: (message: string) => void
  onError?: (message: string) => void
}

export function SpecialistDeskSide({
  specialist,
  desk,
  workspaces,
  remoteHosts,
  onCollapse,
  onOpenSession,
  onOpenRemoteSession,
  onNotice,
  onError,
}: SpecialistDeskSideProps): React.JSX.Element {
  const [capacity, setCapacity] = useState<SpecialistCapacity | null>(null)

  const loadCapacity = useCallback(async (): Promise<void> => {
    try {
      setCapacity(await window.pilot.specialistCapacity(specialist.id))
    } catch {
      // 读不到余量就不显示这一行：数字错比没有数字更糟。
      setCapacity(null)
    }
  }, [specialist.id])

  useEffect(() => {
    void loadCapacity()
    const timer = setInterval(() => void loadCapacity(), CAPACITY_POLL_MS)
    const off = window.pilot.onEvent((event) => {
      if (event.type !== 'specialists.changed') return
      if (event.specialistId && event.specialistId !== specialist.id) return
      void loadCapacity()
    })
    return () => {
      clearInterval(timer)
      off()
    }
  }, [loadCapacity, specialist.id])

  const capacityLine = capacity
    ? capacity.free > 0
      ? t('余量 {v1}/{v2}', { v1: capacity.free, v2: capacity.limit })
      : t('没有余量')
    : ''
  const capacityDetail = capacity
    ? [
        t('在跑 {v1}，排队 {v2}', {
          v1: capacity.running,
          v2: capacity.queued,
        }),
        typeof capacity.machineActiveRuns === 'number'
          ? t('本机此刻跑着 {v1} 条会话', { v1: capacity.machineActiveRuns })
          : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  return (
    <div className="specialist-desk-side">
      <header className="specialist-desk-side-head">
        {/* 标题写专员名字：右栏就在这条会话旁边，用户已经知道这是谁的工作台。 */}
        <span className="specialist-desk-side-title" title={specialist.name}>
          {specialist.name}
        </span>
        {capacity ? (
          <span
            className={`specialist-desk-capacity${capacity.free > 0 ? '' : ' is-full'}`}
            title={capacityDetail}
          >
            {capacityLine}
          </span>
        ) : null}
        <button
          type="button"
          className="specialist-desk-side-collapse"
          onClick={onCollapse}
          title={t('收起工作台')}
          aria-label={t('收起工作台')}
        >
          ›
        </button>
      </header>
      {capacity && capacityDetail ? (
        <p className="specialist-desk-side-hint">{capacityDetail}</p>
      ) : null}
      <div className="specialist-desk-side-body">
        <SpecialistWorkbench
          specialist={specialist}
          desk={desk}
          workspaces={workspaces}
          remoteHosts={remoteHosts}
          // 右栏里是这一列的一块，不是整页：走嵌入版，标题与「进入对话/回到详情」
          // 都收起来（头部自己已经写了名字与余量）。
          embedded
          // 余量在头部已取过一次：直接传下去，工作台的「在跑」那格不必再发一次 IPC。
          capacity={capacity}
          onOpenDesk={onCollapse}
          onOpenSession={(workspacePath, sessionId) => onOpenSession(sessionId, workspacePath)}
          onOpenRemoteSession={onOpenRemoteSession}
          {...(onNotice ? { onNotice } : {})}
          {...(onError ? { onError } : {})}
          // 派单看板放进「派活」分区里：右栅里不再单独站一块，免得和工作台
          // 上下堆叠把一屏内能看的东西挤到滚动区外。
          dispatchBoard={
            <SpecialistBoard
              specialist={specialist}
              embedded
              onOpenSession={onOpenSession}
              onOpenRemoteSession={onOpenRemoteSession}
              {...(onError ? { onError } : {})}
            />
          }
        />
      </div>
    </div>
  )
}
