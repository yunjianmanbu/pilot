import { t } from '../../i18n'
import type { ApiKeyState } from '../../../../shared/types'

/**
 * 输入历史：每个会话各存一份。
 *
 * 以前是**一个全局数组**，在任何会话里按上键都能翻到别的会话发过的指令——
 * 在 A 项目里调出 B 项目的指令，只能靠肉眼分辨，按回车就是把 B 的上下文
 * 发进 A。现在按会话分槽：槽键就是 `session.id`，还没有会话的空态输入框
 * 单独占一个槽（和草稿同一套键）。
 *
 * 为什么另起 v2 而不是沿用 v1：v1 里是一个跨会话混在一起的数组，没有任何
 * 归属信息，迁不进任何一个会话；强行分给当前会话只会把混过的数据再传一遍。
 * 旧键留在存储里不读也不删。
 */
export const INPUT_HISTORY_KEY = 'pilot.input-history.v2'
/** 每个会话最多留几条（新的在前）。 */
const INPUT_HISTORY_LIMIT = 40
/** 最多记多少个会话的槽：保留最近用过的，避免存储无限长大。 */
const INPUT_HISTORY_SLOTS = 40

/** 只依赖 getItem/setItem：测试塞内存实现就能验证落盘与重启回显。 */
export interface InputHistoryStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

interface HistorySlot {
  id: string
  entries: string[]
}

function historyStorage(): InputHistoryStorage | null {
  try {
    return (globalThis as { localStorage?: InputHistoryStorage }).localStorage ?? null
  } catch {
    return null
  }
}

