// 工具名常量、共享 JSON schema、宿主与请求类型，以及复盘会话的工具白名单。
// 这里不含执行逻辑：域文件从本文件取常量与类型，主 barrel 负责组装。
import type { BatchPlan, BatchPlanInput, PlanItem, ProfileExplanation, ReviewRoot, ScheduledTask, ScheduledTaskInput, ShellInterpreter, ToolResult } from '../../../shared/types'
import type { ProcessManager } from '../processes'
import type { LearningPolicy, LearningSourceRecord, LearningSummary } from '../learning'
import type { UserProfileKind } from '../../../shared/user-profile'
import type { LocalLoad, RemoteHostDescriptor } from '../remote-dispatch'

export const READ_FILE = 'read_file'
export const WRITE_FILE = 'write_file'
export const APPLY_PATCH = 'apply_patch'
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
/** 文档模型工具：看/改 .docx / .pptx / .xlsx 的伴随模型（同名 .cdm.json），不改原文件。 */
export const DOCUMENT_MODEL = 'document_model'
/** `pilot_app` 里唯一强制审批的动作：权限层与审批卡都按它识别。 */
export const PILOT_APP_DELETE_WORKSPACE = 'delete-workspace'
/** 只读 git（action: status | diff | log）。三合一后每步少付两份 schema。 */
export const GIT = 'git'
export const EXPLORE = 'explore'
export const SUBAGENT = 'subagent'
export const USE_SKILL = 'use_skill'
export const CREATE_SKILL = 'create_skill'
export const REMEMBER = 'remember'
export const REMEMBER_PREFERENCE = 'remember_preference'
export const UPDATE_PLAN = 'update_plan'
export const ADD_TODO = 'add_todo'
export const PLAN_BATCHES = 'plan_batches'
/** 解锁一组默认不下发的内置工具（见 `groups.ts`）。 */
export const ENABLE_TOOLS = 'enable_tools'
export const SCHEDULE_TASK = 'schedule_task'
export const REMOTE_PILOT = 'remote_pilot'
/** 远程 SSH：先打隧道，连接层不通自动回落 companion 中继。 */
export const REMOTE_SSH = 'remote_ssh'
export const PROPOSE_SELF_UPDATE = 'propose_self_update'
export const LEARNING_RESEARCH = 'learning_research'
export const LEARNING_LOG = 'learning_log'

export const RUN_SHELL_DESCRIPTION =
  'Run one non-interactive shell line in the workspace: pipes, redirects, chaining, env vars (unlike run_command). An unsandboxed shell reaches outside the workspace, so unsandboxed calls need explicit approval even in auto mode; with the OS sandbox enabled the workspace stays writable and the rest read-only. Prefer run_command for simple runs. A `node --test` directory wants no trailing slash (`test/` fails with Cannot find module on Windows): pass `--test` alone, a bare directory or a file path. Never start long-lived or interactive processes here (servers, watchers, REPLs, browsers), even with a trailing `&`: use start_process. Default timeout 120000 ms (max 600000); network probes need their own deadline, e.g. `curl --max-time 5`.'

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
    expectText: { type: 'string', description: 'Expected text for assert/cli steps.' },
    command: { type: 'string', description: 'cli: program to run.' },
    args: { type: 'array', items: { type: 'string' }, description: 'cli arguments.' },
    expectExit: { type: 'number', description: 'cli expected exit code, default 0.' },
    expectOutput: { type: 'string', description: 'cli output must contain this text.' },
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
  mode: 'explore' | 'general'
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
  /**
   * 工作区管理：新建或登记目录、改显示名、改登记路径、移除登记。
   * 删除动作在权限层被强制要求审批（`permissions.ts` 的 delete-workspace 分支），
   * 工具层与宿主都不复判档位；`deleteFiles` 为真时才会连磁盘目录一起删。
   */
  createWorkspace(
    path: string,
    options?: { name?: string },
  ): Promise<{ path: string; name: string; created: boolean }>
  renameWorkspace(path: string, name: string): Promise<{ path: string; name: string }>
  updateWorkspacePath(
    path: string,
    targetPath: string,
  ): Promise<{ path: string; name: string; previousPath: string }>
  deleteWorkspace(
    path: string,
    options?: { deleteFiles?: boolean },
  ): Promise<{ path: string; name: string; deleteFiles: boolean }>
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
   * 用户已经注册的工作区（路径 + 显示名）。
   *
   * 用来判「跨工作区」：一条会话只在自己的工作区里干活，别的注册工作区要越过，
   * 必须由用户在会话里显式授权，见 `workspace-boundary.ts`。
   */
  workspaces?: () => { path: string; name: string }[]
  /** 用户在会话里当场授权的工作区：说一句就生效，撤销即收回；记账在 workspace-grant.ts，判据在 workspace-boundary.ts。 */
  crossWorkspaceRoots?: () => string[]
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
  /**
   * 解锁一组默认不下发的内置工具（见 `groups.ts`）。存在即表示本次 run 支持按需
   * 下放；缺席时 enable_tools 会如实回答「本会话没有延迟工具」。
   */
  enableToolGroup?: (
    groupId: string,
  ) => { ok: true; tools: string[] } | { ok: false; error: string }
  /** False when the user disabled Shell mode; run_e2e then refuses script runners. */
  shellEnabled?: boolean
  /** Per-run manager for long-lived processes; absent in review sessions. */
  processes?: ProcessManager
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
  /**
   * 另一台已被这台电脑控制的 Pilot（远程主机）。
   *
   * 缺失表示当前宿主没有远程连接服务（网页版、服务器模式都没有），
   * `remote_pilot` 会明确报不可用而不是静默失败。
   */
  remotePilots?: RemotePilotHost
}

/**
 * 远程 Pilot 的工具面：能看哪些主机、怎么往里发一句话。
 *
 * `load` 只给「本地忙不忙」用；拿不到时按不忙算，不假装忙碌把活推走。
 */
export interface RemotePilotHost {
  hosts(): RemoteHostDescriptor[]
  /** 转发一次远程通道请求（`sessions.list` / `sessions.create` / `chat.send` …）。 */
  request(
    hostId: string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown>
  load?: () => LocalLoad
  /**
   * 记一条远端派单台账（store.recordRemoteDispatch）：控制端重启后仍能看到
   * 上次派给哪台主机的哪条会话。缺失时只发不记。
   */
  recordDispatch?: (input: import('../../store-schema').RemoteDispatchInput) => Promise<unknown>
  /**
   * 查最近一次派单（指定主机；给了 workspacePath 则限定工作区，否则按主机取最近一条）。
   * 命中就复用那条会话继续派活，不再让对方新建一条。
   */
  recentDispatch?: (
    hostId: string,
    workspacePath?: string,
  ) => import('../../store-schema').PersistedRemoteDispatch | null
  /** 在远程主机上执行一条命令：隧道优先，隧道不通回落中继。 */
  ssh?: (
    hostId: string,
    options: { command: string; cwd?: string; timeoutMs?: number },
  ) => Promise<import('../../remote/remote-ssh').SshRunOutcome>
}

export const REVIEW_READ_TOOLS = new Set([
  PROJECT_MAP,
  READ_FILE,
  GET_FILE_INFO,
  SEARCH_FILES,
  CODE_INTEL,
  GIT,
])

/** Tools a review session may execute; everything else is denied twice. */
export const REVIEW_TOOL_ALLOWLIST = new Set([...REVIEW_READ_TOOLS, UPDATE_PLAN])
