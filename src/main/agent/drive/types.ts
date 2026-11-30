/**
 * Generic driving layer. A "surface" is an observable/actionable interface an
 * app exposes (DevTools, HTTP, a CLI, Windows UI Automation, adb, or a dynamic
 * tool). A "recipe" is a verified sequence of steps plus the surface order
 * that worked, keyed by an app fingerprint. The router tries the recommended
 * surface first and falls back on specific failure signatures, so a variant
 * does not need a new built-in tool.
 */
export type DriveSurface =
  | 'cdp'
  | 'http'
  | 'cli'
  | 'playwright'
  | 'uia'
  | 'adb'
  | 'screenshot'
  | 'custom'

export type DriveKind = 'electron' | 'tauri' | 'web' | 'native' | 'android' | 'http' | 'unknown'

export interface DriveFingerprint {
  kind: DriveKind
  markers: string[]
  key: string
}

export interface DriveSurfaceReport {
  surface: DriveSurface
  available: boolean
  evidence: string
  how: string
  enableHint?: string
  limitations?: string
}

export interface DriveRecipeSummary {
  name: string
  note?: string
  fingerprintKey: string
  kind: DriveKind
  updatedAt: string
  successCount: number
  failureCount: number
  match: 'exact' | 'kind'
  stepCount: number
}

export interface DriveProbeResult {
  fingerprint: DriveFingerprint
  surfaces: DriveSurfaceReport[]
  recommendation: {
    primary: DriveSurface
    fallbackOrder: DriveSurface[]
    reason: string
    selfExtend: string | null
  }
  recipes: DriveRecipeSummary[]
  discoveredPort?: number
}

export type DriveStepDo =
  | 'evaluate'
  | 'click'
  | 'type'
  | 'press'
  | 'wait'
  | 'screenshot'
  | 'console'
  | 'assertText'
  | 'assertValue'
  | 'http'
  | 'cli'
  | 'uia'
  | 'adb'
  | 'tool'

export type UiaActionName =
  | 'read'
  | 'invoke'
  | 'setText'
  | 'focus'
  | 'click'
  | 'keys'
  | 'paste'
  | 'sequence'

export type UiaAction = UiaActionName

/** sequence 里的一个动作；字段与 DriveStep 同名，省得再想第二套命名。 */
export interface UiaActionSpec {
  action: Exclude<UiaActionName, 'read' | 'sequence'>
  name?: string
  automationId?: string
  value?: string
  text?: string
  keys?: string[]
  x?: number
  y?: number
  xPercent?: number
  yPercent?: number
  relativeTo?: 'window' | 'screen'
  waitMs?: number
}

export interface DriveStep {
  do: DriveStepDo
  description?: string
  selector?: string
  nth?: number
  text?: string
  clear?: boolean
  /** click/type/press: 是否像人手一样操作（默认按目标 URL 自动判定）。 */
  humanize?: boolean
  /** click/type/press: 动作后是否巡检风控信号（默认同样按目标 URL 自动判定）。 */
  detectRisk?: boolean
  key?: string
  expression?: string
  timeoutMs?: number
  durationMs?: number
  label?: string
  method?: string
  url?: string
  headers?: Record<string, string>
  body?: string
  expectStatus?: number
  expectBody?: string
  expectText?: string
  command?: string
  args?: string[]
  expectExit?: number
  expectOutput?: string
  tool?: string
  toolArgs?: Record<string, unknown>
  /**
   * uia 动作。read/invoke/setText 是 UIA 原生访问；focus/click/keys/paste 走
   * Win32 输入层（窗口焦点被抢时靠 AttachThreadInput 兑底）；sequence 把多个
   * 动作放进同一个 PowerShell 进程，避免每次新起控制台又把焦点抢走。
   */
  uiaAction?: UiaAction
  name?: string
  /** Target a control by UIA AutomationId when it has no accessible name. */
  automationId?: string
  value?: string
  windowTitle?: string
  /** uia keys：如 ["ctrl","v"]，末项为主键。 */
  keys?: string[]
  /** uia click 坐标空间：window（默认，相对窗口左上）或 screen（屏幕绝对坐标）。 */
  relativeTo?: 'window' | 'screen'
  xPercent?: number
  yPercent?: number
  /** uia：动作前等待（sequence 里每个动作之间也用这个值）。 */
  waitMs?: number
  /** uia sequence：在同一进程里顺序执行的多个动作。 */
  actions?: UiaActionSpec[]
  adbAction?: 'dump' | 'tap' | 'text' | 'shell'
  x?: number
  y?: number
  serial?: string
  shell?: string
}

export interface DriveRecipe {
  version: 1
  name: string
  note?: string
  fingerprint: DriveFingerprint
  surfaceOrder: DriveSurface[]
  steps: DriveStep[]
  createdAt: string
  updatedAt: string
  successCount: number
  failureCount: number
}

export interface DriveHints {
  root: string
  url?: string
  port?: number
  processName?: string
  windowTitle?: string
  command?: string
  /** Pin the DevTools target when several Chromium apps expose ports. */
  targetId?: string
  targetTitle?: string
  targetUrl?: string
  /** Explicit target kind when the app is external to the workspace. */
  kind?: DriveKind
}

export interface DriveProbeContext {
  canScreenshot: boolean
  canCustom: boolean
  canTool: boolean
  /** Run every platform check even when the fingerprint makes it unlikely. */
  deep?: boolean
}

export interface DriveStepResult {
  index: number
  do: DriveStepDo
  description?: string
  surface: DriveSurface
  ok: boolean
  output: string
  error?: string
  signature?: string
  durationMs: number
}

export interface DriveFallback {
  stepIndex: number
  from: DriveSurface
  to: DriveSurface
  signature: string
  reason: string
}

export interface DriveRunResult {
  ok: boolean
  fingerprint: DriveFingerprint
  surfaceOrder: DriveSurface[]
  usedSurfaces: DriveSurface[]
  fallbacks: DriveFallback[]
  steps: DriveStepResult[]
  output: string
  error?: string
  images: string[]
  recipe?: string
}

export interface DriveRunOptions {
  root: string
  steps?: DriveStep[]
  surfaceOrder?: DriveSurface[]
  recipe?: string
  hints: Omit<DriveHints, 'root'>
  allowFallback: boolean
  signal: AbortSignal
  saveAs?: string
  note?: string
  screenshotDir?: string
  captureScreenshot?: (request: {
    target?: 'window' | 'screen'
    windowTitle?: string
    windowId?: string
    label?: string
    maxWidth?: number
  }) => Promise<{ ok: boolean; output: string; metadata?: Record<string, unknown> }>
  runDynamicTool?: (name: string, args: Record<string, unknown>) => Promise<{
    ok: boolean
    output: string
    error?: string
  }>
}
