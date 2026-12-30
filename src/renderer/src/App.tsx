import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type {
  ApprovalMode,
  ApprovalRequest,
  BootstrapData,
  CompanionPairRequest,
  CompanionPhone,
  MessageDelivery,
  MessageOptions,
  MessageSearchHit,
  ObserverRecord,
  QualityState,
  RemoteEnrollSelfResult,
  RemoteHostView,
  RemoteReversePeer,
  RemoteSessionSummary,
  RemoteSshFix,
  RemoteTerminalEvent,
  RemoteWorkspaceSummary,
  ReviewReport,
  RunEvent,
  RunningProcessSummary,
  ScheduledTaskInput,
  Session,
  SessionArtifact,
  SessionPage,
  SessionProcessSummary,
  SessionSummary,
  SettingsView,
  SkillListItem,
  StoredMessage,
  TodoItem,
  TodoPriority,
  UpdateState,
  WorkspaceDetail,
  WorkspaceSummary,
} from "../../shared/types";
import {
  modelOptionLabel,
  modelResourceName,
  normalizeModelTag,
} from "../../shared/model-label";
import { bellCount } from "../../shared/quality";
import { isEvolutionNoticeTopic } from "../../shared/evolution";
import type { BuildChannel } from "../../shared/build-channel";
import type { HostKind } from "../../shared/capabilities";
import { matchAppShortcut } from "./app-shortcuts";
import { resolveNewSessionTarget } from "./new-session-target";
import { copyText } from "./clipboard";
import { toWorkspacePath } from "./inline-path";
import { shouldMarkUnread, unreadSignalForRunStatus } from "./unread-signal";
import { appChatPrompt, type AppChatTarget } from "../../shared/app-chat";
import { ChangeReviewPanel } from "./components/ChangeReviewPanel";
import { BrowserAccountsPanel } from "./components/BrowserAccountsPanel";
import { SessionAccountBar } from "./components/SessionAccountBar";
import { ChatView } from "./components/ChatView";
import type { ModelWaitNotice } from "./components/chat/model-wait";
import { RemoteChatView } from "./components/RemoteChatView";
import { RemotePairDialog } from "./components/RemotePairDialog";
import { RemoteDesktopDialog } from "./components/RemoteDesktopDialog";
import { RemotePilotsPanel } from "./components/RemotePilotsPanel";
import {
  RemoteSshTerminalPanel,
  type EmbeddedTerminalInfo,
} from "./components/RemoteSshTerminalPanel";
import { orderProcessesForSession, scopeProcessesToWorkspace } from "./components/RunningProcessBar";
import { CheckpointDialog } from "./components/CheckpointDialog";
import { DeleteInstructionDialog } from "./components/DeleteInstructionDialog";
import {
  CommandPalette,
  type PaletteCommand,
} from "./components/CommandPalette";
import { CompanionDialog } from "./components/CompanionDialog";
import { PairRequestDialog } from "./components/PairRequestDialog";
import { SessionResourcesPanel } from "./components/SessionResourcesPanel";
import { UpdateProgressDialog } from "./components/UpdateProgressDialog";
import { FavoritesPanel } from "./components/FavoritesPanel";
import {
  prefetchAccountsSnapshot,
  prefetchSessionResources,
} from "./session-resources-load";
import { NotificationCenter } from "./components/NotificationCenter";
import { QualityDialog } from "./components/QualityDialog";
import { ResourceMeters } from "./components/ResourceMeters";
import { RunningPill } from "./components/RunningPill";
import { SystemResourceDialog } from "./components/SystemResourceDialog";
import { SystemToolsPanel } from "./components/SystemToolsPanel";
import {
  SkillsPanel,
  createSkillPrompt,
  skillPrompt,
} from "./components/SkillsPanel";
import { AllTodosPanel } from "./components/AllTodosPanel";
import { AllScheduledPanel } from "./components/AllScheduledPanel";
import { KnowledgePanel } from "./components/KnowledgePanel";
import { MemoryPanel } from "./components/MemoryPanel";
import { ModelPanel } from "./components/ModelPanel";
import { PluginsPanel } from "./components/PluginsPanel";
import { AppsPanel } from "./components/AppsPanel";
import { ReviewDialog } from "./components/ReviewDialog";
import { ReviewReportDialog } from "./components/ReviewReportDialog";
import { RunTrailDialog } from "./components/RunTrailDialog";
import { SessionReportDialog } from "./components/SessionReportDialog";
import { SelectMenu } from "./components/SelectMenu";
import type { ResourceTab } from "./session-resources";
import {
  SettingsDialog,
  type SettingsFocus,
} from "./components/SettingsDialog";
import { OnboardingGuide } from "./components/OnboardingGuide";
import {
  ONBOARDING_SAMPLE_APPROVAL_MODE,
  ONBOARDING_SAMPLE_TASK,
  onboardingStep,
  onboardingVisible,
  readOnboardingSkipped,
  writeOnboardingSkipped,
} from "../../shared/onboarding";
import { READONLY_SAMPLE_APPROVAL_MODE } from "../../shared/readonly-samples";
import { Sidebar } from "./components/Sidebar";
import { applyTrailEvent, type RunTrail } from "./run-trail";
import { sessionSwapView } from "./session-swap";
import { mergeWorkspaceSessions } from "./workspace-switch";
import {
  missingWorkspaceGroups,
  replaceWorkspaceSessions,
  workspaceKey,
} from "./session-merge";
import {
  markAllRead as markAllNoticesReadIn,
  markNoticeRead,
  noticeTargetForTopic,
  pushNotice,
  type NoticeEntry,
  type NoticeLevel,
  type NoticeSource,
  type NoticeTarget,
} from "./notifications";
import { TopbarMenu, type TopbarMenuItem } from "./components/TopbarMenu";
import { WorkspaceDialog } from "./components/WorkspaceDialog";
import { WorkspacePackDialog } from "./components/WorkspacePackDialog";
import {
  CopyIcon,
  ClockIcon,
  CollapseIcon,
  ChevronIcon,
  DiffIcon,
  DownloadIcon,
  ExpandIcon,
  FileIcon,
  FilesIcon,
  BookmarkIcon,
  BookOpenIcon,
  BrainIcon,
  ChatIcon,
  FeedbackIcon,
  FolderIcon,
  HistoryIcon,
  LinkIcon,
  PlusIcon,
  PlugIcon,
  ProfileIcon,
  SparkIcon,
  TodoIcon,
  WrenchIcon,
  InfoIcon,
  LayersIcon,
  MoonIcon,
  DevicesIcon,
  PilotLogo,
  SettingsIcon,
  SunIcon,
  UpdateIcon,
  XIcon,
} from "./icons";
import { transcriptUsage } from "./tokens";
import {
  applyLiveDelta,
  createToolView,
  emptyLiveRun,
  hidesSessionTopbar,
  inferRisk,
  settleLiveAnswer,
  insertProcessMessages,
  liveAnswerText,
  mergePendingProcesses,
  processPlaceholders,
  restoreCachedRuns,
  runsWithSteps,
  stripIpcWrapper,
  trackAnswerCall,
  type CachedRun,
  type LiveRun,
  type MainView,
  type ProcessPart,
} from "./ui";
import { applyLocaleSetting, t } from "./i18n";

// App 顶部常量、纯函数与小组件在 app-parts.tsx：这里按需取用，调用方签名不变。
import {
  APPROVAL_MODES,
  SESSION_PAGE_SIZE,
  EARLIER_DIALOGUE_LIMIT,
  LOADED_RUN_CACHE_SIZE,
  INITIAL_UPDATE,
  errorMessage,
  pickRemoteSnapshot,
  summaryOf,
  omit,
  updateLive,
  workspaceRootOf,
  SessionTitleEditor,
  ReviewBanner,
} from "./app-parts";

/**
 * 观察者面板按需加载：只有用户点右下角那颗眼睛才用得上，静态 import 会把它
 * 连同简报排版与 Markdown 渲染一起塞进首屏包。
 */
const ObserverPanel = lazy(() =>
  import("./components/ObserverPanel").then((module) => ({
    default: module.ObserverPanel,
  })),
);

/** 进化页签工厂的类型：模块是按需 `import()` 回来的，类型从同一份模块取。 */
type EvolutionTabsFactory = typeof import("./components/EvolutionWorkspace").evolutionWorkspaceTabs;

