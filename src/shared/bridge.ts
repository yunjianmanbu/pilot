/**
 * Pilot 渲染进程桥的定义。
 *
 * 桌面端由 preload 用 Electron 的 ipcRenderer 实现，服务器模式由浏览器端用
 * WebSocket 实现，两边共用这一份通道名与参数顺序，因此「网页版和客户端功能
 * 一致」不是靠两套代码对齐，而是同一个对象。
 *
 * 这里只能出现纯 JS：不 import electron，也不碰 node 内置模块。
 */
import type {
  ApprovalMode,
  BatchPlanInput,
  CheckpointRestoreMode,
  CheckpointScope,
  ContributionEvidence,
  DocExportRequest,
  DocumentTabsView,
  MessageDelivery,
  MessageOptions,
  MessageSearchFilter,
  ModuleCheckSettings,
  PilotBridge,
  PluginCreateInput,
  PluginInstallInput,
  PluginSignaturePolicy,
  ReviewSessionInput,
  ResourceRef,
  RunEvent,
  SettingsUpdate,
  SelfSourceSettings,
  SkillSaveInput,
  ThemeMode,
  TodoPriority,
  UpdateAttention,
  UpdateState,
} from '../shared/types'
import type { WorkspacePackScope } from './workspace-pack'
import type { UserProfile, UserProfileKind } from './user-profile'

/**
 * `undefined` 在 JSON 里会变成 `null`，而 IPC 里两者并不等价：`options` 位置传
 * `null` 时 handler 里的 `options.images` 会直接抛 TypeError，桌面端同样的调用却
 * 因为 `undefined` 走默认值而正常。所以 `undefined` 用哨兵键原样带上，服务端还原。
 */
export const BRIDGE_UNDEFINED_MARK = '__pilot_undefined__'

/**
 * `ArrayBuffer` 在 JSON 里会变成 `{}`：浏览器里「上传文件」「粘贴图片」这些
 * 带字节的调用会静默丢掉内容（主进程读到空数据才报「没有要上传的文件」）。
 * 用 base64 哨兵把字节原样带过去。
 */
export const BRIDGE_BYTES_MARK = '__pilot_bytes__'

/**
 * 浏览器到服务器的单帧上限，也是服务器 `WebSocketServer.maxPayload` 的取值。
 * 一帧装不下时 ws 会直接关连接，所以双方得用同一个数做预检。
 */
export const BRIDGE_MAX_FRAME_BYTES = 1024 * 1024

/** 参数里允许走的嵌套层数；再深就原样交给 JSON，不让编码器自己爆栈。 */
const MAX_VALUE_DEPTH = 6

function bytesFrame(bytes: Uint8Array): Record<string, unknown> {
  let binary = ''
  // 一次 8 KB：`String.fromCharCode(...)` 的参数太多会撑爆调用栈。
  const chunk = 0x2000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return { [BRIDGE_BYTES_MARK]: btoa(binary) }
}

function bytesText(value: object): string | null {
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== 1 || keys[0] !== BRIDGE_BYTES_MARK) return null
  const text = record[BRIDGE_BYTES_MARK]
  return typeof text === 'string' ? text : null
}