function readSlots(storage: InputHistoryStorage | null): HistorySlot[] {
  if (!storage) return []
  let raw: unknown = null
  try {
    raw = JSON.parse(storage.getItem(INPUT_HISTORY_KEY) ?? '[]')
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const slots: HistorySlot[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const { id, entries } = item as { id?: unknown; entries?: unknown }
    if (typeof id !== 'string' || !id || !Array.isArray(entries)) continue
    const clean = entries
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .slice(0, INPUT_HISTORY_LIMIT)
    if (clean.length === 0) continue
    slots.push({ id, entries: clean })
    if (slots.length >= INPUT_HISTORY_SLOTS) break
  }
  return slots
}

function writeSlots(storage: InputHistoryStorage | null, slots: HistorySlot[]): void {
  if (!storage) return
  try {
    storage.setItem(
      INPUT_HISTORY_KEY,
      JSON.stringify(
        slots.filter((slot) => slot.entries.length > 0).slice(0, INPUT_HISTORY_SLOTS),
      ),
    )
  } catch {
    // History is a convenience; sending must still work without storage.
  }
}

/**
 * 空态输入框（还没有会话）的历史槽。值与草稿的 `NO_SESSION_DRAFT_KEY` 一致，
 * 两处指的都是「同一个还没归属的输入框」。
 */
export const NO_SESSION_HISTORY_KEY = 'no-session'

function slotKeyOf(sessionId: string | null | undefined): string {
  return sessionId && sessionId.length > 0 ? sessionId : NO_SESSION_HISTORY_KEY
}

/** 该会话发过的指令，最新的在前的；其它会话的一条都不会出现。 */
export function readInputHistory(
  sessionId: string | null | undefined,
  storage: InputHistoryStorage | null = historyStorage(),
): string[] {
  const key = slotKeyOf(sessionId)
  const slot = readSlots(storage).find((entry) => entry.id === key)
  return slot ? [...slot.entries] : []
}

export function rememberInput(
  sessionId: string | null | undefined,
  text: string,
  storage: InputHistoryStorage | null = historyStorage(),
): void {
  const trimmed = text.trim()
  if (!trimmed) return
  const key = slotKeyOf(sessionId)
  const slots = readSlots(storage)
  const current = slots.find((slot) => slot.id === key)
  const previous = (current?.entries ?? []).filter((entry) => entry !== text)
  writeSlots(storage, [
    { id: key, entries: [text, ...previous].slice(0, INPUT_HISTORY_LIMIT) },
    ...slots.filter((slot) => slot.id !== key),
  ])
}

/**
 * 在空态输入框里发出的那条指令属于「它刚创建出来的会话」：Composer 观察到
 * 会话从「没有」变成「有」时，把这个槽里的历史交给新会话，空态槽随之清空。
 * 只在 null → 具体会话这一种迁移上触发，切到别的老会话不会被动接管。
 */
export function adoptNoSessionHistory(
  sessionId: string | null | undefined,
  storage: InputHistoryStorage | null = historyStorage(),
): void {
  if (!sessionId || sessionId === NO_SESSION_HISTORY_KEY) return
  const slots = readSlots(storage)
  const pending = slots.find((slot) => slot.id === NO_SESSION_HISTORY_KEY)
  if (!pending || pending.entries.length === 0) return
  const target = slots.find((slot) => slot.id === sessionId)
  const merged: string[] = []
  // 空态槽里的更新（它刚被发出去），排在会话原有历史之前。
  for (const entry of [...pending.entries, ...(target?.entries ?? [])]) {
    if (!merged.includes(entry)) merged.push(entry)
  }
  writeSlots(storage, [
    { id: sessionId, entries: merged.slice(0, INPUT_HISTORY_LIMIT) },
    ...slots.filter((slot) => slot.id !== sessionId && slot.id !== NO_SESSION_HISTORY_KEY),
  ])
}

/**
 * 没密钥却点了发送时那句提示。
 *
 * 为什么要分两种：「配过但本机解不开」（换电脑、重装、系统凭据被重置、macOS
 * 未签名构建的 Keychain 条目丢了）与「从没配过」在界面上曾是同一句「缺少密钥」
 * 并都被直接跳去填写页——用户明明填过，只会觉得软件把自己填的 Key 弄丢了。
 * 这里把原因说清，并告诉他一动作就能恢复：重填。
 */
export function missingKeyNotice(state: ApiKeyState | undefined): string {
  return state === 'unreadable'
    ? t(
        '已保存的 API Key 在本机解不开（换过电脑、重装或系统凭据被重置），请在「模型」页重新填一次。',
      )
    : t('还没有可用的 API Key，先在「模型」页填一个再发送。')
}

export interface ComposerDraftState {
  text: string
  images: string[]
  references: string[]
}

// Drafts live outside the component so switching to another view (which
// unmounts ChatView) or another session does not throw away what the user
// already typed; each session gets its own slot for the app's lifetime. The
// empty-state composer (no session yet) keeps its own slot as well.
const NO_SESSION_DRAFT_KEY = 'no-session'
const composerDrafts = new Map<string, ComposerDraftState>()

function draftKeyOf(sessionId: string | null | undefined): string {
  return sessionId ?? NO_SESSION_DRAFT_KEY
}

export function readComposerDraft(sessionId: string | null | undefined): ComposerDraftState {
  const saved = composerDrafts.get(draftKeyOf(sessionId))
  return saved
    ? { text: saved.text, images: [...saved.images], references: [...saved.references] }
    : { text: '', images: [], references: [] }
}

export function saveComposerDraft(sessionId: string | null, next: ComposerDraftState): void {
  const key = draftKeyOf(sessionId)
  if (!next.text && next.images.length === 0 && next.references.length === 0) {
    composerDrafts.delete(key)
    return
  }
  composerDrafts.set(key, {
    text: next.text,
    images: [...next.images],
    references: [...next.references],
  })
}

export const QUICK_PROMPTS = [
  t("先梳理一下这个项目的结构、技术栈和启动方式"),
  t("运行项目测试，定位并修复所有失败项"),
  t("阅读 README 和核心代码，指出三个最值得改进的地方"),
  t("为这个项目添加一个实用的新功能，先给出计划再实施"),
]

export const APPROVAL_LABELS: Record<string, string> = {
  auto: t("全部自动"),
  manual: t("只读自动"),
  ask: t("逐条审批"),
  acceptEdits: t("全部自动"),
  plan: t("只读自动"),
  dontAsk: t("只读自动"),
}

/**
 * 输入框上方「待办 / 定时任务」两块面板的显隐。
 *
 * 为什么要能关：这两块面板常驻在输入框上方，一直占着两行标题条；只用对话、
 * 不记待办的人每次都在看完它之后才看到自己的输入框。开关放在输入框下方的
 * 两颗圆点上，关掉就整块不渲染（不是 display:none，省掉那次布局）。
 *
 * 为什么默认开启：面板是入口，不是噪声源——第一次打开就藏起来，用户不会知道
 * 待办和定时任务在这儿。只有明确点过关闭才记成 off。
 */
export const COMPOSER_PANELS_KEY = 'pilot.composer-panels.v1'

/** 只依赖 getItem/setItem：测试塞内存实现就能验证落盘与重启回显。 */
export interface ComposerPanelStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface ComposerPanelVisibility {
  todos: boolean
  schedule: boolean
  /** 分批任务面板；没有计划时它自己整块不渲染。 */
  batches: boolean
}

function defaultStorage(): ComposerPanelStorage | null {
  try {
    return (globalThis as { localStorage?: ComposerPanelStorage }).localStorage ?? null
  } catch {
    return null
  }
}

/** 任何一块面板处于「开启」：读不到、存的值坏了、字段缺失都按开处理。 */
export function readComposerPanels(
  storage: ComposerPanelStorage | null = defaultStorage(),
): ComposerPanelVisibility {
  const fallback: ComposerPanelVisibility = { todos: true, schedule: true, batches: true }
  let raw: string | null = null
  try {
    raw = storage?.getItem(COMPOSER_PANELS_KEY) ?? null
  } catch {
    return fallback
  }
  if (!raw) return fallback
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return fallback
    const value = parsed as Record<string, unknown>
    // 只有明确的 false 才关：'false' 字符串、0、旧的布尔格式都当开。
    return {
      todos: value.todos !== false,
      schedule: value.schedule !== false,
      batches: value.batches !== false,
    }
  } catch {
    return fallback
  }
}

export function persistComposerPanels(
  next: ComposerPanelVisibility,
  storage: ComposerPanelStorage | null = defaultStorage(),
): void {
  try {
    storage?.setItem(
      COMPOSER_PANELS_KEY,
      JSON.stringify({ todos: next.todos, schedule: next.schedule, batches: next.batches }),
    )
  } catch {
    // 落盘失败不影响本次会话里的显隐。
  }
}
