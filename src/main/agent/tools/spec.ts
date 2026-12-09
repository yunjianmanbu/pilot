// 工具名常量、共享 JSON schema、宿主与请求类型，以及复盘会话的工具白名单。
// 这里不含执行逻辑：域文件从本文件取常量与类型，主 barrel 负责组装。
import type { BatchPlan, BatchPlanInput, DynamicToolInfo, PlanItem, ProfileExplanation, ReviewRoot, ScheduledTask, ScheduledTaskInput, ShellInterpreter, ToolResult } from '../../../shared/types'
import type { RegisterToolResult } from '../toolsmith'
import type { ProcessManager } from '../processes'
import type { LearningPolicy, LearningSourceRecord, LearningSummary } from '../learning'
import type { UserProfileKind } from '../../../shared/user-profile'

export const READ_FILE = 'read_file'
export const WRITE_FILE = 'write_file'
export const APPLY_PATCH = 'apply_patch'
export const LIST_DIRECTORY = 'list_directory'
export const PROJECT_MAP = 'project_map'
export const SEARCH_FILES = 'search_files'
export const CODE_INTEL = 'code_intel'
export const GET_FILE_INFO = 'get_file_info'
export const RUN_COMMAND = 'run_command'
export const RUN_SHELL = 'run_shell'
export const START_PROCESS = 'start_process'
export const READ_PROCESS_OUTPUT = 'read_process_output'
export const STOP_PROCESS = 'stop_process'
export const LIST_PROCESSES = 'list_processes'
export const SCREENSHOT = 'screenshot'
export const LIST_WINDOWS = 'list_windows'
export const APP_TARGETS = 'app_targets'
export const APP_CONTROL = 'app_control'
export const DRIVE_PROBE = 'drive_probe'
export const DRIVE_RECIPES = 'drive_recipes'
export const DRIVE_RUN = 'drive_run'
export const RUN_E2E = 'run_e2e'
export const BROWSER_ACCOUNT = 'browser_account'
export const PILOT_APP = 'pilot_app'
export const LIST_TOOLS = 'list_tools'
export const REGISTER_TOOL = 'register_tool'
export const RUN_TOOL = 'run_tool'
export const ROLLBACK_TOOL = 'rollback_tool'
export const PROMOTE_TOOL = 'promote_tool'
export const GIT_STATUS = 'git_status'
export const GIT_DIFF = 'git_diff'
export const GIT_LOG = 'git_log'
export const EXPLORE = 'explore'
export const SUBAGENT = 'subagent'
export const USE_SKILL = 'use_skill'
export const CREATE_SKILL = 'create_skill'
export const CREATE_MCP_SERVER = 'create_mcp_server'
export const REMEMBER = 'remember'
export const REMEMBER_PREFERENCE = 'remember_preference'
export const UPDATE_PLAN = 'update_plan'
export const ADD_TODO = 'add_todo'
export const PLAN_BATCHES = 'plan_batches'
export const SCHEDULE_TASK = 'schedule_task'
export const PROPOSE_SELF_UPDATE = 'propose_self_update'
export const LEARNING_RESEARCH = 'learning_research'
export const LEARNING_LOG = 'learning_log'

export const RUN_SHELL_DESCRIPTION =
  'Run one non-interactive shell command line, starting in the workspace. Supports pipes, redirects, chaining and environment variables, unlike run_command. Because an unsandboxed shell can reach outside the workspace, every unsandboxed call requires explicit approval even in auto mode. When the user has enabled the OS sandbox and it is available, the command runs with the workspace writable, the rest of the filesystem read-only, and network controlled by settings. Prefer run_command for simple program invocations. Never start long-lived or interactive processes (servers, REPLs, watch modes, headless browsers, app previews) here, with or without a trailing `&`: a background child can hold the output pipe open and stall the run until the timeout. Use start_process for those. Every call has a 120000 ms default timeout (max 600000 ms); give network probes their own deadline, such as `curl --max-time 5`.'

