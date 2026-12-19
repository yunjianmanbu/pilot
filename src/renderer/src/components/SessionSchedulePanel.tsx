import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ScheduledTask, ScheduledTaskInput } from '../../../shared/types'
import { describeCron } from '../../../shared/cron'
import {
  CheckIcon,
  ChevronIcon,
  ClockIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  TodoIcon,
  TrashIcon,
  WrenchIcon,
  XIcon,
} from '../icons'
import { ScheduleFrequency, frequencyFromTask, type FrequencyValue } from './ScheduleFrequency'
import { t } from '../i18n'

const KIND_SHORT: Record<ScheduledTask['kind'], string> = {
  once: t('一次'),
  interval: t('间隔'),
  daily: t('每天'),
  cron: t('周期'),
  watch: t('文件变化'),
}

function formatLocal(iso: string | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function kindHint(task: ScheduledTask): string {
  // watch 没有「下次什么时候」，显示存下来的监听路径比一个哨兵时间有用得多。
  if (task.kind === 'watch') {
    return t('{v1} 一有改动就执行', { v1: task.watchPath ?? '' })
  }
  if (task.kind === 'cron' && task.cron) return describeCron(task.cron)
  if (task.kind === 'interval') return t('每 {v1} 分钟', { v1: task.intervalMinutes ?? 0 })
  if (task.kind === 'daily') {
    const time = t('每天 {v1}', { v1: task.timeOfDay ?? '' })
    return task.startDate ? t('{v1}（从 {v2} 起）', { v1: time, v2: task.startDate }) : time
  }
  const at = formatLocal(task.nextRunAt)
  return at ? t('{v1} 执行一次', { v1: at }) : t('一次')
}

/** 一次性的默认状态：新建表单与旧代码都从这里起。 */
export const EMPTY_FREQUENCY: FrequencyValue = {
  mode: 'daily',
  delayMinutes: 20,
  runAt: '',
  intervalMinutes: 60,
  cron: '0 9 * * *',
  timeOfDay: '09:00',
  startDate: '',
  watchPath: '',
  watchDebounceMs: 2_000,
  error: '',
}

/**
 * 表单值 → store 入参。
 *
 * 抽成模块级纯函数是为了让「新建」和「改时间」走同一条路径：两条路各写一份
 * 必然有一份忘给 kind 或忘把 runAt 带上，那种 bug 只能等用户存完发现时间没变。
 */
export function frequencyToInput(
  text: string,
  frequency: FrequencyValue,
): { input: ScheduledTaskInput } | { error: string } {
  const content = text.trim()
  if (!content) return { error: t('先写清楚到点要做什么') }
  if (frequency.mode === 'at') {
    if (frequency.error || !frequency.runAt) {
      return { error: frequency.error || t('选一个执行时间') }
    }
    // store 接受 "YYYY-MM-DD HH:mm" 这种本地时间串，跟 datetime-local 只差一个 T。
    return { input: { content, kind: 'once', runAt: frequency.runAt.replace('T', ' ') } }
  }
  if (frequency.mode === 'once') {
    if (frequency.delayMinutes < 1) return { error: t('延迟至少 1 分钟') }
    return { input: { content, kind: 'once', delayMinutes: frequency.delayMinutes } }
  }
  if (frequency.mode === 'interval') {
    if (frequency.intervalMinutes < 1) return { error: t('间隔至少 1 分钟') }
    return { input: { content, kind: 'interval', intervalMinutes: frequency.intervalMinutes } }
  }
  if (frequency.mode === 'watch') {
    if (frequency.error || !frequency.watchPath) {
      return { error: frequency.error || t('填一个工作区内的路径，例如 src 或 README.md') }
    }
    return {
      input: {
        content,
        kind: 'watch',
        watchPath: frequency.watchPath,
        watchDebounceMs: frequency.watchDebounceMs,
      },
    }
  }
  // 「每天 + 起始日期」走旧的 daily 语义：cron 表达不了「从哪天起」。
  // 必须先判：这条路径根本不用 cron，若排在表达式检查后面，旧 daily 任务
  // 回填后（cron 为空）会直接报「表达式不合法」。
  if (frequency.mode === 'daily' && frequency.startDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(frequency.startDate)) {
      return { error: t('起始日期格式要像 2026-11-25') }
    }
    return {
      input: {
        content,
        kind: 'daily',
        timeOfDay: frequency.timeOfDay,
        startDate: frequency.startDate,
      },
    }
  }
  // 每天固定时刻但没给表达式（旧存储的 daily 任务回填出来就是这样）：
  // 用 timeOfDay 组表达式，否则「打开编辑后直接保存」会报表达式不合法。
  const cron = frequency.cron || (frequency.mode === 'daily' ? dailyCron(frequency.timeOfDay) : '')
  if (frequency.error || !cron) {
    return { error: frequency.error || t('cron 表达式不合法') }
  }
  return { input: { content, kind: 'cron', cron } }
}

