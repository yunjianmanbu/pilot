import { t } from '../../i18n'

const INPUT_HISTORY_KEY = 'pilot.input-history.v1'
const INPUT_HISTORY_LIMIT = 40

export function readInputHistory(): string[] {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(INPUT_HISTORY_KEY) ?? '[]')
    if (!Array.isArray(raw)) return []
    return raw
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .slice(0, INPUT_HISTORY_LIMIT)
  } catch {
    return []
  }
}

export function rememberInput(text: string): void {
  try {
    const previous = readInputHistory().filter((entry) => entry !== text)
    window.localStorage.setItem(
      INPUT_HISTORY_KEY,
      JSON.stringify([text, ...previous].slice(0, INPUT_HISTORY_LIMIT)),
    )
  } catch {
    // History is a convenience; sending must still work without storage.
  }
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
  const fallback: ComposerPanelVisibility = { todos: true, schedule: true }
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
    return { todos: value.todos !== false, schedule: value.schedule !== false }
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
      JSON.stringify({ todos: next.todos, schedule: next.schedule }),
    )
  } catch {
    // 落盘失败不影响本次会话里的显隐。
  }
}