export const DRIVE_STEP_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    do: {
      type: 'string',
      enum: [
        'evaluate',
        'click',
        'type',
        'press',
        'wait',
        'screenshot',
        'console',
        'assertText',
        'assertValue',
        'http',
        'cli',
        'uia',
        'adb',
        'tool',
      ],
    },
    description: { type: 'string', description: 'What this step checks or does; shown in the report.' },
    selector: { type: 'string', description: 'CSS selector (cdp) or element selector.' },
    nth: { type: 'number', description: 'Zero-based selector match index.' },
    text: { type: 'string', description: 'Text to type, or text to assert.' },
    clear: { type: 'boolean', description: 'cdp type: replace the current value.' },
    humanize: {
      type: 'boolean',
      description:
        'cdp click/type/press: look human — curved mouse path, click offset inside the element, a real press-and-hold, one keystroke at a time. Default: on for real external http(s) sites, off for localhost/file:// and app verification.',
    },
    detectRisk: {
      type: 'boolean',
      description:
        'cdp: after the action, inspect the page for captcha / slider / ban text. A strong signal stops the run with signature risk-blocked and puts that window into a 30-minute backoff during which clicks and typing are refused (read-only steps still work). Default: on for real external http(s) sites. Pass false only when you knowingly continue past a challenge.',
    },
    key: { type: 'string', description: 'cdp press: Enter, Tab, Escape, Arrow*, etc.' },
    expression: { type: 'string', description: 'cdp evaluate expression, or a wait condition.' },
    timeoutMs: { type: 'number', description: 'Per-step timeout in milliseconds.' },
    durationMs: { type: 'number', description: 'cdp console listen duration.' },
    label: { type: 'string', description: 'screenshot label used in the file name.' },
    method: { type: 'string', description: 'http method, default GET.' },
    url: { type: 'string', description: 'http url; defaults to the url hint.' },
    headers: { type: 'object', additionalProperties: { type: 'string' } },
    body: { type: 'string', description: 'http request body.' },
    expectStatus: { type: 'number', description: 'http expected status code.' },
    expectBody: { type: 'string', description: 'http body must contain this text.' },
    expectText: { type: 'string', description: 'Expected text for assert/tool/cli steps.' },
    command: { type: 'string', description: 'cli: program to run.' },
    args: { type: 'array', items: { type: 'string' }, description: 'cli arguments.' },
    expectExit: { type: 'number', description: 'cli expected exit code, default 0.' },
    expectOutput: { type: 'string', description: 'cli output must contain this text.' },
    tool: { type: 'string', description: 'tool: registered dynamic tool name.' },
    toolArgs: { type: 'object', description: 'tool: arguments object.' },
    uiaAction: {
      type: 'string',
      enum: ['read', 'invoke', 'setText', 'focus', 'click', 'keys', 'paste', 'sequence'],
      description:
        'uia: read (dump controls), invoke (press by name), setText (by name), focus (bring the window to the foreground with an AttachThreadInput fallback), click (click at x/y or xPercent/yPercent), keys (send a key combination such as ["ctrl","v"]), paste (replace the focused field with text through the clipboard), sequence (run several of these actions in ONE PowerShell process — this is how you avoid the console window stealing focus between steps).',
    },
    name: { type: 'string', description: 'uia: exact accessibility name (invoke/setText/read target).' },
    automationId: {
      type: 'string',
      description: 'uia: target by AutomationId (from the read output) when a control has no accessible name.',
    },
    value: { type: 'string', description: 'uia setText value, or assertValue expected value.' },
    windowTitle: { type: 'string', description: 'uia/screenshot target window title.' },
    keys: {
      type: 'array',
      items: { type: 'string' },
      description: 'uia keys: a combination such as ["ctrl","v"] or ["enter"]; the last entry is the key that gets pressed.',
    },
    relativeTo: {
      type: 'string',
      enum: ['window', 'screen'],
      description:
        'uia click: coordinate space of x/y. window (default) = pixels inside the window rect that list_windows/screenshot report; screen = absolute screen pixels.',
    },
    xPercent: { type: 'number', description: 'uia click: horizontal position as a 0-100 percentage of the window width.' },
    yPercent: { type: 'number', description: 'uia click: vertical position as a 0-100 percentage of the window height.' },
    waitMs: { type: 'number', description: 'uia: how long to wait before the action (and between actions in a sequence).' },
    actions: {
      type: 'array',
      description: 'uia sequence: actions executed in one PowerShell process, in order.',
      items: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['focus', 'click', 'keys', 'paste', 'invoke', 'setText'],
          },
          name: { type: 'string' },
          automationId: { type: 'string' },
          value: { type: 'string' },
          text: { type: 'string' },
          keys: { type: 'array', items: { type: 'string' } },
          x: { type: 'number' },
          y: { type: 'number' },
          xPercent: { type: 'number' },
          yPercent: { type: 'number' },
          relativeTo: { type: 'string', enum: ['window', 'screen'] },
          waitMs: { type: 'number' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    adbAction: { type: 'string', enum: ['dump', 'tap', 'text', 'shell'] },
    x: {
      type: 'number',
      description: 'adb tap: absolute x. uia click: x inside the window (or screen when relativeTo=screen).',
    },
    y: {
      type: 'number',
      description: 'adb tap: absolute y. uia click: y inside the window (or screen when relativeTo=screen).',
    },
    serial: { type: 'string', description: 'adb device serial.' },
    shell: { type: 'string', description: 'adb shell command.' },
  },
  required: ['do'],
  additionalProperties: false,
}