export function App() {
  const [settings, setSettings] = useState<SettingsView | null>(null);
  /**
   * 本机是开发版还是产品版。由 bootstrap 下发（主进程按构建通道派生），
   * 产品版关闭整套自进化：设置里的进化分节、进化类通知全部不出现。
   */
  const [evolutionEnabled, setEvolutionEnabled] = useState(true);
  /**
   * 进化页签工厂（`EvolutionWorkspace`）：那是一整组面板（自我进化 / 自循环 /
   * 模块自检 / 内视 / 自愈 / 反思），产品版根本没有这一节，开发版也只在打开设置
   * 时才显示，所以放在 `evolutionEnabled` 为真之后才 `import()` 回来。
   *
   * 还没有值的时候设置弹窗拿到空数组，模块回来后的这一次 setState 会让它重渲染
   * 并显示页签。
   */
  const [evolutionTabsFactory, setEvolutionTabsFactory] =
    useState<EvolutionTabsFactory | null>(null);
  useEffect(() => {
    if (!evolutionEnabled || evolutionTabsFactory) return;
    let alive = true;
    void import("./components/EvolutionWorkspace").then((module) => {
      if (alive) setEvolutionTabsFactory(() => module.evolutionWorkspaceTabs);
    });
    return () => {
      alive = false;
    };
  }, [evolutionEnabled, evolutionTabsFactory]);
  /**
   * 本机是开发版还是产品版。brand mark（标题栏与启动页的 `PilotLogo`）
   * 靠它切换右下角圆点：产品版白点、开发版绿点，与窗口图标一致。
   * 未拿到 bootstrap 前按产品版画，避免白底上闪一下别的颜色。
   */
  const [buildChannel, setBuildChannel] = useState<BuildChannel>('production');
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [activeWorkspace, setActiveWorkspace] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  /**
   * 已配对的远程执行机（A 端视角）。连接是进程内的，重启后回到 `idle`，
   * 所以这里只保存「登记了哪几台」，连接状态由主进程回报。
   */
  const [remoteHosts, setRemoteHosts] = useState<RemoteHostView[]>([]);
  /**
   * 已允许反控本机的 Pilot（被控端视角）：别的 Pilot 连到本机、并在它那边打开
   * 「反控」后，本机的配对记录里才有这一条。方向与 `remoteHosts` 相反，所以单独
   * 一份列表，只在「远程 Pilot 管理」页面里展示。
   */
  const [remoteReversePeers, setRemoteReversePeers] = useState<RemoteReversePeer[]>([]);
  /**
   * 已配对的移动端设备（手机连接服务持有）。远程管理页的拓扑图把它们画成
   * 连入本机的节点；只在启动、`companion.changed` 和点「刷新状态」时拉。
   */
  const [companionPhones, setCompanionPhones] = useState<CompanionPhone[]>([]);
  /**
   * 每台远程机器上的会话列表；未连接时为空。
   *
   * 存的是 `RemoteSessionSummary` 而不是本机的 `SessionSummary`：远端的会话
   * 多一个 `workspaceName`，侧栏那一行靠它显示「这条任务属于对方的哪个项目」。
   */
  const [remoteSessions, setRemoteSessions] = useState<
    Record<string, RemoteSessionSummary[]>
  >({});
  /**
   * 每台远程机器上的工作区表。跟会话同一次快照回来，目前只缓存不渲染：
   * 「在远程机器上新建会话」的落点选择还没接界面，接的时候直接用这份表。
   */
  const [remoteWorkspaces, setRemoteWorkspaces] = useState<
    Record<string, RemoteWorkspaceSummary[]>
  >({});
  /**
   * 当前正在看的远程会话。非空时主区整个让给 `RemoteChatView`：那边的一行
   * 输出、一次工具调用都发生在对方电脑上，和本机会话混在同一个视图里会误导。
   */
  const [remoteActive, setRemoteActive] = useState<{
    hostId: string;
    sessionId: string;
  } | null>(null);
  const [remoteBusyId, setRemoteBusyId] = useState<string | null>(null);
  /**
   * 最近一次「打开 SSH 终端」的结果，显示在对应远程卡片上。
   * 以前只写通知历史，点完卡片上什么都没发生，看起来像按钮点了没反应。
   */
  const [remoteSshNotice, setRemoteSshNotice] = useState<{
    hostId: string;
    level: "info" | "error";
    text: string;
    /** 对方没开 SSH 且对端支持远程打开设置页时的修复动作；界面据此显示按钮。 */
    fix?: RemoteSshFix | null;
  } | null>(null);
  /**
   * 打开着的内嵌远程终端：非空时全窗浮层显示 xterm 面板。
   * 输出与退出事件不进 state，经 `remoteTerminalSinkRef` 直接交给面板，
   * 免得几百字节一段的终端输出反复触发整页重画。
   */
  const [remoteTerminal, setRemoteTerminal] =
    useState<EmbeddedTerminalInfo | null>(null);
  const remoteTerminalSinkRef = useRef<
    ((event: RemoteTerminalEvent) => void) | null
  >(null);
  const subscribeRemoteTerminal = useCallback(
    (sink: (event: RemoteTerminalEvent) => void): (() => void) => {
      remoteTerminalSinkRef.current = sink;
      return () => {
        if (remoteTerminalSinkRef.current === sink)
          remoteTerminalSinkRef.current = null;
      };
    },
    [],
  );
  /**
   * 被控端推来的远程会话运行事件（正文增量、工具调用、运行结束）。
   * 同样不进 App 的 state：经 ref 直接交给当前打开的 `RemoteChatView`，
   * 每条远程会话自己归约，免得一段段增量触发整页重画。
   */
  const remoteEventSinkRef = useRef<
    ((hostId: string, event: RunEvent) => void) | null
  >(null);
  const subscribeRemoteEvents = useCallback(
    (sink: (hostId: string, event: RunEvent) => void): (() => void) => {
      remoteEventSinkRef.current = sink;
      return () => {
        if (remoteEventSinkRef.current === sink)
          remoteEventSinkRef.current = null;
      };
    },
    [],
  );
  const [remotePairOpen, setRemotePairOpen] = useState(false);
  const [remotePairBusy, setRemotePairBusy] = useState(false);
  const [remotePairError, setRemotePairError] = useState("");
  /** 网页版退回的页内浮层用；桌面端由主进程另开一个独立窗口，这里保持 null。 */
  const [remoteDesktopHost, setRemoteDesktopHost] = useState<RemoteHostView | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [detail, setDetail] = useState<WorkspaceDetail | null>(null);
  /** 质量闸门正在评估/打包：质量弹窗里的按钮在此期间不能重入。 */
  const [qualityBusy, setQualityBusy] = useState(false);
  const [liveRuns, setLiveRuns] = useState<Record<string, LiveRun>>({});
  /**
   * 每个会话最近一次运行的「卡点轨迹」。由 handleEvent 归约，面板只负责画。
   * 只按非流式事件更新：`message.delta` 一秒几十条，进这里会把渲染打到掉帧。
   */
  const [trails, setTrails] = useState<Record<string, RunTrail>>({});
  const [trailOpen, setTrailOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [activeRuns, setActiveRuns] = useState<Record<string, boolean>>({});
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  /** 模型调用静默提醒：按会话记最近一次，收到新的运行事件或用户选择后清掉。 */
  const [modelWaits, setModelWaits] = useState<
    Record<string, ModelWaitNotice>
  >({});
  const [runErrors, setRunErrors] = useState<Record<string, string>>({});
  const [notices, setNotices] = useState<NoticeEntry[]>([]);
  const [noticesOpen, setNoticesOpen] = useState(false);
  /** 「产出质量」裁决面板：入口在顶栏三个点菜单里，不再是通知中心的页签。 */
  const [qualityOpen, setQualityOpen] = useState(false);
  const [view, applyView] = useState<MainView>("chat");
  /**
   * 左下角「全局会话」页里选中的会话。与当前打开的会话分开：在这里选会话只是
   * 缩小检索范围，不应真的把主视图切走。
   */
  const [librarySessionId, setLibrarySessionId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /**
   * 「该填密钥了」的一次性聚焦信号：点发送因缺密钥被拦下时递增，
   * 模型页据此把光标放到缺密钥那一行（见 `ModelPanel` 的 `focusMissingKeyAt`）。
   */
  const [keyFocusAt, setKeyFocusAt] = useState(0);
  /** Ctrl+K 命令面板。打开时它自己接管键盘，Esc 由 useEscapeClose 的栈负责。 */
  const [commandOpen, setCommandOpen] = useState(false);
  /**
   * 首启引导的「不再提示」标记。初值直接读本地存储，所以配好 Key 之前就跳过的
   * 机器，下次启动不会再弹一次。
   */
  const [onboardingSkipped, setOnboardingSkipped] = useState(() =>
    readOnboardingSkipped(),
  );
  /**
   * 本窗口第一次拿到设置时的 `hasKey` 快照。引导是否出现只认这个值：
   * 用户在第一步配好 Key 之后它仍然是 false，第 2、3 步才留得住。
   */
  const onboardingKeyAtStartRef = useRef<boolean | null>(null);
  const [onboardingKeyAtStart, setOnboardingKeyAtStart] = useState<
    boolean | null
  >(null);
  const [onboardingRunning, setOnboardingRunning] = useState(false);
  const [settingsFocus, setSettingsFocus] = useState<SettingsFocus>(null);

  /**
   * 所有切换主视图的地方都走这里：先收起设置弹框，再换视图。
   *
   * 设置弹框是整屏遮罩（`.modal-backdrop` 是 `inset: 0`），盖在页面上时新页面
   * 其实已经渲染出来了，用户只看到原来那块设置面板，表现就是「点了没进新页面」。
   * 而这种「点了」的入口有几十个：侧栏底栏、命令行面板、通知、复盘/自检/导入
   * 后回会话…… 逐个改调用点一定会漏（复盘页签里的历史会话曾直接
   * `openSessionById`，根本没关弹窗）。所以把条件放在唯一的 state 写入处：
   * 不论谁调、目标是不是当前页，都先收弹窗。
   *
   * 反过来也安全：后台事件不直接切视图（一轮跑完靠 `activeRuns` 与会话内容
   * 回到会话，不重新 `setView`），不会在用户看设置时莫名把弹框关掉。
   */
  const setView = useCallback((next: MainView) => {
    setSettingsOpen(false);
    setSettingsFocus(null);
    applyView(next);
  }, []);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [workspaceDialogOpen, setWorkspaceDialogOpen] = useState(false);
  /**
   * 工作区导出/导入对话框：null 表示关闭。带着要导出的那个工作区，
   * 因为可以从列表里任意一行导出，不只是当前打开的那个。
   */
  const [packDialog, setPackDialog] = useState<{
    mode: "export" | "import";
    workspacePath: string | null;
    workspaceName: string | null;
  } | null>(null);
  /**
   * 任务资源抽屉：null 表示关闭，否则是当前分类。工作区文件、相关链接、可用
   * 工具、会话记录和本次产出的文件共用这一个抽屉，切换分类不用另开面板。
   */
  const [resourcesTab, setResourcesTab] = useState<ResourceTab | null>(null);
  /** File the抽屉 should preview right away, set by an answer's change bar. */
  const [artifactSeed, setArtifactSeed] = useState<{
    path: string;
    key: number;
  } | null>(null);
  const artifactSeedKey = useRef(0);
  /**
   * 正文里点中的本机路径（工作区相对）。与 `artifactSeed` 分开放：一个来自
   * 「改动」分类、一个来自「文件」分类，两者互不覆盖，切换时各自落位。
   */
  const [fileSeed, setFileSeed] = useState<{
    path: string;
    key: number;
  } | null>(null);
  const fileSeedKey = useRef(0);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  /**
   * 待确认的指令删除。会话是一条时间线：删掉一条指令，它之后的回答就失去了
   * 所问的问题，所以确认框先把「会连带删掉多少条」算好再问。
   */
  const [pendingInstructionDelete, setPendingInstructionDelete] = useState<{
    sessionId: string;
    messageId: string;
    removing: number;
    preview: string;
  } | null>(null);
  const [deletingInstruction, setDeletingInstruction] = useState(false);
  /** 顶栏资源条点开的详情弹框。 */
  const [resourceDialogOpen, setResourceDialogOpen] = useState(false);
  const [scheduleRevision, setScheduleRevision] = useState(0);
  /** 全量待办视图的刷新信号：任何会话的待办变化都会自增。 */
  const [todosRevision, setTodosRevision] = useState(0);
  /** 用户画像的刷新信号：运行中模型主动补充条目后，面板要立刻看见。 */
  const [userProfileRevision, setUserProfileRevision] = useState(0);
  /** 左下角「定时」角标：所有会话里启用中的定时任务数。 */
  const [scheduledCount, setScheduledCount] = useState(0);
  const [scheduleSeed, setScheduleSeed] = useState<{
    content: string;
    todoId?: string;
    /** 发起这条种子的会话；切换会话后不该把旧会话的待办带进新会话的定时面板。 */
    sessionId?: string;
  } | null>(null);
  const [composerSeed, setComposerSeed] = useState<{
    key: number;
    text: string;
  } | null>(null);
  const [sessionHasMore, setSessionHasMore] = useState(false);
  /**
   * 以搜索命中为锚的窗口后面还有正文：底部给一个「加载更新消息」。
   * 记着是哪个会话的窗口，切走或换成最新一页就不会把旧会话的状态带过来。
   */
  const [sessionNewer, setSessionNewer] = useState<{
    sessionId: string;
    hasNewer: boolean;
  }>({ sessionId: "", hasNewer: false });
  const sessionHasNewer =
    sessionNewer.hasNewer && session?.id === sessionNewer.sessionId;
  /** Runs whose steps a dialogue page left out; each loads when its box opens. */
  const [pendingProcesses, setPendingProcesses] = useState<
    SessionProcessSummary[]
  >([]);
  /**
   * 仍然活着的长驻进程（全量）。进程跟着 Pilot 活，不跟着某一轮对话，
   * 所以这里不随会话切换清空；显示时按工作区限定范围（见 `visibleProcesses`）。
   */
  const [runningProcesses, setRunningProcesses] = useState<
    RunningProcessSummary[]
  >([]);
  /** 正在关闭的进程 id：按钮置灰，避免连点两次。 */
  const [closingProcess, setClosingProcess] = useState<string | null>(null);
  /**
   * 进程条显示的是**当前工作区**里活着的进程，不只是本会话：切会话不会让之前启动
   * 的 dev server 从界面上消失（那看起来就像「程序被关掉了」）；但跨工作区互相
   * 看不见，否则 A 工作区的会话顶部会列着 B 工作区的服务，关掉它会打断另一边。
   * 同一工作区内的排序把本会话的排在前面，因为那几条最可能是用户此刻要关的。
   */
  const visibleProcesses = useMemo(
    () =>
      orderProcessesForSession(
        scopeProcessesToWorkspace(
          runningProcesses,
          sessions,
          activeWorkspace,
          session?.id ?? null,
        ),
        session?.id ?? null,
      ),
    [runningProcesses, sessions, activeWorkspace, session],
  );
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [companionOpen, setCompanionOpen] = useState(false);
  /** A phone waiting for this window to allow or reject the connection. */
  const [pairRequest, setPairRequest] = useState<CompanionPairRequest | null>(
    null,
  );
  const [booted, setBooted] = useState(false);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [fatal, setFatal] = useState<string | null>(null);
  const [version, setVersion] = useState("");
  const [platform, setPlatform] = useState("");
  /**
   * 同一个面板跑在两个宿主里：桌面端有自己的窗口（含右上角最小化/最大化/关闭），
   * `pilot serve` 只是在浏览器标签页里。顶栏要为原生按钮留的空白、以及全屏
   * 要走哪条路，都得按这个标识决定，不能按平台名猜。
   */
  const [host, setHost] = useState<HostKind>("desktop");
  /** 浏览器的全屏状态。桌面端没有这条入口，所以永远保持 false。 */
  const [fullscreen, setFullscreen] = useState(false);
  const [update, setUpdate] = useState<UpdateState>(INITIAL_UPDATE);
  // 升级中关窗被主进程拦下时收到的提醒；带时间戳，重复点关闭键也要能再推一次弹框。
  const [updateAttention, setUpdateAttention] = useState<{
    phase: "downloading" | "installing";
    at: number;
  } | null>(null);
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);
  const [changesOpen, setChangesOpen] = useState(false);
  /** 观察者面板盯着的会话。旁路只读：不改当前会话，也不往它写消息。 */
  const [observer, setObserver] = useState<{
    sessionId: string
    title: string
    /** 从工作区右键「问答」打开时带上：sessionId 留空，靠工作区路径找锚点。 */
    workspacePath?: string
    /** 打开时预选的范围；从工作区打开固定停在「整个工作区」。 */
    scope?: "run" | "session" | "workspace"
    /** 从某一轮下方的「观察记录」入口或续接上一次对话打开时带上：那一轮运行的 id。 */
    runId?: string
    /** 打开时恢复到问答列表里的观察记录（那一轮已经问过的问答，按时间正序）。 */
    records?: ObserverRecord[]
  } | null>(null);
  /** 工作区右键「问答」：观察者以整个工作区为范围打开，不切当前会话。 */
  const openWorkspaceObserver = useCallback(
    (workspace: { path: string; name: string }) => {
      setObserver({
        sessionId: "",
        title: workspace.name,
        workspacePath: workspace.path,
        scope: "workspace",
      });
    },
    [],
  );
  const closeObserver = useCallback(() => setObserver(null), []);
  /**
   * 右下角小卡通被右键收起后置为 true：小卡通不再显示，改在窗口右缘
   * 留一条拉出按钮，点它把小卡通拉回来。只在本次运行内记住，不落盘。
   */
  const [observerFabCollapsed, setObserverFabCollapsed] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewReportOpen, setReviewReportOpen] = useState(false);
  const [handingOff, setHandingOff] = useState(false);

  const activeSessionRef = useRef<string | null>(null);
  const activeWorkspaceRef = useRef<string | null>(null);
  /**
   * 「刷新某工作区会话列表」与「切到某会话」的出口。
   *
   * `handleEvent` 定义在它们之前（事件归约是热点路径，不想为了两个 case 把它
   * 排到最后），所以用 ref 转发：这两个动作依赖 sessions / 工作区等 state，
   * 直接引用会拿到首次渲染时的闭包。
   */
  const refreshSessionsRef = useRef<((workspacePath: string) => Promise<void>) | null>(null);
  /**
   * 远程主机列表的刷新出口。资源上报每分钟到一次，`handleEvent` 要能用它；
   * 与 `refreshSessionsRef` 同理，定义在事件归约之后，靠 ref 转发。
   */
  const refreshRemoteHostsRef = useRef<(() => Promise<RemoteHostView[]>) | null>(null);
  /** 反向对端列表的刷新出口（`companion.changed` 事件用）。 */
  const refreshRemoteReversePeersRef = useRef<(() => Promise<void>) | null>(null);
  /** 移动端配对列表的刷新出口（`companion.changed` 事件用）。 */
  const refreshCompanionPhonesRef = useRef<(() => Promise<void>) | null>(null);
  const openSessionRef = useRef<((sessionId: string) => void) | null>(null);
  /**
   * 「跑完了但用户没在看」的标记动作。`handleEvent` 定义在它前面，所以同样用
   * ref 转发：标记要用当下的 activeSessionRef 与 setSessions，不能拿首渲染的闭包。
   */
  const markUnreadRef = useRef<
    ((sessionId: string, signal: "completed" | "failed") => Promise<void>) | null
  >(null);
  /** 每个工作区每次启动只预览一次快照覆盖范围，不重复走目录。 */
  const previewedWorkspacesRef = useRef<Set<string>>(new Set());
  const composerSeedKeyRef = useRef(0);
  const sessionRef = useRef<Session | null>(null);
  /** 上一份已加载完的会话：切换期间继续显示它，避免整块闪成「载入会话…」。 */
  const lastSessionRef = useRef<Session | null>(null);
  const pendingProcessesRef = useRef<SessionProcessSummary[]>([]);
  /**
   * Steps the reader already opened, per session and per run, with the dialogue
   * message each run follows. Reopening a conversation restores the boxes that
   * were already read instead of replacing them with "not loaded yet"; the
   * anchor decides where they go, so a run whose question is no longer on
   * screen stays in the earlier history rather than piling up above the window.
   */
  const loadedRuns = useRef(new Map<string, Map<string, CachedRun>>());
  const sessionHasMoreRef = useRef(false);
  const sessionNewerRef = useRef<{ sessionId: string; hasNewer: boolean }>({
    sessionId: "",
    hasNewer: false,
  });
  const sessionSeq = useRef<Record<string, number>>({});
  const detailSeq = useRef(0);
  const sessionsSeq = useRef<Record<string, number>>({});
  const noticeSeq = useRef(0);
  const memoryNoticeAt = useRef(0);
  const profileNoticeAt = useRef(0);
  const userProfileNoticeAt = useRef(0);
  // Streaming deltas arrive per token. Buffering them into one state update per
  // animation frame avoids re-rendering the whole transcript for every token.
  const pendingDeltas = useRef(
    new Map<
      string,
      { sessionId: string; runId: string; text: string; reasoning: string }
    >(),
  );
  const deltaFrame = useRef<number | null>(null);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  /**
   * 从会话的观察记录里挑出某一轮的问答，按提问先后排好给面板恢复对话。
   * runId 省略时取最近一条记录所属的那一轮（落盘时最近的在前）。
   */
  const observerRecordsForRun = useCallback(
    (target: Session | null, runId?: string): ObserverRecord[] => {
      const all = target?.observerRecords ?? [];
      if (all.length === 0) return [];
      const anchor = runId ?? all[0]?.runId ?? '';
      return all
        .filter((record) => record.runId === anchor)
        .sort((left, right) => left.askedAt.localeCompare(right.askedAt));
    },
    [],
  );
  /** 侧栏、小卡通入口：开面板时续上最近一轮问过的对话，关掉再开不丢。 */
  const openObserver = useCallback(
    (sessionId: string, title: string) => {
      const current = sessionRef.current;
      const records =
        current && current.id === sessionId ? observerRecordsForRun(current) : [];
      const last = records[records.length - 1];
      setObserver({
        sessionId,
        title,
        ...(records.length > 0 ? { runId: records[0]?.runId ?? '', records } : {}),
        ...(last ? { scope: last.scope } : {}),
      });
    },
    [observerRecordsForRun],
  );
  /** 点开某一轮下方的「观察记录」：恢复那一轮的观察者对话，不切当前会话。 */
  const openObserverRecord = useCallback(
    (sessionId: string, title: string, runId: string) => {
      const current = sessionRef.current;
      const records =
        current && current.id === sessionId ? observerRecordsForRun(current, runId) : [];
      const last = records[records.length - 1];
      setObserver({
        sessionId,
        title,
        runId,
        records,
        ...(last ? { scope: last.scope } : {}),
      });
    },
    [observerRecordsForRun],
  );
  /** 观察者问答落盘后立刻并进当前会话：该轮下方的「观察记录」入口不用刷新就出现。 */
  const onObserverRecorded = useCallback(
    (sessionId: string) => (record: ObserverRecord) => {
      setSession((previous) =>
        previous && previous.id === sessionId
          ? {
              ...previous,
              observerRecords: [
                record,
                ...(previous.observerRecords ?? []).filter((item) => item.id !== record.id),
              ],
            }
          : previous,
      );
    },
    [],
  );

  useEffect(() => {
    if (session) lastSessionRef.current = session;
  }, [session]);

  useEffect(() => {
    pendingProcessesRef.current = pendingProcesses;
  }, [pendingProcesses]);

  const setSessionHasMoreBoth = useCallback((value: boolean) => {
    sessionHasMoreRef.current = value;
    setSessionHasMore(value);
  }, []);

  const setSessionHasNewerFor = useCallback(
    (sessionId: string, hasNewer: boolean) => {
      sessionNewerRef.current = { sessionId, hasNewer };
      setSessionNewer({ sessionId, hasNewer });
    },
    [],
  );

  /**
   * 界面上唯一的提示出口：只写铃铛历史，不弹任何浮层。
   *
   * 以前每条提示同时弹一个右下角的 toast，它固定在 `bottom: 18px`，正好盖住
   * 设置弹窗的保存按钮，而且瞬时消失的内容离开座位就看不到了。现在所有提示
   * 都留在这份有上限的历史里；第 4 个参数给出「去哪看」，铃铛里那一条就变成
   * 可点击的跳转（见 `openNoticeTarget`）。
   */
  const notify = useCallback(
    (
      message: string,
      level: NoticeLevel = "info",
      source: NoticeSource = "app",
      target?: NoticeTarget,
    ) => {
      setNotices((previous) =>
        pushNotice(previous, {
          id: ++noticeSeq.current,
          message,
          level,
          at: Date.now(),
          source,
          read: false,
          ...(target ? { target } : {}),
        }),
      );
    },
    [],
  );

  const markAllNoticesRead = useCallback(
    () => setNotices((previous) => markAllNoticesReadIn(previous)),
    [],
  );

  const clearNotices = useCallback(() => setNotices([]), []);

  const showError = useCallback(
    (message: string) => notify(stripIpcWrapper(message), "error"),
    [notify],
  );

  /**
   * 远程桌面插件只在开发版发放：产品化版不给出入口（即使对端是开发版、已就绪）。
   */
  const remoteDesktopOpen = buildChannel === "dev";

  /**
   * 右键「远程桌面」：桌面端让主进程开一个可最小化的独立窗口（不挡主界面）；
   * 只有网页版（开不了应用窗口，桥返回 false）才退回主界面里的浮层。
   */
  const openRemoteDesktopWindow = useCallback(
    async (host: RemoteHostView) => {
      if (!remoteDesktopOpen) return;
      try {
        if (await window.pilot.openRemoteDesktop(host.id)) return;
      } catch (reason: unknown) {
        showError(reason instanceof Error ? reason.message : String(reason));
        return;
      }
      setRemoteDesktopHost(host);
    },
    [remoteDesktopOpen, showError],
  );

  /**
   * An answer's change bar opened the files area. A row also names the file it
   * stands for, so the drawer jumps straight to that preview.
   */
  const openArtifacts = useCallback(() => {
    setArtifactSeed(null);
    setResourcesTab("artifacts");
  }, []);

  const openArtifact = useCallback((artifact: SessionArtifact) => {
    artifactSeedKey.current += 1;
    setArtifactSeed({ path: artifact.path, key: artifactSeedKey.current });
    setResourcesTab("artifacts");
  }, []);

  /**
   * 回复里的本机路径被点中：换算成工作区相对路径，在任务资源的「文件」分类里
   * 落到它所在目录。绝对路径不在当前工作区时只提示，不做静默失败——文件树
   * 本来就列不出工作区之外的目录。
   */
  const openLocalPath = useCallback(
    (raw: string) => {
      const relative = toWorkspacePath(activeWorkspace, raw);
      if (!relative) {
        notify(t("这个路径不在当前工作区里，文件面板只能在工作区内定位"), "info");
        return;
      }
      fileSeedKey.current += 1;
      setFileSeed({ path: relative, key: fileSeedKey.current });
      setResourcesTab("files");
    },
    [notify, activeWorkspace],
  );

  /** 顶栏与侧栏是同一个入口：再点一次收起，和其他抽屉的手感一致。 */
  const toggleResources = useCallback((tab: ResourceTab) => {
    setResourcesTab((current) => (current === tab ? null : tab));
  }, []);

  /**
   * 左下角的「定时」角标要算所有会话，所以在定时任务变化时重新汇总一次：
   * 事件里只带一个 sessionId，阔不出其他会话的条数。
   */
  useEffect(() => {
    let cancelled = false;
    void window.pilot
      .allScheduledTasks()
      .then((groups) => {
        if (cancelled) return;
        setScheduledCount(
          groups.reduce(
            (sum, group) =>
              sum + group.tasks.filter((task) => task.enabled).length,
            0,
          ),
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [scheduleRevision]);

  /**
   * Answer the pending phone request. The dialog closes right away and the
   * main process decides whether the request was still open (it may have timed
   * out while the prompt was on screen).
   */
  const decidePairing = useCallback(
    (requestId: string, approved: boolean, role?: "host" | "client") => {
      setPairRequest((current) =>
        current && current.requestId === requestId ? null : current,
      );
      void window.pilot
        .companionPairDecision(requestId, approved, role)
        .then((answered) => {
          if (answered) return;
          notify(t("这个配对请求已失效，请让手机重新扫码。"), "warn");
        })
        .catch((error: unknown) => showError(errorMessage(error)));
    },
    [notify, showError],
  );

  const openSettings = useCallback((focus: SettingsFocus = null) => {
    setUpdateOpen(false);
    setSettingsFocus(focus);
    setSettingsOpen(true);
  }, []);

  /**
   * 关设置时把「这次要跳到哪一节」一起清掉。focus 是一次性意图：
   * 不清的话，从自愈通知进来过一次之后，以后每次点「设置」都会又跳到自愈记录。
   */
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsFocus(null);
  }, []);

  /**
   * 「需要填密钥」时的统一落点：切到「模型」页。
   * 密钥输入框不在设置弹框里（见模型页注释），把人带到设置弹框只会让他
   * 看到一个和密钥无关的面板，看起来就像「点发送莫名其妙弹了个设置框」。
   * （`setView` 自己会先收起设置弹框，这里不用再关一次。）
   */
  const openKeyEntry = useCallback(() => {
    setKeyFocusAt(Date.now());
    setView("models");
  }, [setView]);

  /**
   * 浏览器里没有原生窗口按钮，全屏只能走 Fullscreen API。必须由用户手势触发
   * （双击顶栏算手势，但还是可能被策略或 iframe 拒绝，要告诉用户而不是静默失败）。
   * 网页端标题栏最右放一颗全屏/退出全屏按钮，顶替桌面的原生最大化键；
   * 双击顶栏仍是同一条捷径，两处都走这一个函数。
   */
  const toggleFullscreen = useCallback(() => {
    const enter = document.fullscreenElement === null;
    const action = enter
      ? document.documentElement.requestFullscreen()
      : document.exitFullscreen();
    void action.catch((caught: unknown) => showError(errorMessage(caught)));
  }, [showError]);

  const checkForUpdates = useCallback(() => {
    window.pilot.updates
      .check()
      .then((next) => setUpdate(next))
      .catch((error) =>
        showError(t("检查更新失败：{v1}", { v1: errorMessage(error) })),
      );
  }, [showError]);

  const openUpdates = useCallback(() => {
    closeSettings();
    setUpdateOpen(true);
    checkForUpdates();
  }, [checkForUpdates, closeSettings]);

  const closeUpdates = useCallback(() => setUpdateOpen(false), []);

  const downloadUpdate = useCallback(() => {
    window.pilot.updates
      .download()
      .then((next) => setUpdate(next))
      .catch((error) =>
        showError(t("下载更新失败：{v1}", { v1: errorMessage(error) })),
      );
  }, [showError]);

  const installUpdate = useCallback(() => {
    window.pilot.updates
      .install()
      .catch((error) =>
        showError(t("安装更新失败：{v1}", { v1: errorMessage(error) })),
      );
  }, [showError]);

  /**
   * 「空闲重启」：有任务在跑时不打断它，等全部结束后由主进程自动安装。
   * 立即空闲时主进程会直接开始安装，这里仍然先把排定状态写回界面。
   */
  const installUpdateWhenIdle = useCallback(() => {
    window.pilot.updates
      .installWhenIdle()
      .then((next) => setUpdate(next))
      .catch((error) =>
        showError(t("安装更新失败：{v1}", { v1: errorMessage(error) })),
      );
  }, [showError]);

  const cancelIdleInstall = useCallback(() => {
    window.pilot.updates
      .cancelInstallWhenIdle()
      .then((next) => setUpdate(next))
      .catch((error) =>
        showError(t("取消空闲重启失败：{v1}", { v1: errorMessage(error) })),
      );
  }, [showError]);

  const isLightTheme = settings?.theme === "light";

  /**
   * 换主题：立刻切到另一档并写回设置。先同步改掉 `<html data-theme>`，不等
   * React 的下一次渲染；下面那个 effect 随后还会写一次同样的值，不冲突。
   */
  const toggleTheme = useCallback(async () => {
    if (!settings) return;
    const previous = settings.theme;
    const next = previous === "dark" ? "light" : "dark";
    document.documentElement.dataset["theme"] = next;
    setSettings((current) =>
      current ? { ...current, theme: next } : current,
    );
    try {
      await window.pilot.setTheme(next);
    } catch (caught) {
      document.documentElement.dataset["theme"] = previous;
      setSettings((current) =>
        current ? { ...current, theme: previous } : current,
      );
      showError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [settings, showError]);

  const loadSession = useCallback(
    async (sessionId: string): Promise<Session | null> => {
      const seq = (sessionSeq.current[sessionId] ?? 0) + 1;
      sessionSeq.current[sessionId] = seq;
      try {
        const page = await window.pilot.getSessionPage(
          sessionId,
          undefined,
          SESSION_PAGE_SIZE,
        );
        const next = page?.session ?? null;
        if (sessionSeq.current[sessionId] !== seq) return next;
        if (activeSessionRef.current === sessionId) {
          const previous = sessionRef.current;
          const sameSession = Boolean(
            next && previous && previous.id === next.id,
          );
          let messages = next?.messages ?? [];
          if (next && sameSession && previous) {
            // Keep messages the user has already paged in, then apply the
            // refreshed newest page. Map preserves the older-first order.
            const merged = new Map(
              previous.messages.map((message) => [message.id, message]),
            );
            for (const message of next.messages)
              merged.set(message.id, message);
            messages = [...merged.values()];
          }
          // Put the steps the reader already opened back in place, so returning
          // to a conversation shows the same execution boxes it showed when
          // they left. Only runs whose question is still in the window come
          // back; earlier ones stay in the history behind "load earlier".
          const cachedRuns = next
            ? loadedRuns.current.get(sessionId)
            : undefined;
          if (cachedRuns && cachedRuns.size > 0) {
            messages = restoreCachedRuns(messages, cachedRuns);
          }
          if (next) {
            setSession({ ...next, messages });
            if (!sameSession) setSessionHasMoreBoth(page?.hasMore ?? false);
            // 最新一页已经到会话末尾，没有「更新消息」可加载。
            setSessionHasNewerFor(sessionId, false);
          } else {
            setSession(null);
            setSessionHasMoreBoth(page?.hasMore ?? false);
          }
          // A run that stopped without an answer keeps a collapsed placeholder
          // where its own question is, so the box is the only thing left to
          // open. Runs that finished keep nothing: their answer is the result,
          // and one placeholder per turn is what buried the dialogue. A
          // different session must not inherit the previous one's placeholders.
          const loadedRunIds = runsWithSteps(messages);
          const reported = processPlaceholders(page?.processes ?? [], messages);
          setPendingProcesses((current) =>
            mergePendingProcesses(
              sameSession ? current : [],
              reported,
              loadedRunIds,
            ),
          );
          setSessionLoading(false);
        }
        if (page && !page.session) {
          // The store answered but has no such session any more. Show why instead
          // of quietly falling back to the start screen, which reads as "my
          // conversation turned into a new one".
          if (activeSessionRef.current === sessionId) {
            setSession(null);
            setSessionLoading(false);
            showError(t("这个会话已经不在本地了，可能已被删除或移入回收站"));
          }
          return null;
        }
        if (next) {
          setSessions((previous) => {
            const summary = summaryOf(next);
            return previous.some((entry) => entry.id === next.id)
              ? previous.map((entry) =>
                  entry.id === next.id ? summary : entry,
                )
              : [summary, ...previous];
          });
        }
        return next;
      } catch (caught) {
        if (activeSessionRef.current === sessionId) {
          setSessionLoading(false);
          showError(
            t("打开会话失败：{v1}", {
              v1: caught instanceof Error ? caught.message : String(caught),
            }),
          );
        }
        return null;
      }
    },
    [setSessionHasMoreBoth, setSessionHasNewerFor, showError],
  );

  const loadEarlier = useCallback(async (): Promise<boolean> => {
    const current = sessionRef.current;
    if (!current || loadingEarlier || !sessionHasMoreRef.current) return false;
    const first = current.messages[0];
    if (!first) return false;
    setLoadingEarlier(true);
    try {
      // Dialogue only: execution steps are huge and rarely why someone scrolls
      // back. Each skipped run comes back as a summary the box can expand into,
      // placed after its own question. The page is short by design, so one
      // scroll-up adds a few turns in transcript order instead of the rest of
      // the session at once.
      const page: SessionPage | null = await window.pilot.getSessionPage(
        current.id,
        first.id,
        EARLIER_DIALOGUE_LIMIT,
        { dialogue: true },
      );
      if (!page) return false;
      const current_ = sessionRef.current;
      if (!current_ || current_.id !== current.id) return false;
      const cachedRuns = loadedRuns.current.get(current.id);
      const existing = new Set(current_.messages.map((message) => message.id));
      const older = page.session.messages.filter(
        (message) => !existing.has(message.id),
      );
      const merged = [...older, ...current_.messages];
      // A run the reader opened before scrolling this far comes back as its
      // steps, not as another placeholder to click again.
      const restored =
        cachedRuns && cachedRuns.size > 0
          ? restoreCachedRuns(merged, cachedRuns)
          : merged;
      setSession({ ...current_, messages: restored });
      // Only runs whose steps are still missing - and that never produced an
      // answer - get a placeholder, so scrolling back never shows a box twice
      // and never stacks one grey box per turn above the reader's question.
      const loadedRunIds = runsWithSteps(restored);
      setPendingProcesses((previous) =>
        mergePendingProcesses(
          previous,
          processPlaceholders(page.processes ?? [], restored),
          loadedRunIds,
        ),
      );
      setSessionHasMoreBoth(page.hasMore);
      return page.session.messages.length > 0;
    } catch (caught) {
      notify(errorMessage(caught), "error");
      return false;
    } finally {
      setLoadingEarlier(false);
    }
  }, [loadingEarlier, notify, setSessionHasMoreBoth]);

  /**
   * 承接以搜索命中为锚的窗口：把窗口之后的一页正文接在下面。
   * 和 loadEarlier 同构，只是方向相反，锚点是窗口里最后一条消息。
   */
  const loadNewer = useCallback(async (): Promise<boolean> => {
    const current = sessionRef.current;
    if (!current || loadingNewer) return false;
    const known = sessionNewerRef.current;
    if (known.sessionId !== current.id || !known.hasNewer) return false;
    const last = current.messages[current.messages.length - 1];
    if (!last) return false;
    setLoadingNewer(true);
    try {
      const page: SessionPage | null = await window.pilot.getSessionPage(
        current.id,
        undefined,
        EARLIER_DIALOGUE_LIMIT,
        { dialogue: true, after: last.id },
      );
      if (!page) return false;
      const current_ = sessionRef.current;
      if (!current_ || current_.id !== current.id) return false;
      const existing = new Set(current_.messages.map((message) => message.id));
      const newer = page.session.messages.filter(
        (message) => !existing.has(message.id),
      );
      if (newer.length === 0) {
        setSessionHasNewerFor(current.id, false);
        return false;
      }
      const merged = [...current_.messages, ...newer];
      const cachedRuns = loadedRuns.current.get(current.id);
      const restored =
        cachedRuns && cachedRuns.size > 0
          ? restoreCachedRuns(merged, cachedRuns)
          : merged;
      setSession({ ...current_, messages: restored });
      const loadedRunIds = runsWithSteps(restored);
      setPendingProcesses((previous) =>
        mergePendingProcesses(
          previous,
          processPlaceholders(page.processes ?? [], restored),
          loadedRunIds,
        ),
      );
      setSessionHasNewerFor(current.id, page.hasNewer ?? false);
      return true;
    } catch (caught) {
      notify(errorMessage(caught), "error");
      return false;
    } finally {
      setLoadingNewer(false);
    }
  }, [loadingNewer, notify, setSessionHasNewerFor]);

  /** Load one run's execution steps when its placeholder expands. */
  const loadProcess = useCallback(
    async (runId: string): Promise<boolean> => {
      const current = sessionRef.current;
      if (!current) return false;
      try {
        const messages = await window.pilot.getSessionProcess(
          current.id,
          runId,
        );
        if (sessionRef.current?.id !== current.id) return false;
        if (messages.length === 0) {
          notify(t("这一轮的执行过程已经不在会话记录里了。"), "warn");
          return false;
        }
        // Remember the steps so switching away and back does not turn this box
        // into "not loaded" again. Oldest runs fall off once a session keeps
        // more than the cap, so the cache cannot grow without bound.
        const afterId = pendingProcessesRef.current.find(
          (entry) => entry.runId === runId,
        )?.afterId;
        const perSession =
          loadedRuns.current.get(current.id) ?? new Map<string, CachedRun>();
        perSession.delete(runId);
        perSession.set(runId, { ...(afterId ? { afterId } : {}), messages });
        while (perSession.size > LOADED_RUN_CACHE_SIZE) {
          const oldest = perSession.keys().next().value;
          if (!oldest) break;
          perSession.delete(oldest);
        }
        loadedRuns.current.set(current.id, perSession);
        setSession((previous) =>
          previous && previous.id === current.id
            ? {
                ...previous,
                messages: insertProcessMessages(
                  previous.messages,
                  messages,
                  afterId,
                ),
              }
            : previous,
        );
        setPendingProcesses((previous) =>
          previous.filter((entry) => entry.runId !== runId),
        );
        return true;
      } catch (caught) {
        notify(errorMessage(caught), "error");
        return false;
      }
    },
    [notify],
  );

  /**
   * 用户点进程条上的关闭：主进程会终止进程树，并把它作为一条备注交给下一轮
   * （本轮还在跑就塞进下一步的消息流），所以智能体不用自己发现端口没了。
   */
  const closeProcess = useCallback(
    async (processId: string): Promise<void> => {
      if (closingProcess) return;
      // 按启动它的会话去关：进程条现在跨会话可见，用当前会话的 id 会被主进程
      // 当成「别的会话的进程」拒绝。
      const target = runningProcesses.find(
        (process) => process.processId === processId,
      );
      setClosingProcess(processId);
      try {
        const remaining = await window.pilot.stopProcess(
          processId,
          target?.sessionId || undefined,
        );
        setRunningProcesses(remaining);
      } catch (caught) {
        notify(errorMessage(caught), "error");
      } finally {
        setClosingProcess(null);
      }
    },
    [closingProcess, notify, runningProcesses],
  );

  const loadDetail = useCallback(
    async (workspacePath: string): Promise<void> => {      const seq = ++detailSeq.current;
      try {
        const next = await window.pilot.getWorkspaceDetail(workspacePath);
        if (detailSeq.current !== seq) return;
        if (activeWorkspaceRef.current !== workspacePath) return;
        setDetail(next);
        setWorkspaces((previous) => {
          if (
            previous.some((workspace) => workspace.path === next.workspace.path)
          ) {
            return previous.map((workspace) =>
              workspace.path === next.workspace.path
                ? next.workspace
                : workspace,
            );
          }
          return [next.workspace, ...previous];
        });
      } catch {
        // The detail panel is best-effort; the conversation remains usable.
        // 切到别的工作区后旧详情不能留在面板里，失败的这一份直接清空。
        if (
          detailSeq.current === seq &&
          activeWorkspaceRef.current === workspacePath
        )
          setDetail(null);
      }
    },
    [],
  );

  const refreshSessions = useCallback(
    async (workspacePath: string): Promise<void> => {
      const seq = (sessionsSeq.current[workspacePath] ?? 0) + 1;
      sessionsSeq.current[workspacePath] = seq;
      try {
        const list = await window.pilot.listSessions(workspacePath);
        if (sessionsSeq.current[workspacePath] !== seq) return;
        // 只换「本工作区自己的 + 它下面 TASK-* 任务目录的」，判定看
        // parentWorkspacePath 而不是路径前缀：`E:\code\CMCC` 与
        // `E:\code\CMCC\xxx-workspace` 同时是独立工作区时，前缀比较会在父工作区
        // 刷新时把兄弟工作区的会话整批剔掉，侧栏那一组随之消失。
        setSessions((previous) =>
          replaceWorkspaceSessions(previous, workspacePath, list),
        );
      } catch {
        // Sidebar refresh is best-effort.
      }
    },
    [],
  );
  // 事件路径（会话工具改名、导入工作区包）通过 ref 调它。
  refreshSessionsRef.current = refreshSessions;

  const refreshAllSessions = useCallback(
    async (list: WorkspaceSummary[]): Promise<void> => {
      await Promise.all(
        list.map((workspace) => refreshSessions(workspace.path)),
      );
    },
    [refreshSessions],
  );

  /**
   * 回退能救回什么，取决于快照实际覆盖到哪些文件；而单次快照的大小预算会把大
   * 目录整块排除。打开工作区时先算一次（只读、带时间预算），只在真的有目录进
   * 不去时才提示。延后两秒再走，避免和会话加载争主进程。
   */
  const previewWorkspaceCoverage = useCallback(
    (workspacePath: string) => {
      if (previewedWorkspacesRef.current.has(workspacePath)) return;
      previewedWorkspacesRef.current.add(workspacePath);
      window.setTimeout(() => {
        window.pilot
          .previewCheckpoints(workspacePath)
          .then((preview) => {
            if (preview.omittedDirs.length === 0) return;
            const names = preview.omittedDirs.map((dir) => dir.path).join("、");
            notify(
              preview.truncated
                ? t(
                    "只扫描了工作区的一部分，已扫到的 {v1} 等目录不会进入回退点；回退时不会恢复它们，可在回退点面板里跳过。",
                    { v1: names },
                  )
                : t(
                    "工作区里有 {v1} 个目录不会进入回退点：{v2}。回退时不会恢复它们，可在回退点面板里跳过。",
                    { v1: String(preview.omittedDirs.length), v2: names },
                  ),
              "warn",
            );
          })
          .catch(() => undefined);
      }, 1500);
    },
    [notify],
  );

  const applyBootstrap = useCallback(
    (data: BootstrapData) => {
      if (
        applyLocaleSetting(
          data.settings.locale,
          data.settings.systemLocale ? [data.settings.systemLocale] : undefined,
        )
      ) {
        // First boot after a language change (or an OS change while following
        // the system): re-import modules so module-level labels use the new
        // language. The chosen locale is cached, so this reload happens once.
        window.location.reload();
        return;
      }
      setSettings(data.settings);
      setEvolutionEnabled(data.evolution);
      setBuildChannel(data.channel);
      if (onboardingKeyAtStartRef.current === null) {
        // 只记第一次：之后切工作区、重跑 bootstrap 都不该重置这个快照。
        onboardingKeyAtStartRef.current = data.settings.hasKey;
        setOnboardingKeyAtStart(data.settings.hasKey);
      }
      setWorkspaces(data.workspaces);
      setSessions(data.sessions);
      setActiveWorkspace(data.activeWorkspace);
      setActiveSessionId(data.activeSession);
      activeWorkspaceRef.current = data.activeWorkspace;
      activeSessionRef.current = data.activeSession;
      setSession(null);
      setSessionHasMoreBoth(false);
      setDetail(null);
      // 远程登记表只随启动读一次：主机连接由主进程启动时自动建立，
      // 这里拿的是当时的状态；之后每次变化由 `remote.changed` 推送刷新。
      void window.pilot
        .remoteHosts()
        .then((list) => setRemoteHosts(list))
        .catch(() => undefined);
      void window.pilot
        .remoteReversePeers()
        .then((list) => setRemoteReversePeers(Array.isArray(list) ? list : []))
        .catch(() => undefined);
      void window.pilot
        .companionStatus()
        .then((status) => setCompanionPhones(Array.isArray(status?.phones) ? status.phones : []))
        .catch(() => undefined);
      setLiveRuns({});
      setActiveRuns({});
      setApprovals([]);
      setModelWaits({});
      setRunErrors({});
      setSessionLoading(Boolean(data.activeSession));
      setFocusMessageId(null);
      setChangesOpen(false);
      setVersion(data.version);
      setPlatform(data.platform);
      setHost(data.host);
      if (data.activeWorkspace) void loadDetail(data.activeWorkspace);
      if (data.activeSession) void loadSession(data.activeSession);
      else setSessionLoading(false);
      // 首屏拉一次正在跑的进程；之后的变更由 `process.changed` 推送。
      void window.pilot
        .listProcesses()
        .then((list) => setRunningProcesses(list))
        .catch(() => undefined);
      if (data.workspaces.length > 0) void refreshAllSessions(data.workspaces);
      if (data.activeWorkspace) previewWorkspaceCoverage(data.activeWorkspace);
    },
    [
      loadDetail,
      loadSession,
      previewWorkspaceCoverage,
      refreshAllSessions,
      setSessionHasMoreBoth,
    ],
  );

  useEffect(() => {
    let cancelled = false;
    window.pilot
      .bootstrap()
      .then((data) => {
        if (cancelled) return;
        applyBootstrap(data);
        setBooted(true);
      })
      .catch((error) => {
        if (cancelled) return;
        setFatal(errorMessage(error));
        setBooted(true);
      });
    return () => {
      cancelled = true;
    };
  }, [applyBootstrap]);

  /**
   * 默认工作区换了位置之后重拉一次全量状态：
   * 工作区路径、会话归属、沙箱根都变了，局部补一下会一半新一半旧。
   */
  const reloadAfterWorkspaceChange = useCallback(async () => {
    const data = await window.pilot.bootstrap();
    applyBootstrap(data);
  }, [applyBootstrap]);

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = window.pilot.updates.onState((next) => {
      if (!cancelled) setUpdate(next);
    });
    const unsubscribeAttention = window.pilot.updates.onAttention((next) => {
      if (!cancelled) setUpdateAttention({ phase: next.phase, at: Date.now() });
    });
    window.pilot.updates
      .state()
      .then((next) => {
        if (!cancelled) setUpdate(next);
      })
      .catch(() => {
        if (cancelled) return;
        setUpdate((previous) => ({
          ...previous,
          status: "error",
          message: t("无法读取更新状态，请稍后重试。"),
        }));
      });

    const timer = window.setTimeout(() => {
      window.pilot.updates
        .check()
        .then((next) => {
          if (cancelled) return;
          setUpdate(next);
          if (next.status === "available" && next.release) {
            notify(
              t("发现新版本 v{v1}，点这里查看。", { v1: next.release.version }),
              "info",
              "update",
              { kind: "update" },
            );
          }
        })
        .catch(() => undefined);
    }, 2500);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      unsubscribe();
      unsubscribeAttention();
    };
  }, [notify]);

  // Only two themes exist, so the stored value is painted as-is.
  useEffect(() => {
    document.documentElement.dataset["theme"] = settings?.theme ?? "dark";
  }, [settings?.theme]);

  useEffect(() => {
    document.documentElement.dataset["fontSize"] =
      settings?.fontSize ?? "standard";
  }, [settings?.fontSize]);

  useEffect(() => {
    document.documentElement.dataset["platform"] = platform;
  }, [platform]);

  // 窗口是否有 `titleBarOverlay` 画在网页之上（只有桌面主窗口有）：浮层靠这个
  // 属性拿到 `--window-controls-height`，把右上角让给系统按钮，代码里只看这一个
  // 标记，见 styles/01 的变量定义。
  useEffect(() => {
    document.documentElement.dataset["host"] = host;
  }, [host]);

  // 浏览器全屏是标签页级的：按 Esc、F11 或用户用浏览器菜单进出时不会走我们的
  // 双击处理，只能监听 `fullscreenchange` 才知道当前是不是全屏态。
  useEffect(() => {
    const sync = (): void => setFullscreen(Boolean(document.fullscreenElement));
    sync();
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  const flushPendingDeltas = useCallback(() => {
    if (deltaFrame.current !== null) {
      if (typeof cancelAnimationFrame === "function")
        cancelAnimationFrame(deltaFrame.current);
      deltaFrame.current = null;
    }
    const pending = pendingDeltas.current;
    if (pending.size === 0) return;
    const batch = [...pending.values()];
    pending.clear();
    // Functional updates from the same tick run in enqueue order, so a flush
    // triggered by a following tool/step event still lands before that event.
    setLiveRuns((previous) => {
      let next = previous;
      for (const delta of batch) {
        next = updateLive(next, delta.sessionId, delta.runId, (live) =>
          applyLiveDelta(live, delta),
        );
      }
      return next;
    });
  }, []);

  const queueDelta = useCallback(
    (
      sessionId: string,
      runId: string,
      kind: "text" | "reasoning",
      text: string,
    ) => {
      const key = `${sessionId}\u0000${runId}`;
      const pending = pendingDeltas.current;
      const entry = pending.get(key) ?? {
        sessionId,
        runId,
        text: "",
        reasoning: "",
      };
      if (kind === "text") entry.text += text;
      else entry.reasoning += text;
      pending.set(key, entry);
      if (deltaFrame.current === null) {
        deltaFrame.current =
          typeof requestAnimationFrame === "function"
            ? requestAnimationFrame(() => flushPendingDeltas())
            : window.setTimeout(() => flushPendingDeltas(), 16);
      }
    },
    [flushPendingDeltas],
  );

  const handleEvent = useCallback(
    (event: RunEvent) => {
      // Any non-delta event (a tool call, the next step, run end) must observe
      // the streamed text that preceded it, so flush synchronously first.
      if (event.type !== "message.delta" && event.type !== "reasoning.delta") {
        flushPendingDeltas();
      }
      // 卡点轨迹：正文增量不参与归约（一秒几十条），其余事件按会话累积一条。
      // 推理增量例外：它第一次到达时把阶段从「等模型」切成「模型推理中」，
      // 之后 increments 由 run-trail 自己判掉，不会每条都触发重画。
      if (event.type !== "message.delta") {
        const sessionId = "sessionId" in event ? event.sessionId : "";
        if (sessionId) {
          setTrails((previous) => {
            const updated = applyTrailEvent(
              previous[sessionId],
              event,
              Date.now(),
            );
            return updated ? { ...previous, [sessionId]: updated } : previous;
          });
        }
      }
      switch (event.type) {
        case "model.waiting": {
          const sessionId = event.sessionId;
          setModelWaits((previous) => ({
            ...previous,
            [sessionId]: {
              runId: event.runId,
              waitedMs: event.waitedMs,
              intervalMs: event.intervalMs,
              promptedAt: Date.now(),
            },
          }));
          return;
        }
        case "run.started": {
          const sessionId = event.sessionId;
          setActiveRuns((previous) => ({ ...previous, [sessionId]: true }));
          setModelWaits((previous) => omit(previous, sessionId));
          setRunErrors((previous) => omit(previous, sessionId));
          setLiveRuns((previous) => ({
            ...previous,
            [sessionId]: {
              ...emptyLiveRun(sessionId),
              runId: event.runId,
              startedAt: Date.now(),
            },
          }));
          setSessions((previous) =>
            previous.map((entry) =>
              entry.id === sessionId ? { ...entry, running: true } : entry,
            ),
          );
          void loadSession(sessionId);
          return;
        }
        case "step.started": {
          const sessionId = event.sessionId;
          setLiveRuns((previous) =>
            previous[sessionId]
              ? {
                  ...previous,
                  [sessionId]: { ...previous[sessionId]!, step: event.step },
                }
              : previous,
          );
          return;
        }
        case "message.started": {
          const sessionId = event.sessionId;
          setLiveRuns((previous) =>
            updateLive(previous, sessionId, event.runId, (live) => {
              // A message that starts after the answer was delivered is more work,
              // not a second answer: carry whatever it wrote into the process.
              // Freezing is off here because a truncated answer restarts the
              // message with its own prefix, and freezing now would strand the
              // continuation in the step box while the answer stayed cut short.
              const settled = live.answer
                ? settleLiveAnswer(live, `n-msg-${live.runId}-${live.step}`, {
                    freeze: false,
                  })
                : live;
              return {
                ...settled,
                content: "",
                reasoning: "",
                status: "running",
              };
            }),
          );
          return;
        }
        case "message.delta": {
          queueDelta(event.sessionId, event.runId, "text", event.text);
          return;
        }
        case "reasoning.delta": {
          queueDelta(event.sessionId, event.runId, "reasoning", event.text);
          return;
        }
        case "tool.call": {
          const sessionId = event.sessionId;
          setLiveRuns((previous) =>
            updateLive(previous, sessionId, event.runId, (live) => {
              if (live.tools.some((tool) => tool.id === event.call.id))
                return live;
              const tool = createToolView(event.call, event.risk);
              const reasoning = live.reasoning.trim() ? live.reasoning : "";
              // The message that wrote this text is over. Settle it before the
              // step box grows: a report stays the answer, a closing recap written
              // after it is carried into the process instead of replacing it, and a
              // rewritten outcome report (same `## 结果` heading) takes the slot so
              // the live view matches answerMessageIds.
              const settled = settleLiveAnswer(live, `n-${tool.id}`);
              // 报告之后若还有一长串调用，说明那段只是中途小结：与存储侧的
              // answerMessageIds 同一规则（阈值见 ui.ts 的 REPORT_CHECKPOINT_CALLS），
              // 把已冻结的答案退回过程框。
              const tracked = trackAnswerCall(live, settled, `n-${tool.id}`);
              // 思考在增量到达时就已经是步骤里的一步（appendLiveReasoning），
              // 这里只在异常路径没留下记录时补一条，否则同一步会渲染两行思考。
              const parts: ProcessPart[] = [...(tracked.parts ?? [])];
              if (
                reasoning &&
                !parts.some(
                  (part) =>
                    part.kind === "reasoning" && part.key === `r-${live.step}`,
                )
              ) {
                parts.push({
                  kind: "reasoning",
                  key: `r-${live.step}`,
                  text: reasoning,
                  at: tool.at,
                });
              }
              parts.push({
                kind: "tool" as const,
                key: tool.id,
                toolId: tool.id,
              });
              return {
                ...tracked,
                reasoning: "",
                processReasoning: reasoning
                  ? [...tracked.processReasoning, reasoning]
                  : tracked.processReasoning,
                tools: [...tracked.tools, tool],
                parts,
              };
            }),
          );
          return;
        }
        case "tool.approval_required": {
          const sessionId = event.sessionId;
          setLiveRuns((previous) =>
            updateLive(previous, sessionId, event.runId, (live) => {
              const exists = live.tools.some(
                (tool) => tool.id === event.call.id,
              );
              if (exists) {
                return {
                  ...live,
                  tools: live.tools.map((tool) =>
                    tool.id === event.call.id
                      ? { ...tool, status: "waiting" }
                      : tool,
                  ),
                };
              }
              const tool = {
                ...createToolView(event.call, event.risk),
                status: "waiting" as const,
              };
              const parts: ProcessPart[] = [
                ...(live.parts ?? []),
                { kind: "tool", key: tool.id, toolId: tool.id },
              ];
              return { ...live, tools: [...live.tools, tool], parts };
            }),
          );
          setApprovals((previous) =>
            previous.some((entry) => entry.callId === event.call.id)
              ? previous
              : [
                  ...previous,
                  {
                    callId: event.call.id,
                    runId: event.runId,
                    sessionId,
                    tool: event.call.name,
                    risk: event.risk,
                    arguments: event.call.arguments ?? {},
                    ...(event.expiresAt ? { expiresAt: event.expiresAt } : {}),
                  },
                ],
          );
          return;
        }
        case "tool.approval_resolved": {
          const sessionId = event.sessionId;
          setApprovals((previous) =>
            previous.filter((entry) => entry.callId !== event.callId),
          );
          setLiveRuns((previous) =>
            updateLive(previous, sessionId, event.runId, (live) => ({
              ...live,
              tools: live.tools.map((tool) =>
                tool.id === event.callId
                  ? {
                      ...tool,
                      status: event.approved ? "running" : "denied",
                      ...(event.reason ? { approvalReason: event.reason } : {}),
                    }
                  : tool,
              ),
            })),
          );
          return;
        }
        case "tool.result": {
          const sessionId = event.sessionId;
          setLiveRuns((previous) =>
            updateLive(previous, sessionId, event.runId, (live) => {
              const existing = live.tools.find(
                (tool) => tool.id === event.callId,
              );
              const updated = {
                ...(existing ?? {
                  id: event.callId,
                  name: event.name,
                  args: {},
                  risk: event.result.risk ?? inferRisk(event.name),
                  status: "running" as const,
                  at: new Date().toISOString(),
                }),
                status: event.result.ok ? ("ok" as const) : ("error" as const),
                result: event.result,
                durationMs: event.result.durationMs,
              };
              return {
                ...live,
                tools: existing
                  ? live.tools.map((tool) =>
                      tool.id === event.callId ? updated : tool,
                    )
                  : [...live.tools, updated],
                ...(existing
                  ? {}
                  : {
                      parts: [
                        ...(live.parts ?? []),
                        {
                          kind: "tool" as const,
                          key: updated.id,
                          toolId: updated.id,
                        },
                      ],
                    }),
              };
            }),
          );
          return;
        }
        case "context.compacted": {
          const sessionId = event.sessionId;
          setLiveRuns((previous) =>
            updateLive(previous, sessionId, event.runId, (live) => ({
              ...live,
              compacted: t(
                "上下文已压缩：整理 {v1} 条旧工具输出，移除 {v2} 条早期消息（约 {v3} tokens）。",
                {
                  v1: event.compactedResults,
                  v2: event.droppedMessages,
                  v3: event.estimatedTokens.toLocaleString(),
                },
              ),
            })),
          );
          return;
        }
        case "run.completed": {
          const sessionId = event.sessionId;
          setActiveRuns((previous) => omit(previous, sessionId));
          setApprovals((previous) =>
            previous.filter((entry) => entry.sessionId !== sessionId),
          );
          setSessions((previous) =>
            previous.map((entry) =>
              entry.id === sessionId ? { ...entry, running: false } : entry,
            ),
          );
          if (event.status !== "completed") {
            notify(
              event.status === "paused"
                ? t("任务已暂停，可随时从断点继续。")
                : event.status === "cancelled"
                  ? t("任务已停止。")
                  : event.status === "max_steps"
                    ? t("达到步数上限，任务已暂停。")
                    : t("Token 预算已用尽，任务已停止。"),
              event.status === "paused" ? "info" : "warn",
              "session",
              { kind: "session", sessionId },
            );
          }
          void (async () => {
            // 先落盘「待查看」再刷新列表：顺序反过来，刷新读到的还是没标记的旧值。
            // paused / cancelled 是用户自己停的，不算「完成待查看」；被步数或
            // 预算截断的那两种算「跑完但没成功」，要留一条失败待查看。
            const signal = unreadSignalForRunStatus(event.status);
            if (signal) {
              await markUnreadRef.current?.(sessionId, signal);
            }
            const next = await loadSession(sessionId);
            setLiveRuns((previous) => omit(previous, sessionId));
            setModelWaits((previous) => omit(previous, sessionId));
            setRunErrors((previous) => omit(previous, sessionId));
            const workspacePath =
              next?.workspacePath ?? activeWorkspaceRef.current;
            if (workspacePath) {
              void loadDetail(workspacePath);
              void refreshSessions(workspacePath);
            }
          })();
          return;
        }
        case "run.failed": {
          const sessionId = event.sessionId;
          notify(event.message, "error", "session", {
            kind: "session",
            sessionId,
          });
          setRunErrors((previous) => ({
            ...previous,
            [sessionId]: event.message,
          }));
          setActiveRuns((previous) => omit(previous, sessionId));
          setApprovals((previous) =>
            previous.filter((entry) => entry.sessionId !== sessionId),
          );
          setSessions((previous) =>
            previous.map((entry) =>
              entry.id === sessionId ? { ...entry, running: false } : entry,
            ),
          );
          void (async () => {
            await markUnreadRef.current?.(sessionId, "failed");
            const next = await loadSession(sessionId);
            setLiveRuns((previous) => omit(previous, sessionId));
            setModelWaits((previous) => omit(previous, sessionId));
            const workspacePath =
              next?.workspacePath ?? activeWorkspaceRef.current;
            if (workspacePath) {
              void loadDetail(workspacePath);
              void refreshSessions(workspacePath);
            }
          })();
          return;
        }
        case "queue.changed": {
          const sessionId = event.sessionId;
          setSessions((previous) =>
            previous.map((entry) =>
              entry.id === sessionId
                ? { ...entry, queueCount: event.queue.length }
                : entry,
            ),
          );
          if (activeSessionRef.current === sessionId) {
            setSession((previous) =>
              previous
                ? {
                    ...previous,
                    queue: event.queue,
                    queueCount: event.queue.length,
                  }
                : previous,
            );
          }
          return;
        }
        case "todos.changed": {
          const sessionId = event.sessionId;
          const todoCount = event.todos.filter(
            (todo) => todo.status === "pending",
          ).length;
          setTodosRevision((value) => value + 1);
          setSessions((previous) =>
            previous.map((entry) =>
              entry.id === sessionId ? { ...entry, todoCount } : entry,
            ),
          );
          if (activeSessionRef.current === sessionId) {
            setSession((previous) =>
              previous
                ? { ...previous, todos: event.todos, todoCount }
                : previous,
            );
          }
          return;
        }
        case "scheduled.changed": {
          // 定时任务可能属于别的会话：角标与全站视图都要跟着刷新，
          // 所以这里不再限定「当前会话」才自增。
          setScheduleRevision((value) => value + 1);
          return;
        }
        case "batches.changed": {
          // 批次由主进程推进；把最新计划写回当前会话，输入框上方的分批面板
          // 与圆点就能在下一次渲染时跟着变，而不必等整段会话重载。
          const sessionId = event.sessionId;
          const batches = event.batches;
          if (activeSessionRef.current === sessionId) {
            setSession((previous) =>
              previous ? { ...previous, batches } : previous,
            );
          }
          return;
        }
        case "remote.terminal": {
          // 内嵌终端的输出/退出：只交给当前挂着的那块 xterm 面板。
          remoteTerminalSinkRef.current?.(event.event);
          return;
        }
        case "remote.event": {
          // 被控端推来的远程会话运行事件：与手机端同源，只交给当前打开的
          // 那条远程会话视图，由它按 sessionId 过滤后增量渲染。
          remoteEventSinkRef.current?.(event.hostId, event.event);
          return;
        }
        case "remote.changed": {
          // 连接状态或一次新的资源采样到了：重拉列表，主机行上的「忙不忙」
          // 与顶部计数跟着变，不用等用户再点一次连接。
          void refreshRemoteHostsRef.current?.();
          return;
        }
        case "companion.changed": {
          // 别的 Pilot 在它那边打开/关闭了「反控」，或有移动端接入/断开：本机（被控端）的
          // 配对记录跟着变，重拉一次反向对端列表与移动端列表，管理面板与拓扑图立刻跟上。
          void refreshRemoteReversePeersRef.current?.();
          void refreshCompanionPhonesRef.current?.();
          return;
        }
        case "process.changed": {
          // 长驻进程的生命周期是 Pilot 的：启动、自然退出、用户关闭、退出清理
          // 都走这条推送，界面只负责重画进程条。
          setRunningProcesses(event.processes);
          return;
        }
        case "session.changed": {
          const sessionId = event.sessionId;
          // Apply the plan from the event immediately instead of waiting for
          // the full session reload, so the panel cannot flicker or vanish
          // while a run keeps updating it.
          if (event.plan !== undefined) {
            const plan = event.plan;
            setSessions((previous) =>
              previous.map((entry) =>
                entry.id === sessionId ? { ...entry, plan } : entry,
              ),
            );
            if (activeSessionRef.current === sessionId) {
              setSession((previous) =>
                previous ? { ...previous, plan } : previous,
              );
            }
          }
          void loadSession(sessionId).then((next) => {
            const workspacePath =
              next?.workspacePath ?? activeWorkspaceRef.current;
            if (workspacePath) void refreshSessions(workspacePath);
          });
          return;
        }
        case "workspace.changed": {
          // 手机端新建了工作区：只刷新工作区列表，不切换电脑端当前目录。
          void window.pilot
            .bootstrap()
            .then((data) => setWorkspaces(data.workspaces))
            .catch(() => undefined);
          return;
        }
        case "sessions.changed": {
          // 会话工具改了侧栏（新建/改名）或导入了工作区包：重读该工作区的列表。
          void refreshSessionsRef.current?.(event.workspacePath);
          return;
        }
        case "session.activated": {
          // 会话里说「切到那个会话」或「打开这个工作区」：真的把界面切过去，
          // 不只是改主进程的 activeSession（那样用户看到的是「没反应」）。
          openSessionRef.current?.(event.sessionId);
          return;
        }
        case "memory.changed": {
          if (activeWorkspaceRef.current !== event.workspacePath) return;
          void loadDetail(event.workspacePath);
          const now = Date.now();
          if (now - memoryNoticeAt.current > 4000) {
            memoryNoticeAt.current = now;
            notify(t("项目记忆已更新。"), "info", "app", { kind: "memory" });
          }
          return;
        }
        case "user-profile.changed": {
          // 画像条目只在两处变：用户自己改，或运行中模型认为某句话属于「这个人」
          // 而主动补充。后者发生在会话里，所以这里自增刷新信号并给一条可点的
          // 提醒；不弹浮层，设置入口不能被遮住。
          setUserProfileRevision((value) => value + 1);
          const now = Date.now();
          if (now - userProfileNoticeAt.current > 4000) {
            userProfileNoticeAt.current = now;
            notify(t("用户画像已更新。"), "info", "app", {
              kind: "user-profile",
            });
          }
          return;
        }
        case "profile.changed": {
          if (activeWorkspaceRef.current !== event.workspacePath) return;
          // 产品版没有进化页：画像变化不刷新详情，也不推「自我进化版本已更新」。
          if (!evolutionEnabled) return;
          void loadDetail(event.workspacePath);
          const now = Date.now();
          if (now - profileNoticeAt.current > 4000) {
            profileNoticeAt.current = now;
            notify(t("自我进化版本已更新。"), "info", "app", {
              kind: "settings",
            });
          }
          return;
        }
        case "evolution.changed": {
          if (activeWorkspaceRef.current !== event.workspacePath) return;
          // 产品版没有进化页：这条推送没有人会看，也不该触发一次工作区详情重读。
          if (!evolutionEnabled) return;
          void loadDetail(event.workspacePath);
          return;
        }
        case "settings.changed": {
          setSettings(event.settings);
          return;
        }
        case "notice": {
          // 后台任务的提示大多说到事、也说得出去哪看：定时任务→定时任务页，产出
          // 质量→裁决面板，进化/自检/自主优化→设置面板。映射写在数据层，那里
          // 只认 topic，不认识路由。
          // 产品版没有进化入口：进化类主题即使漏过主进程也不入铃铛。
          if (!evolutionEnabled && isEvolutionNoticeTopic(event.topic)) return;
          notify(
            event.message,
            event.level,
            "notice",
            noticeTargetForTopic(event.topic),
          );
          return;
        }
        case "companion.pair_request": {
          setPairRequest(event.request);
          return;
        }
        case "self-heal.proposed": {
          // 提案只在铃铛里留一条，不弹模态框：失败那一刻人往往正在看别的东西，
          // 一个必须处理才能继续的对话框是打断，不是帮助。诊断已经落盘，
          // 点通知去「设置 → 进化 → 自愈记录」，那里随时可以确认或忽略。
          // 产品版不给自愈入口，连通知都不投递。
          if (!evolutionEnabled) return;
          notify(
            t("这一轮失败了，Pilot 已给出修复方案，可在「设置 → 进化 → 自愈记录」里查看和确认。"),
            "warn",
            "notice",
            { kind: "self-heal" },
          );
          return;
        }
        case "companion.pair_resolved": {
          setPairRequest((current) =>
            current && current.requestId === event.requestId ? null : current,
          );
          if (!event.approved && event.reason)
            notify(event.reason, "warn", "session");
          return;
        }
      }
    },
    [
      evolutionEnabled,
      flushPendingDeltas,
      loadDetail,
      loadSession,
      notify,
      queueDelta,
      refreshSessions,
    ],
  );

  useEffect(() => window.pilot.onEvent(handleEvent), [handleEvent]);

  /**
   * 质量闸门的三个动作都回传整份 QualityState，直接写回 detail，
   * 不再二次请求：否则铃铛会闪一下旧分数。
   */
  const runQualityAction = useCallback(
    async (action: () => Promise<QualityState>): Promise<void> => {
      setQualityBusy(true);
      try {
        const next = await action();
        setDetail((previous) =>
          previous ? { ...previous, quality: next } : previous,
        );
      } catch (error) {
        notify(errorMessage(error), "error");
      } finally {
        setQualityBusy(false);
      }
    },
    [notify],
  );

  const onQualityEvaluate = useCallback(() => {
    const workspacePath = activeWorkspaceRef.current;
    if (!workspacePath) return;
    void runQualityAction(() => window.pilot.qualityEvaluate(workspacePath));
  }, [runQualityAction]);

  const onQualityDecide = useCallback(
    (candidateId: string, decision: "approve" | "reject") => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) return;
      void runQualityAction(() =>
        window.pilot.qualityDecide(workspacePath, candidateId, decision),
      );
    },
    [runQualityAction],
  );

  const onQualityPublish = useCallback(
    (candidateId: string) => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) return;
      void runQualityAction(() =>
        window.pilot.qualityPublish(workspacePath, candidateId),
      );
    },
    [runQualityAction],
  );

  const onQualityTune = useCallback(() => {
    const workspacePath = activeWorkspaceRef.current;
    if (!workspacePath) return;
    void runQualityAction(() => window.pilot.qualityTune(workspacePath));
  }, [runQualityAction]);

  // 点桌面通知直接打开质量裁决面板。
  useEffect(
    () =>
      window.pilot.onFocusQuality((workspacePath) => {
        if (workspacePath && activeWorkspaceRef.current !== workspacePath) {
          setActiveWorkspace(workspacePath);
          void loadDetail(workspacePath);
        }
        setQualityOpen(true);
      }),
    [loadDetail],
  );

  useEffect(
    () => () => {
      if (
        deltaFrame.current !== null &&
        typeof cancelAnimationFrame === "function"
      ) {
        cancelAnimationFrame(deltaFrame.current);
      }
    },
    [],
  );

  const openModuleCheckSession = useCallback(
    async (sessionId: string): Promise<void> => {
      try {
        const created = await window.pilot.getSession(sessionId);
        if (!created) {
          notify(t("自检生成的会话已不存在，请重新自检。"), "warn");
          return;
        }
        activeSessionRef.current = created.id;
        setActiveSessionId(created.id);
        setSession(created);
        setSessionHasMoreBoth(false);
        setSessionLoading(false);
        setPendingProcesses([]);
        setSessions((previous) => [
          summaryOf(created),
          ...previous.filter((entry) => entry.id !== created.id),
        ]);
        setView("chat");
        void refreshSessions(workspaceRootOf(created));
        void loadDetail(workspaceRootOf(created));
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [loadDetail, notify, refreshSessions, setSessionHasMoreBoth],
  );

  /**
   * 复盘评估页签里的历史列表：进化是它唯一入口，所以列表从会话里筛出 kind=review 的项，
   * 最近更新的排在最上面。
   */
  const reviewSessionEntries = useMemo(
    () =>
      sessions
        .filter((entry) => entry.kind === "review")
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((entry) => ({ id: entry.id, title: entry.title })),
    [sessions],
  );

  const openReview = useCallback(() => {
    if (!activeWorkspaceRef.current) {
      setWorkspaceDialogOpen(true);
      notify(t("先选择一个工作区，再新建复盘评估。"), "warn");
      return;
    }
    setReviewOpen(true);
  }, [notify]);

  const reviewCreated = useCallback(
    async (created: Session) => {
      setReviewOpen(false);
      setReviewReportOpen(false);
      activeSessionRef.current = created.id;
      setActiveSessionId(created.id);
      setSession(created);
      setSessionHasMoreBoth(false);
      setSessionLoading(false);
      setSessions((previous) => [
        summaryOf(created),
        ...previous.filter((entry) => entry.id !== created.id),
      ]);
      setView("chat");
      notify(
        t("复盘会话已创建：只读读取源码和会话，不写入、不执行命令。"),
        "info",
        "session",
        {
          kind: "session",
          sessionId: created.id,
        },
      );
      void refreshSessions(workspaceRootOf(created));
      void loadDetail(workspaceRootOf(created));
      if (!settings?.hasKey) {
        notify(t("配置 API Key 后发送任意消息即可开始评估。"), "warn", "app", {
          kind: "settings",
        });
        return;
      }
      try {
        const result = await window.pilot.sendMessage(
          created.id,
          t(
            "请开始复盘评估。先核对可读目录与会话证据，再按报告协议输出结构化结论。",
          ),
          "queue",
        );
        if (!result.queued) {
          setActiveRuns((previous) => ({ ...previous, [created.id]: true }));
        }
        await loadSession(created.id);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [
      loadDetail,
      loadSession,
      notify,
      refreshSessions,
      setSessionHasMoreBoth,
      settings?.hasKey,
    ],
  );

  const handoffReview = useCallback(async () => {
    const current = sessionRef.current;
    if (!current || current.kind !== "review" || handingOff) return;
    if (!current.reviewReport) {
      notify(t("复盘还没有生成结构化报告，先完成评估再交接修复。"), "warn");
      return;
    }
    setHandingOff(true);
    try {
      const created = await window.pilot.handoffReview(current.id);
      activeSessionRef.current = created.id;
      setActiveSessionId(created.id);
      setSession(created);
      setSessionHasMoreBoth(false);
      setSessionLoading(false);
      setSessions((previous) => [
        summaryOf(created),
        ...previous.filter((entry) => entry.id !== created.id),
      ]);
      setReviewReportOpen(false);
      setActiveRuns((previous) => ({ ...previous, [created.id]: true }));
      setView("chat");
      notify(t("已创建普通编码会话，会先复核每条问题再修改。"), "info");
      await loadSession(created.id);
      // 刷新按主工作区：任务目录会话并不单独占一行工作区。
      const createdRoot = workspaceRootOf(created);
      void refreshSessions(createdRoot);
      void loadDetail(createdRoot);
    } catch (error) {
      notify(errorMessage(error), "error");
    } finally {
      setHandingOff(false);
    }
  }, [
    handingOff,
    loadDetail,
    loadSession,
    notify,
    refreshSessions,
    setSessionHasMoreBoth,
  ]);

  const sendMessage = useCallback(
    async (
      text: string,
      delivery: MessageDelivery,
      options?: MessageOptions,
    ): Promise<boolean> => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) {
        setWorkspaceDialogOpen(true);
        notify(t("先选择一个工作区。"), "warn");
        return false;
      }
      let sessionId = activeSessionRef.current;
      try {
        if (!sessionId) {
          const created = await window.pilot.createSession(workspacePath);
          sessionId = created.id;
          activeSessionRef.current = created.id;
          setActiveSessionId(created.id);
          setSession(created);
          setSessionHasMoreBoth(false);
          // A fresh session has no history, so hold on to no placeholder from
          // the conversation that was open before.
          setPendingProcesses([]);
          setSessions((previous) => [
            summaryOf(created),
            ...previous.filter((entry) => entry.id !== created.id),
          ]);
          void refreshSessions(workspacePath);
        }
        setView("chat");
        setRunErrors((previous) => omit(previous, sessionId!));
        const result = await window.pilot.sendMessage(
          sessionId,
          text,
          delivery,
          options,
        );
        if (result.queued) {
          notify(t("已加入队列，当前任务结束后自动开始。"), "info");
        } else {
          setActiveRuns((previous) => ({ ...previous, [sessionId!]: true }));
        }
        await loadSession(sessionId);
        return true;
      } catch (error) {
        notify(errorMessage(error), "error");
        return false;
      }
    },
    [loadSession, notify, refreshSessions],
  );

  const quickStart = useCallback(
    (text: string) => {
      if (!settings?.hasKey) {
        // 与 composer 的缺密钥分支同一落点：密钥输入框在「模型」页，
        // 弹设置弹框只会让人看到一个和密钥无关的面板。
        openKeyEntry();
        return;
      }
      void sendMessage(text, "queue");
    },
    [openKeyEntry, sendMessage, settings?.hasKey],
  );

  /**
   * 空态的只读示例：点一下就开跑。
   *
   * 与「常用指令」的区别只在档位：示例跑在 `manual`（只读自动）上，读文件自动
   * 放行、写入与命令先要审批，再加上任务文本自己写了「不要修改任何文件」，
   * 所以点示例不会在工作区留下改动。
   *
   * 复用当前的空会话而不是新建：空态点三次不该在侧边栏堆出三个会话。
   * 改档位会进铃铛告知一次，会话栏里随时能改回常用档，不会被默默锁住。
   */
  const runReadonlySample = useCallback(
    async (prompt: string) => {
      if (!settings?.hasKey) {
        openKeyEntry();
        return;
      }
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) {
        setWorkspaceDialogOpen(true);
        return;
      }
      try {
        // 空态点示例时顺手建一个空会话已无必要：sendMessage 会自己建，
        // 但那里建出来的会话用全局默认档位，所以这里先把会话拿到手再设档位。
        let sessionId = activeSessionRef.current;
        if (!sessionId) {
          const created = await window.pilot.createSession(workspacePath);
          sessionId = created.id;
          activeSessionRef.current = created.id;
          setActiveSessionId(created.id);
          setSession(created);
          setSessionHasMoreBoth(false);
          setPendingProcesses([]);
          setSessions((previous) => [
            summaryOf(created),
            ...previous.filter((entry) => entry.id !== created.id),
          ]);
          void refreshSessions(workspacePath);
        }
        const updated = await window.pilot.updateSession(sessionId, {
          approvalMode: READONLY_SAMPLE_APPROVAL_MODE,
        });
        setSessions((previous) =>
          previous.map((entry) => (entry.id === sessionId ? updated : entry)),
        );
        setSession((previous) =>
          previous && previous.id === sessionId
            ? { ...previous, approvalMode: updated.approvalMode }
            : previous,
        );
        notify(
          t("示例会话处在只读档位，可以之后在会话栏改回常用模式。"),
          "info",
        );
      } catch (error) {
        notify(errorMessage(error), "error");
        return;
      }
      void sendMessage(prompt, "queue");
    },
    [notify, openKeyEntry, refreshSessions, sendMessage, settings?.hasKey],
  );

  /** 引导结束（跳过了，或第三步已经发出去）：本窗口立即隐藏，并记住不再提示。 */
  const finishOnboarding = useCallback(() => {
    writeOnboardingSkipped(true);
    setOnboardingSkipped(true);
  }, []);

  /**
   * 第三步：建一个只读示例会话。
   *
   * 会话级「只读自动」是这件事的关键：`manual` 档位下读文件自动放行，写入与命令
   * 一律先要审批，权限层 evaluatePermission 再兜一次拒绝（runner.ts:1433-1437），
   * 所以示例任务只可能读文件，不会在工作区里留下任何改动。模式记在会话上，用户
   * 在会话栏里随时能改回常用档位。
   *
   * 这里不能沿用旧值 `plan`：store-schema.ts:549-562 的 normalizeApprovalMode 会把
   * plan/dontAsk 折叠成 manual、acceptEdits 折叠成 auto，写进去的值和落盘的值不一致。
   * 因此直接写 `manual`，并以 updateSession 的返回值为准，不在本地另造一个档位。
   */
  const runOnboardingSample = useCallback(async () => {
    if (!settings?.hasKey) {
      // 与第一步同一个落点：密钥输入框在「模型」页。
      openKeyEntry();
      return;
    }
    const workspacePath = activeWorkspaceRef.current;
    if (!workspacePath) {
      setWorkspaceDialogOpen(true);
      return;
    }
    setOnboardingRunning(true);
    try {
      const created = await window.pilot.createSession(workspacePath);
      // updateSession 回的是 SessionSummary（主进程已把档位归一化过），所以只取它的
      // approvalMode 叠到刚建好的完整会话上：本地状态与落盘值必须一致。
      const saved: SessionSummary = await window.pilot.updateSession(
        created.id,
        {
          approvalMode: ONBOARDING_SAMPLE_APPROVAL_MODE,
        },
      );
      const sampleSession: Session = {
        ...created,
        approvalMode: saved.approvalMode,
      };
      activeSessionRef.current = sampleSession.id;
      setActiveSessionId(sampleSession.id);
      setSession(sampleSession);
      setSessionHasMoreBoth(false);
      setSessions((previous) => [
        summaryOf(sampleSession),
        ...previous.filter((entry) => entry.id !== sampleSession.id),
      ]);
      setView("chat");
      if (await sendMessage(ONBOARDING_SAMPLE_TASK, "queue")) {
        notify(
          t("示例会话处在只读档位，可以之后在会话栏改回常用模式。"),
          "info",
        );
        finishOnboarding();
      }
    } catch (error) {
      notify(errorMessage(error), "error");
    } finally {
      setOnboardingRunning(false);
    }
  }, [finishOnboarding, notify, openKeyEntry, sendMessage, settings?.hasKey]);

  const showOnboarding = onboardingVisible({
    booted,
    keyAtStart: onboardingKeyAtStart,
    skipped: onboardingSkipped,
  });
  const onboardingStepNow = onboardingStep({
    hasKey: settings?.hasKey ?? false,
    hasWorkspace: Boolean(activeWorkspace),
  });

  /**
   * 切到另一个工作区：只替换这个工作区的会话清单，不重跑整份 bootstrap。
   * 重新 bootstrap 会把会话列表、运行态和当前会话一起换掉，侧边栏因此整体重排、
   * 滚动位置被夹回顶部——用户看到的就是「切个工作区，列表刷新了」。
   */
  const activateWorkspace = useCallback(
    async (
      workspacePath: string,
      sessionId?: string,
      options: { loadFirstSession?: boolean; name?: string } = {},
    ): Promise<void> => {
      const opened = await window.pilot.openWorkspace(workspacePath, options.name);
      const openedPath = opened.workspace.path;
      activeWorkspaceRef.current = openedPath;
      setActiveWorkspace(openedPath);
      // 工作区摘要（顶栏名字、会话数）立刻对齐，不等 loadDetail 回来。
      setWorkspaces((previous) =>
        previous.some((entry) => entry.path === openedPath)
          ? previous.map((entry) =>
              entry.path === openedPath ? opened.workspace : entry,
            )
          : [opened.workspace, ...previous],
      );
      // 只换这一个工作区的会话，并把它们放回原来的位置：其它分组不重排，
      // 列表高度与行顺序稳定，滚动位置就不会被浏览器夹回顶部。
      setSessions((previous) =>
        mergeWorkspaceSessions(previous, openedPath, opened.sessions),
      );
      // 详情在加载完成前沿用旧内容（此时会话区轻微变淡且不可交互），抽屉不闪空。
      void loadDetail(openedPath);
      const targetId =
        sessionId ??
        (options.loadFirstSession === false
          ? null
          : (opened.sessions[0]?.id ?? null));
      activeSessionRef.current = targetId;
      setActiveSessionId(targetId);
      setSession(null);
      setSessionHasMoreBoth(false);
      // 没有可打开的会话（例如切过来只为新建任务）就不能停在载入态，
      // 否则会话区会一直显示「载入会话…」。
      setSessionLoading(Boolean(targetId));
      if (targetId) {
        void loadSession(targetId);
        // 主进程记的「当前会话」跟着走，否则重启后回到的是这个工作区的第一个会话。
        void window.pilot.activateSession(targetId).catch(() => undefined);
      }
      // 回退能救回什么取决于快照覆盖到哪里，而快照预算会把大目录整块排除。
      previewWorkspaceCoverage(openedPath);
    },
    [loadDetail, loadSession, previewWorkspaceCoverage, setSessionHasMoreBoth],
  );

  const newSession = useCallback(
    async (workspacePath?: string) => {
      // 不传路径 = 全局「新建任务」（侧栏顶部按钮、Ctrl+N、命令面板）：目标是默认
      // 工作区，而不是当前打开的那个。判定规则见 resolveNewSessionTarget——它和主
      // 进程 defaultWorkspacePath() 同一口径，默认工作区失效时才退回当前工作区。
      const target = resolveNewSessionTarget({
        requested: workspacePath,
        defaultWorkspacePath: settings?.defaultWorkspacePath,
        workspaces,
        activeWorkspace: activeWorkspaceRef.current,
      });
      if (!target) {
        setWorkspaceDialogOpen(true);
        return;
      }
      try {
        if (activeWorkspaceRef.current !== target) {
          // 在另一个工作区新建：只换这一个工作区的会话，不重跑整份 bootstrap，
          // 否则侧边栏其它分组会整体重排、滚动位置被夹回顶部。
          await activateWorkspace(target, undefined, {
            loadFirstSession: false,
          });
        }
        const created = await window.pilot.createSession(target);
        activeSessionRef.current = created.id;
        setActiveSessionId(created.id);
        setSession(created);
        setSessionHasMoreBoth(false);
        setSessionLoading(false);
        // 新会话没有历史：上一个会话的占位框必须就地丢掉。它们带着旧会话的
        // runId，留在状态里既会在新会话顶部挤出成排执行框，点开也只会得到
        // 「这一轮的执行过程已经不在会话记录里」，因为按新会话 id 查不到。
        setPendingProcesses([]);
        setSessions((previous) => [
          // 任务目录会话要带上主工作区，否则侧栏在这一瞬间会把它当成一个新项目，
          // 多出一行同名 TASK-* 分组（下一次 refresh 才修正）。
          {
            ...summaryOf(created),
            ...(created.workspacePath === target ? {} : { parentWorkspacePath: target }),
          },
          ...previous.filter((entry) => entry.id !== created.id),
        ]);
        setView("chat");
        void refreshSessions(target);
        void loadDetail(target);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [
      activateWorkspace,
      loadDetail,
      notify,
      refreshSessions,
      setSessionHasMoreBoth,
      setView,
      settings?.defaultWorkspacePath,
      workspaces,
    ],
  );

  /**
   * 技能面板的两个动作都只是把一段提示词放进输入框：技能本体是模型侧的工具
   * （`use_skill` 读全文、`create_skill` 写入），界面不执行它也不替用户发出去，
   * 用户能在发送前把「具体任务」改成自己的说法。
   */
  const seedComposer = useCallback(
    async (text: string) => {
      // 先复用当前会话；手上还没有会话时建一个，否则输入框里的提示词没有去处。
      if (!session) {
        const target = activeWorkspaceRef.current;
        if (target) await newSession(target);
      }
      composerSeedKeyRef.current += 1;
      setComposerSeed({ key: composerSeedKeyRef.current, text });
      setView("chat");
    },
    [session, newSession],
  );

  /**
   * 「用 Pilot 改造应用」：应用目录自己就是一个工作区。先把它登记并切过去
   * （activateWorkspace 内部走 openWorkspace），再在新会话里预填改造开场白。
   *
   * 为什么不在当前会话里直接塞文字：那个会话的工作区可能是别的项目，模型
   * 拿 `app.dir` 也只能靠路径硬读，写文件、跑测试、存记忆都会落到错误的目录。
   */
  const startAppChat = useCallback(
    async (target: AppChatTarget) => {
      const path = target.dir.trim();
      if (!path) {
        notify(t("这个应用的目录读不出来，先刷新应用列表"), "error");
        return;
      }
      try {
        await activateWorkspace(path, undefined, {
          loadFirstSession: false,
          name: target.name,
        });
        await newSession(path);
        composerSeedKeyRef.current += 1;
        setComposerSeed({ key: composerSeedKeyRef.current, text: appChatPrompt(target) });
        setView("chat");
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [activateWorkspace, newSession, notify],
  );

  const useSkillFromPanel = useCallback(
    (skill: SkillListItem) => void seedComposer(skillPrompt(skill.name)),
    [seedComposer],
  );
  const createSkillFromPanel = useCallback(
    () => void seedComposer(createSkillPrompt()),
    [seedComposer],
  );

  // ── 远程执行机（A 端）───────────────────────────────────────────────
  // 登记表由主进程持有，这里只在配对/连接/断开/移除之后重新拉一次；
  // 所有业务调用都直接转发给 B 端，成功与失败都落到铃铛里，不弹浮层。

  const refreshRemoteHosts = useCallback(async (): Promise<RemoteHostView[]> => {
    const list = await window.pilot.remoteHosts();
    setRemoteHosts(list);
    return list;
  }, []);

  // 事件归约早于此定义，用 ref 把最新闭包递过去（同 `refreshSessionsRef`）。
  refreshRemoteHostsRef.current = refreshRemoteHosts;

  /**
   * 反向对端列表的刷新：连接服务还没起来或临时出错时保持上一份，不弹错。
   * 下一次 `companion.changed` 或用户点「刷新状态」会再拉。
   */
  const refreshRemoteReversePeers = useCallback(async (): Promise<void> => {
    try {
      const list = await window.pilot.remoteReversePeers();
      setRemoteReversePeers(Array.isArray(list) ? list : []);
    } catch {
      // 忽略：不把一次读取失败变成铃铛里的错误。
    }
  }, []);
  refreshRemoteReversePeersRef.current = refreshRemoteReversePeers;

  /**
   * 移动端配对列表的刷新：连接服务还没起来或临时出错时保持上一份，不弹错。
   */
  const refreshCompanionPhones = useCallback(async (): Promise<void> => {
    try {
      const status = await window.pilot.companionStatus();
      setCompanionPhones(Array.isArray(status?.phones) ? status.phones : []);
    } catch {
      // 忽略：不把一次读取失败变成铃铛里的错误。
    }
  }, []);
  refreshCompanionPhonesRef.current = refreshCompanionPhones;

  /** 拉某一台机器上的会话与工作区。失败只影响这一组，不把其他机器也变成错误。 */
  const loadRemoteSessions = useCallback(
    async (hostId: string, deviceName: string): Promise<void> => {
      try {
        // 一次请求带回三样东西：会话（带 workspaceName）、工作区表、可选根目录。
        // 以前只取会话、还在渲染层按形状过滤，`workspaceName` 就是这样丢的。
        const snapshot = pickRemoteSnapshot(await window.pilot.remoteSessions(hostId));
        setRemoteSessions((previous) => ({
          ...previous,
          [hostId]: snapshot.sessions,
        }));
        setRemoteWorkspaces((previous) => ({
          ...previous,
          [hostId]: snapshot.workspaces,
        }));
      } catch (error) {
        notify(
          t("读取 {v1} 的会话失败：{v2}", {
            v1: deviceName,
            v2: errorMessage(error),
          }),
          "error",
        );
      }
    },
    [notify],
  );

  const connectRemoteHost = useCallback(
    async (hostId: string): Promise<void> => {
      const host = remoteHosts.find((entry) => entry.id === hostId);
      setRemoteBusyId(hostId);
      try {
        const view = await window.pilot.connectRemoteHost(hostId);
        setRemoteHosts((previous) =>
          previous.map((entry) => (entry.id === hostId ? view : entry)),
        );
        notify(t("已连上 {v1}", { v1: view.deviceName }));
        await loadRemoteSessions(hostId, view.deviceName);
      } catch (error) {
        notify(
          t("连接 {v1} 失败：{v2}", {
            v1: host?.deviceName ?? t("远程电脑"),
            v2: errorMessage(error),
          }),
          "error",
        );
        // 主进程会把这次失败记在连接状态上，重拉一次让组头显示原因。
        await refreshRemoteHosts().catch(() => undefined);
      } finally {
        setRemoteBusyId(null);
      }
    },
    [loadRemoteSessions, notify, refreshRemoteHosts, remoteHosts],
  );

  /** 反控开关：请求对端写入 `reverse.set`，成功后以返回的视图回显并落盘。 */
  const setRemoteReverse = useCallback(
    async (hostId: string, enabled: boolean): Promise<void> => {
      const host = remoteHosts.find((entry) => entry.id === hostId);
      setRemoteBusyId(hostId);
      try {
        const view = await window.pilot.setRemoteReverse(hostId, enabled);
        setRemoteHosts((previous) =>
          previous.map((entry) => (entry.id === hostId ? view : entry)),
        );
        notify(
          enabled
            ? t("已开启反控：{v1} 可以控制本机", { v1: view.deviceName })
            : t("已关闭反控：{v1} 不能再控制本机", { v1: view.deviceName }),
        );
      } catch (error) {
        notify(
          t("反控开关失败（{v1}）：{v2}", {
            v1: host?.deviceName ?? t("远程电脑"),
            v2: errorMessage(error),
          }),
          "error",
        );
      } finally {
        setRemoteBusyId(null);
      }
    },
    [notify, remoteHosts],
  );

  /**
   * 打开 SSH 终端：主进程在本机内嵌终端里连到那台机器（同一局域网直连优先，
   * 直连不通才走中继逐行），这里负责把 xterm 面板挂出来；只有失败才在卡片上提示。
   */
  const openRemoteSshTerminal = useCallback(
    async (hostId: string): Promise<void> => {
      const host = remoteHosts.find((entry) => entry.id === hostId);
      setRemoteBusyId(hostId);
      try {
        const result = await window.pilot.openRemoteSshTerminal(hostId);
        const target = result.target
          ? result.port
            ? `${result.target}:${result.port}`
            : result.target
          : host?.deviceName ?? t("远程电脑");
        const previous = remoteTerminal;
        setRemoteSshNotice(null);
        setRemoteTerminal({
          sessionId: result.sessionId,
          hostId,
          hostName: host?.deviceName ?? t("远程电脑"),
          ...(result.target ? { target: result.target } : {}),
          ...(result.port ? { port: result.port } : {}),
          transport: result.transport,
          ...(result.fix ? { fix: result.fix } : {}),
        });
        // 同一时间只开一块终端面板：换一台机器前先把上一条会话关掉。
        if (previous && previous.sessionId !== result.sessionId) {
          void window.pilot
            .closeRemoteTerminal(previous.sessionId)
            .catch(() => undefined);
        }
        notify(
          result.transport === "relay"
            ? t("直连 SSH 不通，已改经中继打开内嵌终端（逐行执行）：{v1}", { v1: target ?? "" })
            : t("已在本机内嵌终端里直连 SSH：{v1}", { v1: target ?? "" }),
        );
      } catch (error) {
        const reason = errorMessage(error);
        // 对方没开 SSH 时主进程已经算好修复动作（打开对方设置页的按钮）；
        // 旧版对端或 Linux 拿到 null，界面就只剩文字指引。
        let fix: RemoteSshFix | null = null;
        try {
          fix = await window.pilot.remoteSshFix(hostId);
        } catch {
          fix = null;
        }
        setRemoteSshNotice({
          hostId,
          level: "error",
          text: t("打开 SSH 终端失败：{v1}", { v1: reason }),
          fix,
        });
        notify(
          t("打开 SSH 终端失败（{v1}）：{v2}", {
            v1: host?.deviceName ?? t("远程电脑"),
            v2: reason,
          }),
          "error",
        );
      } finally {
        setRemoteBusyId(null);
      }
    },
    [notify, remoteHosts, remoteTerminal],
  );

  /** 关掉内嵌终端面板：先卸浮层，再让主进程结束那条终端会话。 */
  const closeRemoteTerminalPanel = useCallback((): void => {
    if (!remoteTerminal) return;
    const sessionId = remoteTerminal.sessionId;
    setRemoteTerminal(null);
    void window.pilot.closeRemoteTerminal(sessionId).catch(() => undefined);
  }, [remoteTerminal]);

  /**
   * 远程电脑没开 SSH 时的「一键跳到授权处」：让对面那台电脑自己把系统设置页
   * 打开到 SSH 开关所在的页面。控制端不能替对方拨开关（macOS 要管理员授权），
   * 所以打开之后仍要那台电脑前的人确认一次。
   */
  const runRemoteSshFix = useCallback(
    async (hostId: string, fix: RemoteSshFix): Promise<void> => {
      setRemoteBusyId(hostId);
      try {
        const result = await window.pilot.openRemoteSshSettings(hostId);
        if (result.opened) {
          const page =
            fix.platform === "darwin"
              ? t("「共享」设置页")
              : t("「可选功能」设置页");
          const text = t(
            "已在对方电脑上打开{v1}，请对方开启 SSH 服务后再点「打开 SSH 终端」",
            { v1: page },
          );
          setRemoteSshNotice({ hostId, level: "info", text, fix: null });
          // 终端面板正开着同一台机器时，对方开启后把面板上的修复提示摘掉。
          setRemoteTerminal((current) =>
            current && current.hostId === hostId
              ? { ...current, fix: undefined }
              : current,
          );
          notify(text);
          return;
        }
        const detail = result.hint
          ? t("{v1}；请在对方电脑上执行：{v2}", {
              v1: result.reason ?? t("对方无法自动打开设置页"),
              v2: result.hint,
            })
          : result.reason ?? t("对方无法自动打开设置页");
        const text = t("打开对方设置页失败：{v1}", { v1: detail });
        setRemoteSshNotice({ hostId, level: "error", text, fix });
        notify(text, "error");
      } catch (error) {
        const text = t("打开对方设置页失败：{v1}", {
          v1: errorMessage(error),
        });
        setRemoteSshNotice({ hostId, level: "error", text, fix });
        notify(text, "error");
      } finally {
        setRemoteBusyId(null);
      }
    },
    [notify],
  );

  /**
   * 改远程连接的本机显示名（只改登记表里的别名，不向对方发请求，离线也能改）。
   * 返回 true 表示已落盘，面板据此退出编辑态。
   */
  const renameRemoteHostEntry = useCallback(
    async (hostId: string, name: string): Promise<boolean> => {
      const trimmed = name.trim().slice(0, 60);
      try {
        const updated = await window.pilot.renameRemoteHost(hostId, trimmed);
        setRemoteHosts((previous) =>
          previous.map((entry) =>
            entry.id === hostId
              ? { ...entry, deviceName: updated.deviceName }
              : entry,
          ),
        );
        notify(
          trimmed
            ? t("已改名为「{v1}」", { v1: updated.deviceName })
            : t("已恢复对方自报的名称"),
        );
        return true;
      } catch (error) {
        notify(t("改名失败：{v1}", { v1: errorMessage(error) }), "error");
        return false;
      }
    },
    [notify],
  );

  const disconnectRemoteHost = useCallback(
    async (hostId: string): Promise<void> => {
      setRemoteBusyId(hostId);
      try {
        const view = await window.pilot.disconnectRemoteHost(hostId);
        setRemoteHosts((previous) =>
          previous.map((entry) => (entry.id === hostId ? view : entry)),
        );
        setRemoteSessions((previous) => ({ ...previous, [hostId]: [] }));
        setRemoteWorkspaces((previous) => ({ ...previous, [hostId]: [] }));
        setRemoteActive((current) =>
          current?.hostId === hostId ? null : current,
        );
      } catch (error) {
        notify(t("断开失败：{v1}", { v1: errorMessage(error) }), "error");
      } finally {
        setRemoteBusyId(null);
      }
    },
    [notify],
  );

  const removeRemoteHost = useCallback(
    async (host: RemoteHostView): Promise<void> => {
      if (
        !window.confirm(
          t(
            "移除「{v1}」？这条记录与密钥会从本机删掉，再连接需要在对方电脑上重新生成接入码。",
            { v1: host.deviceName },
          ),
        )
      ) {
        return;
      }
      setRemoteBusyId(host.id);
      try {
        const list = await window.pilot.removeRemoteHost(host.id);
        setRemoteHosts(list);
        setRemoteSessions((previous) => {
          const next = { ...previous };
          delete next[host.id];
          return next;
        });
        setRemoteActive((current) =>
          current?.hostId === host.id ? null : current,
        );
        notify(t("已移除远程电脑 {v1}", { v1: host.deviceName }));
      } catch (error) {
        notify(t("移除失败：{v1}", { v1: errorMessage(error) }), "error");
      } finally {
        setRemoteBusyId(null);
      }
    },
    [notify],
  );

  const pairRemoteHostByCode = useCallback(
    async (code: string, password: string): Promise<void> => {
      setRemotePairBusy(true);
      setRemotePairError("");
      try {
        const view = await window.pilot.pairRemoteHostByCode(code, password);
        setRemotePairOpen(false);
        await refreshRemoteHosts();
        notify(
          t("已接入 {v1}。点它的组头插头按钮建立连接。", { v1: view.deviceName }),
        );
      } catch (error) {
        setRemotePairError(errorMessage(error));
      } finally {
        setRemotePairBusy(false);
      }
    },
    [notify, refreshRemoteHosts],
  );

  const pairRemoteHost = useCallback(
    async (linkText: string): Promise<void> => {
      setRemotePairBusy(true);
      setRemotePairError("");
      try {
        const view = await window.pilot.pairRemoteHost(linkText);
        setRemotePairOpen(false);
        await refreshRemoteHosts();
        notify(
          t("已接入 {v1}。点它的组头插头按钮建立连接。", { v1: view.deviceName }),
        );
      } catch (error) {
        // 配对失败的原因（码过期、对方拒绝、中继不可达）要留在弹框里，
        // 关上弹框再让人去铃铛里找，就没法边看原因边重试了。
        setRemotePairError(errorMessage(error));
      } finally {
        setRemotePairBusy(false);
      }
    },
    [notify, refreshRemoteHosts],
  );

  /**
   * 登记一台没有界面的被控端（`pilot remote enroll`）。
   *
   * 三个动作都直接转给主进程：出码借用本机 companion 的中继/局域网地址，
   * 批准时会真的反连被控端，所以成功后必须刷新远程主机列表。
   */
  const createRemoteEnrollInvite = useCallback(
    () => window.pilot.createRemoteEnrollInvite(),
    [],
  );

  const pendingRemoteEnroll = useCallback(() => window.pilot.pendingRemoteEnroll(), []);

  const decideRemoteEnroll = useCallback(
    async (requestId: string, approved: boolean): Promise<string | null> => {
      const view = await window.pilot.decideRemoteEnroll(requestId, approved);
      if (!view) return null;
      await refreshRemoteHosts();
      notify(t("「{v1}」已登记为远程节点。", { v1: view.deviceName }));
      return view.deviceName;
    },
    [notify, refreshRemoteHosts],
  );

  /**
   * 反向：把本机交给另一台 Pilot（客户端也能当被控端，不只 CLI）。
   *
   * 成功后本机仍是同一份桌面程序，只是从此可以由对方下发任务；不需要重启，
   * 也不需要在本机再点一次确认——批准动作发生在对方那一侧。
   */
  const enrollSelfToController = useCallback(
    async (invite: string): Promise<RemoteEnrollSelfResult> => {
      const result = await window.pilot.enrollSelfToController(invite);
      notify(t("本机已登记给「{v1}」，它可以在远程电脑里连上这台机器。", { v1: result.controller }));
      return result;
    },
    [notify],
  );

  const cancelRemoteEnrollSelf = useCallback(
    () => window.pilot.cancelRemoteEnrollSelf(),
    [],
  );

  const selectRemoteSession = useCallback(
    (hostId: string, target: RemoteSessionSummary): void => {
      // 与本地会话行同一判据：换页就先把设置弹框收起来，再接远程会话。
      setView("chat");
      setRemoteActive({ hostId, sessionId: target.id });
    },
    [setView],
  );

  /**
   * 删除对方电脑上的一条会话。
   *
   * 侧栏里本地会话行带删除按钮、远程行以前没有，两段列表并排就是少一个控件。
   * 被控端早已实现 `sessions.delete`，这里只补控制端的确认、转发与列表刷新。
   * 删的如果正是当前打开的那条，就退回「这台机器」的空态，而不是留在一条
   * 已经不存在的对话上。
   */
  const deleteRemoteSession = useCallback(
    async (hostId: string, target: RemoteSessionSummary): Promise<void> => {
      if (
        !window.confirm(
          t("删除远程会话「{v1}」？\n\n聊天记录会从对方电脑上删除，本机不受影响。", {
            v1: target.title,
          }),
        )
      ) {
        return;
      }
      const host = remoteHosts.find((entry) => entry.id === hostId);
      try {
        await window.pilot.deleteRemoteSession(hostId, target.id);
        setRemoteSessions((previous) => ({
          ...previous,
          [hostId]: (previous[hostId] ?? []).filter((entry) => entry.id !== target.id),
        }));
        setRemoteActive((current) =>
          current?.hostId === hostId && current.sessionId === target.id ? null : current,
        );
        notify(t("远程会话已删除。"), "info");
      } catch (error) {
        notify(
          t("删除 {v1} 上的会话失败：{v2}", {
            v1: host?.deviceName ?? t("远程电脑"),
            v2: errorMessage(error),
          }),
          "error",
        );
      }
    },
    [notify, remoteHosts],
  );

  /**
   * 用户点开了某个会话（或窗口被切回前台且正停在该会话）：提醒就此消失。
   *
   * 内存里先清一次，界面立刻不再显示徽标；再落盘清掉，冷启动后才不会又冒出来。
   */
  const clearUnread = useCallback(async (sessionId: string) => {
    setSessions((previous) =>
      previous.map((entry) =>
        entry.id === sessionId && (entry.unreadAt || entry.unreadFailed)
          ? { ...entry, unreadAt: undefined, unreadFailed: undefined }
          : entry,
      ),
    );
    try {
      await window.pilot.clearSessionUnread(sessionId);
    } catch {
      // 清不掉只是下次冷启动又多显示一轮，不影响当前界面。
    }
  }, []);

  const selectSession = useCallback(
    (target: SessionSummary) => {
      const sessionId = target.id;
      // 会话的主工作区：任务目录会话 `workspacePath` 指向 TASK-*，切工作区要回到主工作区，
      // 否则顶栏会显示任务目录名，下一次新建任务也落到上一个任务里。
      const root = workspaceRootOf(target);
      // 选中本机会话就离开远程视图：两边共用同一个主区，不留下两条“当前会话”。
      setRemoteActive(null);
      // 点会话行同样要收起设置弹框，否则会话已经在下面加载好了，界面还停在设置上。
      setView("chat");
      setReviewReportOpen(false);
      setFocusMessageId(null);
      // 先清提醒：哪怕后面因「已是当前会话」提前 return，徽标也该消失。
      void clearUnread(sessionId);
      if (
        activeSessionRef.current === sessionId &&
        activeWorkspaceRef.current === root
      ) {
        return;
      }
      if (activeWorkspaceRef.current !== root) {
        void activateWorkspace(root, sessionId).catch((error) =>
          notify(errorMessage(error), "error"),
        );
        return;
      }
      activeSessionRef.current = sessionId;
      setActiveSessionId(sessionId);
      setSession(null);
      setSessionHasMoreBoth(false);
      setSessionLoading(true);
      void loadSession(sessionId);
      void window.pilot.activateSession(sessionId).catch(() => undefined);
    },
    [activateWorkspace, clearUnread, loadSession, notify, setSessionHasMoreBoth, setView],
  );

  /**
   * 一轮跑完但用户没在看：落盘一枚「待查看」标记，再刷列表把它读回来。
   *
   * 不弹框、不发系统通知——提醒只活在界面里（侧栏徽标 + 顶部提示条），与手机端
   * `unreadSummaryText` 同一套语义。用户此刻正看着这个会话就不标记，否则每次
   * 跑完都会在自己眼皮底下冒出一条「有新结果」。
   *
   * 「看得到」的判定在 `unread-signal.ts`：窗口在前台、主区停在对话页、打开的
   * 正是这个会话，三者缺一不算。用 `sessions` 而不是 ref：这里每帧重赋值，
   * 闭包天然是当下的列表。
   */
  markUnreadRef.current = async (
    sessionId: string,
    signal: "completed" | "failed",
  ) => {
    if (
      !shouldMarkUnread({
        sessionId,
        activeSessionId: activeSessionRef.current,
        view,
        focused: document.hasFocus(),
      })
    ) {
      return;
    }
    let workspacePath: string | null | undefined;
    try {
      workspacePath = await window.pilot.markSessionUnread(
        sessionId,
        signal === "failed",
      );
    } catch {
      return;
    }
    // 主进程回传的工作区最准：后台跑完的会话未必属于当前打开的这个工作区，
    // 按当前工作区刷会把另一份列表刷一遍，而真正那条会话的徽标一直不出现。
    workspacePath ??=
      sessions.find((entry) => entry.id === sessionId)?.workspacePath ??
      activeWorkspaceRef.current ??
      undefined;
    if (workspacePath) void refreshSessionsRef.current?.(workspacePath);
  };

  /**
   * 窗口层信号的上报口：把「跑完待查看」的会话总数交给主进程。
   *
   * 主进程拿到这个数去画三个东西：窗口标题前缀 `(2)`（任务栏按钮、Alt+Tab 能看见）、
   * 托盘悬停提示、以及窗口不在前台时闪一下任务栏。都不弹框、不抢焦点——用户说的
   * 「跑完了没感知」主要就发生在窗口被盖住的时候，侧栏徽标那时候看不见。
   *
   * 汇总放在渲染层：只有它知道打开了哪些工作区、哪些会话已经在眼前看过。计数变了
   * 才上报（依赖数组只放总数），主进程据此判断该不该闪。
   */
  const unreadTotal = useMemo(
    () =>
      sessions.reduce(
        (total, entry) => (entry.unreadAt ? total + 1 : total),
        0,
      ),
    [sessions],
  );

  useEffect(() => {
    void window.pilot.setUnreadCount(unreadTotal).catch(() => undefined);
  }, [unreadTotal]);

  /**
   * 切回前台时清一次：标记是窗口在后台时留下的，回来时人已经看到了。
   *
   * 只在前台且停在对话页时清：切回来却停在待办 / 演进页的话，人还没看到结果，
   * 提醒得继续挂着。
   */
  useEffect(() => {
    const onFocus = () => {
      if (view !== "chat") return;
      const sessionId = activeSessionRef.current;
      if (!sessionId) return;
      const known = sessions.find((entry) => entry.id === sessionId);
      if (!known?.unreadAt) return;
      void clearUnread(sessionId);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [clearUnread, sessions, view]);

  /** 全量待办里点会话标题：按 id 找到列表里的会话再切过去。 */
  const openSessionById = useCallback(
    (sessionId: string) => {
      const target = sessions.find((entry) => entry.id === sessionId);
      if (!target) {
        notify(t("这个会话已不在列表里，可能被删除了。"), "warn");
        return;
      }
      selectSession(target);
    },
    [notify, selectSession, sessions],
  );
  // 会话工具（`pilot_app` 的 open-session）与手机端都靠事件触发切换，走 ref 取最新的会话列表。
  openSessionRef.current = openSessionById;

  /**
   * 「任务资源 → 会话收藏」里点开一条会话：它可能属于别的项目。
   * 当前列表里就有的直接切过去；不在当前项目里就先打开那个工作区，再定位到这条会话。
   */
  const openFavoriteSession = useCallback(
    async (sessionId: string, workspacePath: string) => {
      setResourcesTab(null);
      setArtifactSeed(null);
      const current = sessions.find((entry) => entry.id === sessionId);
      if (current) {
        selectSession(current);
        return;
      }
      try {
        await activateWorkspace(workspacePath, sessionId);
        setView("chat");
      } catch (reason) {
        notify(reason instanceof Error ? reason.message : String(reason), "warn");
      }
    },
    [activateWorkspace, notify, selectSession, sessions],
  );

  /** 收藏态变了：侧栏与会话头部读的是同一份列表，局部改掉最省一次全量拉取。 */
  const handleSessionFavorite = useCallback(
    (sessionId: string, favorite: boolean) => {
      setSessions((previous) =>
        previous.map((entry) =>
          entry.id === sessionId ? { ...entry, favorite } : entry,
        ),
      );
      setSession((previous) =>
        previous && previous.id === sessionId ? { ...previous, favorite } : previous,
      );
    },
    [],
  );

  /**
   * 点了铃铛里「N 个工具调用等待审批」：关面板，跳到最早那条调用所在的会话。
   *
   * 审批卡长在会话正文里，只数个数而不给路，用户还是得自己翻会话列表。
   * `approvals[0]` 是最早到达的那条（事件按到达顺序 push），先解决它最不容易
   * 让人卡在另一条上重复等待。
   */
  const openFirstApproval = useCallback(() => {
    setNoticesOpen(false);
    const pending = approvals[0];
    if (!pending) return;
    openSessionById(pending.sessionId);
  }, [approvals, openSessionById]);

  /**
   * 点了铃铛里带目标的那一条：标已读、关面板，再跳到对应页面。
   *
   * 定义在 `openSessionById` 之后：会话类目标要真的把那个会话载进来，不是只切视图。
   * 不带目标的提醒不会走到这里（面板里它们渲染成不可点的纯文本）。
   */
  const openNoticeTarget = useCallback(
    (entry: NoticeEntry) => {
      setNotices((previous) => markNoticeRead(previous, entry.id));
      setNoticesOpen(false);
      const target = entry.target;
      if (!target) return;
      switch (target.kind) {
        case "session":
          openSessionById(target.sessionId);
          return;
        case "schedules":
          setView("scheduled");
          return;
        case "todos":
          setView("todos");
          return;
        case "memory":
          setView("memory");
          return;
        case "user-profile":
          // 画像已并进设置，铃铛点进来直接落在「用户画像」那一节。
          setUpdateOpen(false);
          openSettings("profile");
          return;
        case "accounts":
          setView("accounts");
          return;
        case "quality":
          setView("chat");
          setQualityOpen(true);
          return;
        case "update":
          setView("chat");
          setUpdateOpen(true);
          return;
        case "settings":
          setUpdateOpen(false);
          openSettings();
          return;
        case "self-heal":
          setUpdateOpen(false);
          openSettings("selfHeal");
          return;
      }
    },
    [openSessionById, openSettings],
  );

  const deleteSession = useCallback(
    async (target: SessionSummary) => {
      if (
        !window.confirm(
          t(
            "删除会话「{v1}」？\n\n聊天记录会从本机删除，项目记忆和进化版本不受影响。",
            { v1: target.title },
          ),
        )
      ) {
        return;
      }
      try {
        await window.pilot.deleteSession(target.id);
        loadedRuns.current.delete(target.id);
        // 列表按主工作区取：任务目录会话删掉后要刷的是它所属的那个工作区。
        const root = workspaceRootOf(target);
        const list = await window.pilot.listSessions(root);
        setSessions((previous) => [
          ...previous.filter((entry) => workspaceRootOf(entry) !== root),
          ...list,
        ]);
        if (
          activeWorkspaceRef.current === target.workspacePath &&
          activeSessionRef.current === target.id
        ) {
          const next = list[0]?.id ?? null;
          activeSessionRef.current = next;
          setActiveSessionId(next);
          setSession(null);
          setSessionHasMoreBoth(false);
          if (next) {
            setSessionLoading(true);
            void loadSession(next);
          } else {
            setSessionLoading(false);
          }
        }
        notify(t("会话已删除。"), "info");
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [loadSession, notify],
  );

  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      try {
        const updated = await window.pilot.updateSession(sessionId, { title });
        setSessions((previous) =>
          previous.map((entry) => (entry.id === sessionId ? updated : entry)),
        );
        setSession((previous) =>
          previous && previous.id === sessionId
            ? {
                ...previous,
                title: updated.title,
                updatedAt: updated.updatedAt,
                approvalMode: updated.approvalMode,
              }
            : previous,
        );
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify],
  );

  const changeApprovalMode = useCallback(
    async (mode: ApprovalMode) => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) return;
      try {
        const updated = await window.pilot.updateSession(sessionId, {
          approvalMode: mode,
        });
        setSessions((previous) =>
          previous.map((entry) => (entry.id === sessionId ? updated : entry)),
        );
        setSession((previous) =>
          previous && previous.id === sessionId
            ? { ...previous, approvalMode: updated.approvalMode }
            : previous,
        );
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify],
  );

  const changeSessionModel = useCallback(
    async (modelId: string) => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) return;
      try {
        const updated = await window.pilot.setSessionModel(sessionId, modelId);
        setSessions((previous) =>
          previous.map((entry) => (entry.id === sessionId ? updated : entry)),
        );
        setSession((previous) =>
          previous && previous.id === sessionId
            ? {
                ...previous,
                sessionModelId: updated.sessionModelId,
                updatedAt: updated.updatedAt,
              }
            : previous,
        );
        const resource = settings?.modelResources.find(
          (item) => item.id === modelId,
        );
        const label = resource
          ? modelOptionLabel(
              modelResourceName(resource) || t("未命名模型"),
              resource.tag,
            )
          : "";
        notify(
          modelId
            ? t("这个任务将使用「{v1}」", { v1: label })
            : t("这个任务已跟随全局会话模型"),
          "info",
        );
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify, settings],
  );

  const stopRun = useCallback(async () => {
    const sessionId = activeSessionRef.current;
    if (!sessionId) return;
    if (!window.confirm(t("停止当前任务？停止后不会自动继续，需要重新发送。")))
      return;
    try {
      await window.pilot.cancelRun(sessionId);
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [notify]);

  /** 「继续等待」或 20 秒无操作：收起本次提醒，静默满下一个阈值会再提醒。 */
  const dismissModelWait = useCallback(() => {
    const sessionId = activeSessionRef.current;
    if (!sessionId) return;
    setModelWaits((previous) => omit(previous, sessionId));
  }, []);

  /** 「终止任务」：用户明确点了，不再二次确认，直接中止本轮。 */
  const terminateModelWait = useCallback(async () => {
    const sessionId = activeSessionRef.current;
    if (!sessionId) return;
    setModelWaits((previous) => omit(previous, sessionId));
    try {
      await window.pilot.cancelRun(sessionId);
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [notify]);

  const pauseRun = useCallback(async () => {
    const sessionId = activeSessionRef.current;
    if (!sessionId) return;
    if (!window.confirm(t("暂停当前任务？暂停后可随时点「继续」接着执行。")))
      return;
    try {
      await window.pilot.pauseRun(sessionId);
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [notify]);

  const continueRun = useCallback(async () => {
    const sessionId = activeSessionRef.current;
    if (!sessionId || continuing) return;
    setContinuing(true);
    try {
      await window.pilot.continueRun(sessionId);
      setActiveRuns((previous) => ({ ...previous, [sessionId]: true }));
      await loadSession(sessionId);
    } catch (error) {
      notify(errorMessage(error), "error");
    } finally {
      setContinuing(false);
    }
  }, [continuing, loadSession, notify]);

  const editMessage = useCallback(
    async (messageId: string, content: string) => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) return;
      try {
        await window.pilot.editMessage(sessionId, messageId, content);
        setFocusMessageId(null);
        setRunErrors((previous) => omit(previous, sessionId));
        setActiveRuns((previous) => ({ ...previous, [sessionId]: true }));
        // Old messages after the edit were dropped by the main process; clear
        // the cached transcript so loadSession does not merge them back in.
        sessionRef.current = null;
        setSession(null);
        await loadSession(sessionId);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [loadSession, notify],
  );

  /**
   * Open the confirmation for deleting one instruction. The count is taken from
   * the transcript the user is looking at, so the dialog can name how many
   * results go with it instead of warning in the abstract.
   */
  const requestDeleteMessage = useCallback((messageId: string) => {
    const sessionId = activeSessionRef.current;
    const current = sessionRef.current;
    if (!sessionId || !current) return;
    const index = current.messages.findIndex((message) => message.id === messageId);
    if (index < 0) return;
    setPendingInstructionDelete({
      sessionId,
      messageId,
      removing: current.messages.length - index - 1,
      preview: (current.messages[index]?.content ?? "").trim().slice(0, 160),
    });
  }, []);

  const deleteMessage = useCallback(
    async (messageId: string) => {
      requestDeleteMessage(messageId);
    },
    [requestDeleteMessage],
  );

  const confirmDeleteMessage = useCallback(async () => {
    const pending = pendingInstructionDelete;
    if (!pending) return;
    setDeletingInstruction(true);
    try {
      await window.pilot.deleteMessage(pending.sessionId, pending.messageId);
      setPendingInstructionDelete(null);
      setFocusMessageId(null);
      // The main process rewrote the transcript; drop the cached copy so
      // loadSession reads the shortened one instead of merging the old one.
      sessionRef.current = null;
      setSession(null);
      await loadSession(pending.sessionId);
      notify(
        pending.removing > 0
          ? t("已删除这条指令及其后的 {v1} 条消息。", { v1: pending.removing })
          : t("指令已删除。"),
        "info",
      );
    } catch (error) {
      notify(errorMessage(error), "error");
    } finally {
      setDeletingInstruction(false);
    }
  }, [loadSession, notify, pendingInstructionDelete]);

  const regenerate = useCallback(async () => {
    const sessionId = activeSessionRef.current;
    if (!sessionId) return;
    try {
      await window.pilot.regenerate(sessionId);
      setFocusMessageId(null);
      setRunErrors((previous) => omit(previous, sessionId));
      setActiveRuns((previous) => ({ ...previous, [sessionId]: true }));
      sessionRef.current = null;
      setSession(null);
      await loadSession(sessionId);
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [loadSession, notify]);

  const retryRun = useCallback(async () => {
    const sessionId = activeSessionRef.current;
    if (!sessionId) return;
    try {
      await window.pilot.retryRun(sessionId);
      setRunErrors((previous) => omit(previous, sessionId));
      setActiveRuns((previous) => ({ ...previous, [sessionId]: true }));
      sessionRef.current = null;
      setSession(null);
      await loadSession(sessionId);
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [loadSession, notify]);

  const revealSession = useCallback(
    async (
      target: Session,
      messageId?: string,
      page?: SessionPage | null,
    ): Promise<void> => {
      setView("chat");
      setReviewReportOpen(false);
      const root = workspaceRootOf(target);
      if (activeWorkspaceRef.current !== root) {
        const opened = await window.pilot.openWorkspace(root);
        activeWorkspaceRef.current = root;
        setActiveWorkspace(root);
        setWorkspaces((previous) =>
          previous.some((workspace) => workspace.path === root)
            ? previous.map((workspace) =>
                workspace.path === root ? opened.workspace : workspace,
              )
            : [opened.workspace, ...previous],
        );
        setSessions((previous) => [
          ...previous.filter((entry) => workspaceRootOf(entry) !== root),
          ...opened.sessions,
        ]);
        void loadDetail(root);
      }
      activeSessionRef.current = target.id;
      setActiveSessionId(target.id);
      setSessionLoading(true);
      // 搜索命中带回来的是一段正文窗口（`page`），不是整条转写：只把这一页放进
      // 窗口，跳过的执行步骤由占位框按需展开。没有窗口时才把整份会话摆上来。
      setFocusMessageId(page?.anchorId ?? messageId ?? null);
      if (page) {
        const cachedRuns = loadedRuns.current.get(target.id);
        const messages =
          cachedRuns && cachedRuns.size > 0
            ? restoreCachedRuns(target.messages, cachedRuns)
            : target.messages;
        setSession({ ...target, messages });
        setPendingProcesses(
          mergePendingProcesses(
            [],
            processPlaceholders(page.processes ?? [], messages),
            runsWithSteps(messages),
          ),
        );
        setSessionHasMoreBoth(page.hasMore);
        setSessionHasNewerFor(target.id, page.hasNewer ?? false);
      } else {
        setSession(target);
        setSessionHasMoreBoth(false);
        setSessionHasNewerFor(target.id, false);
      }
      setSessionLoading(false);
      setSessions((previous) => {
        const summary = summaryOf(target);
        const existing = previous.find((entry) => entry.id === target.id);
        // 窗口里只有命中附近那几页正文：条数沿用已有的会话摘要（没有摘要时用会话
        // 自己的消息总数），别把窗口条数当成整条会话的计数。
        const next: SessionSummary = existing
          ? {
              ...summary,
              messageCount: existing.messageCount,
              instructionCount: existing.instructionCount,
            }
          : page
            ? { ...summary, messageCount: page.session.messageCount }
            : summary;
        return existing
          ? previous.map((entry) => (entry.id === target.id ? next : entry))
          : [next, ...previous];
      });
    },
    [loadDetail, setSessionHasMoreBoth, setSessionHasNewerFor],
  );

  useEffect(
    () =>
      window.pilot.onFocusSession((sessionId) => {
        void (async () => {
          try {
            // 同样是「从外面跳进一个会话」：只取最新一页正文，不把整条转写
            // （含几十 MB 工具输出）拉进渲染进程，否则大1 会话点一下就卡死。
            let target: Session | null = null;
            let page: SessionPage | null = null;
            if (sessionRef.current?.id === sessionId) {
              target = sessionRef.current;
            } else {
              page = await window.pilot.getSessionPage(
                sessionId,
                undefined,
                SESSION_PAGE_SIZE,
                { dialogue: true },
              );
              target = page?.session ?? null;
            }
            if (target) await revealSession(target, undefined, page);
          } catch (error) {
            notify(errorMessage(error), "error");
          }
        })();
      }),
    [notify, revealSession],
  );

  const openMessage = useCallback(
    (sessionId: string, messageId: string) => {
      void (async () => {
        try {
          // 只取命中附近的一页正文（没有工具输出）。旧做法 getSession 会先把整条
          // 转写拉进渲染进程再渲染，大1 会话（含几十 MB 工具输出）点一下就卡死。
          const page = await window.pilot.getSessionAround(
            sessionId,
            messageId,
            SESSION_PAGE_SIZE,
            { dialogue: true },
          );
          const target = page?.session ?? null;
          if (!target) throw new Error(t("会话不存在，可能已被删除"));
          await revealSession(target, messageId, page);
        } catch (error) {
          notify(errorMessage(error), "error");
        }
      })();
    },
    [notify, revealSession],
  );

  const openSearchHit = useCallback(
    (hit: MessageSearchHit) => openMessage(hit.sessionId, hit.messageId),
    [openMessage],
  );

  const forkSession = useCallback(async () => {
    const sessionId = activeSessionRef.current;
    if (!sessionId) return;
    try {
      const fork = await window.pilot.forkSession(sessionId);
      activeSessionRef.current = fork.id;
      setActiveSessionId(fork.id);
      setSession(fork);
      setSessionHasMoreBoth(false);
      setSessionLoading(false);
      setLiveRuns((previous) => omit(previous, sessionId));
      setSessions((previous) => [
        summaryOf(fork),
        ...previous.filter((entry) => entry.id !== fork.id),
      ]);
      setView("chat");
      notify(t("已创建副本，可以从这里分叉尝试别的做法。"), "info", "session", {
        kind: "session",
        sessionId: fork.id,
      });
      void refreshSessions(workspaceRootOf(fork));
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [notify, refreshSessions]);

  const copyTranscript = useCallback(async () => {
    if (!session) return;
    try {
      // The UI may only hold one page; the main process has the full transcript.
      const text = await window.pilot.getSessionTranscript(session.id);
      if (!text.trim()) {
        notify(t("当前会话还没有可复制的内容。"), "warn");
        return;
      }
      if (!(await copyText(text))) {
        notify(t("复制失败，请稍后重试。"), "error");
        return;
      }
      // 复制入口现在收在「更多操作」菜单里，菜单会随即关闭，所以用铃铛回执。
      notify(t("已复制对话"));
    } catch {
      notify(t("复制失败，请稍后重试。"), "error");
    }
  }, [notify, session]);

  const todoSession = useCallback(
    (): string | null => activeSessionRef.current,
    [],
  );

  const addTodo = useCallback(
    async (text: string, priority: TodoPriority = "normal") => {
      const sessionId = todoSession();
      if (!sessionId) return;
      try {
        await window.pilot.addTodo(sessionId, text, undefined, priority);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify, todoSession],
  );

  /**
   * 正文里滑选一段话后「添加待办」。
   *
   * 与会话输入框加待办不同：这里可能连会话都还没有（新窗口先读了一段旧内容），
   * 所以缺会话时先建一个再写待办，否则选中的文字会静静丢掉。
   */
  const addSelectedTodo = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      try {
        let sessionId = activeSessionRef.current;
        if (!sessionId) {
          const workspacePath = activeWorkspaceRef.current;
          if (!workspacePath) {
            setWorkspaceDialogOpen(true);
            notify(t("先选择一个工作区。"), "warn");
            return;
          }
          const created = await window.pilot.createSession(workspacePath);
          sessionId = created.id;
          activeSessionRef.current = created.id;
          setActiveSessionId(created.id);
          setSession(created);
          setSessionHasMoreBoth(false);
          setPendingProcesses([]);
          setSessions((previous) => [
            summaryOf(created),
            ...previous.filter((entry) => entry.id !== created.id),
          ]);
          void refreshSessions(workspacePath);
        }
        await window.pilot.addTodo(sessionId, trimmed);
        await loadSession(sessionId);
        notify(t("已把选中内容加入待办。"), "info", "app", { kind: "todos" });
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [loadSession, notify, refreshSessions, setSessionHasMoreBoth],
  );

  const updateTodo = useCallback(
    async (todoId: string, text: string) => {
      const sessionId = todoSession();
      if (!sessionId) return;
      try {
        await window.pilot.updateTodo(sessionId, todoId, text);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify, todoSession],
  );

  const removeTodo = useCallback(
    async (todoId: string) => {
      const sessionId = todoSession();
      if (!sessionId) return;
      try {
        await window.pilot.removeTodo(sessionId, todoId);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify, todoSession],
  );

  const setTodoPriority = useCallback(
    async (todoId: string, priority: TodoPriority) => {
      const sessionId = todoSession();
      if (!sessionId) return;
      try {
        await window.pilot.setTodoPriority(sessionId, todoId, priority);
        // 优先级会改变列表顺序，重新拉一次会话以便面板立刻重排。
        await loadSession(sessionId);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [loadSession, notify, todoSession],
  );

  const sendTodo = useCallback(
    async (todoId: string) => {
      const sessionId = todoSession();
      if (!sessionId) return;
      try {
        const result = await window.pilot.sendTodo(sessionId, todoId);
        notify(
          result.queued
            ? t("待办已加入队列，当前任务结束后自动开始。")
            : t("待办已发送。"),
          "info",
        );
        await loadSession(sessionId);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [loadSession, notify, todoSession],
  );

  const sendAllTodos = useCallback(async () => {
    const sessionId = todoSession();
    if (!sessionId) return;
    try {
      const result = await window.pilot.sendAllTodos(sessionId);
      notify(
        result.failed > 0
          ? t("已发送 {v1} 项，{v2} 项失败。", {
              v1: result.sent,
              v2: result.failed,
            })
          : t("已发送 {v1} 项待办。", { v1: result.sent }),
        result.failed > 0 ? "warn" : "info",
      );
      await loadSession(sessionId);
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [loadSession, notify, todoSession]);

  const clearSentTodos = useCallback(async () => {
    const sessionId = todoSession();
    if (!sessionId) return;
    try {
      await window.pilot.clearSentTodos(sessionId);
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [notify, todoSession]);

  const decideApproval = useCallback(
    async (callId: string, approved: boolean, remember = false) => {
      try {
        await window.pilot.decideApproval(
          callId,
          approved,
          undefined,
          remember,
        );
      } catch (error) {
        notify(errorMessage(error), "error");
        setApprovals((previous) =>
          previous.filter((entry) => entry.callId !== callId),
        );
      }
    },
    [notify],
  );

  const removeQueueItem = useCallback(
    async (taskId: string) => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) return;
      try {
        await window.pilot.removeQueueItem(sessionId, taskId);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify],
  );

  const insertQueueItem = useCallback(
    async (taskId: string) => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) return;
      try {
        await window.pilot.insertQueueItem(sessionId, taskId);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify],
  );

  const updateQueueItem = useCallback(
    async (
      taskId: string,
      content: string,
      attachments?: { images?: string[]; references?: string[] },
    ) => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) return;
      try {
        await window.pilot.updateQueueItem(
          sessionId,
          taskId,
          content,
          attachments,
        );
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify],
  );

  const convertQueueItemToTodo = useCallback(
    async (taskId: string) => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) return;
      try {
        const todo = await window.pilot.convertQueueItemToTodo(
          sessionId,
          taskId,
        );
        if (todo)
          notify(t("已把排队任务转为待办。"), "info", "app", { kind: "todos" });
        await loadSession(sessionId);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [loadSession, notify],
  );

  /** 待办上的时钟按钮：把内容带进会话内的定时面板，由面板自己展开表单。 */
  const scheduleTodo = useCallback((todo: TodoItem) => {
    setScheduleSeed({
      content: todo.text,
      todoId: todo.id,
      sessionId: activeSessionRef.current ?? undefined,
    });
  }, []);

  const convertScheduledTaskToTodo = useCallback(
    async (taskId: string) => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) return;
      try {
        await window.pilot.convertScheduledTaskToTodo(sessionId, taskId);
        setScheduleRevision((value) => value + 1);
        notify(t("已把定时任务转为待办。"), "info", "app", { kind: "todos" });
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify],
  );

  const convertTodoToSchedule = useCallback(
    async (todoId: string, input: ScheduledTaskInput) => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) return null;
      try {
        const task = await window.pilot.convertTodoToSchedule(
          sessionId,
          todoId,
          input,
        );
        setScheduleRevision((value) => value + 1);
        notify(t("已把待办转为定时任务。"), "info", "app", {
          kind: "schedules",
        });
        return task;
      } catch (error) {
        notify(errorMessage(error), "error");
        return null;
      }
    },
    [notify],
  );

  const setFeedback = useCallback(
    (runId: string, rating: "up" | "down") => {
      const sessionId = activeSessionRef.current;
      const workspacePath = activeWorkspaceRef.current;
      if (!sessionId) return;
      setDetail((previous) =>
        previous
          ? {
              ...previous,
              runs: previous.runs.map((run) =>
                run.id === runId
                  ? {
                      ...run,
                      feedback: { rating, at: new Date().toISOString() },
                    }
                  : run,
              ),
            }
          : previous,
      );
      void window.pilot
        .setFeedback(sessionId, runId, rating)
        .then(() => {
          notify(
            rating === "up"
              ? t("已记录正反馈。")
              : t("已记录负反馈，Pilot 会复盘这次运行。"),
            "info",
          );
          if (workspacePath) void loadDetail(workspacePath);
        })
        .catch((error) => {
          notify(errorMessage(error), "error");
          if (workspacePath) void loadDetail(workspacePath);
        });
    },
    [loadDetail, notify],
  );

  const reflectRun = useCallback(
    async (runId: string): Promise<number> => {
      // 产品版没有进化库：复盘写入的经验没有落点，直接短路（按钮也已隐藏，
      // 这里守住键盘/未来调用方）。
      if (!evolutionEnabled) return 0;
      const sessionId = activeSessionRef.current;
      const workspacePath = activeWorkspaceRef.current;
      if (!sessionId) return 0;
      try {
        const entries = await window.pilot.reflectRun(sessionId, runId);
        if (workspacePath) void loadDetail(workspacePath);
        notify(
          entries.length > 0
            ? t("复盘完成，新增 {v1} 条项目记忆。", { v1: entries.length })
            : t("复盘完成，没有新的可复用经验。"),
          "info",
        );
        return entries.length;
      } catch (error) {
        notify(errorMessage(error), "error");
        return 0;
      }
    },
    [evolutionEnabled, loadDetail, notify],
  );

  const addMemory = useCallback(
    async (content: string, scope: 'global' | 'project' = 'project') => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) return;
      try {
        await window.pilot.addMemory(workspacePath, content, scope);
        await loadDetail(workspacePath);
      } catch (error) {
        notify(errorMessage(error), "error");
        throw error;
      }
    },
    [loadDetail, notify],
  );

  const deleteMemory = useCallback(
    async (memoryId: string, scope: 'global' | 'project' = 'project') => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) return;
      try {
        await window.pilot.deleteMemory(workspacePath, memoryId, scope);
        await loadDetail(workspacePath);
      } catch (error) {
        notify(errorMessage(error), "error");
        throw error;
      }
    },
    [loadDetail, notify],
  );

  const proposeEvolution = useCallback(async () => {
    const workspacePath = activeWorkspaceRef.current;
    if (!workspacePath) throw new Error("No active workspace");
    const profile = await window.pilot.proposeEvolution(workspacePath);
    await loadDetail(workspacePath);
    notify(
      t("已生成候选版本 v{v1}，请进行独立评审。", { v1: profile.version }),
      "info",
      "app",
      {
        kind: "settings",
      },
    );
  }, [loadDetail, notify]);

  const runSystemEvolution = useCallback(async () => {
    const workspacePath = activeWorkspaceRef.current;
    if (!workspacePath) throw new Error("No active workspace");
    const cycle = await window.pilot.runSystemEvolution(workspacePath);
    await loadDetail(workspacePath);
    notify(
      cycle.summary,
      cycle.status === "failed" ? "warn" : "info",
      "notice",
      {
        kind: "settings",
      },
    );
    return cycle;
  }, [loadDetail, notify]);

  const improveEvolutionFlow = useCallback(async () => {
    const version = await window.pilot.improveEvolutionFlow();
    const workspacePath = activeWorkspaceRef.current;
    if (workspacePath) await loadDetail(workspacePath);
    notify(
      version
        ? t("进化机制已更新到 v{v1}。", { v1: version.version })
        : t("当前进化机制无需调整。"),
      "info",
    );
    return version;
  }, [loadDetail, notify]);

  const rollbackEvolutionPolicy = useCallback(async () => {
    const version = await window.pilot.rollbackEvolutionPolicy();
    const workspacePath = activeWorkspaceRef.current;
    if (workspacePath) await loadDetail(workspacePath);
    notify(
      version
        ? t("已回滚到进化机制 v{v1}。", { v1: version.version })
        : t("没有可回滚的进化机制版本。"),
      "info",
      "app",
      { kind: "settings" },
    );
    return version;
  }, [loadDetail, notify]);

  /**
   * 进化记录不再自动裁剪，只有用户主动点「清理」才删。当前生效的策略版本
   * 会被保留：删掉它等于默默回退到内置默认值，不是「清理历史」的语义。
   */
  const clearEvolutionHistory = useCallback(async () => {
    await window.pilot.clearEvolutionHistory();
    const workspacePath = activeWorkspaceRef.current;
    if (workspacePath) await loadDetail(workspacePath);
    notify(t("已清理进化记录，当前生效的机制保留不变。"), "info", "app", {
      kind: "settings",
    });
  }, [loadDetail, notify]);

  const toggleAutoEvolve = useCallback(
    async (value: boolean) => {
      const next = await window.pilot.updateSettings({ autoEvolve: value });
      setSettings(next);
      notify(
        value ? t("已开启系统级自动进化。") : t("已关闭系统级自动进化。"),
        "info",
        "app",
        { kind: "settings" },
      );
    },
    [notify],
  );

  const reviewProfile = useCallback(
    async (profileId: string) => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) throw new Error("No active workspace");
      const result = await window.pilot.reviewProfile(workspacePath, profileId);
      await loadDetail(workspacePath);
      return result;
    },
    [loadDetail],
  );

  const benchmarkProfile = useCallback(
    async (profileId: string) => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) throw new Error("No active workspace");
      const report = await window.pilot.benchmarkProfile(
        workspacePath,
        profileId,
      );
      await loadDetail(workspacePath);
      return report;
    },
    [loadDetail],
  );

  const activateProfile = useCallback(
    async (profileId: string, force?: boolean) => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) throw new Error("No active workspace");
      const profile = await window.pilot.activateProfile(
        workspacePath,
        profileId,
        force,
      );
      await loadDetail(workspacePath);
      notify(t("版本 v{v1} 已启用。", { v1: profile.version }), "info", "app", {
        kind: "settings",
      });
    },
    [loadDetail, notify],
  );

  const rollbackProfile = useCallback(async () => {
    const workspacePath = activeWorkspaceRef.current;
    if (!workspacePath) throw new Error("No active workspace");
    const profile = await window.pilot.rollbackProfile(workspacePath);
    await loadDetail(workspacePath);
    notify(
      profile
        ? t("已回滚到版本 v{v1}。", { v1: profile.version })
        : t("没有可回滚的历史版本。"),
      "info",
      "app",
      { kind: "settings" },
    );
  }, [loadDetail, notify]);

  const deleteProfile = useCallback(
    async (profileId: string) => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) throw new Error("No active workspace");
      await window.pilot.deleteProfile(workspacePath, profileId);
      await loadDetail(workspacePath);
      notify(t("候选版本已删除。"), "info", "app", { kind: "settings" });
    },
    [loadDetail, notify],
  );

  const promoteProfile = useCallback(
    async (profileId: string) => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) throw new Error("No active workspace");
      const profile = await window.pilot.promoteProfile(
        workspacePath,
        profileId,
      );
      await loadDetail(workspacePath);
      notify(
        t("已生成全局候选 v{v1}，请独立评审后手动启用。", {
          v1: profile.version,
        }),
        "info",
        "app",
        {
          kind: "settings",
        },
      );
      return profile;
    },
    [loadDetail, notify],
  );

  const synthesizeGlobalProfile = useCallback(async () => {
    const workspacePath = activeWorkspaceRef.current;
    if (!workspacePath) throw new Error("No active workspace");
    // Every known workspace is offered as a source: the main process skips the
    // ones without an enabled profile and fails only when none qualify, so the
    // button keeps working as workspaces come and go.
    const paths = workspaces.map((entry) => entry.path);
    if (!paths.includes(workspacePath)) paths.push(workspacePath);
    const profile = await window.pilot.synthesizeGlobalProfile(paths);
    await loadDetail(workspacePath);
    notify(
      t("已生成全局草稿 v{v1}，请评审后手动启用。", { v1: profile.version }),
      "info",
      "app",
      {
        kind: "settings",
      },
    );
    return profile;
  }, [loadDetail, notify, workspaces]);

  const localizeProfile = useCallback(
    async (profileId: string, scope: "workspace" | "global") => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) throw new Error("No active workspace");
      const profile = await window.pilot.localizeProfile(
        scope,
        workspacePath,
        profileId,
      );
      await loadDetail(workspacePath);
      notify(
        t("已生成中文版本 v{v1}，请评审后再启用。", { v1: profile.version }),
        "info",
        "app",
        {
          kind: "settings",
        },
      );
      return profile;
    },
    [loadDetail, notify],
  );

  const explainProfile = useCallback(
    async (profileId: string, scope: "workspace" | "global") => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) throw new Error("No active workspace");
      const profile = await window.pilot.explainProfile(
        scope,
        workspacePath,
        profileId,
      );
      await loadDetail(workspacePath);
      notify(
        t("已用日常说法说明 v{v1}。", { v1: profile.version }),
        "info",
        "app",
        {
          kind: "settings",
        },
      );
      return profile;
    },
    [loadDetail, notify],
  );

  const benchmarkGlobalProfile = useCallback(
    async (profileId: string) => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) throw new Error("No active workspace");
      const report = await window.pilot.benchmarkGlobalProfile(profileId);
      await loadDetail(workspacePath);
      return report;
    },
    [loadDetail],
  );

  const reviewGlobalProfile = useCallback(
    async (profileId: string) => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) throw new Error("No active workspace");
      const result = await window.pilot.reviewGlobalProfile(profileId);
      await loadDetail(workspacePath);
      return result;
    },
    [loadDetail],
  );

  const activateGlobalProfile = useCallback(
    async (profileId: string, force?: boolean) => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) throw new Error("No active workspace");
      const profile = await window.pilot.activateGlobalProfile(
        profileId,
        force,
      );
      await loadDetail(workspacePath);
      notify(
        t("全局画像 v{v1} 已启用。", { v1: profile.version }),
        "info",
        "app",
        {
          kind: "settings",
        },
      );
    },
    [loadDetail, notify],
  );

  const rollbackGlobalProfile = useCallback(async () => {
    const workspacePath = activeWorkspaceRef.current;
    if (!workspacePath) throw new Error("No active workspace");
    const profile = await window.pilot.rollbackGlobalProfile();
    await loadDetail(workspacePath);
    notify(
      profile
        ? t("已回滚到全局画像 v{v1}。", { v1: profile.version })
        : t("没有可回滚的历史全局版本。"),
      "info",
    );
  }, [loadDetail, notify]);

  const deleteGlobalProfile = useCallback(
    async (profileId: string) => {
      const workspacePath = activeWorkspaceRef.current;
      if (!workspacePath) throw new Error("No active workspace");
      await window.pilot.deleteGlobalProfile(profileId);
      await loadDetail(workspacePath);
      notify(t("全局候选版本已删除。"), "info");
    },
    [loadDetail, notify],
  );

  const switchWorkspace = useCallback(
    async (path: string) => {
      await activateWorkspace(path);
    },
    [activateWorkspace],
  );

  const openSelfSource = useCallback(async () => {
    const result = await window.pilot.prepareSelfSource();
    await switchWorkspace(result.path);
    setView("chat");
    notify(
      result.copied
        ? t("已准备好自身源码工作区，可以开始修改 Pilot。")
        : t("已打开自身源码工作区。"),
      "info",
    );
  }, [switchWorkspace, notify]);

  const chatSelfSource = useCallback(async () => {
    const result = await window.pilot.prepareSelfSource();
    // 源码目录就是一个普通工作区：新建对话后把开场白放进输入框，
    // 用户可以改成自己的说法，再由 Pilot 读 SELF.md、修改、跑门禁并构建。
    await newSession(result.path);
    composerSeedKeyRef.current += 1;
    setComposerSeed({
      key: composerSeedKeyRef.current,
      text: t(
        "我想改造自己的 Pilot。请先读 SELF.md，了解源码结构和构建方式，然后用简短的话说明可以定制哪些地方，并问我最想改什么。先不要改代码，等我确认。",
      ),
    });
    notify(
      result.copied
        ? t("已准备好自身源码工作区，可以开始告诉 Pilot 你想改什么。")
        : t("已打开自身源码工作区，可以开始告诉 Pilot 你想改什么。"),
      "info",
    );
  }, [newSession, notify]);

  const loadPersonal = useCallback(() => window.pilot.personalEvolution(), []);
  const savePersonalVersion = useCallback(
    (input: { name: string; note?: string }) =>
      window.pilot.savePersonalVersion(input),
    [],
  );
  const restorePersonalVersion = useCallback(
    (versionId: string) => window.pilot.restorePersonalVersion(versionId),
    [],
  );
  const submitPersonalVersion = useCallback(
    (versionId: string, note: string) =>
      window.pilot.submitPersonalVersion(versionId, note),
    [],
  );
  const revealPersonalContribution = useCallback(
    (contributionId: string) =>
      window.pilot.revealPersonalContribution(contributionId),
    [],
  );
  const preparePersonalUpgrade = useCallback(
    () => window.pilot.preparePersonalUpgrade(),
    [],
  );
  const applyPersonalUpgrade = useCallback(
    () => window.pilot.applyPersonalUpgrade(),
    [],
  );
  const validatePersonalUpgrade = useCallback(
    () => window.pilot.validatePersonalUpgrade(),
    [],
  );
  const rollbackPersonalUpgrade = useCallback(
    () => window.pilot.rollbackPersonalUpgrade(),
    [],
  );
  const askResolveUpgrade = useCallback(
    async (
      sourcePath: string,
      conflicts: string[],
      toVersion: string,
      officialCopyPath?: string,
    ) => {
      if (activeWorkspaceRef.current !== sourcePath)
        await switchWorkspace(sourcePath);
      composerSeedKeyRef.current += 1;
      setComposerSeed({
        key: composerSeedKeyRef.current,
        text: officialCopyPath
          ? t(
              "官方已经升级到 v{v1}，但找不到升级前的官方基线，无法自动合并。新版官方源码已复制到 {v2}，我当前的个人源码在工作区根目录。请逐文件对比，把官方更新迁移进来，同时保留我的改动，并检查跨文件调用是否同步（例如方法、类型或参数变了，所有调用方都要一起改）。完成后运行 pnpm typecheck 和 pnpm test，全部通过后运行 node scripts/self-build.mjs 构建个人版。",
              { v1: toVersion, v2: officialCopyPath },
            )
          : t(
              "官方已经合并到 v{v1}，以下文件还留着冲突标记（<<<<<<< 我的版本 / >>>>>>> 官方 v{v1}）：\n{v2}\n\n请逐个解决冲突，既保留我的意图也吸收官方更新，并检查跨文件调用是否同步（例如方法、类型或参数变了，所有调用方都要一起改）。然后运行 pnpm typecheck 和 pnpm test，全部通过后运行 node scripts/self-build.mjs 构建个人版，并告诉我改了什么。",
              { v1: toVersion, v2: conflicts.join("\n") },
            ),
      });
      setView("chat");
    },
    [switchWorkspace],
  );
  const askFixUpgrade = useCallback(
    async (sourcePath: string, details: string, toVersion: string) => {
      if (activeWorkspaceRef.current !== sourcePath)
        await switchWorkspace(sourcePath);
      composerSeedKeyRef.current += 1;
      setComposerSeed({
        key: composerSeedKeyRef.current,
        text: t(
          "我把官方 v{v1} 合并进了个人源码，但检查没有通过：\n\n{v2}\n\n请定位并修复。重点检查跨文件调用是否一致：官方可能改了方法、类型或参数，而我的改动仍按旧接口调用。修好后运行 pnpm typecheck、pnpm test 和 node scripts/self-build.mjs，最后说明改了什么。",
          { v1: toVersion, v2: details.slice(0, 4_000) },
        ),
      });
      setView("chat");
    },
    [switchWorkspace],
  );
  const askPilotToBuild = useCallback(
    async (sourcePath: string) => {
      if (activeWorkspaceRef.current !== sourcePath)
        await switchWorkspace(sourcePath);
      composerSeedKeyRef.current += 1;
      setComposerSeed({
        key: composerSeedKeyRef.current,
        text: t(
          "请按 SELF.md 的流程构建我的个人版：先检查当前改动，特别确认官方更新和我的改动在跨文件调用上是否一致（例如某个方法、类型或参数被改后，所有调用方是否同步），然后运行 pnpm typecheck、pnpm test 和 node scripts/self-build.mjs；失败就修到通过，最后告诉我实验版目录和改了什么。",
        ),
      });
      setView("chat");
    },
    [switchWorkspace],
  );

  const pickWorkspace = useCallback(async () => {
    try {
      const path = await window.pilot.pickFolder();
      if (!path) return;
      await switchWorkspace(path);
      setWorkspaceDialogOpen(false);
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [notify, switchWorkspace]);

  const removeWorkspace = useCallback(
    async (path: string) => {
      await window.pilot.removeWorkspace(path);
      const data = await window.pilot.bootstrap();
      applyBootstrap(data);
      notify(t("工作区已移除。"), "info");
    },
    [applyBootstrap, notify],
  );

  /**
   * 侧栏右键里的「移除工作区」。
   *
   * 确认框放在这一层而不是 Sidebar 里：侧栏只拿到分组路径与名字，
   * 而这里能从 workspaces 取到完整条目，且同一个确认文案与工作区弹窗保持一致。
   * 失败必须自己接住——这里是 `void` 调用，未捕获的 Promise 只会变成一条控制台报错。
   */
  const removeWorkspaceFromSidebar = useCallback(
    async (path: string) => {
      const name = workspaces.find((entry) => entry.path === path)?.name ?? path;
      if (
        !window.confirm(
          t("移除工作区「{v1}」？\n\n会话、项目记忆和自我进化版本将一并从此设备删除，不会删除磁盘上的文件夹。", { v1: name }),
        )
      ) {
        return;
      }
      try {
        await removeWorkspace(path);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify, removeWorkspace, workspaces],
  );

  /** 从工作区列表打开导出：先关列表弹窗，让勾选范围的对话框独占屏幕。 */
  const openPackExport = useCallback((workspace: WorkspaceSummary) => {
    setPackDialog({
      mode: "export",
      workspacePath: workspace.path,
      workspaceName: workspace.name,
    });
  }, []);

  /**
   * 侧栏右键「导出工作区…」只拿得到路径：名字从工作区列表里查。
   * 不在列表里时让对话框退回显示路径，不阻止导出。
   */
  const openPackExportByPath = useCallback(
    (path: string) => {
      const found = workspaces.find((item) => item.path === path);
      setPackDialog({
        mode: "export",
        workspacePath: path,
        workspaceName: found?.name ?? null,
      });
    },
    [workspaces],
  );

  const openPackImport = useCallback(() => {
    setPackDialog({ mode: "import", workspacePath: null, workspaceName: null });
  }, []);

  /**
   * 导入完成后先重读 bootstrap（包里可能带了设置），再打开这个新工作区。
   * 不重新读的话，设置项要等到下次启动才生效，看起来像没导进去。
   */
  const finishPackImport = useCallback(
    async (path: string) => {
      const data = await window.pilot.bootstrap();
      applyBootstrap(data);
      await switchWorkspace(path);
      setView("chat");
      notify(t("工作区已导入。"), "info");
    },
    [applyBootstrap, notify, switchWorkspace],
  );

  const revealWorkspace = useCallback(
    async (path: string) => {
      try {
        await window.pilot.openWorkspaceFolder(path);
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify],
  );

  /**
   * 应用级快捷键。渲染层监听的收益是「任何页面、任何弹框开着都生效」，
   * 代价是窗口失焦后无效。故意不往 Electron 的 globalShortcut 上注册：
   * Ctrl+N / Ctrl+K / Ctrl+, 在浏览器、编辑器里都是别人的常用键，系统级抢占
   * 会让用户在自己的别的软件里按 Ctrl+K 弹出 Pilot。
   *
   * 托盘菜单（window-tray.ts）也不加 accelerator：菜单项与这里各触发一次，
   * 一次按键会新建两个任务。
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // 判定规则（含 Alt / 长按 / 输入法组合这些否定条件）在 app-shortcuts.ts 里，有单测。
      const shortcut = matchAppShortcut(event);
      if (!shortcut) return;
      event.preventDefault();
      if (shortcut === "new-session") {
        setCommandOpen(false);
        void newSession();
      } else if (shortcut === "command-palette") {
        setCommandOpen((value) => !value);
      } else {
        // 面板开着时先收面板：否则设置页和面板两层遮罩叠在一起，
        // 关设置还得再按一次 Esc 才能回到会话。与 Ctrl+N 的收法保持一致。
        setCommandOpen(false);
        setUpdateOpen(false);
        if (settingsOpen) closeSettings();
        else openSettings();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [newSession, settingsOpen, closeSettings, openSettings]);

  const workspace = useMemo(
    () => workspaces.find((entry) => entry.path === activeWorkspace) ?? null,
    [activeWorkspace, workspaces],
  );

  // 任务资源抽屉是挂载 / 卸载的，但分类上的数量要在**打开那一刻**就有：会话切好
  // 之后在空闲时把链接、工具、会话记录、产出文件先预取进缓存
  // （`session-resources-cache`），第一次打开抽屉也是现成数字，不必先空着再逐个
  // 补齐；之后的每次打开都直接命中同一份快照，不重算。
  // 账号库单独一份：它不属于某个会话，而且逐号探端口是这里最贵的一类，
  // 所以只靠它自己的 30 秒快照窗口摊成本，与会话版本无关。
  // 运行中的会话跳过：它每存一条消息 `updatedAt` 就变一次，预取只会反复作废重拉，
  // 等这一轮结束再补。
  const resourceSessionId = session?.id ?? "";
  const resourceSessionVersion =
    session && !session.running ? session.updatedAt : "";
  const resourceWorkspacePath = session?.workspacePath ?? "";
  useEffect(() => {
    if (!resourceSessionId || !resourceSessionVersion) return undefined;
    const prefetch = (): void => {
      prefetchSessionResources({
        sessionId: resourceSessionId,
        resourceVersion: resourceSessionVersion,
        workspacePath: resourceWorkspacePath || null,
      });
      prefetchAccountsSnapshot();
    };
    if (typeof window.requestIdleCallback !== "function") {
      const timer = window.setTimeout(prefetch, 150);
      return () => window.clearTimeout(timer);
    }
    const handle = window.requestIdleCallback(prefetch, { timeout: 2000 });
    return () => window.cancelIdleCallback(handle);
  }, [resourceSessionId, resourceSessionVersion, resourceWorkspacePath]);

  /**
   * Ctrl+K 面板的条目。顺序即默认顺序：最常用的几个操作在前，视图切换在后。
   *
   * 每条都指向这里已有的一个动作，面板本身不新造行为——两边各写一套的话，
   * 快捷键能用而侧栏不能用（或者反过来）就成了新的不一致来源。
   */
  const paletteCommands = useMemo<PaletteCommand[]>(() => {
    const act = t("操作");
    const look = t("视图");
    const viewCommand = (
      id: string,
      title: string,
      view: MainView,
      icon: ReactNode,
      keywords: string[],
    ): PaletteCommand => ({
      id,
      title,
      group: look,
      keywords,
      icon,
      run: () => setView(view),
    });
    return [
      {
        id: "new-session",
        title: t("新建任务"),
        group: act,
        keywords: ["new", "task", "session", "chat"],
        icon: <PlusIcon width={16} height={16} />,
        shortcut: "Ctrl+N",
        run: () => void newSession(),
      },
      {
        id: "open-settings",
        title: t("打开设置"),
        group: act,
        keywords: ["settings", "preferences", "config"],
        icon: <SettingsIcon width={16} height={16} />,
        shortcut: "Ctrl+,",
        run: () => openSettings(),
      },
      {
        id: "add-workspace",
        title: t("添加工作区"),
        group: act,
        keywords: ["workspace", "folder", "open", "add"],
        icon: <FolderIcon width={16} height={16} />,
        run: () => void pickWorkspace(),
      },
      {
        id: "manage-workspaces",
        title: t("管理工作区"),
        group: act,
        keywords: ["workspace", "list", "manage"],
        icon: <LayersIcon width={16} height={16} />,
        run: () => setWorkspaceDialogOpen(true),
      },
      {
        id: "phone-connect",
        title: t("设备互联"),
        group: act,
        keywords: ["device", "link", "phone", "pair", "companion", "remote", "client"],
        icon: <DevicesIcon width={16} height={16} />,
        run: () => setCompanionOpen(true),
      },
      {
        id: "toggle-theme",
        title: t("切换主题"),
        group: act,
        keywords: ["theme", "dark", "light", "appearance"],
        icon: <MoonIcon width={16} height={16} />,
        run: () => void toggleTheme(),
      },
      {
        id: "check-updates",
        title: t("检查更新"),
        group: act,
        keywords: ["update", "upgrade", "version"],
        icon: <UpdateIcon width={16} height={16} />,
        run: () => openUpdates(),
      },
      {
        id: "export-pack",
        title: t("导出工作区包"),
        group: act,
        keywords: ["pack", "export", "zip", "workspace"],
        icon: <DownloadIcon width={16} height={16} />,
        disabled: !workspace,
        run: () => {
          if (workspace) openPackExport(workspace);
        },
      },
      {
        id: "import-pack",
        title: t("导入工作区包"),
        group: act,
        keywords: ["pack", "import", "zip", "workspace"],
        icon: <DownloadIcon width={16} height={16} />,
        run: () => openPackImport(),
      },
      viewCommand(
        "view-chat",
        t("会话"),
        "chat",
        <ChatIcon width={16} height={16} />,
        ["chat", "session", "conversation"],
      ),
      viewCommand(
        "view-todos",
        t("待办"),
        "todos",
        <TodoIcon width={16} height={16} />,
        ["todo", "task"],
      ),
      viewCommand(
        "view-knowledge",
        t("全局会话"),
        "knowledge",
        <BookOpenIcon width={16} height={16} />,
        ["knowledge", "search", "library"],
      ),
      viewCommand(
        "view-memory",
        t("记忆"),
        "memory",
        <BookmarkIcon width={16} height={16} />,
        ["memory", "note"],
      ),
      {
        // 画像与偏好搬进设置后，面板里不再有这两个页面；命令面板直接深链到那两节。
        id: "open-user-profile",
        title: t("用户画像"),
        group: look,
        keywords: ["profile", "preference", "habit", "画像", "偏好"],
        icon: <ProfileIcon width={16} height={16} />,
        run: () => openSettings("profile"),
      },
      viewCommand(
        "view-tools",
        t("工具"),
        "tools",
        <WrenchIcon width={16} height={16} />,
        // 「工具」页只列系统工具；技能另有 view-skills 一页，所以这里不再挂 skill 关键字，
        // 否则命令面板里搜 skill 会同时列出两页，点「工具」却看不到技能。
        ["tool"],
      ),
      viewCommand(
        "view-skills",
        t("技能"),
        "skills",
        <LayersIcon width={16} height={16} />,
        ["skill", "workflow", "技能", "流程"],
      ),
      viewCommand(
        "view-scheduled",
        t("定时"),
        "scheduled",
        <ClockIcon width={16} height={16} />,
        ["schedule", "timer", "cron"],
      ),
      viewCommand(
        "view-plugins",
        t("插件"),
        "plugins",
        <PlugIcon width={16} height={16} />,
        ["plugin", "market"],
      ),
      viewCommand(
        "view-models",
        t("模型"),
        "models",
        <BrainIcon width={16} height={16} />,
        ["model", "endpoint", "cost"],
      ),
      {
        id: "open-appearance",
        title: t("外观与语言"),
        group: look,
        keywords: [
          "preferences",
          "appearance",
          "theme",
          "language",
          "locale",
          "偏好",
          "外观",
          "语言",
        ],
        icon: <SettingsIcon width={16} height={16} />,
        run: () => openSettings("appearance"),
      },
    ];
  }, [
    newSession,
    openPackExport,
    openPackImport,
    openSettings,
    openUpdates,
    pickWorkspace,
    toggleTheme,
    workspace,
  ]);

  // 任务级模型：只在任务会话里选。空值表示跟随全局会话模型。
  // 触发器只放名称（顶栏很窄），模型名和标签只在展开的列表里出现。
  const sessionModelOptions = useMemo(() => {
    const resources = settings?.modelResources ?? [];
    const nameFor = (resource: (typeof resources)[number]): string =>
      modelResourceName(resource) || t("未命名模型");
    const inherited =
      resources.find((item) => item.id === settings?.sessionModelId) ??
      resources[0];
    return [
      {
        value: "",
        label: inherited
          ? t("跟随全局（{v1}）", { v1: nameFor(inherited) })
          : t("跟随全局会话模型"),
        triggerLabel: t("跟随全局"),
        detail: inherited?.model.trim() || undefined,
        note: inherited
          ? normalizeModelTag(inherited.tag) || undefined
          : undefined,
      },
      ...resources.map((resource) => ({
        value: resource.id,
        label: nameFor(resource),
        detail: resource.model.trim() || undefined,
        note: normalizeModelTag(resource.tag) || undefined,
      })),
    ];
  }, [settings]);

  const sessionModelValue =
    session?.sessionModelId &&
    (settings?.modelResources ?? []).some(
      (item) => item.id === session.sessionModelId,
    )
      ? session.sessionModelId
      : "";
  // 切换对话时先清空 session 再加载；加载期间继续显示上一份内容（轻微变淡且不可交互），
  // 就绪后淡入。直接换成「载入会话…」会白屏闪一下，切得越快越明显。
  const { staged: stagedSession, swapping: sessionSwapping } = sessionSwapView({
    session,
    loading: sessionLoading,
    previous: lastSessionRef.current,
  });
  // 新对话挂上去的那一瞬单独给一次淡入：内容硬替换才是「突兀」的主因，
  // 光靠加载期间压暗挡不住。只动 opacity / transform，不重排布局。
  const stagedId = stagedSession?.id ?? null;

  const [enteringSessionId, setEnteringSessionId] = useState<string | null>(
    null,
  );
  const enteredIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!stagedId || sessionSwapping || enteredIdRef.current === stagedId)
      return;
    enteredIdRef.current = stagedId;
    setEnteringSessionId(stagedId);
    const timer = window.setTimeout(() => setEnteringSessionId(null), 200);
    return () => window.clearTimeout(timer);
  }, [stagedId, sessionSwapping]);
  const live = activeSessionId ? liveRuns[activeSessionId] : undefined;
  const running = Boolean(
    activeSessionId && (activeRuns[activeSessionId] || session?.running),
  );
  const runningSince =
    live?.startedAt ??
    (session?.runStartedAt ? Date.parse(session.runStartedAt) : undefined);
  const activeApprovals = approvals.filter(
    (entry) => entry.sessionId === activeSessionId,
  );
  const activeModelWait = activeSessionId
    ? modelWaits[activeSessionId]
    : undefined;
  const activeRunError = activeSessionId
    ? runErrors[activeSessionId]
    : undefined;
  // 产品版没有进化入口：草稿数不该报出来，即使库里还留着旧草稿。
  // 数出来的值只给铃铛：设置齿轮原先也挂角标，两处计数会互相打架。
  const draftProfileCount = evolutionEnabled
    ? (detail?.profiles.filter((profile) => profile.status === "draft")
        .length ?? 0)
    : 0;
  // 左下角入口打开的每一页（待办 / 定时 / 记忆 / 工具 / 插件 / 模型 / 偏好，以及会话 /
  // 链接 / 文档三个全局资源页）都占用右侧整块区域：标题、统计与筛选在页面自己身上，
  // 会话顶栏在这里只剩和这一页无关的控件，所以整条不渲染（见 hidesSessionTopbar）。
  const fullBleed = hidesSessionTopbar(view);
  /**
   * 当前正在看的远程会话。顶栏不为此让位：远程视图仍用本机那条 55px 的
   * `.topbar`，只把内容换成「哪台机器 + 哪条会话」。早先这里另起一条约 30px
   * 的身份条并隐藏顶栏，结果同一条会话在本机与远程之间整块正文下移一截，
   * 用户看到的就是「会话区显示不一致」。
   */
  const remoteViewOpen = view === "chat" && remoteActive !== null;
  const chromeHidden = fullBleed;
  const activeRemoteHost = remoteActive
    ? remoteHosts.find((entry) => entry.id === remoteActive.hostId) ?? null
    : null;
  const activeRemoteTitle = remoteActive
    ? remoteSessions[remoteActive.hostId]?.find(
        (entry) => entry.id === remoteActive.sessionId,
      )?.title ?? ""
    : "";
  /**
   * 这条远程会话在对方电脑上属于哪个工作区。侧栏行会显示，进入会话后顶栏
   * 的身份条也要显示——否则「远程会话没有工作区」的印象只在点进去之后出现。
   */
  const activeRemoteWorkspace = remoteActive
    ? remoteSessions[remoteActive.hostId]?.find(
        (entry) => entry.id === remoteActive.sessionId,
      )?.workspaceName ?? ""
    : "";
  /** 远程顶栏右端那枚状态胶囊：与侧栏组头的状态同一个含义，不同尺寸。 */
  const activeRemoteState = activeRemoteHost
    ? activeRemoteHost.state === "online"
      ? t("已连接")
      : activeRemoteHost.state === "connecting"
        ? t("连接中")
        : activeRemoteHost.state === "error"
          ? activeRemoteHost.error || t("连接失败")
          : t("未连接")
    : "";

  // Context usage is estimated locally from the transcript (and the answer
  // currently streaming), so the readout never costs a model request and never
  // waits on an IPC round trip.
  const contextUsage = useMemo(
    () =>
      session
        ? transcriptUsage(
            session.messages,
            `${liveAnswerText(live)}${live?.answer ? live.content : ""}`,
          )
        : null,
    [session, live?.answer, live?.content],
  );

  // 会话级操作原来平铺成七个图标，现在收进一个「更多操作」菜单：
  // 顶栏少占约 230px，标题不再被挤成两三个字，面板打开状态改用勾选表达。
  const sessionMenuItems: TopbarMenuItem[] = [];
  if (session) {
    sessionMenuItems.push({
      key: "copy-transcript",
      label: t("复制对话"),
      icon: <CopyIcon width={15} height={15} />,
      onSelect: () => void copyTranscript(),
    });
    sessionMenuItems.push({
      key: "session-report",
      label: t("会话报告"),
      hint: t("这一轮做了什么、改了什么、验证过没有"),
      icon: <FileIcon width={15} height={15} />,
      active: reportOpen,
      onSelect: () => setReportOpen(true),
    });
    // 「任务资源」只保留导航栏右侧那一个图标，避免两个入口互相抢焦点。
    if (session.kind !== "review") {
      sessionMenuItems.push({
        key: "fork",
        label: t("创建副本"),
        hint: t("基于当前会话新建一个副本"),
        icon: <LayersIcon width={15} height={15} />,
        onSelect: () => void forkSession(),
      });
      sessionMenuItems.push({
        key: "checkpoints",
        label: t("回退点"),
        hint: t("回退点：恢复文件或对话"),
        icon: <HistoryIcon width={15} height={15} />,
        active: checkpointsOpen,
        onSelect: () => setCheckpointsOpen(true),
      });
      sessionMenuItems.push({
        key: "trail",
        label: t("对话卡点"),
        hint: t("看这次运行停在哪一步、停了多久"),
        icon: <ClockIcon width={15} height={15} />,
        active: trailOpen,
        onSelect: () => setTrailOpen(true),
      });
      sessionMenuItems.push({
        key: "changes",
        label: t("变更审阅"),
        hint: t("变更审阅：比较并撤销本次会话修改的文件"),
        icon: <DiffIcon width={15} height={15} />,
        active: changesOpen,
        onSelect: () => setChangesOpen(true),
      });
      // 定时任务不再是弹框：入口在输入框上方的待办列表下面，与移动端一致。
    }
    // 产出质量属于进化闸门（评估、候选版本、裁决），产品版不提供。
    if (evolutionEnabled) {
      // 产出质量是工作区级的，不跟会话类型走：评审会话也要能裁决上一份产出。
      sessionMenuItems.push({
        key: "quality",
        label: t("产出质量"),
        hint: t("看评估分数、裁决候选版本：超过基线才会生成候选"),
        icon: <SparkIcon width={15} height={15} />,
        dividerBefore: true,
        active: qualityOpen,
        badge: detail?.quality ? bellCount(detail.quality) : 0,
        onSelect: () => setQualityOpen(true),
      });
    }
  }

  if (!booted) {
    return (
      <div className="app-splash">
        <PilotLogo width={52} height={52} channel={buildChannel} />
        <span className="splash-brand">PILOT</span>
        <i className="spinner" />
      </div>
    );
  }

  if (fatal) {
    return (
      <div className="app-fatal">
        <PilotLogo width={46} height={46} channel={buildChannel} />
        <h1>{t("Pilot 无法启动")}</h1>
        <p>{fatal}</p>
        <button
          type="button"
          className="button primary"
          onClick={() => window.location.reload()}
        >
          {t("重试")}
        </button>
      </div>
    );
  }

  return (
    <div className="app" data-platform={platform} data-host={host}>
      <div
        className="titlebar"
        data-fullscreen={fullscreen ? "true" : undefined}
        title={host === "server" ? t("双击顶栏切换全屏") : undefined}
        onDoubleClick={(event) => {
          // 网页端双击顶栏空白处切换全屏。按钮、链接、资源条上的双击留给它们自己。
          if (host !== "server") return;
          const target = event.target as HTMLElement;
          if (
            target.closest(
              'button, a, input, select, textarea, [role="button"], .resource-meters',
            )
          )
            return;
          toggleFullscreen();
        }}
      >
        <div className="titlebar-brand">
          <PilotLogo width={18} height={18} channel={buildChannel} />
          <span>PILOT</span>
          <span className="titlebar-tag">
            LOCAL AGENT{version ? ` · v${version}` : ""}
          </span>
        </div>
        <div className="titlebar-path">{workspace?.path ?? ""}</div>
        {/* 本机负载常驻在窗口最上边这条栏：切到任何视图都能看；点击看详情。 */}
        <ResourceMeters
          workspacePath={detail?.workspace.path ?? activeWorkspace ?? undefined}
          onOpen={() => setResourceDialogOpen(true)}
        />
        {/* 铃铛、深浅模式、设备互联属于「整个窗口」，所以跟着窗口标题栏走：
            切到任何视图（包括隐藏会话顶栏的整宽页面）都在同一个位置，
            也不会随会话切换而左右跳动。设置与它们同组，仍在最右侧。 */}
        <div className="titlebar-actions">
          {/* 小铃铛：所有提示的唯一历史 + 待审批汇总。带目标的条目可点，
              直接跳到会话 / 定时任务 / 记忆 / 设置 / 更新页；产出质量的裁决
              入口在会话顶栏的三个点菜单里。 */}
          <NotificationCenter
            open={noticesOpen}
            notices={notices}
            pendingApprovals={approvals.length}
            pendingDrafts={draftProfileCount}
            onOpenDrafts={() => {
              setNoticesOpen(false)
              openSettings()
            }}
            onOpenChange={setNoticesOpen}
            onMarkAllRead={markAllNoticesRead}
            onClear={clearNotices}
            onOpenTarget={openNoticeTarget}
            onOpenApprovals={openFirstApproval}
          />

          {/* 语义用开关而不是「按下的按钮」：这颗图标的点击是切到另一档，
              aria-pressed 配「切换到深色模式」的标签会互相矛盾（读屏会念成
              「切换到深色模式，已按下」）。改成 role=switch + 深色模式是否开启，
              读屏结果是「深色模式，开关，已开启」；提示文字仍描述将要发生的动作。 */}
          <button
            type="button"
            className="titlebar-icon titlebar-theme"
            onClick={() => void toggleTheme()}
            title={isLightTheme ? t("切换到深色模式") : t("切换到浅色模式")}
            role="switch"
            aria-checked={!isLightTheme}
            aria-label={t("深色模式")}
          >
            {/* 换主题时给图标换一个 key，让 React 重挂载它：新图标从零开始播
                一次弹入，而不是从月亮直接变成太阳。这个反馈把「刚才那一下
                换了全局主题」交代在用户点的那颗按钮上。 */}
            <span className="titlebar-theme-glyph" key={isLightTheme ? "sun" : "moon"}>
              {isLightTheme ? (
                <MoonIcon width={15} height={15} />
              ) : (
                <SunIcon width={15} height={15} />
              )}
            </span>
          </button>

          <button
            type="button"
            className={`titlebar-icon${companionOpen ? " is-active" : ""}`}
            onClick={() => setCompanionOpen(true)}
            title={t("设备互联")}
            aria-label={t("设备互联")}
          >
            <DevicesIcon width={15} height={15} />
          </button>

          {/* 设置放在最后：它属于「这台机器」这一组，也不跟会话操作混在一起。
              进化草稿的待确认数不再挂在齿轮上：计数统一由铃铛显示，
              齿轮上多一个角标就会遮住左侧的设备互联按钮。 */}
          <button
            type="button"
            className={`titlebar-icon${settingsOpen ? " is-active" : ""}`}
            title={t("设置")}
            aria-label={t("设置")}
            onClick={() => openSettings()}
          >
            <SettingsIcon width={15} height={15} />
          </button>

          {/* 网页端没有原生最大化键：全屏按钮替它站在最右，点一下整页全屏。 */}
          {host === "server" ? (
            <button
              type="button"
              className="titlebar-icon titlebar-fullscreen"
              title={fullscreen ? t("退出全屏") : t("全屏")}
              aria-label={fullscreen ? t("退出全屏") : t("全屏")}
              onClick={toggleFullscreen}
            >
              {fullscreen ? (
                <CollapseIcon width={15} height={15} />
              ) : (
                <ExpandIcon width={15} height={15} />
              )}
            </button>
          ) : null}
        </div>
      </div>

      <div className="app-shell">
        <Sidebar
          workspaces={workspaces}
          activeWorkspace={activeWorkspace}
          sessions={sessions}
          activeSession={activeSessionId}
          view={view}
          version={version}
          update={update}
          updateOpen={updateOpen}
          onPickWorkspace={() => void pickWorkspace()}
          onPackExportWorkspace={openPackExportByPath}
          onNewSession={(workspacePath) => void newSession(workspacePath)}
          todoCount={sessions.reduce((sum, entry) => sum + entry.todoCount, 0)}
          scheduledCount={scheduledCount}
          onSelectSession={selectSession}
          onDeleteSession={(target) => void deleteSession(target)}
          onObserveSession={(target) => openObserver(target.id, target.title)}
          onAskWorkspace={openWorkspaceObserver}
          onOpenSearchHit={openSearchHit}
          onView={setView}
          onOpenUpdate={openUpdates}
          onCloseUpdate={closeUpdates}
          onCheckUpdate={checkForUpdates}
          onDownloadUpdate={downloadUpdate}
          onInstallUpdate={installUpdate}
          onInstallUpdateWhenIdle={installUpdateWhenIdle}
          onCancelIdleInstall={cancelIdleInstall}
          onRevealWorkspace={(path) => void revealWorkspace(path)}
          onRemoveWorkspace={removeWorkspaceFromSidebar}
          defaultWorkspacePath={settings?.defaultWorkspacePath ?? null}
          onOpenWorkspaceSettings={() => openSettings("workspace")}
          memoryCount={detail?.memory.length ?? 0}
          remoteHosts={remoteHosts}
          remoteReversePeers={remoteReversePeers}
          remoteSessions={remoteSessions}
          activeRemote={remoteActive}
          remoteBusyId={remoteBusyId}
          onPairRemote={() => {
            setRemotePairError("");
            setRemotePairOpen(true);
          }}
          onConnectRemote={(hostId) => void connectRemoteHost(hostId)}
          onDisconnectRemote={(hostId) => void disconnectRemoteHost(hostId)}
          onRemoveRemote={(host) => void removeRemoteHost(host)}
          onSetRemoteReverse={(hostId, enabled) => void setRemoteReverse(hostId, enabled)}
          onOpenRemoteDesktop={
            remoteDesktopOpen
              ? (host) => void openRemoteDesktopWindow(host)
              : undefined
          }
          onSelectRemoteSession={selectRemoteSession}
          onDeleteRemoteSession={(hostId, target) => void deleteRemoteSession(hostId, target)}
        />

        <main className="main-area">
          {chromeHidden ? null : (
            <header className="topbar">
              <div className="topbar-left">
                {remoteViewOpen && activeRemoteHost ? (
                  <>
                    {/* 远程会话用同一条顶栏：左边「哪台机器 + 哪条会话 + 哪个工作区」，
                        右边状态与断开。高度、背景、内边距全部来自 .topbar。 */}
                    <button
                      type="button"
                      className="topbar-workspace"
                      onClick={() => setRemoteActive(null)}
                      title={t("返回本机会话")}
                    >
                      <span aria-hidden="true">←</span>
                      {activeRemoteHost.deviceName}
                    </button>
                    <i
                      className={`remote-dot is-${activeRemoteHost.state}`}
                      aria-hidden="true"
                    />
                    <span className="topbar-divider" />
                    <span className="header-title static" title={activeRemoteTitle || undefined}>
                      {activeRemoteTitle || t("远程会话")}
                    </span>
                    {activeRemoteWorkspace ? (
                      <>
                        <span className="topbar-divider" />
                        <span className="remote-topbar-workspace" title={activeRemoteWorkspace}>
                          {activeRemoteWorkspace}
                        </span>
                      </>
                    ) : null}
                  </>
                ) : (
                  <>
                <button
                  type="button"
                  className={`topbar-workspace${workspace ? "" : " is-empty"}`}
                  onClick={() => setWorkspaceDialogOpen(true)}
                  title={t("{v1} · 点击管理工作区", {
                    v1: workspace?.path ?? t("未选择工作区"),
                  })}
                >
                  <FolderIcon width={14} height={14} />
                  {/* 没有工作区时不说「未选择工作区」这种内部术语，直接告诉用户
                      下一步做什么：点一下选文件夹就能开始。 */}
                  {workspace ? (
                    workspace.name
                  ) : (
                    <>
                      {t("选择文件夹开始")}
                      <span className="topbar-workspace-hint">{t("文件就存在这个目录里")}</span>
                    </>
                  )}
                </button>
                <span className="topbar-divider" />
                {view === "chat" ? (
                  <>
                    <SessionTitleEditor
                      session={session}
                      onRename={(id, title) => void renameSession(id, title)}
                    />
                  </>
                ) : (
                  <span className="header-title static">
                    {view === "memory"
                      ? t("项目记忆")
                      : view === "tools"
                          ? t("系统工具")
                          : view === "skills"
                            ? t("技能")
                            : view === "todos"
                            ? t("全部待办")
                            : view === "scheduled"
                              ? t("全部定时任务")
                              : view === "knowledge"
                                ? t("全局会话")
                                : view === "favorites"
                                      ? t("收藏")
                                      : view === "plugins"
                                      ? t("插件")
                                      : view === "apps"
                                        ? t("应用")
                                      : view === "models"
                                        ? t("模型")
                                          : t("浏览器账号")}
                  </span>
                )}
                  </>
                )}
              </div>

              <div className="topbar-right">
                {remoteViewOpen && activeRemoteHost ? (
                  <>
                    <span className={`remote-topbar-state is-${activeRemoteHost.state}`}>
                      {activeRemoteState}
                    </span>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => void disconnectRemoteHost(activeRemoteHost.id)}
                    >
                      {t("断开")}
                    </button>
                  </>
                ) : (
                  <>
                {/* 「执行中」是这一屏最先该看到的状态，放在模型下拉之前；
                    排在末尾会被模型、连接状态、更新、执行模式挤到最右边。 */}
                {running ? (
                  <RunningPill startedAt={runningSince} step={live?.step} />
                ) : null}

                {view === "chat" && session && session.kind !== "review" ? (
                  <SelectMenu
                    className="approval-menu session-model-menu"
                    value={sessionModelValue}
                    options={sessionModelOptions}
                    onChange={(value) => void changeSessionModel(value)}
                    ariaLabel={t("这个任务使用的会话模型")}
                    title={t("会话模型只影响这个任务，不会改统一设置")}
                    align="end"
                    maxListWidth={320}
                  />
                ) : null}

                {update.status === "available" ||
                update.status === "downloading" ||
                update.status === "ready" ? (
                  <button
                    type="button"
                    className={`topbar-update ${update.status}`}
                    onClick={() => setUpdateOpen(true)}
                    title={
                      update.status === "available"
                        ? t("发现新版本 v{v1}，点击查看", {
                            v1: update.release?.version ?? "",
                          })
                        : update.status === "downloading"
                          ? t("正在后台下载更新 {v1}%，不影响当前会话", {
                              v1: Math.round(update.progress * 100),
                            })
                          : t("更新已下载，点击查看安装")
                    }
                  >
                    {update.status === "downloading" ? (
                      <DownloadIcon width={14} height={14} />
                    ) : (
                      <UpdateIcon width={14} height={14} />
                    )}
                    <span>
                      {update.status === "available"
                        ? `v${update.release?.version ?? ""}`
                        : update.status === "downloading"
                          ? `${Math.round(update.progress * 100)}%`
                          : t("待安装")}
                    </span>
                  </button>
                ) : null}

                {view === "chat" && session && session.kind !== "review" ? (
                  <SelectMenu
                    className="approval-menu"
                    value={session.approvalMode}
                    options={APPROVAL_MODES}
                    onChange={(value) =>
                      void changeApprovalMode(value as ApprovalMode)
                    }
                    ariaLabel={t("当前会话的执行模式")}
                    align="end"
                  />
                ) : null}

                {view === "chat" && session ? (
                  <TopbarMenu
                    items={sessionMenuItems}
                    label={t("会话操作")}
                    title={t("更多会话操作")}
                  />
                ) : null}

                <button
                  type="button"
                  className={`topbar-icon${resourcesTab ? " is-active" : ""}`}
                  onClick={() => toggleResources(resourcesTab ?? "files")}
                  title={t("任务资源")}
                  aria-label={t("任务资源")}
                >
                  <FilesIcon width={16} height={16} />
                </button>
                  </>
                )}
              </div>
            </header>
          )}

          {remoteViewOpen && activeRemoteHost && remoteActive ? (
            /* 远程会话区套的也是本机的 `.chat-stage`：flex:1 + min-height:0 +
               position:relative 那一层。少了它，远程的 `.chat-view` 直接顶到
               `.main-area` 里，滚到底部时的回弹范围、正文左右边缘和本机会话
               差一截——这是「会话区显示不一致」里最后一个结构缺口。 */
            <div className="chat-stage">
              <RemoteChatView
                host={activeRemoteHost}
                sessionId={remoteActive.sessionId}
                onError={showError}
                subscribeEvents={subscribeRemoteEvents}
                showReasoning={settings?.showReasoning ?? false}
              />
            </div>
          ) : view === "chat" ? (
            sessionLoading && !stagedSession ? (
              <div className="session-loading-view">
                <i className="spinner" />
                <span>{t("载入会话…")}</span>
              </div>
            ) : (
              <div
                className={`chat-stage${sessionSwapping ? " is-switching" : ""}${
                  enteringSessionId ? " is-entering" : ""
                }`}
              >
                {stagedSession?.kind === "review" ? (
                  <ReviewBanner
                    session={stagedSession}
                    handingOff={handingOff}
                    onOpenReport={() => setReviewReportOpen(true)}
                    onHandoff={() => void handoffReview()}
                  />
                ) : null}
                <SessionAccountBar
                  {...(stagedId ? { sessionId: stagedId } : {})}
                  active={running}
                  onOpenAccounts={() => setView("accounts")}
                  onNotice={(message) => notify(message, "info", "session")}
                  onError={showError}
                />
                <ChatView
                  workspace={workspace}
                  workspaces={workspaces}
                  session={stagedSession}
                  live={live}
                  runs={detail?.runs ?? []}
                  approvals={activeApprovals}
                  modelWait={activeModelWait}
                  onModelWaitContinue={dismissModelWait}
                  onModelWaitTerminate={() => void terminateModelWait()}
                  runError={activeRunError}
                  hasKey={settings?.hasKey ?? false}
                  showReasoning={settings?.showReasoning ?? false}
                  keyState={
                    settings?.keyState ??
                    (settings?.hasKey ? "ok" : "none")
                  }
                  onboarding={
                    showOnboarding ? (
                      <OnboardingGuide
                        step={onboardingStepNow}
                        running={onboardingRunning}
                        // 密钥输入框在「模型」页（ModelPanel），不在设置弹框的运行参数里：
                        // 先指到设置弹框会让用户落在没有密钥输入框的页上。
                        onConfigureKey={openKeyEntry}
                        onPickWorkspace={() => void pickWorkspace()}
                        onRunSample={() => void runOnboardingSample()}
                        onSkip={finishOnboarding}
                      />
                    ) : undefined
                  }
                  running={running}
                  hasEarlier={sessionHasMore}
                  loadingEarlier={loadingEarlier}
                  contextUsage={contextUsage}
                  uiMode={settings?.uiMode ?? 'pro'}
                  focusMessageId={focusMessageId}
                  composerSeed={composerSeed}
                  onLoadEarlier={loadEarlier}
                  hasNewer={sessionHasNewer}
                  loadingNewer={loadingNewer}
                  onLoadNewer={loadNewer}
                  pendingProcesses={pendingProcesses}
                  onLoadProcess={loadProcess}
                  runningProcesses={visibleProcesses}
                  closingProcess={closingProcess}
                  onCloseProcess={(processId) => void closeProcess(processId)}
                  onSend={sendMessage}
                  onStop={() => void stopRun()}
                  onPause={() => void pauseRun()}
                  onContinue={() => void continueRun()}
                  onEditMessage={editMessage}
                  onDeleteMessage={deleteMessage}
                  onRegenerate={regenerate}
                  onRetry={() => void retryRun()}
                  continuing={continuing}
                  onDecideApproval={(callId, approved, remember) =>
                    void decideApproval(callId, approved, remember)
                  }
                  onChangeApprovalMode={(mode) => void changeApprovalMode(mode)}
                  onRemoveQueue={(taskId) => void removeQueueItem(taskId)}
                  onInsertQueue={(taskId) => void insertQueueItem(taskId)}
                  onUpdateQueue={updateQueueItem}
                  onConvertQueue={(taskId) =>
                    void convertQueueItemToTodo(taskId)
                  }
                  onFeedback={setFeedback}
                  onReflect={reflectRun}
                  onQuickStart={quickStart}
                  onRunSample={runReadonlySample}
                  onPickWorkspace={() => void pickWorkspace()}
                  onOpenSettings={openKeyEntry}
                  evolutionEnabled={evolutionEnabled}
                  onAddTodo={addTodo}
                  onAddSelectedTodo={addSelectedTodo}
                  onUpdateTodo={updateTodo}
                  onRemoveTodo={removeTodo}
                  onSendTodo={sendTodo}
                  onSendAllTodos={sendAllTodos}
                  onClearSentTodos={clearSentTodos}
                  onScheduleTodo={scheduleTodo}
                  onSetTodoPriority={setTodoPriority}
                  scheduleSeed={scheduleSeed}
                  onScheduleSeedUsed={() => setScheduleSeed(null)}
                  onConvertTodoToSchedule={convertTodoToSchedule}
                  onConvertScheduleToTodo={convertScheduledTaskToTodo}
                  onNotice={(message) => notify(message, "info", "session")}
                  onOpenArtifact={openArtifact}
                  onOpenArtifacts={openArtifacts}
                  onOpenPath={openLocalPath}
                  onOpenObserverRecord={(runId) => {
                    if (stagedSession) {
                      openObserverRecord(stagedSession.id, stagedSession.title, runId);
                    }
                  }}
                />
              </div>
            )
          ) : view === "knowledge" ? (
            <KnowledgePanel
              workspaces={workspaces}
              sessions={sessions}
              activeWorkspace={activeWorkspace}
              activeSessionId={activeSessionId}
              scope="global"
              lockedScope="global"
              sessionId={librarySessionId}
              onScopeChange={() => undefined}
              onSessionChange={setLibrarySessionId}
              onOpenHit={openSearchHit}
              onOpenMessage={openMessage}
              onOpenSession={(target) => openSessionById(target.id)}
              onError={showError}
            />
          ) : view === "favorites" ? (
            <FavoritesPanel
              workspaces={workspaces}
              onError={showError}
              onNotice={(message) => notify(message, "info")}
            />
          ) : view === "memory" ? (
            <MemoryPanel
              workspace={workspace}
              detail={detail}
              onAdd={async (content, scope) => {
                await addMemory(content, scope);
              }}
              onDelete={async (memoryId, scope) => {
                await deleteMemory(memoryId, scope);
              }}
            />
          ) : view === "todos" ? (
            <AllTodosPanel
              revision={todosRevision}
              onOpenSession={openSessionById}
              onError={showError}
              onNotice={(message) => notify(message, "info")}
            />
          ) : view === "tools" ? (
            <SystemToolsPanel workspace={workspace} onError={showError} />
          ) : view === "skills" ? (
            <SkillsPanel
              workspace={workspace}
              onUse={useSkillFromPanel}
              onCreate={createSkillFromPanel}
              onError={showError}
              onNotice={(message) => notify(message, "info")}
            />
          ) : view === "scheduled" ? (
            <AllScheduledPanel
              revision={scheduleRevision}
              onOpenSession={openSessionById}
              onError={showError}
            />
          ) : view === "plugins" ? (
            <PluginsPanel workspace={workspace} onAsk={seedComposer} />
          ) : view === "apps" ? (
            <AppsPanel
              workspace={workspace}
              onAsk={seedComposer}
              onChatWithApp={(target) => void startAppChat(target)}
              onOpenWorkspace={(path, name) => {
                // 应用自己就是一个工作区：先把它加进工作区列表并把视图切回对话，
                // 否则用户点完发现还停在应用页，会以为没生效。
                void (async () => {
                  try {
                    await activateWorkspace(path, undefined, { loadFirstSession: true, name });
                    setView("chat");
                  } catch (error) {
                    notify(errorMessage(error), "error");
                  }
                })();
              }}
            />
          ) : view === "models" ? (
            settings ? (
              <ModelPanel
                settings={settings}
                focusMissingKeyAt={keyFocusAt}
                onSaved={(next) => setSettings(next)}
                onNotice={(message) => notify(message, "info")}
                onError={showError}
              />
            ) : null
          ) : view === "accounts" ? (
            <BrowserAccountsPanel
              {...(activeSessionId ? { sessionId: activeSessionId } : {})}
              {...(session?.title ? { sessionTitle: session.title } : {})}
              onNotice={(message) => notify(message, "info")}
              onError={showError}
            />
          ) : view === "remote" ? (
            <RemotePilotsPanel
              hosts={remoteHosts}
              reversePeers={remoteReversePeers}
              phones={companionPhones}
              sessions={remoteSessions}
              busyId={remoteBusyId}
              onPair={() => {
                setRemotePairError("");
                setRemotePairOpen(true);
              }}
              onRefresh={() => {
                void refreshRemoteReversePeers();
                void refreshCompanionPhones();
                return refreshRemoteHosts();
              }}
              onConnect={(hostId) => void connectRemoteHost(hostId)}
              onDisconnect={(hostId) => void disconnectRemoteHost(hostId)}
              onRemove={(host) => void removeRemoteHost(host)}
              onSetReverse={(hostId, enabled) =>
                void setRemoteReverse(hostId, enabled)
              }
              onOpenSshTerminal={(hostId) =>
                void openRemoteSshTerminal(hostId)
              }
              onOpenDesktop={
                remoteDesktopOpen
                  ? (host) => void openRemoteDesktopWindow(host)
                  : undefined
              }
              onRunSshFix={(hostId, fix) => void runRemoteSshFix(hostId, fix)}
              onRename={renameRemoteHostEntry}
              onStopSession={(hostId, sessionId) => {
                void window.pilot
                  .stopRemoteRunningSession(hostId, sessionId)
                  .then(() => refreshRemoteHosts())
                  .catch((error: unknown) => showError(errorMessage(error)));
              }}
              sshNotice={remoteSshNotice}
              onSelectSession={selectRemoteSession}
            />
          ) : null}
        </main>
      </div>

      {/* 第一步的落点不在会话里（密钥输入框在「模型」页），引导卡会随 ChatView
          一起不渲染。这条浮标把引导接回会话，否则用户配完 Key 就看不到第 2、3 步。
          设置弹窗开着时必须让位：浮标 z-index 在弹层之上，会压在保存栏和日志区域上。 */}
      {showOnboarding && view !== "chat" && !settingsOpen ? (
        <div className="onboarding-return" role="status">
          <span>{t("首启引导还没走完")}</span>
          <button
            type="button"
            className="button small"
            onClick={() => setView("chat")}
          >
            {t("回到引导")}
          </button>
        </div>
      ) : null}

      {resourcesTab ? (
        <SessionResourcesPanel
          workspace={workspace}
          session={session}
          tab={resourcesTab}
          onTabChange={setResourcesTab}
          artifactSeed={artifactSeed}
          fileSeed={fileSeed}
          memory={detail?.memory ?? []}
          onAddMemory={addMemory}
          onDeleteMemory={deleteMemory}
          onOpenMemoryPanel={() => {
            setResourcesTab(null);
            setArtifactSeed(null);
            setView("memory");
          }}
          onOpenMessage={openMessage}
          onOpenAccounts={() => {
            // 先收起抽屉再跳账号页：留着抽屉会盖住刚打开的页面。
            setResourcesTab(null);
            setArtifactSeed(null);
            setView("accounts");
          }}
          onOpenChanges={() => {
            setResourcesTab(null);
            setArtifactSeed(null);
            setChangesOpen(true);
          }}
          onClose={() => {
            setResourcesTab(null);
            setArtifactSeed(null);
          }}
          onOpenSession={(sessionId, workspacePath) =>
            void openFavoriteSession(sessionId, workspacePath)
          }
          onFavoriteChange={handleSessionFavorite}
          onError={showError}
          onNotice={(message) => notify(message, "info")}
        />
      ) : null}

      {qualityOpen ? (
        <QualityDialog
          state={detail?.quality ?? null}
          publishTarget={settings?.qualityPublishTarget ?? "none"}
          workspacePath={detail?.workspace.path ?? activeWorkspace}
          busy={qualityBusy}
          onClose={() => setQualityOpen(false)}
          onDecide={onQualityDecide}
          onPublish={onQualityPublish}
          onEvaluate={onQualityEvaluate}
          onTune={onQualityTune}
        />
      ) : null}

      {observer ? (
        <Suspense fallback={null}>
          <ObserverPanel
            sessionId={observer.sessionId}
            title={observer.title}
            workspacePath={observer.workspacePath}
            initialScope={observer.scope}
            initialRecords={observer.records}
            restoreKey={observer.runId ?? "latest"}
            onRecorded={onObserverRecorded(observer.sessionId)}
            onClose={closeObserver}
          />
        </Suspense>
      ) : null}

      {observer ? (
        /* 面板开着时贴在面板左下角的一条竖条收回按钮：点它收起面板。
           小卡通只在面板关闭时出现，不再兼作收起按钮。 */
        <button
          type="button"
          className="observer-collapse"
          title={t("收起观察者面板")}
          aria-label={t("收起观察者面板")}
          onClick={closeObserver}
        >
          <ChevronIcon aria-hidden="true" />
        </button>
      ) : null}

      {!observer && session && view === "chat" && !chromeHidden && !observerFabCollapsed ? (
        /* 观察者入口：右下角一枚圆角矮方形的眼睛按钮（两只看眼睛会眨眼、
           向左上瞄一眼，循环），左键打开旁路只读面板，右键把它收起到
           窗口右缘的拉出按钮。 */
        <button
          type="button"
          className="observer-fab"
          title={t("打开观察者面板（右键收起）：旁路只读，不打断任务")}
          aria-label={t("打开观察者面板")}
          aria-expanded={false}
          onClick={() => openObserver(session.id, session.title)}
          onContextMenu={(event) => {
            event.preventDefault();
            setObserverFabCollapsed(true);
          }}
        >
          <span className="observer-fab-eyes" aria-hidden="true">
            <span className="observer-eye" />
            <span className="observer-eye" />
          </span>
        </button>
      ) : null}

      {!observer && session && view === "chat" && !chromeHidden && observerFabCollapsed ? (
        /* 小卡通被右键收起后，窗口右缘留着的一条窄按钮，点它把小卡通拉回来。 */
        <button
          type="button"
          className="observer-fab-restore"
          title={t("拉出观察者入口")}
          aria-label={t("拉出观察者入口")}
          onClick={() => setObserverFabCollapsed(false)}
        >
          <ChevronIcon aria-hidden="true" />
        </button>
      ) : null}

      {changesOpen && session ? (
        <ChangeReviewPanel
          session={session}
          onClose={() => setChangesOpen(false)}
          onReverted={() => {
            void loadSession(session.id);
            void refreshSessions(session.workspacePath);
          }}
          onNotice={(message) => notify(message, "info")}
          onError={showError}
          onSendToComposer={(text) => void seedComposer(text)}
        />
      ) : null}

      {pendingInstructionDelete ? (
        <DeleteInstructionDialog
          preview={pendingInstructionDelete.preview}
          removing={pendingInstructionDelete.removing}
          busy={deletingInstruction}
          onCancel={() => setPendingInstructionDelete(null)}
          onConfirm={() => void confirmDeleteMessage()}
        />
      ) : null}

      {checkpointsOpen && session && settings ? (
        <CheckpointDialog
          session={session}
          settings={settings}
          onSettingsSaved={(next) => {
            setSettings(next);
            notify(t("设置已保存。"), "info");
          }}
          onClose={() => setCheckpointsOpen(false)}
          onRestored={(restored, safetyCheckpointId) => {
            setSession(restored);
            setSessions((previous) =>
              previous.map((entry) =>
                entry.id === restored.id ? summaryOf(restored) : entry,
              ),
            );
            setView("chat");
            notify(
              safetyCheckpointId
                ? t(
                    "已回退。回退前的工作区已存为「回退前」快照，可再回退一次撤销。",
                  )
                : t("已回退。检查工作区状态后继续任务。"),
              "info",
            );
          }}
          onError={showError}
        />
      ) : null}

      {resourceDialogOpen ? (
        <SystemResourceDialog
          workspacePath={detail?.workspace.path ?? activeWorkspace ?? undefined}
          onClose={() => setResourceDialogOpen(false)}
        />
      ) : null}

      {remoteDesktopHost ? (
        <RemoteDesktopDialog
          host={remoteDesktopHost}
          onClose={() => setRemoteDesktopHost(null)}
        />
      ) : null}

      <RemotePairDialog
        open={remotePairOpen}
        busy={remotePairBusy}
        error={remotePairError}
        onClose={() => {
          if (remotePairBusy) return;
          setRemotePairOpen(false);
        }}
        onSubmit={(linkText) => void pairRemoteHost(linkText)}
        onSubmitCode={(code, password) => void pairRemoteHostByCode(code, password)}
        onEnrollInvite={createRemoteEnrollInvite}
        onEnrollPending={pendingRemoteEnroll}
        onEnrollDecide={decideRemoteEnroll}
        onEnrollSelf={enrollSelfToController}
        onEnrollSelfCancel={cancelRemoteEnrollSelf}
      />

      {remoteTerminal ? (
        <RemoteSshTerminalPanel
          terminal={remoteTerminal}
          subscribe={subscribeRemoteTerminal}
          onClose={closeRemoteTerminalPanel}
          onReconnect={() => void openRemoteSshTerminal(remoteTerminal.hostId)}
          onRunSshFix={(hostId, fix) => void runRemoteSshFix(hostId, fix)}
        />
      ) : null}

      {settingsOpen && settings ? (
        <SettingsDialog
          settings={settings}
          version={version}
          workspacePath={workspace?.path ?? null}
          focusSection={settingsFocus}
          userProfileRevision={userProfileRevision}
          evolutionEnabled={evolutionEnabled}
          onReloadWorkspaces={reloadAfterWorkspaceChange}
          workspaceCandidates={workspaces}
          onClose={() => closeSettings()}
          onSaved={(next) => {
            setSettings(next);
            notify(t("设置已保存。"), "info");
          }}
          onError={showError}
          onWarn={(message) => notify(message, "warn")}
          evolutionTabs={(helpers) =>
            evolutionEnabled && evolutionTabsFactory
              ? evolutionTabsFactory({
                  settings,
                  onOpenSession: openSessionById,
                  onOpenModuleCheckSession: (sessionId) => {
                    void openModuleCheckSession(sessionId);
                  },
                  onSettingsSaved: (next) => setSettings(next),
                  onOpenNotifySettings: helpers.openNotify,
                  workspace,
                  detail,
                  hasKey: settings.hasKey,
                  autoEvolve: settings.autoEvolve,
                  onToggleAutoEvolve: toggleAutoEvolve,
                  onRunEvolution: runSystemEvolution,
                  onImproveEvolution: improveEvolutionFlow,
                  onRollbackEvolutionPolicy: rollbackEvolutionPolicy,
                  onClearHistory: clearEvolutionHistory,
                  onPropose: proposeEvolution,
                  onReview: reviewProfile,
                  onBenchmark: benchmarkProfile,
                  onActivate: activateProfile,
                  onRollback: rollbackProfile,
                  onDelete: deleteProfile,
                  onPromote: promoteProfile,
                  onSynthesizeGlobal: synthesizeGlobalProfile,
                  onLocalize: localizeProfile,
                  onExplainProfile: explainProfile,
                  onOpenSettings: () => {
                    closeSettings();
                    setView("models");
                  },
                  onBenchmarkGlobal: benchmarkGlobalProfile,
                  onReviewGlobal: reviewGlobalProfile,
                  onActivateGlobal: activateGlobalProfile,
                  onRollbackGlobal: rollbackGlobalProfile,
                  onDeleteGlobal: deleteGlobalProfile,
                  onOpenSelfSource: openSelfSource,
                  onChatSelfSource: chatSelfSource,
                  onLoadPersonal: loadPersonal,
                  onSavePersonalVersion: savePersonalVersion,
                  onRestorePersonalVersion: restorePersonalVersion,
                  onSubmitPersonalVersion: submitPersonalVersion,
                  onRevealPersonalContribution: revealPersonalContribution,
                  onAskBuild: askPilotToBuild,
                  onPreparePersonalUpgrade: preparePersonalUpgrade,
                  onApplyPersonalUpgrade: applyPersonalUpgrade,
                  onValidatePersonalUpgrade: validatePersonalUpgrade,
                  onRollbackPersonalUpgrade: rollbackPersonalUpgrade,
                  onAskResolveUpgrade: askResolveUpgrade,
                  onAskFixUpgrade: askFixUpgrade,
                  onError: showError,
                })
              : []
          }
          onOpenReview={() => {
            closeSettings();
            openReview();
          }}
          reviewSessions={reviewSessionEntries}
          onOpenReviewSession={(sessionId) => {
            closeSettings();
            openSessionById(sessionId);
          }}
          onOpenSession={(sessionId) => openSessionById(sessionId)}
        />
      ) : null}

      {reviewOpen && workspace ? (
        <ReviewDialog
          workspace={workspace.path}
          workspaceName={workspace.name}
          onClose={() => setReviewOpen(false)}
          onCreated={(created) => void reviewCreated(created)}
          onError={showError}
        />
      ) : null}

      {reviewReportOpen &&
      session?.kind === "review" &&
      session.reviewReport ? (
        <ReviewReportDialog
          session={session}
          report={session.reviewReport}
          handingOff={handingOff}
          onClose={() => setReviewReportOpen(false)}
          onHandoff={() => void handoffReview()}
          onAddTodo={async (text) => {
            try {
              await window.pilot.addTodo(session.id, text);
              notify(t("建议已加入待办。"), "info");
            } catch (error) {
              notify(errorMessage(error), "error");
              throw error;
            }
          }}
        />
      ) : null}

      {reportOpen && session ? (
        <SessionReportDialog
          sessionId={session.id}
          onClose={() => setReportOpen(false)}
          onError={(error: unknown) => showError(errorMessage(error))}
        />
      ) : null}

      {trailOpen && session ? (
        <RunTrailDialog
          session={session}
          trail={trails[session.id]}
          running={Boolean(activeRuns[session.id])}
          onClose={() => setTrailOpen(false)}
        />
      ) : null}

      <CompanionDialog
        open={companionOpen}
        onClose={() => setCompanionOpen(false)}
        onError={showError}
      />

      <PairRequestDialog request={pairRequest} onDecide={decidePairing} />

      {workspaceDialogOpen ? (
        <WorkspaceDialog
          workspaces={workspaces}
          activeWorkspace={activeWorkspace}
          defaultWorkspacePath={settings?.defaultWorkspacePath ?? null}
          onOpen={switchWorkspace}
          onPick={() => void pickWorkspace()}
          onRemove={removeWorkspace}
          onReveal={(path) => void revealWorkspace(path)}
          onPackExport={openPackExport}
          onPackImport={openPackImport}
          onClose={() => setWorkspaceDialogOpen(false)}
          onError={showError}
        />
      ) : null}

      {packDialog ? (
        <WorkspacePackDialog
          initialMode={packDialog.mode}
          workspacePath={packDialog.workspacePath ?? activeWorkspace}
          workspaceName={packDialog.workspaceName ?? workspace?.name ?? null}
          onClose={() => setPackDialog(null)}
          onImported={finishPackImport}
          onError={showError}
        />
      ) : null}

      {/* 放在所有弹框之后：Ctrl+K 是用户主动叫出来的，应该压在最上层。 */}
      <CommandPalette
        open={commandOpen}
        commands={paletteCommands}
        onClose={() => setCommandOpen(false)}
      />

      {/* 升级进度：下载时自动弹（可收到后台），安装时是遮罩，压在任何界面之上。 */}
      <UpdateProgressDialog update={update} quiet={updateOpen} attention={updateAttention} />

      {/* 提示不再浮在界面上：全部经 notify 进顶栏铃铛，那里可回看、可跳页。 */}
    </div>
  );
}