function encodeValue(value: unknown, depth: number): unknown {
  if (value instanceof ArrayBuffer) return bytesFrame(new Uint8Array(value))
  if (ArrayBuffer.isView(value)) {
    return bytesFrame(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
  }
  if (!value || typeof value !== 'object' || depth >= MAX_VALUE_DEPTH) return value
  if (Array.isArray(value)) return value.map((item) => encodeValue(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = encodeValue(item, depth + 1)
  }
  return out
}

function decodeValue(value: unknown, depth: number): unknown {
  if (!value || typeof value !== 'object') return value
  const encoded = bytesText(value)
  if (encoded !== null) {
    try {
      const binary = atob(encoded)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
      return bytes.buffer
    } catch {
      return value
    }
  }
  if (depth >= MAX_VALUE_DEPTH) return value
  if (Array.isArray(value)) return value.map((item) => decodeValue(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = decodeValue(item, depth + 1)
  }
  return out
}

/** 浏览器侧发帧前调用：裁掉尾部的 `undefined`，其余位置打成哨兵对象。 */
export function encodeBridgeArgs(args: unknown[]): unknown[] {
  let end = args.length
  while (end > 0 && args[end - 1] === undefined) end -= 1
  return args
    .slice(0, end)
    .map((value) => (value === undefined ? { [BRIDGE_UNDEFINED_MARK]: true } : encodeValue(value, 0)))
}

/** 服务端收帧后调用：把哨兵对象还原成真正的 `undefined` 与 `ArrayBuffer`。 */
export function decodeBridgeArgs(args: unknown[]): unknown[] {
  return args.map((value) => {
    if (value && typeof value === 'object' && (value as Record<string, unknown>)[BRIDGE_UNDEFINED_MARK] === true) {
      return undefined
    }
    return decodeValue(value, 0)
  })
}

/** 一次 RPC 调用的最小能力面；桌面端是 ipcRenderer，网页版是 /bridge WebSocket。 */
export interface BridgeRpc {
  invoke(channel: string, ...args: unknown[]): Promise<any>
  on(channel: string, listener: (payload: unknown) => void): () => void
  /** 桌面端由 webUtils 提供；浏览器拿不到磁盘路径，返回空串。 */
  pathForFile?(file: unknown): string
}

export function createBridge(rpc: BridgeRpc): PilotBridge {
  const invoke = rpc.invoke.bind(rpc)
  return {
    bootstrap: () => invoke('pilot:bootstrap'),
    updateSettings: (input: SettingsUpdate) => invoke('pilot:settings-update', input),
    reflectNow: () => invoke('pilot:reflect-now'),
    selfHealRecords: () => invoke('pilot:self-heal-records'),
    confirmSelfHeal: (id: string) => invoke('pilot:self-heal-confirm', id),
    declineSelfHeal: (id: string) => invoke('pilot:self-heal-decline', id),
    clearSelfHealRecords: () => invoke('pilot:self-heal-clear'),
    reflectionReports: () => invoke('pilot:reflection-reports'),
    clearReflectionReports: () => invoke('pilot:reflection-reports-clear'),
    setReflectionFindingStatus: (reportId: string, findingId: string, status: string) =>
      invoke('pilot:reflection-finding-status', reportId, findingId, status),
    testReflectionMail: (to: string) => invoke('pilot:reflection-mail-test', to),
    hookRules: (workspacePath: string) => invoke('pilot:hook-rules', workspacePath),
    setHookRuleEnabled: (workspacePath: string, source: string, enabled: boolean) =>
      invoke('pilot:hook-rule-enabled', workspacePath, source, enabled),
    deleteHookRule: (workspacePath: string, source: string) =>
      invoke('pilot:hook-rule-delete', workspacePath, source),
    createHookRule: (workspacePath: string, input) =>
      invoke('pilot:hook-rule-create', workspacePath, input),
    testConnection: (input) => invoke('pilot:test-connection', input),
    discoverModels: (input) => invoke('pilot:models-discover', input),
    modelBilling: (refresh?: boolean) => invoke('pilot:model-billing', refresh),
    judgeBalance: (input) => invoke('pilot:judge-balance', input),
    setTheme: (theme: ThemeMode) => invoke('pilot:set-theme', theme),
    previewTheme: (input) => invoke('pilot:preview-theme', input),

    browserAccounts: {
      list: () => invoke('pilot:browser-accounts'),
      save: (input) => invoke('pilot:browser-account-save', input),
      remove: (id: string, deleteProfile?: boolean) =>
        invoke('pilot:browser-account-remove', { id, deleteProfile }),
      bind: (sessionId: string, accountId: string, bound?: boolean) =>
        invoke('pilot:browser-account-bind', { sessionId, accountId, bound }),
      choose: (sessionId: string, accountId: string) =>
        invoke('pilot:browser-account-choose', { sessionId, accountId }),
      open: (
        id: string,
        options?: { url?: string; bindSessionId?: string; adopt?: boolean; takeOver?: boolean },
      ) => invoke('pilot:browser-account-open', { id, ...options }),
      adopt: (id: string) => invoke('pilot:browser-account-adopt', { id }),
      close: (id: string) => invoke('pilot:browser-account-close', { id }),
      check: (id: string) => invoke('pilot:browser-account-check', { id }),
      checkAll: (options?: { maxAgeMs?: number }) =>
        invoke('pilot:browser-account-check-all', options ?? {}),
      release: (id: string, sessionId?: string) =>
        invoke('pilot:browser-account-release', { id, sessionId }),
    },

    submitFeedback: (input, workspacePath?: string) =>
      invoke('pilot:feedback-submit', input, workspacePath),
    openFeedbackFolder: () => invoke('pilot:feedback-folder'),

    companionStatus: () => invoke('pilot:companion-status'),
    setCompanionEnabled: (enabled: boolean) =>
      invoke('pilot:companion-enabled', enabled),
    setCompanionRelay: (url: string) => invoke('pilot:companion-relay', url),
    /** 中继的公开容量快照；查不到时返回 null（界面显示「容量未知」）。 */
    relayCapacity: (url?: string) => invoke('pilot:relay-capacity', url ?? ''),
    createCompanionPairing: () => invoke('pilot:companion-pairing'),
    companionPairDecision: (requestId: string, approved: boolean, role?: 'host' | 'client') =>
      invoke('pilot:companion-pair-decision', requestId, approved, role),
    revokeCompanion: (phoneId: string) => invoke('pilot:companion-revoke', phoneId),
    companionLocalUrl: () => invoke('pilot:companion-local-url'),
    companionAppQr: () => invoke('pilot:companion-app-qr'),
    companionRoots: () => invoke('pilot:companion-roots'),
    addCompanionRoot: (path: string) => invoke('pilot:companion-root-add', path),
    removeCompanionRoot: (path: string) => invoke('pilot:companion-root-remove', path),
    localPermissions: () => invoke('pilot:local-permissions'),
    openLocalPermission: (id: string) => invoke('pilot:local-permission-open', id),

    // A 端连接远程执行机：登记表、配对、连接状态与会话转发。
    remoteHosts: () => invoke('pilot:remote-hosts'),
    remoteReversePeers: () => invoke('pilot:remote-reverse-peers'),
    pairRemoteHost: (linkText: string, name?: string) =>
      invoke('pilot:remote-pair', linkText, name),
    pairRemoteHostByCode: (code: string, password: string, name?: string) =>
      invoke('pilot:remote-pair-code', code, password, name),
    connectRemoteHost: (id: string) => invoke('pilot:remote-connect', id),
    disconnectRemoteHost: (id: string) => invoke('pilot:remote-disconnect', id),
    removeRemoteHost: (id: string) => invoke('pilot:remote-remove', id),
    renameRemoteHost: (id: string, name: string) =>
      invoke('pilot:remote-rename', id, name),
    setRemoteReverse: (id: string, enabled: boolean) =>
      invoke('pilot:remote-reverse', id, enabled),
    openRemoteSshTerminal: (id: string) => invoke('pilot:remote-open-ssh-terminal', id),
    attachRemoteTerminal: (sessionId: string) =>
      invoke('pilot:remote-terminal-attach', sessionId),
    writeRemoteTerminal: (sessionId: string, data: string) =>
      invoke('pilot:remote-terminal-write', sessionId, data),
    closeRemoteTerminal: (sessionId: string) =>
      invoke('pilot:remote-terminal-close', sessionId),
    remoteSshFix: (id: string) => invoke('pilot:remote-ssh-fix', id),
    openRemoteSshSettings: (id: string) => invoke('pilot:remote-ssh-open-settings', id),
    remoteSessions: (id: string) => invoke('pilot:remote-sessions', id),
    remoteWorkspaces: (id: string) => invoke('pilot:remote-workspaces', id),
    openRemoteSession: (id: string, sessionId: string) =>
      invoke('pilot:remote-session-open', id, sessionId),
    sendRemoteMessage: (
      id: string,
      sessionId: string,
      content: string,
      options?: { images?: unknown; references?: unknown },
    ) => invoke('pilot:remote-send', id, sessionId, content, options),
    stopRemoteSession: (id: string, sessionId: string) =>
      invoke('pilot:remote-stop', id, sessionId),
    stopRemoteRunningSession: (id: string, sessionId: string) =>
      invoke('pilot:remote-stop-session', id, sessionId),
    deleteRemoteSession: (id: string, sessionId: string) =>
      invoke('pilot:remote-delete-session', id, sessionId),
    openRemoteDesktop: async (id: string) =>
      (await invoke('pilot:remote-desktop-open', id)) !== false,
    remoteDesktopStatus: (id: string) => invoke('pilot:remote-desktop-status', id),
    remoteDesktopScreen: (id: string, options?: { maxWidth?: number; quality?: number; sinceId?: string }) =>
      invoke('pilot:remote-desktop-screen', id, options),
    remoteDesktopInput: (id: string, event: unknown) =>
      invoke('pilot:remote-desktop-input', id, event),
    createRemoteSession: (id: string, workspacePath: string) =>
      invoke('pilot:remote-create-session', id, workspacePath),
    /** 被控节点登记：控制端出登记码、看待批请求、批准或拒绝。 */
    createRemoteEnrollInvite: () => invoke('pilot:remote-enroll-invite'),
    pendingRemoteEnroll: () => invoke('pilot:remote-enroll-pending'),
    decideRemoteEnroll: (requestId: string, approved: boolean) =>
      invoke('pilot:remote-enroll-decide', requestId, approved),
    /** 本机要求被另一台 Pilot 控制（与 `pilot remote enroll` 同一实现）。 */
    enrollSelfToController: (invite: string, name?: string) =>
      invoke('pilot:remote-enroll-self', invite, name),
    cancelRemoteEnrollSelf: () => invoke('pilot:remote-enroll-self-cancel'),

    pickFolder: (title?: string) => invoke('pilot:pick-folder', title),
    exportWorkspacePack: (workspacePath: string, scope?: Partial<WorkspacePackScope>) =>
      invoke('pilot:pack-export', workspacePath, scope),
    estimateWorkspacePack: (workspacePath: string, scope?: Partial<WorkspacePackScope>) =>
      invoke('pilot:pack-estimate', workspacePath, scope),
    importWorkspacePack: (targetPath?: string) => invoke('pilot:pack-import', targetPath),
    openWorkspace: (path: string, displayName?: string) =>
      invoke('pilot:workspace-open', path, displayName),
    migrateDefaultWorkspace: (target: string) =>
      invoke('pilot:migrate-default-workspace', target),
    activateSession: (sessionId: string) => invoke('pilot:session-activate', sessionId),
    markSessionUnread: (sessionId: string, failed: boolean) =>
      invoke('pilot:session-unread-mark', sessionId, failed),
    clearSessionUnread: (sessionId: string) => invoke('pilot:session-unread-clear', sessionId),
    /** 上报「跑完待查看」总数：主进程据此画标题前缀、托盘提示并在后台闪任务栏。 */
    setUnreadCount: (count: number) => invoke('pilot:unread-count', count),
    removeWorkspace: (path: string) => invoke('pilot:workspace-remove', path),
    setSessionModel: (sessionId: string, modelId: string) =>
      invoke('pilot:session-model', sessionId, modelId),
    openWorkspaceFolder: (path: string) => invoke('pilot:workspace-reveal', path),
    prepareSelfSource: () => invoke('pilot:self-source-prepare'),
    personalEvolution: () => invoke('pilot:personal-state'),
    selfSource: {
      status: () => invoke('pilot:self-source-status'),
      configure: (input) => invoke('pilot:self-source-configure', input),
      sync: () => invoke('pilot:self-source-sync'),
      pick: () => invoke('pilot:self-source-pick'),
    },
    savePersonalVersion: (input: { name: string; note?: string }) =>
      invoke('pilot:personal-save-version', input),
    restorePersonalVersion: (versionId: string) =>
      invoke('pilot:personal-restore-version', versionId),
    submitPersonalVersion: (versionId: string, note: string, evidence?: ContributionEvidence) =>
      invoke('pilot:personal-submit', versionId, note, evidence),
    revealPersonalContribution: (contributionId: string) =>
      invoke('pilot:personal-reveal-contribution', contributionId),
    preparePersonalUpgrade: () => invoke('pilot:personal-upgrade-plan'),
    applyPersonalUpgrade: () => invoke('pilot:personal-upgrade-apply'),
    validatePersonalUpgrade: () => invoke('pilot:personal-upgrade-validate'),
    rollbackPersonalUpgrade: () => invoke('pilot:personal-upgrade-rollback'),

    listSessions: (workspacePath: string) => invoke('pilot:sessions-list', workspacePath),
    getSession: (sessionId: string) => invoke('pilot:session-get', sessionId),
    getSessionPage: (
      sessionId: string,
      before?: string,
      limit?: number,
      options?: { dialogue?: boolean },
    ) => invoke('pilot:session-page', sessionId, before, limit, options),
    getSessionProcess: (sessionId: string, runId: string, limit?: number) =>
      invoke('pilot:session-process', sessionId, runId, limit),
    getSessionAround: (sessionId: string, messageId: string, limit?: number) =>
      invoke('pilot:session-around', sessionId, messageId, limit),
    searchMessages: (query: string, limit?: number, filter?: MessageSearchFilter) =>
      invoke('pilot:search', query, limit, filter),
    knowledgePairs: (sessionId: string, query?: string, limit?: number) => {
      return invoke('pilot:knowledge-pairs', sessionId, query, limit)
    },
    sessionLinks: (sessionId: string) => invoke('pilot:session-links', sessionId),
    allSessionLinks: () => invoke('pilot:session-links-all'),
    allSessionDocuments: () => invoke('pilot:session-documents-all'),
    toolsCatalog: (sessionId: string) => invoke('pilot:tools-catalog', sessionId),
    toolsCatalogForWorkspace: (workspacePath: string) =>
      invoke('pilot:tools-catalog-workspace', workspacePath),
    skillsList: (workspacePath: string) => invoke('pilot:skills-list', workspacePath),
    openGlobalSkillsDir: () => invoke('pilot:skills-open-global-dir'),
    readSkill: (workspacePath: string, name: string) =>
      invoke('pilot:skills-read', workspacePath, name),
    skillsMarket: (workspacePath: string) => invoke('pilot:skills-market', workspacePath),
    installSkill: (workspacePath: string, name: string, overwrite?: boolean) =>
      invoke('pilot:skills-install', workspacePath, name, overwrite),
    importSkills: (
      workspacePath: string,
      options?: { paths?: string[]; overwrite?: boolean; scope?: 'workspace' | 'global' },
    ) => invoke('pilot:skills-import', workspacePath, options),
    exportSkills: (workspacePath: string, names?: string[]) =>
      invoke('pilot:skills-export', workspacePath, names),
    /** 面板里直接新建 / 编辑一条技能；mode=create 不会默默覆盖同名技能。 */
    saveSkill: (workspacePath: string, input: SkillSaveInput) =>
      invoke('pilot:skills-save', workspacePath, input),
    promptsCatalog: () => invoke('pilot:prompts-catalog'),
    getSessionTranscript: (sessionId: string) =>
      invoke('pilot:session-transcript', sessionId),
    sessionReport: (sessionId: string) => invoke('pilot:session-report', sessionId),
    saveSessionReport: (sessionId: string) => invoke('pilot:session-report-save', sessionId),
    writeClipboard: (text: string) => invoke('pilot:clipboard-write', text),
    readClipboard: () => invoke('pilot:clipboard-read'),
    createSession: (workspacePath: string) => invoke('pilot:session-create', workspacePath),
    createReviewSession: (input: ReviewSessionInput) =>
      invoke('pilot:review-create', input),
    handoffReview: (sessionId: string) => invoke('pilot:review-handoff', sessionId),
    moduleCheckState: () => invoke('pilot:module-check-state'),
    moduleCheckDiscover: () => invoke('pilot:module-check-discover'),
    moduleCheckRun: (moduleIds?: string[]) => invoke('pilot:module-check-run', moduleIds),
    moduleCheckSettings: (input) => invoke('pilot:module-check-settings', input),
    moduleCheckAccept: (input) => invoke('pilot:module-check-accept', input),
    supervisorState: () => invoke('pilot:supervisor-state'),
    supervisorRun: () => invoke('pilot:supervisor-run'),
    supervisorSettings: (input) => invoke('pilot:supervisor-settings', input),
    /** 自升级循环：与手机面板同一份实例（状态、候选、输出尾部）。 */
    evolveState: () => invoke('pilot:evolve-state'),
    evolveAction: (name: string, params: Record<string, unknown>) =>
      invoke('pilot:evolve-action', name, params),
    deleteSession: (sessionId: string) => invoke('pilot:session-delete', sessionId),
    updateSession: (
      sessionId: string,
      input: { title?: string; approvalMode?: ApprovalMode; favorite?: boolean },
    ) => invoke('pilot:session-update', sessionId, input),
    favoriteSessions: () => invoke('pilot:favorite-sessions'),

    sendMessage: (
      sessionId: string,
      content: string,
      delivery: MessageDelivery,
      options?: MessageOptions,
    ) => invoke('pilot:message-send', sessionId, content, delivery, options),
    pickImages: () => invoke('pilot:pick-images'),
    pickFiles: (workspacePath: string) => invoke('pilot:pick-files', workspacePath),
    uploadFiles: (workspacePath: string, input) =>
      invoke('pilot:upload-files', workspacePath, input),
    pasteImage: (input) => invoke('pilot:paste-image', input),
    // 拖拽/粘贴来的 File 在渲染进程里拿不到真实路径，只能由 preload 问 Chromium
    // 要；没有磁盘来源的（剪贴板虚拟文件）会返回空串。
    pathForFile: (file: unknown) => rpc.pathForFile?.(file) ?? '',
    cancelRun: (sessionId: string) => invoke('pilot:run-cancel', sessionId),
    pauseRun: (sessionId: string) => invoke('pilot:run-pause', sessionId),
    continueRun: (sessionId: string) => invoke('pilot:run-continue', sessionId),
    editMessage: (sessionId: string, messageId: string, content: string) =>
      invoke('pilot:message-edit', sessionId, messageId, content),
    deleteMessage: (sessionId: string, messageId: string) =>
      invoke('pilot:message-delete', sessionId, messageId),
    regenerate: (sessionId: string) => invoke('pilot:run-regenerate', sessionId),
    retryRun: (sessionId: string) => invoke('pilot:run-retry', sessionId),
    projectInstructions: (workspacePath: string) =>
      invoke('pilot:project-instructions', workspacePath),
    removeQueueItem: (sessionId: string, taskId: string) =>
      invoke('pilot:queue-remove', sessionId, taskId),
    insertQueueItem: (sessionId: string, taskId: string) =>
      invoke('pilot:queue-insert', sessionId, taskId),
    updateQueueItem: (
      sessionId: string,
      taskId: string,
      content: string,
      attachments?: { images?: unknown; references?: unknown },
    ) => invoke('pilot:queue-update', sessionId, taskId, content, attachments),
    convertQueueItemToTodo: (sessionId: string, taskId: string) =>
      invoke('pilot:queue-to-todo', sessionId, taskId),
    decideApproval: (callId: string, approved: boolean, reason?: string, remember?: boolean) =>
      invoke('pilot:approval-decide', callId, approved, reason, remember),

    forkSession: (sessionId: string) => invoke('pilot:session-fork', sessionId),
    getSessionArtifacts: (sessionId: string) =>
      invoke('pilot:session-artifacts', sessionId),
    listProcesses: (sessionId?: string) => invoke('pilot:processes-list', sessionId),
    stopProcess: (processId: string, sessionId?: string) =>
      invoke('pilot:processes-stop', processId, sessionId),
    processOutput: (processId: string, tailLines?: number) =>
      invoke('pilot:processes-output', processId, tailLines),
    reviewSessionChanges: (sessionId: string) =>
      invoke('pilot:changes-list', sessionId),
    revertSessionFile: (sessionId: string, path: string) =>
      invoke('pilot:change-revert', sessionId, path),
    listChangeComments: (sessionId: string) =>
      invoke('pilot:change-comments-list', sessionId),
    addChangeComment: (
      sessionId: string,
      input: {
        path: string
        line: string
        side: 'add' | 'del' | 'ctx'
        occurrence: number
        text: string
      },
    ) => invoke('pilot:change-comment-add', sessionId, input),
    removeChangeComment: (sessionId: string, commentId: string) =>
      invoke('pilot:change-comment-remove', sessionId, commentId),

    sandboxStatus: () => invoke('pilot:sandbox-status'),
    systemInfo: (workspacePath?: string) => invoke('pilot:system-info', workspacePath),
    resourceUsage: (workspacePath?: string) =>
      invoke('pilot:resource-usage', workspacePath),
    recentLogs: (limit?: number) => invoke('pilot:logs-recent', limit),
    logDir: () => invoke('pilot:logs-dir'),
    openLogs: () => invoke('pilot:logs-open'),
    diagnosticsSnapshot: (limit?: number) => invoke('pilot:diagnostics-snapshot', limit),
    reportRendererError: (input: { summary: string; stack?: string; source?: string }) =>
      invoke('pilot:renderer-error', input),
    selfCheck: () => invoke('pilot:self-check-run'),
    // 诊断包：主进程收集并脱敏后写 zip，渲染层只负责展示结果。
    diagnosticsExport: (workspacePath?: string) => invoke('pilot:diagnostics-export', workspacePath),
    qualityEvaluate: (path: string) => invoke('pilot:quality-evaluate', path),
    qualityDecide: (path: string, candidateId: string, decision: 'approve' | 'reject') =>
      invoke('pilot:quality-decide', path, candidateId, decision),
    qualityPublish: (path: string, candidateId: string) =>
      invoke('pilot:quality-publish', path, candidateId),
    qualityTune: (path: string) => invoke('pilot:quality-tune', path),
    listCheckpoints: (sessionId: string) =>
      invoke('pilot:checkpoints-list', sessionId),
    previewCheckpoints: (
      workspacePath: string,
      options?: { ignore?: readonly string[]; scope?: CheckpointScope },
    ) => invoke('pilot:checkpoint-preview', workspacePath, options),
    createCheckpoint: (sessionId: string, label?: string) =>
      invoke('pilot:checkpoint-create', sessionId, label),
    restoreCheckpoint: (
      sessionId: string,
      checkpointId: string,
      mode: CheckpointRestoreMode,
    ) => invoke('pilot:checkpoint-restore', sessionId, checkpointId, mode),

    quickCommands: () => invoke('pilot:quick-commands-list'),
    saveQuickCommands: (items) => invoke('pilot:quick-commands-save', items),

    favoriteFiles: () => invoke('pilot:favorite-files'),
    addFavoriteFile: (input) => invoke('pilot:favorite-add', input),
    removeFavoriteFile: (id: string) => invoke('pilot:favorite-remove', id),

    specialists: () => invoke('pilot:specialists-list'),
    saveSpecialist: (input) => invoke('pilot:specialist-save', input),
    removeSpecialist: (id: string) => invoke('pilot:specialist-remove', id),
    openSpecialistDesk: (id: string) => invoke('pilot:specialist-desk', id),
    bindSpecialist: (id: string, sessionId: string) =>
      invoke('pilot:specialist-bind', id, sessionId),
    specialistDispatches: (specialistId?: string) =>
      invoke('pilot:specialist-dispatches', specialistId),
    /** 余量四个数字：上限 / 在跑 / 排队 / 余量。右栏工作台靠它显示资源。 */
    specialistCapacity: (specialistId: string) =>
      invoke('pilot:specialist-capacity', specialistId),
    recordSpecialistDispatch: (input) => invoke('pilot:specialist-dispatch-record', input),
    removeSpecialistDispatch: (id: string, specialistId?: string) =>
      invoke('pilot:specialist-dispatch-remove', id, specialistId),
    clearSpecialistDispatches: (specialistId: string) =>
      invoke('pilot:specialist-dispatch-clear', specialistId),
    cancelSpecialistDispatch: (id: string, specialistId?: string) =>
      invoke('pilot:specialist-dispatch-cancel', id, specialistId),
    redispatchSpecialistDispatch: (id: string, specialistId?: string) =>
      invoke('pilot:specialist-dispatch-redispatch', id, specialistId),
    cleanupSpecialistDispatches: (specialistId?: string) =>
      invoke('pilot:specialist-dispatch-cleanup', specialistId),

    listScheduledTasks: (sessionId: string) =>
      invoke('pilot:scheduled-list', sessionId),
    allScheduledTasks: () => invoke('pilot:scheduled-all'),
    addScheduledTask: (sessionId: string, input) =>
      invoke('pilot:scheduled-add', sessionId, input),
    updateScheduledTask: (sessionId: string, taskId: string, input) =>
      invoke('pilot:scheduled-update', sessionId, taskId, input),
    removeScheduledTask: (sessionId: string, taskId: string) =>
      invoke('pilot:scheduled-remove', sessionId, taskId),
    convertTodoToSchedule: (sessionId: string, todoId: string, input) =>
      invoke('pilot:todo-to-schedule', sessionId, todoId, input),
    convertScheduledTaskToTodo: (sessionId: string, taskId: string) =>
      invoke('pilot:scheduled-to-todo', sessionId, taskId),

    listTodos: (sessionId: string) => invoke('pilot:todos-list', sessionId),
    allTodos: () => invoke('pilot:todos-all'),
    addTodo: (
      sessionId: string,
      text: string,
      clientId?: string,
      priority?: TodoPriority,
      attachments?: { images?: unknown; references?: unknown },
    ) => invoke('pilot:todo-add', sessionId, text, clientId, priority, attachments),
    updateTodo: (
      sessionId: string,
      todoId: string,
      text: string,
      priority?: TodoPriority,
      attachments?: { images?: unknown; references?: unknown },
    ) => invoke('pilot:todo-update', sessionId, todoId, text, priority, attachments),
    setTodoPriority: (sessionId: string, todoId: string, priority: TodoPriority) =>
      invoke('pilot:todo-priority', sessionId, todoId, priority),
    removeTodo: (sessionId: string, todoId: string) =>
      invoke('pilot:todo-remove', sessionId, todoId),
    clearSentTodos: (sessionId: string) =>
      invoke('pilot:todos-clear-sent', sessionId),
    sendTodo: (sessionId: string, todoId: string) =>
      invoke('pilot:todo-send', sessionId, todoId),
    sendAllTodos: (sessionId: string) => invoke('pilot:todos-send-all', sessionId),

    listBatches: (sessionId: string) => invoke('pilot:batches-list', sessionId),
    saveBatches: (sessionId: string, input: BatchPlanInput) =>
      invoke('pilot:batches-save', sessionId, input),
    startNextBatch: (sessionId: string) => invoke('pilot:batches-start', sessionId),
    retryBatch: (sessionId: string, batchId: string) =>
      invoke('pilot:batch-retry', sessionId, batchId),
    skipBatch: (sessionId: string, batchId: string) =>
      invoke('pilot:batch-skip', sessionId, batchId),
    stopBatches: (sessionId: string) => invoke('pilot:batches-stop', sessionId),
    setBatchAutoAdvance: (sessionId: string, autoAdvance: boolean) =>
      invoke('pilot:batches-auto', sessionId, autoAdvance),
    clearBatches: (sessionId: string) => invoke('pilot:batches-clear', sessionId),

    getWorkspaceDetail: (path: string) => invoke('pilot:workspace-detail', path),
    addMemory: (path: string, content: string, scope?: 'global' | 'project') =>
      invoke('pilot:memory-add', path, content, scope),
    deleteMemory: (path: string, memoryId: string, scope?: 'global' | 'project') =>
      invoke('pilot:memory-delete', path, memoryId, scope),
    getUserProfile: () => invoke('pilot:user-profile'),
    setUserProfileEnabled: (enabled: boolean) =>
      invoke('pilot:user-profile-enabled', enabled),
    addUserProfileFact: (input: { kind: UserProfileKind; content: string }) =>
      invoke('pilot:user-profile-add', input),
    removeUserProfileFact: (id: string) => invoke('pilot:user-profile-remove', id),
    clearUserProfileFacts: () => invoke('pilot:user-profile-clear'),
    setFeedback: (sessionId: string, runId: string, rating: 'up' | 'down', note?: string) =>
      invoke('pilot:feedback-set', sessionId, runId, rating, note),
    reflectRun: (sessionId: string, runId: string) =>
      invoke('pilot:run-reflect', sessionId, runId),

    proposeEvolution: (path: string) => invoke('pilot:evolution-propose', path),
    runSystemEvolution: (path: string) =>
      invoke('pilot:evolution-run-cycle', path),
    improveEvolutionFlow: () => invoke('pilot:evolution-improve-policy'),
    rollbackEvolutionPolicy: () => invoke('pilot:evolution-policy-rollback'),
    clearEvolutionHistory: () => invoke('pilot:evolution-clear-history'),
    reviewProfile: (path: string, profileId: string) =>
      invoke('pilot:profile-review', path, profileId),
    benchmarkProfile: (path: string, profileId: string) =>
      invoke('pilot:profile-benchmark', path, profileId),
    activateProfile: (path: string, profileId: string, force?: boolean) =>
      invoke('pilot:profile-activate', path, profileId, force),
    rollbackProfile: (path: string) => invoke('pilot:profile-rollback', path),
    deleteProfile: (path: string, profileId: string) =>
      invoke('pilot:profile-delete', path, profileId),

    promoteProfile: (path: string, profileId: string) =>
      invoke('pilot:evolution-promote-global', path, profileId),
    synthesizeGlobalProfile: (paths: string[]) =>
      invoke('pilot:evolution-synthesize-global', paths),
    localizeProfile: (scope: 'workspace' | 'global', path: string, profileId: string) =>
      invoke('pilot:profile-localize', scope, path, profileId),
    explainProfile: (scope: 'workspace' | 'global', path: string, profileId: string) =>
      invoke('pilot:profile-explain', scope, path, profileId),
    benchmarkGlobalProfile: (profileId: string) =>
      invoke('pilot:global-profile-benchmark', profileId),
    reviewGlobalProfile: (profileId: string) =>
      invoke('pilot:global-profile-review', profileId),
    activateGlobalProfile: (profileId: string, force?: boolean) =>
      invoke('pilot:global-profile-activate', profileId, force),
    rollbackGlobalProfile: () => invoke('pilot:global-profile-rollback'),
    deleteGlobalProfile: (profileId: string) =>
      invoke('pilot:global-profile-delete', profileId),
    openGlobalInstructions: () => invoke('pilot:global-instructions-open'),

    listTools: (path: string) => invoke('pilot:tools-list', path),
    setToolEnabled: (path: string, source, name: string, enabled: boolean) =>
      invoke('pilot:tool-enabled', path, source, name, enabled),
    removeTool: (path: string, source, name: string) =>
      invoke('pilot:tool-remove', path, source, name),
    promoteTool: (path: string, name: string) =>
      invoke('pilot:tool-promote', path, name),

    plugins: {
      overview: (workspace: string) => invoke('pilot:plugins-overview', workspace),
      create: (input) => invoke('pilot:plugin-create', input),
      install: (workspace: string, input) =>
        invoke('pilot:plugin-install', workspace, input),
      installMarket: (workspace: string, id: string) =>
        invoke('pilot:plugin-install-market', workspace, id),
      installBuiltin: (workspace: string, id: string, kind?: 'plugin' | 'app', update?: boolean) =>
        invoke('pilot:plugin-install-builtin', workspace, id, kind, update),
      draft: (workspace: string, input) => invoke('pilot:plugin-draft', workspace, input),
      draftInstall: (workspace: string, input) =>
        invoke('pilot:plugin-draft-install', workspace, input),
      remove: (workspace: string, id: string) => invoke('pilot:plugin-remove', workspace, id),
      setEnabled: (workspace: string, id: string, enabled: boolean) =>
        invoke('pilot:plugin-enabled', workspace, id, enabled),
      setConfig: (workspace: string, id: string, config: Record<string, unknown>) =>
        invoke('pilot:plugin-config', workspace, id, config),
      sign: (workspace: string, id: string) => invoke('pilot:plugin-sign', workspace, id),
      setAppIcon: (workspace: string, id: string, icon: string) =>
        invoke('pilot:app-icon-set', workspace, id, icon),
      pickAppIcon: (workspace: string, id: string) =>
        invoke('pilot:app-icon-pick', workspace, id),
      setAppUrl: (workspace: string, id: string, url: string) =>
        invoke('pilot:app-url-set', workspace, id, url),
      trust: (workspace: string, publicKey: string, label?: string) =>
        invoke('pilot:plugin-trust', workspace, publicKey, label),
      untrust: (workspace: string, keyId: string) =>
        invoke('pilot:plugin-untrust', workspace, keyId),
      setPolicy: (workspace: string, policy) =>
        invoke('pilot:plugin-policy', workspace, policy),
      pickDir: (title?: string) => invoke('pilot:plugin-pick-dir', title),
      reveal: (dir: string) => invoke('pilot:plugin-reveal', dir),
      preview: (
        workspace: string,
        id: string,
        options?: { title?: string; external?: boolean },
      ) => invoke('pilot:app-preview', workspace, id, options),
      previewClose: (id: string) => invoke('pilot:app-preview-close', id),
      /** 把勾选的插件 / 应用导出成一个 zip；对话框被取消时返回 null。 */
      exportPack: (workspace: string, items: ResourceRef[], kind?: 'plugin' | 'app') =>
        invoke('pilot:resource-export', workspace, items, kind),
      /** 导入一个 zip 资源包（或直接选目录）；返回逐条结果。 */
      importPack: (workspace: string, force?: boolean) =>
        invoke('pilot:resource-import', workspace, force),
    },

    listFiles: (path: string, directory: string) =>
      invoke('pilot:files-list', path, directory),
    previewFile: (path: string, file: string) => invoke('pilot:file-preview', path, file),
    exportDocument: (input: DocExportRequest) => invoke('pilot:doc-export', input),
    revealFile: (path: string, file: string) => invoke('pilot:file-reveal', path, file),
    openFile: (path: string, file: string) => invoke('pilot:file-open', path, file),
    openFileInBrowser: (path: string, file: string) =>
      invoke('pilot:file-open-browser', path, file),
    renderFile: (path: string, file: string) => invoke('pilot:file-render', path, file),
    openDocument: (workspace: string, file: string) =>
      invoke('pilot:doc-open', workspace, file),
    documentState: () => invoke('pilot:doc-state'),
    /** 预览窗口顶部的标签页：当前列表 + 切换 + 关闭（关最后一个等于关窗口）。 */
    documentTabs: () => invoke('pilot:doc-tabs'),
    activateDocumentTab: (index: number) => invoke('pilot:doc-tab-activate', index),
    closeDocumentTab: (index: number) => invoke('pilot:doc-tab-close', index),
    onDocumentTabs: (listener: (view: DocumentTabsView) => void) => {
      return rpc.on('pilot:doc-tabs', (payload) => listener(payload as DocumentTabsView))
    },
    closeDocument: () => invoke('pilot:doc-close'),
    openLink: (url: string, external?: boolean) => invoke('pilot:open-link', url, external),

    /**
     * 超级 Pilot：主引擎出问题时的应急通道。它有自己的窗口、自己的数据面与
     * 自己的运行器，所以不挂在 `bootstrap`/会话接口旁边，也不参与任何推送广播。
     */
    super: {
      open: () => invoke('pilot:super-open'),
      status: () => invoke('pilot:super-status'),
      messages: () => invoke('pilot:super-messages'),
      send: (prompt: string) => invoke('pilot:super-send', prompt),
      cancel: () => invoke('pilot:super-cancel'),
      reset: () => invoke('pilot:super-reset'),
      rescue: () => invoke('pilot:super-rescue'),
      onEvent: (listener: (event: RunEvent) => void) => {
        return rpc.on('pilot:super-event', (payload) => listener(payload as RunEvent))
      },
    },

    updates: {
      state: () => invoke('pilot:update-state'),
      check: () => invoke('pilot:update-check'),
      download: () => invoke('pilot:update-download'),
      install: () => invoke('pilot:update-install'),
      installWhenIdle: () => invoke('pilot:update-install-when-idle'),
      cancelInstallWhenIdle: () => invoke('pilot:update-cancel-install'),
      onState: (listener: (state: UpdateState) => void) => {
        return rpc.on('pilot:update-state', (payload) => listener(payload as UpdateState))
      },
      onAttention: (listener: (attention: UpdateAttention) => void) => {
        return rpc.on('pilot:update-attention', (payload) => listener(payload as UpdateAttention))
      },
    },

    onEvent: (listener: (event: RunEvent) => void) => {
      return rpc.on('pilot:event', (payload) => listener(payload as RunEvent))
    },

    onFocusSession: (listener: (sessionId: string) => void) => {
      return rpc.on('pilot:focus-session', (payload) => listener(payload as string))
    },
    onFocusQuality: (listener: (workspacePath: string) => void) => {
      return rpc.on('pilot:focus-quality', (payload) => listener(payload as string))
    },
  }
}