export interface PlanUpdate {
  goal: string
  items: PlanItem[]
}

export interface ExploreRequest {
  task: string
  path?: string
  maxSteps?: number
}

export interface SubagentRequest extends ExploreRequest {
  mode: 'explore' | 'general' | 'toolsmith'
}

export interface CreateSkillRequest {
  name: string
  description: string
  whenToUse?: string
  body: string
  overwrite?: boolean
}

export interface CreatedSkill {
  name: string
  path: string
  overwritten: boolean
}

export interface CreateMcpServerRequest {
  name: string
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  timeoutMs?: number
  overwrite?: boolean
  enable?: boolean
}

export interface CreatedMcpServer {
  name: string
  path: string
  servers: string[]
  overwritten: boolean
  enabled: boolean
  /** Tool names exposed by the server, empty when it exposes none or failed. */
  tools: string[]
  error?: string
}

/**
 * 对话里管理定时任务的请求。动作与渲染进程的定时面板走同一份 store 校验，
 * 所以最小间隔、"HH:mm" 规范化等规则两边完全一致。
 */
export type ScheduleTaskRequest =
  | { action: 'list' }
  | { action: 'add'; input: ScheduledTaskInput }
  | {
      action: 'update'
      taskId: string
      input: Partial<ScheduledTaskInput> & { enabled?: boolean }
    }
  | { action: 'remove'; taskId: string }

export interface ScheduleTaskResult {
  /** The task that was created or updated. */
  task?: ScheduledTask
  /** The id that was deleted, when action=remove. */
  removed?: string
  /** The session's schedule after the change, so the answer can quote it. */
  tasks: ScheduledTask[]
}

/**
 * 主进程侧的「Pilot 应用操作」接口。
 *
 * 会话里让 agent 改名、切会话、搜索、换主题、读通知，都要落到应用自己的
 * store / 广播上，但工具层不该直接 import `appState`：那会让工具无法在测试里
 * 单独跑，也会把「界面怎么刷新」的判断漏进工具。这里只声明能力，实现在
 * `agent/app-bridge.ts` 里拼装。
 */
export interface PilotAppHost {
  /** 当前会话所在工作区、主题、会话数与未读通知数。 */
  overview(): {
    workspacePath: string
    workspaceName: string
    theme: 'dark' | 'light'
    approvalMode: string
    sessionId: string | null
    sessions: number
    notices: number
  }
  listSessions(workspacePath?: string): Array<{
    id: string
    title: string
    workspacePath: string
    updatedAt: string
    messageCount: number
    running: boolean
  }>
  searchSessions(
    query: string,
    limit?: number,
  ): Array<{ sessionId: string; title: string; role: string; snippet: string }>
  /** 改名同时刷新界面列表：广播一次 `session.changed`。 */
  renameSession(sessionId: string, title: string): Promise<{ id: string; title: string }>
  /** 让界面切到这个会话（手机端/网页端同样生效，走 run 事件）。 */
  openSession(sessionId: string): Promise<{ id: string; title: string; workspacePath: string }>
  createSession(workspacePath?: string, title?: string): Promise<{ id: string; title: string; workspacePath: string }>
  listWorkspaces(): Array<{ path: string; name: string; sessionCount: number }>
  openWorkspace(path: string): Promise<{ path: string; name: string; sessions: number }>
  setTheme(theme: 'dark' | 'light'): Promise<'dark' | 'light'>
  /** 主进程侧留存的通知（铃铛里那些）最近若干条，新的在前。 */
  notices(limit?: number): Array<{ at: number; level: string; message: string; topic?: string }>
  /** 导入一个 `.pilotpack.zip`；targetPath 省略时落回当前工作区。 */
  importPack(
    filePath: string,
    targetPath?: string,
  ): Promise<{
    ok: boolean
    workspacePath: string | null
    workspaceName: string | null
    sessions: number
    messages: number
    todos: number
    scheduled: number
    files: number
    checkpoints: number
    warnings: string[]
    error?: string
  }>
}