/** "09:30" → "30 9 * * *"；格式不对时返回空串，交给上层报错。 */
function dailyCron(timeOfDay: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(timeOfDay.trim())
  if (!match) return ''
  return `${Number(match[2])} ${Number(match[1])} * * *`
}

export interface ScheduleSeed {
  content: string
  /** 由待办上的时钟按钮带进来；保存后把这条件办删掉。 */
  todoId?: string
  /** 发起这条种子的会话；只在该会话的面板里消费。 */
  sessionId?: string
}

/**
 * 会话输入框上方的定时任务面板，位置和外观与「待办」一致。
 *
 * 桌面端原来只有三点菜单里的一个弹框；用户在会话里想「这条稍后再说」时，
 * 弹框会盖住正在写的内容。现在与移动端一致：待办下面一块折叠区，
 * 新建、暂停、编辑、转待办都在会话里完成。
 */
export function SessionSchedulePanel({
  sessionId,
  seed,
  onSeedUsed,
  onConvertTodoToSchedule,
  onConvertToTodo,
  onNotice,
  onEmptyChange,
}: {
  sessionId: string
  seed: ScheduleSeed | null
  onSeedUsed: () => void
  onConvertTodoToSchedule: (
    todoId: string,
    input: ScheduledTaskInput,
  ) => Promise<ScheduledTask | null>
  onConvertToTodo: (taskId: string) => Promise<unknown>
  onNotice: (message: string, level?: 'info' | 'warn' | 'error') => void
  /**
   * 告诉输入框这一块是不是空的（还没读到数据时不报）：三块都空时它们并排成
   * 一行，省掉竖着堆三张空卡的高度。判断在 composer 里做，这里只报事实。
   */
  onEmptyChange?: (empty: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const [formOpen, setFormOpen] = useState(false)
  const [tasks, setTasks] = useState<ScheduledTask[] | null>(null)
  const [content, setContent] = useState('')
  const [frequency, setFrequency] = useState<FrequencyValue>(EMPTY_FREQUENCY)
  /** 强制重挂载频率控件：它的输入框只在挂载时读初值，不换 key 会沿用上一次的模式与时间。 */
  const [frequencyKey, setFrequencyKey] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  /** 正在改时间的任务 id；空串表示没有在编辑。 */
  const [editingId, setEditingId] = useState('')
  const [editContent, setEditContent] = useState('')
  const [editFrequency, setEditFrequency] = useState<FrequencyValue>(EMPTY_FREQUENCY)
  const [editError, setEditError] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  const load = useCallback(() => {
    let cancelled = false
    window.pilot
      .listScheduledTasks(sessionId)
      .then((list) => {
        if (!cancelled) setTasks(list)
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught))
      })
    return () => {
      cancelled = true
    }
  }, [sessionId])

  useEffect(() => load(), [load])

  useEffect(() => {
    if (tasks === null) return
    onEmptyChange?.(tasks.length === 0)
  }, [tasks, onEmptyChange])

  // 别的入口（对话里的 schedule_task 工具、右侧联动）改了定时任务时同步一次。
  useEffect(
    () =>
      window.pilot.onEvent((event) => {
        if (event.type === 'scheduled.changed') load()
      }),
    [load],
  )

  // 待办上的时钟按钮：展开面板并把内容带进表单。
  useEffect(() => {
    if (!seed) return
    setContent(seed.content)
    // 每次从待办带进来都用默认频率（每天到点），别沿用上一次可能已经过期的时间。
    setFrequency(EMPTY_FREQUENCY)
    setFrequencyKey((key) => key + 1)
    setFormOpen(true)
    setOpen(true)
    setError('')
  }, [seed])

  useEffect(() => {
    if (formOpen) inputRef.current?.focus()
  }, [formOpen])

  const active = useMemo(() => (tasks ?? []).filter((task) => task.enabled).length, [tasks])

  const inputOf = (): ScheduledTaskInput | null => {
    const result = frequencyToInput(content, frequency)
    if ('error' in result) {
      setError(result.error)
      return null
    }
    return result.input
  }

  const resetForm = () => {
    setFormOpen(false)
    setContent('')
    setError('')
    setFrequency(EMPTY_FREQUENCY)
    setFrequencyKey((key) => key + 1)
    // 取消或保存后都要把种子消费掉：否则下次点「新建」保存时会误走 todoId 分支，
    // 把当时那条件办当成要转换的对象删掉。
    if (seed) onSeedUsed()
  }

  const submit = async () => {
    const input = inputOf()
    if (!input) return
    setBusy('new')
    try {
      if (seed?.todoId) {
        const created = await onConvertTodoToSchedule(seed.todoId, input)
        if (!created) return
      } else {
        await window.pilot.addScheduledTask(sessionId, input)
      }
      resetForm()
      load()
      onNotice(t('已加入定时任务。'), 'info')
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      onNotice(message, 'error')
    } finally {
      setBusy('')
    }
  }

  const toggle = async (task: ScheduledTask) => {
    setBusy(task.id)
    try {
      await window.pilot.updateScheduledTask(sessionId, task.id, { enabled: !task.enabled })
      load()
    } catch (caught) {
      onNotice(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  /** 打开某条任务的时间编辑：内容也一并可改，改时间时不必拆成两步。 */
  const startEdit = (task: ScheduledTask) => {
    setEditingId(task.id)
    setEditContent(task.content)
    setEditFrequency(frequencyFromTask(task))
    setEditError('')
  }

  const cancelEdit = () => {
    setEditingId('')
    setEditError('')
  }

  /**
   * 保存改时间。走的仍是 updateScheduledTask：任务 id、执行历史、列表位置都保留，
   * 只把 nextRunAt 按新的时间重算——这就是「改时间」而不是「删了重建」。
   */
  const saveEdit = async (task: ScheduledTask) => {
    const result = frequencyToInput(editContent, editFrequency)
    if ('error' in result) {
      setEditError(result.error)
      return
    }
    setBusy(task.id)
    setEditError('')
    try {
      await window.pilot.updateScheduledTask(sessionId, task.id, result.input)
      setEditingId('')
      load()
      onNotice(t('定时任务时间已更新。'), 'info')
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setEditError(message)
      onNotice(message, 'error')
    } finally {
      setBusy('')
    }
  }

  const remove = async (task: ScheduledTask) => {
    if (!window.confirm(t('删除定时任务「{v1}」？', { v1: task.content.slice(0, 40) }))) return
    setBusy(task.id)
    try {
      await window.pilot.removeScheduledTask(sessionId, task.id)
      setTasks((previous) => (previous ?? []).filter((entry) => entry.id !== task.id))
    } catch (caught) {
      onNotice(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  const toTodo = async (task: ScheduledTask) => {
    setBusy(task.id)
    try {
      await onConvertToTodo(task.id)
      load()
      onNotice(t('已把定时任务转为待办。'), 'info')
    } catch (caught) {
      onNotice(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  const list = tasks ?? []
  const empty = tasks !== null && list.length === 0

  return (
    <details
      className="todo-panel schedule-panel"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span className="todo-badge">
          <ClockIcon width={12} height={12} />
          {t('定时任务')}
        </span>
        <span className="todo-summary-text">
          {list.length > 0
            ? t('{v1} 项 · {v2} 项在等', { v1: list.length, v2: active })
            : t('到点自动加入队列，电脑端执行')}
        </span>
        <span
          className="todo-send-all"
          role="button"
          tabIndex={0}
          onClick={(event) => {
            event.preventDefault()
            setOpen(true)
            setFormOpen(true)
            setError('')
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              setOpen(true)
              setFormOpen(true)
            }
          }}
        >
          <PlusIcon width={11} height={11} />
          {t('新建')}
        </span>
        <ChevronIcon width={12} height={12} className="todo-chevron" />
      </summary>

      <div className="todo-body">
        {formOpen ? (
          <div className="schedule-form">
            <div className="todo-add-row">
              <input
                ref={inputRef}
                className="todo-add-input"
                value={content}
                placeholder={t('到点要让 Pilot 做什么')}
                onChange={(event) => {
                  setContent(event.target.value)
                  setError('')
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    void submit()
                  } else if (event.key === 'Escape') {
                    resetForm()
                  }
                }}
              />
            </div>
            <ScheduleFrequency
              key={frequencyKey}
              onChange={setFrequency}
              disabled={busy === 'new'}
            />
            <div className="schedule-controls">
              <button
                type="button"
                className="button primary schedule-save"
                disabled={busy === 'new'}
                onClick={() => void submit()}
              >
                {busy === 'new' ? <i className="spinner tiny" /> : <CheckIcon width={12} height={12} />}
                {t('保存')}
              </button>
              <button type="button" className="todo-action" title={t('取消')} onClick={resetForm}>
                <XIcon width={12} height={12} />
              </button>
            </div>
            {error ? <div className="schedule-error">{error}</div> : null}
          </div>
        ) : null}

        {empty && !formOpen ? (
          <div className="schedule-empty">
            <ClockIcon width={14} height={14} />
            {t('还没有定时任务：点「新建」、待办上的时钟按钮，或直接在对话里说「20 分钟后…」。')}
          </div>
        ) : null}

        {list.length > 0 ? (
          <div className="todo-list schedule-list">
            {list.map((task) => (
              <div
                className={`todo-item schedule-item${task.enabled ? '' : ' is-paused'}`}
                key={task.id}
              >
                <span className="todo-state">
                  <ClockIcon width={13} height={13} />
                </span>
                <span className="todo-text">
                  {task.content}
                  <span className="schedule-meta">
                    {KIND_SHORT[task.kind]} · {kindHint(task)}
                    {task.enabled
                      ? ` · ${t('下次 {v1}', { v1: formatLocal(task.nextRunAt) })}`
                      : ` · ${t('已暂停')}`}
                  </span>
                </span>
                <span className="todo-actions">
                  <button
                    type="button"
                    className="todo-action"
                    title={t('改时间')}
                    disabled={busy === task.id}
                    onClick={() => (editingId === task.id ? cancelEdit() : startEdit(task))}
                  >
                    <PencilIcon width={12} height={12} />
                  </button>
                  <button
                    type="button"
                    className="todo-action"
                    title={task.enabled ? t('暂停') : t('启用')}
                    disabled={busy === task.id}
                    onClick={() => void toggle(task)}
                  >
                    {busy === task.id ? (
                      <i className="spinner tiny" />
                    ) : task.enabled ? (
                      <WrenchIcon width={12} height={12} />
                    ) : (
                      <PlayIcon width={12} height={12} />
                    )}
                  </button>
                  <button
                    type="button"
                    className="todo-action"
                    title={t('转成待办')}
                    onClick={() => void toTodo(task)}
                  >
                    <TodoIcon width={12} height={12} />
                  </button>
                  <button
                    type="button"
                    className="todo-action danger"
                    title={t('删除定时任务')}
                    onClick={() => void remove(task)}
                  >
                    <TrashIcon width={12} height={12} />
                  </button>
                </span>
                {editingId === task.id ? (
                  <div className="schedule-edit">
                    <textarea
                      className="todo-add-input"
                      value={editContent}
                      disabled={busy === task.id}
                      placeholder={t('到点要做什么')}
                      onChange={(event) => setEditContent(event.target.value)}
                    />
                    <ScheduleFrequency
                      key={task.id}
                      initial={editFrequency}
                      onChange={setEditFrequency}
                      disabled={busy === task.id}
                    />
                    <div className="schedule-edit-row">
                      <button
                        type="button"
                        className="button primary schedule-save"
                        disabled={busy === task.id}
                        onClick={() => void saveEdit(task)}
                      >
                        {busy === task.id ? (
                          <i className="spinner tiny" />
                        ) : (
                          <CheckIcon width={12} height={12} />
                        )}
                        {t('保存')}
                      </button>
                      <button type="button" className="todo-action" title={t('取消')} onClick={cancelEdit}>
                        <XIcon width={12} height={12} />
                      </button>
                    </div>
                    {editError ? <div className="schedule-error">{editError}</div> : null}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </details>
  )
}
