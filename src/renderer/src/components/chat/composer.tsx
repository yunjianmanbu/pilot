import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent,
} from 'react'
import { matchComposerEnter } from './composer-keys'
import type {
  ApiKeyState,
  MessageDelivery,
  ScheduledTask,
  ScheduledTaskInput,
  Session,
  SkillListItem,
  TodoItem,
  TodoPriority,
  UiMode,
  WorkspaceSummary,
} from '../../../../shared/types'
import {
  isImageUpload,
  MAX_UPLOAD_FILES,
  MAX_UPLOAD_IMAGES,
  mergeReferences,
  planUpload,
} from '../../../../shared/uploads'
import {
  FileIcon,
  FilesIcon,
  FolderIcon,
  ImageIcon,
  InfoIcon,
  LayersIcon,
  PauseIcon,
  SendIcon,
  StopIcon,
  XIcon,
} from '../../icons'
import { formatNumber, stripIpcWrapper } from '../../ui'
import type { TranscriptUsage } from '../../tokens'
import { t } from '../../i18n'
import { Highlighted } from '../../search-highlight'
import { SessionSchedulePanel } from '../SessionSchedulePanel'
import { BatchesPanel } from '../BatchesPanel'
import { ReferencePicker } from '../ReferencePicker'
import { ImageLightbox } from '../ImageLightbox'
import {
  applyMention,
  findMentionTrigger,
  matchSkills,
  mentionedSkills,
  mentionSubtitle,
  removeMention,
  withSkillDirective,
  type MentionTrigger,
} from './skill-mentions'
import { PlanPanel } from './plan'
import { TodoPanel } from './panels'
import {
  adoptNoSessionHistory,
  missingKeyNotice,
  readComposerDraft,
  readComposerPanels,
  persistComposerPanels,
  readInputHistory,
  rememberInput,
  saveComposerDraft,
  type ComposerDraftState,
  type ComposerPanelVisibility,
} from './composer-state'
import { supportsFieldSizing } from './field-sizing'

// 一次判定，模块级缓存：支持的平台此后每次按键都不再碰 DOM。
const FIELD_SIZING_SUPPORTED = supportsFieldSizing()

/**
 * 输入框下方「面板」下拉里那三颗圆点所控制的面板。
 *
 * 文案写成闭包而不是字符串：模块级常量里直接写 `t('…')` 会把语言钉在首次 import
 * 的那一刻，切语言后圆点的 title 不会跟着变。写成函数也能让 i18n 静态扫描器
 * 直接看到 `t('…')` 字面量（否则这几句会被当成「无人使用的英文词条」）。
 */
const PANEL_DOTS: Array<{
  key: keyof ComposerPanelVisibility
  /** 圆点右侧的文字标题：只有几颗小圆点时，用户看不出它们管什么。 */
  text: () => string
  label: (visible: boolean) => string
}> = [
  {
    key: 'todos',
    text: () => t('待办'),
    label: (visible) => (visible ? t('隐藏待办面板') : t('显示待办面板')),
  },
  {
    key: 'schedule',
    text: () => t('定时任务'),
    label: (visible) => (visible ? t('隐藏定时任务面板') : t('显示定时任务面板')),
  },
  {
    key: 'batches',
    text: () => t('分批'),
    label: (visible) => (visible ? t('隐藏分批任务面板') : t('显示分批任务面板')),
  },
]

// Seeded prompts must only fill the composer once: remounting ChatView (view
// switch) restores the draft instead of replaying a stale seed. Seed keys are
// monotonic across the app, so a single module-level marker is enough.
let lastAppliedComposerSeed = 0