export interface ToolHost {
  root: string
  /**
   * Extra read-only roots available to a review session. Read and git tools
   * accept a `root` alias; write and exec tools are refused when this is set.
   */
  roots?: ReviewRoot[]
  /**
   * Other project workspaces the user referenced in this session. Unlike
   * `roots`, these do not restrict the tool set: the primary workspace keeps
   * every tool, and read tools merely gain aliases for the references.
   */
  referenceRoots?: ReviewRoot[]
  /** Present when run_shell must execute inside the OS sandbox. */
  sandbox?: { network: boolean; writableRoots?: string[] } | null
  /**
   * 完全自主档生效时存在。读类工具因此接受工作区外的绝对路径
   * （隐私路径仍在权限层被拒）；写入仍限于本工作区。
   */
  fullAutonomy?: boolean
  /**
   * Pilot 自身源码根（开发时是客户端目录，安装后是 userData/self-src）。
   * 完全自主档下它是除工作区之外唯一允许写入的根，其他绝对路径一律拒绝。
   */
  selfSourceRoot?: string
  /** Windows interpreter for run_shell; `auto` detects Git Bash / WSL / cmd. */
  shellInterpreter?: ShellInterpreter
  /**
   * 自主探索学习的运行时上下文。只有用户在设置里打开学习探索时才存在；
   * 缺失表示该功能关闭，学习类工具也不会出现在工具列表里。
   */
  learning?: {
    policy: LearningPolicy
    research: (url: string) => Promise<LearningSourceRecord>
    log: (entry: {
      kind: 'task' | 'outcome'
      title?: string
      goal?: string
      sourceId?: string
      taskId?: string
      verdict?: 'approved' | 'rejected' | 'pending'
      quality?: number
      note?: string
    }) => Promise<LearningSummary>
  }
  /** False when the user disabled Shell mode; run_e2e then refuses script runners. */
  shellEnabled?: boolean
  /** Per-run manager for long-lived processes; absent in review sessions. */
  processes?: ProcessManager
  /** Registry of agent-written tools; absent in review and nested subagents. */
  toolRegistry?: {
    list(): Promise<DynamicToolInfo[]>
    register(name: string): Promise<RegisterToolResult>
    rollback(name: string, version?: unknown, scope?: unknown): Promise<RegisterToolResult>
    promote(name: string, options?: { force?: boolean }): Promise<DynamicToolInfo[]>
    run(name: string, args: Record<string, unknown>): Promise<ToolResult>
  }
  /** Capture a screenshot and return it as a ToolResult with image metadata. */
  screenshot?(request: {
    target?: 'window' | 'screen'
    windowTitle?: string
    windowId?: string
    label?: string
    maxWidth?: number
  }): Promise<ToolResult>
  /** List capturable windows with stable desktopCapturer ids (and bounds on Windows). */
  listWindows?(): Promise<
    Array<{
      id: string
      title: string
      bounds?: { left: number; top: number; width: number; height: number; visible: boolean; minimized: boolean }
    }>
  >
  /** Directory for screenshots taken through app_control. */
  screenshotDir?: string
  remember(
    content: string,
    reason?: string,
    scope?: 'global' | 'project',
  ): Promise<{ id: string }>
  /**
   * 记一条跟随「人」而不是跟随工作区的长期偏好（用户画像）。与 remember 分开：
   * 后者写的是项目事实，这个写的是「这个人习惯怎么被回应」，换仓库也成立。
   */
  rememberPreference?(input: {
    kind: UserProfileKind
    content: string
    evidence?: string
  }): Promise<{ id: string; existing: boolean }>
  updatePlan(update: PlanUpdate): void
  /** Append texts to this session's todo list; returns the items actually added. */
  addTodos?(items: string[]): Promise<Array<{ id: string; text: string }>>
  /**
   * 建一份分批计划。跑第一批的时机由宿主决定：会话正忙时先记下「本轮结束就起飞」，
   * 否则直接发起。
   */
  planBatches?(input: BatchPlanInput): Promise<{ plan: BatchPlan | null; started: boolean }>
  /** Manage this session's scheduled tasks; absent outside a normal session run. */
  scheduleTasks?(request: ScheduleTaskRequest): Promise<ScheduleTaskResult>
  proposeSelfUpdate(input: {
    promptAddendum: string
    rationale: string
    scope?: 'workspace' | 'global'
    maxSteps?: number
    temperature?: number
  }): Promise<{
    version: number
    /**
     * Plain-language summary of the draft, when one could be produced. It is
     * what the user should be told; the rule text is not.
     */
    explanation?: ProfileExplanation
  }>
  explore?(request: ExploreRequest, signal: AbortSignal): Promise<string>
  subagent?(request: SubagentRequest, signal: AbortSignal): Promise<string>
  useSkill?(name: string): Promise<string | null>
  /** Create a workspace skill; the runner reloads the list so use_skill finds it. */
  createSkill?(input: CreateSkillRequest): Promise<CreatedSkill>
  /** Add a stdio MCP server config and connect it for this session. */
  createMcpServer?(input: CreateMcpServerRequest): Promise<CreatedMcpServer>

  /**
   * 当前这一轮会话的 id。浏览器账号工具靠它判断「本会话绑定了哪些账号」——
   * 同平台绑了多个时必须让用户选，不能替用户猜；长驻进程工具也靠它只读/关
   * 本会话启动的进程。
   */
  sessionId?: string
  /**
   * 多账号浏览器：账号库与启动器。缺失表示该功能未接入本宿主
   * （例如只读评审会话），`browser_account` 工具会明确报不可用。
   *
   * 为什么连账号的增删改也放在这里：营销场景里「再加一个小红书号」是高频操作，
   * 如果只能去账号页点按钮，用户就还得离开对话，那个「一次登录之后全靠对话」
   * 的前提就不成立了。
   */
  browserAccounts?: {
    snapshot: () => Promise<import('../../../shared/browser-accounts').BrowserAccountsSnapshot>
    resolve: (request: {
      platform?: unknown
      accountId?: unknown
      sessionId?: string
      requireExplicitBind?: boolean
    }) => Promise<import('../../../shared/browser-accounts').AccountChoice>
    open: (
      accountId: string,
      options?: { url?: string; bindSessionId?: string },
    ) => Promise<import('../../../shared/browser-accounts').BrowserOpenResult>
    close: (accountId: string) => Promise<boolean>
    /**
     * 对话里新建或修改一条账号记录。建号不需要登录：第一次 open 时用户才扫码，
     * 这正是「整个流程只登录一次」的入口，所以它必须能从对话里做到。
     */
    save: (
      input: import('../../../shared/browser-accounts').BrowserAccountInput,
    ) => Promise<import('../../../shared/browser-accounts').BrowserAccount>
    /** 删账号；deleteProfile 为 false 时保留已登录的 profile 目录。 */
    remove: (id: string, options?: { deleteProfile?: boolean }) => Promise<void>
    /** 把账号绑到本会话（替换同平台的旧号），返回被换掉的那些账号。 */
    bind: (
      sessionId: string,
      accountId: string,
    ) => Promise<import('../../../shared/browser-accounts').BrowserBindResult | null>
    /**
     * 探测一个账号现在是否还是登录状态，并把结论记回账号库。
     *
     * 发布前必须先看这一条：profile 目录在只说明打开过，不代表 cookie 还活着。
     * 掉登录时不探测就会一路点到平台弹出的登录框，等一个人来扫码。
     */
    check: (
      accountId: string,
    ) => Promise<{
      account: import('../../../shared/browser-accounts').BrowserAccount
      probe: import('../../../shared/browser-accounts').BrowserAuthProbe
    }>
    /**
     * 抢「本会话来操作这个账号窗口」的租约。
     *
     * 同一账号只能有一个浏览器进程，所以两个会话复用同一个号时拿到的是同一个
     * 窗口。别人正占着时默认不抢：抢过去等于把对方正在填的表单截断。
     */
    acquireLease: (
      accountId: string,
      sessionId: string,
      options?: { takeOver?: boolean },
    ) => Promise<import('../../../shared/browser-accounts').BrowserLeaseResult>
    /** 本会话说「用完了」，把窗口让出去（绑定关系不动）。 */
    releaseLease: (accountId: string, sessionId?: string) => Promise<boolean>
  }
  /**
   * 应用层的读写入口（会话改名/切换、搜索、主题、通知、工作区包导入）。
   * 缺失表示这个宿主不接界面（例如只读评审会话），`pilot_app` 会明确报不可用。
   */
  pilotApp?: PilotAppHost
}

export const REVIEW_READ_TOOLS = new Set([
  LIST_DIRECTORY,
  PROJECT_MAP,
  READ_FILE,
  GET_FILE_INFO,
  SEARCH_FILES,
  CODE_INTEL,
  GIT_STATUS,
  GIT_DIFF,
  GIT_LOG,
])

/** Tools a review session may execute; everything else is denied twice. */
export const REVIEW_TOOL_ALLOWLIST = new Set([...REVIEW_READ_TOOLS, UPDATE_PLAN])