export function Composer({
  session,
  workspaces,
  running,
  planSettled,
  hasKey,
  keyState,
  hideKeyWarning = false,
  contextUsage,
  uiMode = 'pro',
  panels,
  onTogglePanel,
  composerSeed,
  onSend,
  onStop,
  onPause,
  onOpenSettings,
  onAddTodo,
  onUpdateTodo,
  onRemoveTodo,
  onSendTodo,
  onSendAllTodos,
  onClearSentTodos,
  onScheduleTodo,
  onSetTodoPriority,
  scheduleSeed,
  onScheduleSeedUsed,
  onConvertTodoToSchedule,
  onConvertScheduleToTodo,
  onNotice,
}: {
  session: Session | null
  workspaces: WorkspaceSummary[]
  running: boolean
  planSettled: boolean
  hasKey: boolean
  /**
   * `hasKey` 为 false 时用来说清原因：没配过，还是配过但本机解不开。
   * 只传布尔值时无法区分，用户配过一次之后会觉得自己被无故拦下。
   */
  keyState?: ApiKeyState
  /**
   * 隐藏「尚未配置 API Key」横幅。
   *
   * 空态由三条只读示例承担引导，示例区那行说明已经写了「配置 API Key 后即可运行」，
   * 再叠一条橙色横幅等于同一件事说两遍，还会把示例往下挤。有消息时才需要横幅提醒
   * 「你正卡在没 Key 上」。
   */
  hideKeyWarning?: boolean
  /** 界面模式：日常不显示上下文用量这类运行细节。 */
  uiMode?: UiMode
  /** Estimated prompt footprint shown above the composer; null hides the readout. */
  contextUsage: TranscriptUsage | null
  /** 输入框上方两块面板（待办 / 定时任务）的显隐，存在本机。 */
  panels: ComposerPanelVisibility
  onTogglePanel: (panel: keyof ComposerPanelVisibility) => void
  composerSeed: { key: number; text: string } | null
  onSend: (
    text: string,
    delivery: MessageDelivery,
    options?: { images?: string[]; references?: string[] },
  ) => Promise<boolean>
  onStop: () => void
  onPause: () => void
  onOpenSettings: () => void
  onAddTodo: (text: string, priority?: TodoPriority) => Promise<void>
  onUpdateTodo: (todoId: string, text: string) => Promise<void>
  onRemoveTodo: (todoId: string) => Promise<void>
  onSendTodo: (todoId: string) => Promise<void>
  onSendAllTodos: () => Promise<void>
  onClearSentTodos: () => Promise<void>
  onScheduleTodo: (todo: TodoItem) => void
  onSetTodoPriority: (todoId: string, priority: TodoPriority) => Promise<void>
  /** 待办时钟按钮带进来的内容：面板收到后自行展开并预填表单。 */
  scheduleSeed: { content: string; todoId?: string; sessionId?: string } | null
  onScheduleSeedUsed: () => void
  onConvertTodoToSchedule: (
    todoId: string,
    input: ScheduledTaskInput,
  ) => Promise<ScheduledTask | null>
  onConvertScheduleToTodo: (taskId: string) => Promise<void>
  onNotice: (message: string) => void
}) {
  const [draft, setDraft] = useState(() => readComposerDraft(session?.id).text)
  const [delivery, setDelivery] = useState<MessageDelivery>('queue')
  const [submitting, setSubmitting] = useState(false)
  const [images, setImages] = useState<string[]>(() => readComposerDraft(session?.id).images)
  /** 待发图片里被点开看大图的那一张；null = 没在看图。 */
  const [zoomAt, setZoomAt] = useState<number | null>(null)
  const [references, setReferences] = useState<string[]>(
    () => readComposerDraft(session?.id).references,
  )
  const [refOpen, setRefOpen] = useState(false)
  const [skillList, setSkillList] = useState<SkillListItem[]>([])
  const [mention, setMention] = useState<MentionTrigger | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [mentionDismissed, setMentionDismissed] = useState(false)
  const [picking, setPicking] = useState(false)
  const [filing, setFiling] = useState(false)
  /**
   * 三块面板（待办 / 定时任务 / 分批）全都空着时并排成一行，纵向三张空卡太占高度。
   * 待办能从 session 直接看出来，另外两块的数据在各自组件里，由它们上报。
   * 默认按「空」处理：读数据的那一瞬间先给一行，比先铺三张卡再收起来稳定。
   */
  const [panelEmpty, setPanelEmpty] = useState({ schedule: true, batches: true })
  /** 「面板」下拉是否展开：圆点常驻太宽，收进一个按钮，点开才见三颗开关。 */
  const [panelMenuOpen, setPanelMenuOpen] = useState(false)
  /** 输入框聚焦且有草稿时不显示快捷键提示，那一行有 40 多个字符。 */
  const [inputFocused, setInputFocused] = useState(false)
  // 拖拽计数：光标从子元素进出会重复触发 enter/leave，只靠布尔值会闪。
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const sessionIdRef = useRef<string | null>(session?.id ?? null)
  const historyIndex = useRef(-1)
  const historyDraft = useRef('')

  const persistDraft = (patch: Partial<ComposerDraftState>) => {
    const id = sessionIdRef.current
    saveComposerDraft(id, { ...readComposerDraft(id), ...patch })
  }
  const changeDraft = (value: string) => {
    setDraft(value)
    persistDraft({ text: value })
  }
  const changeImages = (value: string[]) => {
    setImages(value)
    persistDraft({ images: value })
  }
  const changeReferences = (value: string[]) => {
    setReferences(value)
    persistDraft({ references: value })
  }

  useEffect(() => {
    const previousId = sessionIdRef.current
    const nextId = session?.id ?? null
    if (previousId !== nextId) {
      // 空态输入框里发出的那条指令属于它刚创建出来的会话：会话从「没有」
      // 变成「有」时把该槽交过去，之后在新会话里按上键就能翻到。
      if (previousId === null) adoptNoSessionHistory(nextId)
      sessionIdRef.current = nextId
      const restored = readComposerDraft(session?.id)
      setDraft(restored.text)
      setImages(restored.images)
      setReferences(restored.references)
      setRefOpen(false)
      historyIndex.current = -1
      historyDraft.current = ''
    }
  }, [session?.id])

  // 高度跟随内容。支持 `field-sizing: content` 的平台由 CSS 自己算，这里什么都不做
  // ——读 `scrollHeight` 会强制同步重排，而模型输出期间页面上正积压着一批待布局
  // 的节点，那一次重排要把它们一起算掉，按键就卡在会话有多长上（1500 条消息的
  // 会话实测：脏布局下每键 4.8ms → 0.9ms）。老浏览器（web 构建上的 Safari 等）
  // 仍然走下面的手动测量。
  useEffect(() => {
    if (FIELD_SIZING_SUPPORTED) return
    const element = textareaRef.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 220)}px`
  }, [draft])

  useEffect(() => {
    if (!composerSeed || composerSeed.key <= lastAppliedComposerSeed) return
    lastAppliedComposerSeed = composerSeed.key
    changeDraft(composerSeed.text)
    changeImages([])
    changeReferences([])
    window.setTimeout(() => textareaRef.current?.focus(), 30)
  }, [composerSeed])

  useEffect(() => {
    if (!running) setDelivery('queue')
  }, [running])

  /**
   * `@` 的候选取自当前工作区的 `.pilot/skills`。
   *
   * 每次换工作区重读一次：技能是用户自己也能新建的东西，缓存会让「刚写好的技能」
   * 在输入框里看不见。读失败就留空列表——技能库读不到不能把发消息也拦住。
   */
  const skillWorkspace = session?.workspacePath ?? ''
  useEffect(() => {
    if (!skillWorkspace) {
      setSkillList([])
      return
    }
    let stale = false
    window.pilot
      .skillsList(skillWorkspace)
      .then((list) => {
        if (!stale) setSkillList(list)
      })
      .catch(() => {
        if (!stale) setSkillList([])
      })
    return () => {
      stale = true
    }
  }, [skillWorkspace])

  const suggestions = useMemo(
    () => (mention && !mentionDismissed ? matchSkills(skillList, mention.query) : []),
    [mention, mentionDismissed, skillList],
  )
  /** 草稿里写了 `@名称` 的技能：从「草稿 + 清单」现算，删掉文字芯片就跟着没。 */
  const usedSkills = useMemo(() => mentionedSkills(draft, skillList), [draft, skillList])
  const mentionOpen = mention !== null && !mentionDismissed && skillList.length > 0

  // 主进程的拒绝理由（体积超限、工作区外、同名太多）要原样说清楚，
  // 但要先剥掉 Electron 的「Error invoking remote method '/pilot:xxx': Error:」外壳。
  const errorText = (error: unknown): string =>
    stripIpcWrapper(error instanceof Error ? error.message : String(error))

  const pickImages = async () => {
    // 运行中也允许选图：附件随下一条消息走，而运行中发消息本来就会排队。
    // 之前把按钮置灰，用户只能等任务结束才能贴图，看到的是「先别动」而不是「可以排队」。
    if (picking) return
    setPicking(true)
    try {
      const picked = await window.pilot.pickImages()
      if (picked.length > 0) {
        changeImages([...images, ...picked].slice(0, 3))
      }
    } catch (error) {
      // Surfacing the reason matters when an image is too large.
      // 走 onNotice 而不是 window.alert：原生弹框关掉就没了，铃铛里查不到。
      onNotice(errorText(error))
    } finally {
      setPicking(false)
    }
  }

  const pickFiles = async () => {
    if (filing) return
    const workspacePath = session?.workspacePath || ''
    if (!workspacePath) {
      onNotice(t("当前会话没有工作区，无法上传文件"))
      return
    }
    setFiling(true)
    try {
      const uploaded = await window.pilot.pickFiles(workspacePath)
      if (uploaded.length > 0) {
        const merged = mergeReferences(
          references,
          uploaded.map((file) => file.path).filter(Boolean),
        )
        if (merged.dropped > 0) onNotice(t("最多参照 8 个项目"))
        changeReferences(merged.references)
      }
    } catch (error) {
      // A rejected file (too large, outside the workspace) has to say why.
      onNotice(errorText(error))
    } finally {
      setFiling(false)
    }
  }

  const attachFiles = async (files: File[]) => {
    if (files.length === 0) return
    const notices: string[] = []
    if (running) notices.push(t("当前任务运行中：这些文件会随下一条排队消息发送"))
    const imageFiles = files.filter((file) => isImageUpload(file))
    const otherFiles = files.filter((file) => !isImageUpload(file))
    setFiling(true)
    try {
      if (imageFiles.length > 0) {
        const room = Math.max(0, MAX_UPLOAD_IMAGES - images.length)
        if (room === 0) {
          notices.push(t("最多附图 {v1} 张", { v1: MAX_UPLOAD_IMAGES }))
        } else {
          // 图片要变成 data URL，所以即使能拿到磁盘路径也直接读字节。
          const plan = await planUpload(imageFiles, () => '', { limit: room, readBytes: true })
          const added: string[] = []
          for (const blob of plan.blobs) {
            added.push(await window.pilot.pasteImage({ name: blob.name, data: blob.data }))
          }
          if (added.length > 0) changeImages([...images, ...added].slice(0, MAX_UPLOAD_IMAGES))
          if (plan.overflow > 0) {
            notices.push(t("最多附图 {v1} 张", { v1: MAX_UPLOAD_IMAGES }))
          }
        }
      }
      if (otherFiles.length > 0) {
        const workspacePath = session?.workspacePath || ''
        if (!workspacePath) {
          notices.push(t("当前会话没有工作区，无法上传文件"))
        } else {
          const plan = await planUpload(otherFiles, (file) =>
            window.pilot.pathForFile(file as unknown),
          )
          if (plan.paths.length + plan.blobs.length > 0) {
            const uploaded = await window.pilot.uploadFiles(workspacePath, {
              paths: plan.paths,
              blobs: plan.blobs,
            })
            const merged = mergeReferences(
              references,
              uploaded.map((file) => file.path).filter(Boolean),
            )
            changeReferences(merged.references)
            if (merged.dropped > 0) {
              notices.push(t("最多参照 8 个项目"))
            }
          }
          if (plan.overflow > 0) {
            notices.push(t("一次最多上传 {v1} 个文件", { v1: MAX_UPLOAD_FILES }))
          }
        }
      }
    } catch (error) {
      // 体积超限、工作区外、同名太多等理由必须说清楚。
      notices.push(errorText(error))
    } finally {
      setFiling(false)
    }
    if (notices.length > 0) onNotice(notices.join('\n'))
  }

  const draggedFiles = (event: ReactDragEvent<HTMLElement>): boolean =>
    Array.from(event.dataTransfer?.types ?? []).includes('Files')

  const onDragEnter = (event: ReactDragEvent<HTMLElement>) => {
    if (!draggedFiles(event)) return
    event.preventDefault()
    dragDepth.current += 1
    setDragging(true)
  }

  const onDragOver = (event: ReactDragEvent<HTMLElement>) => {
    if (!draggedFiles(event)) return
    // 不阻止默认行为的话，Electron 会把整个窗口导航到被拖入的文件。
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }

  const onDragLeave = (event: ReactDragEvent<HTMLElement>) => {
    if (!draggedFiles(event)) return
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDragging(false)
  }

  const onDrop = (event: ReactDragEvent<HTMLElement>) => {
    if (!draggedFiles(event)) return
    event.preventDefault()
    dragDepth.current = 0
    setDragging(false)
    void attachFiles(Array.from(event.dataTransfer.files))
  }

  const onPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.files ?? [])
    // 普通文本粘贴必须照常进入 textarea，只有带文件时才接管。
    if (files.length === 0) return
    event.preventDefault()
    void attachFiles(files)
  }

  const toggleReference = (path: string) => {
    changeReferences(
      references.includes(path)
        ? references.filter((entry) => entry !== path)
        : [...references, path].slice(0, 8),
    )
  }
  const referenceLabel = (path: string): string =>
    workspaces.find((entry) => entry.path === path)?.name ||
    path.replace(/\\/g, '/').split('/').filter(Boolean).pop() ||
    path

  /**
   * 光标一动就重算「现在是不是在写 `@` 提及」。
   *
   * 改文字时要重置选中项（查询变了，候选也变了）；只是挪光标时不重置，否则
   * 方向键选候选中途，textarea 的选择事件会把刚挪到的那一行又打回第一行。
   */
  const syncMention = (element: HTMLTextAreaElement, resetIndex: boolean) => {
    const caret = element.selectionStart ?? element.value.length
    setMention(findMentionTrigger(element.value, caret))
    if (resetIndex) {
      setMentionIndex(0)
      setMentionDismissed(false)
    }
  }

  const chooseSkill = (skill: SkillListItem) => {
    if (!mention) return
    const next = applyMention(draft, mention, skill.name)
    changeDraft(next.text)
    setMention(null)
    setMentionDismissed(false)
    setMentionIndex(0)
    // 光标放回插入点之后：候选面板关掉后焦点要回到输入框，不然键盘会「丢」。
    window.setTimeout(() => {
      const element = textareaRef.current
      if (!element) return
      element.focus()
      element.setSelectionRange(next.caret, next.caret)
    }, 0)
  }

  const submit = async (overrideDelivery?: MessageDelivery) => {
    const original = draft.trim()
    // `@名称` 在发送时翻成一句明确指令，原文保留在后面；用户回看仍认得自己写的话。
    const text = withSkillDirective(
      original,
      usedSkills.map((skill) => skill.name),
    )
    if ((!original && images.length === 0 && references.length === 0) || submitting) return
    if (!hasKey) {
      onNotice(missingKeyNotice(keyState))
      onOpenSettings()
      return
    }
    // 插入当前任务带附件也没问题：图片走 vision、参照按 root 别名告诉模型去读，
    // 主进程会把它们跟这条消息一起交给下一步。
    setSubmitting(true)
    try {
      // Ctrl+Enter 固定按「插入当前任务」发送，不跟随「排队 / 插入」按钮当前选中哪个。
      // 不在运行中时主进程不区分两者，照常当一条新消息执行；暂停/停止收尾中的轮次
      // 会由主进程降级为排队（runner.sendMessage），消息不会丢。
      const sent = await onSend(text, overrideDelivery ?? delivery, { images, references })
      if (sent) {
        // 历史里记用户原话，不记上面拼出来的指令，否则上下键翻出来的都是提示词。
        // 记在**当前会话**那一格：上下键只翻本会话发过的指令。
        if (original) rememberInput(sessionIdRef.current, original)
        historyIndex.current = -1
        historyDraft.current = ''
        changeDraft('')
        changeImages([])
        changeReferences([])
        window.setTimeout(() => textareaRef.current?.focus(), 30)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Ctrl+Enter（macOS 上是 Cmd+Enter）不管「排队 / 插入」选中哪个，都按插入发送：
    // 运行中插话不用每次先点一下「插入」按钮。判定规则见 composer-keys.ts。
    if (matchComposerEnter(event) === 'send-insert') {
      event.preventDefault()
      void submit('insert')
      return
    }
    // 候选面板开着时，上下键与 Enter/Tab/Esc 属于面板，不能漏给输入框
    // （Enter 会把 `@exc` 直接发出去、Tab 会挪走焦点，两种都是用户没想要的）。
    if (mentionOpen && !event.nativeEvent.isComposing && suggestions.length > 0) {
      const last = suggestions.length - 1
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setMentionIndex((current) => (current >= last ? 0 : current + 1))
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setMentionIndex((current) => (current <= 0 ? last : current - 1))
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        chooseSkill(suggestions[Math.min(mentionIndex, last)] ?? suggestions[0]!)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setMentionDismissed(true)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submit()
      return
    }
    if (
      (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.nativeEvent.isComposing
    ) {
      return
    }
    const history = readInputHistory(sessionIdRef.current)
    if (history.length === 0) return
    const element = event.currentTarget
    if (event.key === 'ArrowUp') {
      // Only walk history when the caret is at the very start; otherwise let
      // the textarea move between the user's own lines.
      if (element.selectionStart !== 0 || element.selectionEnd !== 0) return
      event.preventDefault()
      if (historyIndex.current < 0) historyDraft.current = draft
      historyIndex.current = Math.min(historyIndex.current + 1, history.length - 1)
      changeDraft(history[historyIndex.current] ?? '')
      return
    }
    if (historyIndex.current < 0) return
    event.preventDefault()
    historyIndex.current -= 1
    changeDraft(
      historyIndex.current < 0 ? historyDraft.current : (history[historyIndex.current] ?? ''),
    )
  }

  const reportScheduleEmpty = useCallback((empty: boolean) => {
    setPanelEmpty((prev) => (prev.schedule === empty ? prev : { ...prev, schedule: empty }))
  }, [])
  const reportBatchesEmpty = useCallback((empty: boolean) => {
    setPanelEmpty((prev) => (prev.batches === empty ? prev : { ...prev, batches: empty }))
  }, [])

  // 计划卡自己会占一整行，所以它有内容时不并排。
  const panelsCompact =
    session !== null &&
    (session.todos ?? []).length === 0 &&
    panelEmpty.schedule &&
    panelEmpty.batches &&
    !session.plan

  return (
    <div
      className={`composer-wrap${dragging ? ' is-dragging' : ''}`}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragging ? (
        <div className="composer-drop-hint">
          <FilesIcon width={18} height={18} />
          <span>{t("松开即可附件：图片随消息发送，其它文件上传到工作区")}</span>
        </div>
      ) : null}
      {!hasKey && !hideKeyWarning ? (
        <button type="button" className="composer-warning" onClick={onOpenSettings}>
          <InfoIcon width={14} height={14} />
          {t("还没有可用的 API Key，点击前往「模型」页填一个。")}</button>
      ) : null}

      {mentionOpen ? (
        // 面板必须放在 `.composer` 外面：那块有 overflow:hidden（圆角裁附件缩略图），
        // 放在里面的话候选向上弹出时会被裁掉。
        <div className="composer-mention" role="listbox" aria-label={t('选择技能')}>
          {suggestions.length === 0 ? (
            <p className="composer-mention-empty">{t('没有匹配的技能')}</p>
          ) : (
            suggestions.map((skill, index) => (
              <button
                key={skill.name}
                type="button"
                role="option"
                aria-selected={index === mentionIndex}
                className={`composer-mention-item${index === mentionIndex ? ' is-active' : ''}`}
                // mousedown 而不是 click：click 前会先把焦点从输入框移走，
                // 面板一关光标就丢了，插入位置也就跟着丢。
                onMouseDown={(event) => {
                  event.preventDefault()
                  chooseSkill(skill)
                }}
                onMouseEnter={() => setMentionIndex(index)}
              >
                <LayersIcon width={13} height={13} />
                <span className="composer-mention-name">
                  <Highlighted text={skill.name} query={mention?.query ?? ''} />
                </span>
                <span className="composer-mention-desc">
                  {/* 命中可能只在 when_to_use 里，副标题换成那一句，否则这行无高亮。 */}
                  <Highlighted
                    text={mentionSubtitle(skill, mention?.query ?? '')}
                    query={mention?.query ?? ''}
                  />
                </span>
              </button>
            ))
          )}
          <p className="composer-mention-hint">{t('↑↓ 选择 · Enter 插入 · Esc 关闭')}</p>
        </div>
      ) : null}

      <div className={`composer${running ? ' is-running' : ''}`}>
        <div className="composer-main">
          {session && (panels.todos || panels.schedule || panels.batches || session.plan) ? (
            <div className="composer-panel-stack" data-compact={panelsCompact ? '1' : undefined}>
              {panels.todos ? (
                <TodoPanel
                  todos={session.todos}
                  onAdd={onAddTodo}
                  onUpdate={onUpdateTodo}
                  onRemove={onRemoveTodo}
                  onSend={onSendTodo}
                  onSendAll={onSendAllTodos}
                  onClearSent={onClearSentTodos}
                  onSchedule={onScheduleTodo}
                  onPriority={onSetTodoPriority}
                />
              ) : null}
              {panels.schedule ? (
                <SessionSchedulePanel
                  sessionId={session.id}
                  seed={scheduleSeed}
                  onSeedUsed={onScheduleSeedUsed}
                  onConvertTodoToSchedule={onConvertTodoToSchedule}
                  onConvertToTodo={onConvertScheduleToTodo}
                  onNotice={onNotice}
                  onEmptyChange={reportScheduleEmpty}
                />
              ) : null}
              {panels.batches ? (
                <BatchesPanel
                  sessionId={session.id}
                  autoStartHint={running}
                  onNotice={onNotice}
                  onEmptyChange={reportBatchesEmpty}
                />
              ) : null}
              {session.plan ? (
                <PlanPanel plan={session.plan} running={running} settled={planSettled} />
              ) : null}
            </div>
          ) : null}
          {images.length > 0 || references.length > 0 || usedSkills.length > 0 ? (
            <div className="attachment-strip">
              {usedSkills.map((skill) => (
                <span className="attachment-chip skill-chip" key={skill.name} title={skill.description}>
                  <LayersIcon width={12} height={12} />
                  <span>{skill.name}</span>
                  <button
                    type="button"
                    aria-label={t('移除技能')}
                    onClick={() => changeDraft(removeMention(draft, skill.name))}
                  >
                    <XIcon width={10} height={10} />
                  </button>
                </span>
              ))}
              {references.map((path) => (
                <span className="attachment-chip" key={path} title={path}>
                  <FolderIcon width={12} height={12} />
                  <span>{referenceLabel(path)}</span>
                  <button
                    type="button"
                    aria-label={t("移除参照")}
                    onClick={() => changeReferences(references.filter((entry) => entry !== path))}
                  >
                    <XIcon width={10} height={10} />
                  </button>
                </span>
              ))}
              {images.map((url, index) => (
                <span className="attachment-thumb" key={`image-${index}`}>
                  <button
                    type="button"
                    className="attachment-thumb-open"
                    title={t("点击放大")}
                    aria-label={t("放大查看图片")}
                    onClick={() => setZoomAt(index)}
                  >
                    <img src={url} alt={t("待发送图片")} />
                  </button>
                  <button
                    type="button"
                    aria-label={t("移除图片")}
                    onClick={() => changeImages(images.filter((_, at) => at !== index))}
                  >
                    <XIcon width={10} height={10} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          {zoomAt !== null && images[zoomAt] ? (
            <ImageLightbox images={images} index={zoomAt} onClose={() => setZoomAt(null)} />
          ) : null}
          <textarea
            ref={textareaRef}
            className="composer-input"
            value={draft}
            rows={1}
            onChange={(event) => {
              changeDraft(event.target.value)
              syncMention(event.currentTarget, true)
            }}
            onSelect={(event) => syncMention(event.currentTarget, false)}
            placeholder={
              running
                ? t("继续补充任务；可排队，或插入当前任务在下一步生效…")
                : t("描述任务，Pilot 会读取工作区并自主执行…")
            }
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onFocus={() => setInputFocused(true)}
            onBlur={() => setInputFocused(false)}
            spellCheck={false}
          />
        </div>

        <div className="composer-footer">
          <div className="composer-left">
            <button
              type="button"
              className="composer-attach"
              onClick={() => void pickImages()}
              disabled={picking}
              title={
                running
                  ? t("运行中：图片会随下一条排队消息发送")
                  : t("添加图片")
              }
            >
              {picking ? <i className="spinner tiny" /> : <ImageIcon width={14} height={14} />}
              {t("图片")}</button>
            <button
              type="button"
              className="composer-attach"
              onClick={() => void pickFiles()}
              disabled={filing || !session?.workspacePath}
              title={
                running
                  ? t("运行中：文件会随下一条排队消息作为参照发送")
                  : t("上传文件到工作区，作为参照发送；也可以直接拖进来或粘贴")
              }
            >
              {filing ? <i className="spinner tiny" /> : <FilesIcon width={14} height={14} />}
              {t("文件")}</button>
            <button
              type="button"
              className="composer-attach"
              onClick={() => setRefOpen(true)}
              disabled={!session}
              title={
                running
                  ? t("运行中：参照项目会随下一条排队消息发送")
                  : t("参照其他项目")
              }
            >
              <FileIcon width={14} height={14} />
              {t("参照")}{references.length > 0 ? <span className="attach-count">{references.length}</span> : null}
            </button>
            {running ? (
              <div className="delivery-toggle" role="group" aria-label={t("消息投递方式")}>
                <button
                  type="button"
                  className={delivery === 'queue' ? 'is-active' : ''}
                  onClick={() => setDelivery('queue')}
                  title={t("当前任务结束后自动开始")}
                >
                  {t("排队")}</button>
                <button
                  type="button"
                  className={delivery === 'insert' ? 'is-active' : ''}
                  onClick={() => setDelivery('insert')}
                  title={t("在下一步将消息插入当前任务")}
                >
                  {t("插入")}</button>
              </div>
            ) : null}
            {/* 两颗圆点＋文字标题＝待办 / 定时任务两块面板的开关：开＝实心，关＝空心。
                位置排在「排队 / 插入当前任务」后面、而不是挂在面板自己身上——
                面板一关，抱在面板里的按钮就跟着没了，关掉就再也打不开。 */}
            {/* 三颗圆点收进一个下拉：常驻三个「圆点＋文字」按钮要吃掉约 190px，
                而这一排本来就挤（图片 / 文件 / 参照 / 投递方式 / 上下文用量）。
                收起时 summary 上并排三颗迷你圆点，照样一眼看出哪几块是开着的；
                点开就是原来的三个开关，一个都没少。 */}
            <details
              className="composer-panel-menu"
              open={panelMenuOpen}
              onToggle={(event) => setPanelMenuOpen(event.currentTarget.open)}
            >
              <summary
                className="composer-panel-dots"
                title={t('待办 / 定时任务 / 分批面板开关')}
              >
                {PANEL_DOTS.map((dot) => (
                  <i key={dot.key} className={panels[dot.key] ? 'is-on' : ''} />
                ))}
                {t('面板')}
              </summary>
              <div className="composer-panel-dots" role="group" aria-label={t('待办 / 定时任务 / 分批面板开关')}>
                {PANEL_DOTS.map((dot) => {
                  const on = panels[dot.key]
                  const label = dot.label(on)
                  return (
                    <button
                      key={dot.key}
                      type="button"
                      className={`composer-panel-dot${on ? ' is-on' : ''}`}
                      aria-pressed={on}
                      aria-label={label}
                      title={label}
                      onClick={() => onTogglePanel(dot.key)}
                    >
                      <i />
                      {dot.text()}
                    </button>
                  )
                })}
              </div>
            </details>
            {uiMode === 'pro' && contextUsage && contextUsage.tokens > 0 ? (
              <span
                className="context-tokens"
                title={`${t("上下文 ≈ {v1}", { v1: formatNumber(contextUsage.tokens) })} · ${t("按对话内容估算的上下文用量 · {v1} 条消息", { v1: formatNumber(contextUsage.messages) })}`}
              >
                {t("上下文 ≈ {v1}", { v1: formatNumber(contextUsage.tokens) })}
              </span>
            ) : null}
          </div>

          <div className="composer-right">
            {/* 快捷键说明只在「已经点进输入框、还没开始打字」时出现：常驻时它长
                40 多个字符，正是这一排最宽的一段；知道快捷键的人永远不需要它。
                两段文案按宽度切换（CSS 只管显隐，不做截断）：窄窗口里它加上
                暂停/停止/发送和左组的「排队 / 面板」正好把这一排挤成两行，
                所以 1300px 以下只留真正会被忘掉的两个键，附图与 @ 这两句在
                标题、占位符和按钮 title 里都有。 */}
            {inputFocused && draft.trim() === '' ? (
              <span className="key-hint">
                <span className="key-hint-full">
                  {t("Enter 发送 · Shift+Enter 换行 · Ctrl+Enter 插入当前任务 · @ 调技能")}</span>
                <span className="key-hint-short">
                  {t("Enter 发送 · Shift+Enter 换行 · Ctrl+Enter 插入")}</span>
              </span>
            ) : null}
            {running ? (
              <>
                <button
                  type="button"
                  className="composer-pause"
                  onClick={onPause}
                  title={t("暂停当前任务，可随时继续")}
                >
                  <PauseIcon width={14} height={14} />
                </button>
                <button
                  type="button"
                  className="composer-stop"
                  onClick={onStop}
                  title={t("停止当前任务（不会自动继续）")}
                >
                  <StopIcon width={14} height={14} />
                </button>
              </>
            ) : null}
            <button
              type="button"
              className="composer-send"
              onClick={() => void submit()}
              disabled={(!draft.trim() && images.length === 0 && references.length === 0) || submitting}
              title={hasKey ? t("发送") : t("先配置 API Key")}
            >
              {submitting ? <i className="spinner" /> : <SendIcon width={16} height={16} />}
            </button>
          </div>
        </div>
      </div>
      {refOpen && session ? (
        <ReferencePicker
          workspacePath={session.workspacePath}
          workspaces={workspaces}
          selected={references}
          onClose={() => setRefOpen(false)}
          onToggle={toggleReference}
        />
      ) : null}
    </div>
  )
}
