import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type {
  ApprovalMode,
  CheckpointGranularity,
  CheckpointPreview,
  CheckpointScope,
  CompanionStatus,
  FontSizePreference,
  QualityPublishTarget,
  SandboxMode,
  SandboxStatus,
  SettingsUpdate,
  ShellInterpreter,
  SettingsView,
  SystemInfo,
  TestCaptchaMode,
  ThemeMode,
  UiMode,
  WorkspaceSummary,
} from "../../../shared/types";
import type { LocaleSetting } from "../../../shared/i18n";
import type { ReasoningEffort } from "../../../shared/reasoning";
import { DISK_LOW_BYTES, formatBytes } from "../../../shared/system-info";
import { formatLogRecords } from "../../../shared/app-log-view";
import { autonomyBlockers as autonomyBlockersFor } from "../../../shared/autonomy";
import {
  modelLimits,
  SETTING_CONTEXT_MAX,
  SETTING_OUTPUT_MAX,
} from "../../../shared/modelLimits";
import {
  DEFAULT_SERVER_PORT,
  MAX_SERVER_PORT,
  MIN_SERVER_PORT,
  normalizeServerPort,
} from "../../../shared/server-mode";
import { InfoIcon, SparkIcon, XIcon } from "../icons";
import { copyText } from "../clipboard";
import { applyLocaleSetting, t } from "../i18n";
import {
  SETTING_SECTIONS,
  groupLabel,
  sectionGroups,
  settingSections,
} from "../settings-sections";
import type {
  SettingsSectionGroup,
  SettingsSectionId,
} from "../settings-sections";
import { settingsNavTarget } from "../settings-nav-keys";
import { AppearanceSettings } from "./AppearanceSettings";
import { UserProfilePanel } from "./UserProfilePanel";
import { CheckpointScopeSummary } from "./CheckpointScopeSummary";
import { EvolutionHub, type EvolutionTab } from "./EvolutionHub";
import { Field, Toggle } from "./form-fields";
import { HookRulesPanel } from "./HookRulesPanel";
import {
  MailNotifySettings,
  mailSettingsDraftFrom,
  notifyToggleForSave,
  type MailSettingsDraft,
} from "./MailNotifySettings";
import { HARD_CEILING_MAX } from "../../../shared/step-budget";
import {
  MODEL_TIER_PRESETS,
  detectModelTier,
  isModelTierId,
  tierBudget,
  type ModelTierId,
} from "../../../shared/model-tiers";
import { RuntimeLogPanel } from "./RuntimeLogPanel";
import { PromptLibraryPanel } from "./PromptLibraryPanel";
import { SuperPilotSettings } from "./SuperPilotSettings";
import { SelectMenu } from "./SelectMenu";
import { STEP_LIMIT_MIN, StepLimitField } from "./step-limit-field";
import { useEscapeClose } from "./useEscapeClose";

/** 授权记录要带日期：只给时分的话，跨天之后就分不清哪条是今天的。 */
function grantedAtLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * 设置弹窗。左侧索引的数据与过滤规则在 `../settings-sections`：那部分是纯数据，
 * 单测能直接验，不必挂载整个弹窗。
 */
/** 设置里的「进化」分节由 App 注入：它要拿运行状态和十几个回调，透传会撑大这个签名。 */
export interface SettingsEvolutionHelpers {
  /** 进化面板里跳到通知配置：这里不关弹窗，直接切分节。 */
  openNotify: () => void;
}

/** 复盘页签里的历史列表：只带列表要显示的两项，不引整个 SessionSummary。 */
export interface ReviewSessionEntry {
  id: string;
  title: string;
}

/**
 * 档位的界面名字。刻意不出现任何模型型号：档位只调预算，模型型号由用户
 * 自己的模型资源决定，写进名字里会让人以为「换档＝换模型」。
 *
 * 每个名字都写成字面量的 `t(...)`：改成 `t(LABELS[id])` 这种动态 key 后，
 * 英文词表扫描找不到它，英文界面会静默退回中文。
 */
function tierLabel(id: ModelTierId): string {
  switch (id) {
    case "fast":
      return t("快速");
    case "deep":
      return t("深度");
    default:
      return t("标准");
  }
}

/** 三个预设，外加只在手动改过预算数值时出现的「自定义」。 */
function tierOptions(active: ModelTierId | null): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = MODEL_TIER_PRESETS.map((tier) => ({
    value: tier.id,
    label: tierLabel(tier.id),
  }));
  if (!active) options.push({ value: "custom", label: t("自定义") });
  return options;
}

const APPROVAL_OPTIONS: Array<{ value: ApprovalMode; label: string }> = [
  { value: "auto", label: t("全部自动") },
  { value: "manual", label: t("只读自动") },
  { value: "ask", label: t("逐条审批") },
];

/**
 * A per-run ceiling on total tokens. Off by default: a budget that is too low
 * ends a task that would have finished, so it is an explicit choice.
 */
const TOKEN_BUDGET_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "0", label: t("不限制") },
  { value: "200000", label: t("20 万") },
  { value: "600000", label: t("60 万") },
  { value: "2000000", label: t("200 万") },
];

function linesOf(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 200);
}

/**
 * Which section the settings dialog should reveal on open.
 *
 * 'notify' 是反思页把邮箱与通知搬到设置后留在原地的入口：点过去要直接落在「通知」分组上。
 * 'workspace' 是从侧栏「改默认工作区…」过来的：默认工作区不能移除，只能换成另一个。
 */
export type SettingsFocus =
  | "notify"
  | "selfHeal"
  | "appearance"
  | "profile"
  | "workspace"
  | null;

export function SettingsDialog({
  settings,
  workspacePath,
  onClose,
  onSaved,
  onError,
  onWarn,
  focusSection = null,
  evolutionEnabled = true,
  evolutionTabs,
  onOpenReview,
  reviewSessions,
  onOpenReviewSession,
  onOpenSession,
  userProfileRevision = 0,
  onReloadWorkspaces,
  workspaceCandidates = [],
}: {
  settings: SettingsView;
  /** Active workspace; only decides which volume the environment panel measures. */
  workspacePath?: string | null;
  onClose: () => void;
  onSaved: (view: SettingsView) => void;
  onError: (message: string) => void;
  /** 不阻断保存、但需要让用户知道的降级（目前只有「邮件通知本次未启用」）。 */
  onWarn?: (message: string) => void;
  focusSection?: SettingsFocus;
  /** 开发版 true：产品版隐藏「进化」索引项与整块分节（含复盘/自动与学习页签）。 */
  evolutionEnabled?: boolean;
  /**
   * 「进化」的核心页签（自我进化 / 自主优化 / 模块自检 / 内视 / 反思）。
   *
   * 进化需要当前工作区、会话回调与一大批运行函数，把它们全部加成这个弹窗的 props 只会
   * 让签名跟着 App 一起膨胀；改成由 App 传一个页签工厂，弹窗负责拼上自己的两个页签
   * （复盘评估、自动与学习）并统一渲染。
   */
  evolutionTabs?: (helpers: SettingsEvolutionHelpers) => EvolutionTab[];
  /** 复盘页签的「新建」：先关掉设置弹窗，再开复盘对话框。 */
  onOpenReview: () => void;
  /** 复盘页签的历史列表。 */
  reviewSessions: ReviewSessionEntry[];
  onOpenReviewSession: (sessionId: string) => void;
  /** 运行日志里点「查看卡点」：先关设置，再切到那个会话。 */
  onOpenSession?: (sessionId: string) => void;
  /** 画像在运行中被模型补充过时，内嵌的画像面板要立刻看见（原先靠切页刷新）。 */
  userProfileRevision?: number;
  /** 迁默认工作区后让外壳重拉一次 bootstrap：侧栏分组与会话都得跟着换归属。 */
  onReloadWorkspaces?: () => void | Promise<void>;
  /**
   * 已登记的主工作区，用来让用户直接指定「默认工作区」是哪一个。
   *
   * 没有这份列表时，老用户只能靠「更换位置」把整个目录复制走——那件事很重，
   * 而多数人想要的只是「新建任务默认落到我另一个已经加进来的目录」。
   */
  workspaceCandidates?: ReadonlyArray<Pick<WorkspaceSummary, "path" | "name" | "parentPath">>;
}) {
  const [maxSteps, setMaxSteps] = useState(String(settings.maxSteps));
  const [maxTokens, setMaxTokens] = useState(String(settings.maxTokens));
  const [maxContextTokens, setMaxContextTokens] = useState(
    String(settings.maxContextTokens),
  );
  useEscapeClose(onClose);
  const [maxOutputTokens, setMaxOutputTokens] = useState(
    String(settings.maxOutputTokens),
  );
  // 档位不是独立设置项，而是从预算三元组反查出来的视图：改了任意一个数值，
  // 档位就自动落到「自定义」，不会出现「显示标准、实际 220 步」的漂移。
  const activeTier = detectModelTier({
    maxSteps: Number(maxSteps) || 0,
    maxContextTokens: Number(maxContextTokens) || 0,
    maxOutputTokens: Number(maxOutputTokens) || 0,
  });
  const applyTier = (value: string) => {
    if (!isModelTierId(value)) return;
    const budget = tierBudget(value);
    setMaxSteps(String(budget.maxSteps));
    setMaxContextTokens(String(budget.maxContextTokens));
    setMaxOutputTokens(String(budget.maxOutputTokens));
  };
  const [temperature, setTemperature] = useState(String(settings.temperature));
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    settings.reasoningEffort,
  );
  const [autoReflect, setAutoReflect] = useState(settings.autoReflect);
  const [autoEvolve, setAutoEvolve] = useState(settings.autoEvolve);
  const [autoContinue, setAutoContinue] = useState(settings.autoContinue);
  const [autoContinueLimit, setAutoContinueLimit] = useState(
    String(settings.autoContinueLimit),
  );
  const [screenshotFeedback, setScreenshotFeedback] = useState(
    settings.screenshotFeedback,
  );
  const [requireExplicitBind, setRequireExplicitBind] = useState(
    settings.requireExplicitBind,
  );
  const [scheduledSkipMissed, setScheduledSkipMissed] = useState(
    settings.scheduledSkipMissed,
  );
  const [testTargets, setTestTargets] = useState(
    settings.testTargets.join("\n"),
  );
  const [testCaptchaMode, setTestCaptchaMode] = useState<TestCaptchaMode>(
    settings.testCaptchaMode,
  );
  const [testCaptcha, setTestCaptcha] = useState("");
  const [clearTestCaptcha, setClearTestCaptcha] = useState(false);
  const [approvalTimeoutSec, setApprovalTimeoutSec] = useState(
    String(settings.approvalTimeoutSec),
  );
  const [shellMode, setShellMode] = useState(settings.shellMode);
  const [shellInterpreter, setShellInterpreter] = useState<ShellInterpreter>(
    settings.shellInterpreter,
  );
  const [defaultApprovalMode, setDefaultApprovalMode] = useState<ApprovalMode>(
    settings.defaultApprovalMode,
  );
  const [allowRules, setAllowRules] = useState(
    settings.permissionRules.allow.join("\n"),
  );
  const [askRules, setAskRules] = useState(
    settings.permissionRules.ask.join("\n"),
  );
  const [denyRules, setDenyRules] = useState(
    settings.permissionRules.deny.join("\n"),
  );
  const [trustedCommands, setTrustedCommands] = useState(
    settings.trustedCommands,
  );
  const [sandboxMode, setSandboxMode] = useState<SandboxMode>(
    settings.sandboxMode,
  );
  const [sandboxNetwork, setSandboxNetwork] = useState(settings.sandboxNetwork);
  const [sandboxAutoAllow, setSandboxAutoAllow] = useState(
    settings.sandboxAutoAllow,
  );
  // 能力开关（能不能改文件），与上面的审批偏好分开：关掉后写文件类工具直接拒绝。
  const [allowFileWrites, setAllowFileWrites] = useState(
    settings.allowFileWrites,
  );
  /** 每个任务一个文件夹：开启后在默认工作区下建 TASK-* 目录。 */
  const [taskFolderMode, setTaskFolderMode] = useState(settings.taskFolderMode);
  const [migratingWorkspace, setMigratingWorkspace] = useState(false);
  const [workspaceNotice, setWorkspaceNotice] = useState("");
  const [fullAutonomy, setFullAutonomy] = useState(settings.fullAutonomy);
  // 验证页面时是否显示浏览器窗口：默认关，验证不占用用户的屏幕。
  const [verificationWindow, setVerificationWindow] = useState(
    settings.verificationWindow,
  );
  // 设置页只能看到默认审批模式：会话级模式由用户随时切换，所以这里只能给出
  // 「按当前设置会/不会生效」的预判，真正生效仍由运行时的 autonomyPolicy 判定。
  const autonomyBlockers = fullAutonomy
    ? autonomyBlockersFor({
        fullAutonomy,
        approvalMode: defaultApprovalMode,
        maxTokens: Number(maxTokens) || 0,
        maxSteps: Number(maxSteps) || 0,
      })
    : [];
  const [allowUnattendedBuild, setAllowUnattendedBuild] = useState(
    settings.allowUnattendedBuild,
  );
  const [learningMode, setLearningMode] = useState(settings.learningMode);
  const [learningHosts, setLearningHosts] = useState(
    settings.learningHosts.join("\n"),
  );
  const [learningShellIsolation, setLearningShellIsolation] = useState(
    settings.learningShellIsolation,
  );
  const [qualityGate, setQualityGate] = useState(settings.qualityGate);
  const [qualityPublishTarget, setQualityPublishTarget] =
    useState<QualityPublishTarget>(settings.qualityPublishTarget);
  const [qualityTuneEvery, setQualityTuneEvery] = useState(
    String(settings.qualityTuneEvery),
  );
  const [checkpointRetention, setCheckpointRetention] = useState(
    String(settings.checkpointRetention),
  );
  const [checkpointMaxMb, setCheckpointMaxMb] = useState(
    String(Math.round(settings.checkpointMaxBytes / (1024 * 1024))),
  );
  const [checkpointScope, setCheckpointScope] = useState<CheckpointScope>(
    settings.checkpointScope,
  );
  const [checkpointShell, setCheckpointShell] = useState(
    settings.checkpointShell,
  );
  const [checkpointEnabled, setCheckpointEnabled] = useState(
    settings.checkpointEnabled,
  );
  const [checkpointGranularity, setCheckpointGranularity] =
    useState<CheckpointGranularity>(settings.checkpointGranularity);
  const [checkpointIntervalMinutes, setCheckpointIntervalMinutes] = useState(
    String(settings.checkpointIntervalMinutes),
  );
  // One pattern per line keeps the control honest: spaces and globs are legal
  // inside a pattern, so a comma-separated field would be ambiguous.
  const [checkpointIgnore, setCheckpointIgnore] = useState(
    settings.checkpointIgnore.join("\n"),
  );
  /**
   * 「快照范围」下方要回答「切到仅源码会少存多少」：数字由一次只读预览算出来，
   * 不写任何文件。这是草稿的估算，所以跟着还没保存的跳过路径一起变。
   */
  const [snapshotPreview, setSnapshotPreview] =
    useState<CheckpointPreview | null>(null);
  const [snapshotPreviewError, setSnapshotPreviewError] = useState("");
  const [snapshotPreviewBusy, setSnapshotPreviewBusy] = useState(false);
  const [hooksEnabled, setHooksEnabled] = useState(settings.hooksEnabled);
  const [mcpEnabled, setMcpEnabled] = useState(settings.mcpEnabled);
  const [openingGlobal, setOpeningGlobal] = useState(false);
  const [sandbox, setSandbox] = useState<SandboxStatus | null>(null);
  const [envInfo, setEnvInfo] = useState<SystemInfo | null>(null);
  const [envCopied, setEnvCopied] = useState(false);
  const [logDir, setLogDir] = useState("");
  const [logCopied, setLogCopied] = useState(false);
  const [notifyDesktop, setNotifyDesktop] = useState(settings.notifyDesktop);
  /** 开机自启：装了安装包才有意义，开发模式勾上也进不了系统自启列表。 */
  const [openAtLogin, setOpenAtLogin] = useState(settings.openAtLogin);
  /**
   * 会话结束回收进程：会话被删、被清空时，把它启动的长驻进程一并结束。
   * 关掉后恢复旧行为——进程活到 Pilot 退出，适合「进程要跨会话继续跑」的用法。
   */
  const [reapSessionProcesses, setReapSessionProcesses] = useState(
    settings.reapSessionProcesses,
  );
  // 邮箱与通知配置的草稿：和整张设置表一起提交，所以放在这里而不是子组件里。
  const [mail, setMail] = useState<MailSettingsDraft>(() =>
    mailSettingsDraftFrom(settings),
  );
  const [serverMode, setServerMode] = useState(settings.serverMode);
  /** 端口用字符串保存：输入框会经过「空」「80」这些中间态，保存时再收敛。 */
  const [serverPort, setServerPort] = useState(String(settings.serverPort));
  /** 当前监听状态：开完关后地址与报错只能从主进程拿。 */
  const [companion, setCompanion] = useState<CompanionStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  /**
   * 外观与语言原本是左下角单独一页，靠自己的保存按钮落盘。
   * 搬进设置后不能只读 settings 渲染：主题与字号要「选中即预览」，
   * 所以先存本地草稿，保存时跟整张表一起提交，关闭不保存则回滚。
   */
  const [theme, setTheme] = useState<ThemeMode>(settings.theme);
  /**
   * 界面模式：日常只露出四项。和主题一样走本地草稿，切换后左侧索引立刻变短，
   * 点「保存设置」才落盘；关掉不动则回到原来的列表。
   */
  const [uiMode, setUiMode] = useState<UiMode>(settings.uiMode);
  const [fontSize, setFontSize] = useState<FontSizePreference>(
    settings.fontSize,
  );
  const [locale, setLocale] = useState<LocaleSetting>(settings.locale);
  /** 保存成功后不要回滚预览：关弹窗时 cleanup 恢复的是旧的 props 快照。 */
  const savedRef = useRef(false);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset["theme"] = theme;
    root.dataset["fontSize"] = fontSize;
    void window.pilot.previewTheme({ theme }).catch(() => undefined);
    return () => {
      if (savedRef.current) return;
      root.dataset["theme"] = settings.theme;
      root.dataset["fontSize"] = settings.fontSize;
      void window.pilot.previewTheme(null).catch(() => undefined);
    };
  }, [theme, fontSize, settings.theme, settings.fontSize]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const visibleSections = settingSections(evolutionEnabled, uiMode);
  /**
   * 深链进来时首帧就要落在目标分节上。只靠下面的 effect 会先画一帧「运行参数」
   * 再跳过去，从铃铛点自愈通知时那一下闪烁很明显。
   *
   * 目标分节可能被日常模式收起（自愈→进化就是这种），那就落到第一项，
   * 否则主区域开出来是空的。
   */
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(() => {
    const preferred: SettingsSectionId =
      focusSection === "notify"
        ? "notify"
        : focusSection === "selfHeal"
          ? "evolution"
          : focusSection === "appearance"
            ? "appearance"
            : focusSection === "profile"
              ? "profile"
              : focusSection === "workspace"
                ? "workspace"
                : "runtime";
    return settingSections(evolutionEnabled, settings.uiMode).some(
      (entry) => entry.id === preferred,
    )
      ? preferred
      : "appearance";
  });
  /**
   * 当前分节被模式收起时（从专业切到日常、而当前停在「运行参数」上）
   * 落到第一项，否则主区域整块空掉。
   */
  useEffect(() => {
    if (!visibleSections.some((entry) => entry.id === activeSection)) {
      setActiveSection(visibleSections[0]?.id ?? "appearance");
    }
    // visibleSections 每次渲染都是新数组，依赖只写 uiMode 与进化开关。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uiMode, evolutionEnabled]);
  /** One ref per group; a deep link can scroll to the group it names. */
  const sectionRefs = useRef<
    Partial<Record<SettingsSectionId, HTMLElement | null>>
  >({});

  // The reflection page links here for the mailbox and notification block;
  // the self-heal notice links here for the heal record list.
  useEffect(() => {
    if (focusSection === "notify") setActiveSection("notify");
    if (focusSection === "selfHeal") setActiveSection("evolution");
    if (focusSection === "appearance") setActiveSection("appearance");
    if (focusSection === "profile") setActiveSection("profile");
  }, [focusSection]);

  // Switching a group shows only that group, so the panel is never a long
  // column of unrelated cards; the new group starts at its own top.
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [activeSection]);

  // 网页服务段需要「现在真的在哪个端口上」：设置里的数字是意图，监听端口是事实，
  // 两者不一致（端口被占、还没启动）时只展示设置里的值会误导人。
  useEffect(() => {
    if (activeSection !== "server") return;
    let cancelled = false;
    void window.pilot
      .companionStatus()
      .then((status) => {
        if (!cancelled) setCompanion(status);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activeSection]);

  /**
   * 快照范围旁边的对比数字：按草稿里的跳过路径算一次（scope 固定成 all，这样两个
   * 数字能同时给出「全部」与「仅源码」），延时再跑，避免每敲一个字就扫一遍盘。
   */
  useEffect(() => {
    if (activeSection !== "sandbox" || !workspacePath) {
      setSnapshotPreview(null);
      setSnapshotPreviewError("");
      setSnapshotPreviewBusy(false);
      return;
    }
    let cancelled = false;
    setSnapshotPreviewBusy(true);
    const timer = window.setTimeout(() => {
      window.pilot
        .previewCheckpoints(workspacePath, {
          ignore: linesOf(checkpointIgnore),
          scope: "all",
        })
        .then((preview) => {
          if (cancelled) return;
          setSnapshotPreview(preview);
          setSnapshotPreviewError("");
        })
        .catch((caught: unknown) => {
          if (cancelled) return;
          setSnapshotPreview(null);
          setSnapshotPreviewError(
            caught instanceof Error ? caught.message : String(caught),
          );
        })
        .finally(() => {
          if (!cancelled) setSnapshotPreviewBusy(false);
        });
    }, 600);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeSection, workspacePath, checkpointIgnore]);

  const jumpTo = (id: SettingsSectionId) => setActiveSection(id);

  /**
   * 设置索引的方向键导航：上下跨组连续移动焦点，左右跳到相邻分组的第一条。
   * 只搬焦点不切页面——Enter / Space 才进入（规范 §4）；落点规则在
   * `settings-nav-keys.ts`，这里只量 DOM 并聚焦。
   */
  const onNavKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const nav = event.currentTarget;
    const items = Array.from(
      nav.querySelectorAll<HTMLButtonElement>(".settings-nav-item"),
    );
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    const groupSizes = Array.from(
      nav.querySelectorAll(".settings-nav-group"),
    ).map((group) => group.querySelectorAll(".settings-nav-item").length);
    const next = settingsNavTarget(groupSizes, index, event.key);
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  };

  /**
   * 网页服务分节要回答「谁拿到了这台电脑的访问权」：来源地址、授权时间、角色。
   * 只列浏览器记录，手机（`via: 'phone'`）由手机连接那套面板管理。
   */
  const webSessions = (companion?.phones ?? []).filter(
    (phone) => phone.via === "browser" || phone.platform === "browser",
  );
  const revokeWeb = (phoneId: string) => {
    void window.pilot
      .revokeCompanion(phoneId)
      .then((status) => setCompanion(status))
      .catch(() => undefined);
  };

  // 新加的资源卡片插在列表最上面：把它滚到视野内并把光标放进名称输入框，
  // 用户不用再滑到列表末尾去找那张空白卡片。

  // Preview the appearance while the dialog is open. Cancel restores the saved
  // values; saving updates `settings` and the parent effect takes over.

  useEffect(() => {
    void window.pilot
      .sandboxStatus()
      .then(setSandbox)
      .catch(() => setSandbox(null));
  }, []);

  // Read once per open: CPU and memory totals cannot change while it is up, and
  // the free-space figure only needs to be good enough to spot a near-full disk.
  useEffect(() => {
    void window.pilot
      .systemInfo(workspacePath ?? undefined)
      .then(setEnvInfo)
      .catch(() => setEnvInfo(null));
  }, [workspacePath]);

  // 日志目录只在需要时读一次：定位不到也不影响面板其它内容。
  useEffect(() => {
    void window.pilot
      .logDir()
      .then(setLogDir)
      .catch(() => setLogDir(""));
  }, []);

  const envLines: Array<[string, string]> = envInfo
    ? [
        [
          t("系统"),
          `${envInfo.platform} ${envInfo.osRelease} (${envInfo.arch})`,
        ],
        [t("CPU"), `${envInfo.cpuModel || "unknown"} · ${envInfo.cpuCount} 核`],
        [
          t("内存"),
          `${formatBytes(envInfo.memoryFreeBytes)} 可用 / ${formatBytes(envInfo.memoryTotalBytes)}`,
        ],
        [
          t("磁盘"),
          envInfo.disk?.freeBytes === null || !envInfo.disk
            ? t("未知")
            : `${formatBytes(envInfo.disk.freeBytes)} 可用 / ${formatBytes(envInfo.disk.totalBytes)}`,
        ],
        [t("运行时"), `Electron ${envInfo.electron} · Node ${envInfo.node}`],
      ]
    : [];

  const copyEnv = async (): Promise<void> => {
    const text = envLines
      .map(([label, value]) => `${label}：${value}`)
      .join("\n");
    const ok = await copyText(text);
    setEnvCopied(ok);
    if (!ok) setError(t("剪贴板不可用"));
  };

  /**
   * 复制最近的运行/崩溃/审计日志：用户报问题时把这段贴给维护者，比让他去
   * `%APPDATA%` 里找文件夹现实得多。记录本身已在写盘时脱敏并截断。
   */
  const copyLogs = async (): Promise<void> => {
    const records = await window.pilot.recentLogs(60).catch(() => []);
    if (records.length === 0) {
      setError(t("还没有日志记录"));
      return;
    }
    const text = formatLogRecords(records);
    const ok = await copyText(text);
    setLogCopied(ok);
    if (!ok) setError(t("剪贴板不可用"));
  };

  /**
   * 反思表单已搬到「进化 → 反思」页签（ReflectionPanel），这里不再持有它的状态：
   * 反思需要“立即跑一轮 / 发测试邮件 / 清空历史”这些即时动作，和弹窗“整份表单一起保存”的节奏不同。
   */
  const openGlobalInstructions = async () => {
    setError("");
    setOpeningGlobal(true);
    try {
      await window.pilot.openGlobalInstructions();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setOpeningGlobal(false);
    }
  };

  /**
   * 换默认工作区位置。主进程复制并校验，成功后才改设置；这里只负责选目录、
   * 把结果告诉外壳并把提示留在分节里（弹框会继续开着，用户能看到新路径）。
   */
  const migrateWorkspace = async () => {
    setWorkspaceNotice("");
    try {
      const picked = await window.pilot.pickFolder(
        t("选择默认工作区的新位置（现有文件会先复制过去）"),
      );
      if (!picked) return;
      setMigratingWorkspace(true);
      const next = await window.pilot.migrateDefaultWorkspace(picked);
      onSaved({ ...settings, defaultWorkspacePath: next });
      setWorkspaceNotice(t("已迁移到 {v1}，旧目录保留在磁盘上。", { v1: next }));
      await onReloadWorkspaces?.();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setWorkspaceNotice(message);
    } finally {
      setMigratingWorkspace(false);
    }
  };

  /**
   * 直接指定默认工作区（不复制目录）。
   *
   * 「更换位置」会先把整个目录复制到新位置、校对文件数再切设置，适合搬家；
   * 但最常见的诉求是「我另外加过好几个项目，以后新建任务都落到 A」——
   * 那就只该改一个字段，没理由让用户等一次复制。
   */
  const useAsDefaultWorkspace = async (path: string) => {
    setWorkspaceNotice("");
    if (!path) return;
    setMigratingWorkspace(true);
    try {
      const view = await window.pilot.updateSettings({ defaultWorkspacePath: path });
      onSaved(view);
      setWorkspaceNotice(t("之后新建任务会落在 {v1}。", { v1: path }));
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setWorkspaceNotice(message);
    } finally {
      setMigratingWorkspace(false);
    }
  };

  /**
   * 还没设过默认位置时选一个目录。没有旧目录可复制，所以走「只改指向」这条，
   * 不是 `migrateWorkspace()`（那里会先复制整个目录，源为空只会报错）。
   */
  const pickDefaultWorkspace = async () => {
    setWorkspaceNotice("");
    try {
      const picked = await window.pilot.pickFolder(t("选择默认工作区"));
      if (!picked) return;
      await useAsDefaultWorkspace(picked);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setWorkspaceNotice(message);
    }
  };

  /**
   * 候选：已登记的主工作区里，除当前默认那个以外的。“当前这个已经生效，不必再点一下”。
   */
  const otherWorkspaces = (() => {
    const key = (value: string) =>
      value.trim().replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
    const current = key(settings.defaultWorkspacePath || "");
    return workspaceCandidates.filter(
      (candidate) => !candidate.parentPath && key(candidate.path) !== current,
    );
  })();

  const save = async () => {
    setError("");
    const steps = Number(maxSteps);
    const budget = Number(maxTokens);
    const context = Number(maxContextTokens);
    const output = Number(maxOutputTokens);
    const temp = Number(temperature);
    const continueLimit = Number(autoContinueLimit);
    const approvalTimeout = Number(approvalTimeoutSec);
    const retention = Number(checkpointRetention);
    const maxMb = Number(checkpointMaxMb);
    // 端口不合法时不静默回退：用户填了端口就期望是那个端口，默默换一个
    // 会让他在浏览器里打开一个空页。
    //
    // 只在网页服务打开时校验：开关关着时端口那一栏是禁用的，用户可能是先填了
    // 一个值再关掉开关；这时为一个不生效的字段挡住整张设置表，改语言也保存不了。
    const port = Number(serverPort);
    if (
      serverMode &&
      (!Number.isInteger(port) ||
        port < MIN_SERVER_PORT ||
        port > MAX_SERVER_PORT)
    ) {
      setError(
        t("端口需要是 {v1} 到 {v2} 之间的整数。", {
          v1: MIN_SERVER_PORT.toLocaleString(),
          v2: MAX_SERVER_PORT.toLocaleString(),
        }),
      );
      return;
    }

    // 0 是「不限」，上限与循环里真正的硬天花板同源：以前这里卡 1,000，而
    // `shared/step-budget.ts` 实际允许延展到 4,000，两边数字不一致时用户填的值
    // 会被静默改掉。
    if (
      !Number.isFinite(steps) ||
      steps < STEP_LIMIT_MIN ||
      steps > HARD_CEILING_MAX
    ) {
      setError(
        t("最大步数需要在 {v1} 到 {v2} 之间（0 = 不限）。", {
          v1: STEP_LIMIT_MIN.toLocaleString(),
          v2: HARD_CEILING_MAX.toLocaleString(),
        }),
      );
      return;
    }
    if (!Number.isFinite(budget) || budget < 0) {
      setError(t("token 总量上限需要是 0 或正整数（0 = 不限制）。"));
      return;
    }
    if (
      !Number.isFinite(context) ||
      context < 8_000 ||
      context > SETTING_CONTEXT_MAX
    ) {
      setError(
        t("上下文预算需要在 8,000 到 {v1} 之间。", {
          v1: SETTING_CONTEXT_MAX.toLocaleString(),
        }),
      );
      return;
    }
    if (
      !Number.isFinite(output) ||
      output < 512 ||
      output > SETTING_OUTPUT_MAX
    ) {
      setError(
        t("单次输出上限需要在 512 到 {v1} 之间。", {
          v1: SETTING_OUTPUT_MAX.toLocaleString(),
        }),
      );
      return;
    }
    if (!Number.isFinite(temp) || temp < 0 || temp > 1) {
      setError(t("温度需要在 0 到 1 之间。"));
      return;
    }
    if (
      !Number.isFinite(continueLimit) ||
      continueLimit < 1 ||
      continueLimit > 10
    ) {
      setError(t("自动继续次数需要在 1 到 10 之间。"));
      return;
    }
    if (
      !Number.isFinite(approvalTimeout) ||
      approvalTimeout < 0 ||
      approvalTimeout > 3_600
    ) {
      setError(t("审批超时需要在 0 到 3,600 秒之间。"));
      return;
    }
    if (!Number.isFinite(retention) || retention < 5 || retention > 100) {
      setError(t("回退点保留数量需要在 5 到 100 之间。"));
      return;
    }
    if (!Number.isFinite(maxMb) || maxMb < 512 || maxMb > 20_480) {
      setError(t("回退点总空间上限需要在 512 MB 到 20,480 MB 之间。"));
      return;
    }
    // 邮件缺项只影响「发信」这一件事，不能把整张设置表一起挡下：以前这里直接
    // return，于是「邮件通知开着但收件地址没填」会让 serverMode 根本没提交，
    // 表现成「没绑邮箱就开不了网页服务」。现在降级为本次不启用邮件通知，其余
    // 字段照常保存，保存后再把原因提示出来。
    const mailPlan = notifyToggleForSave(mail);
    const targetLines = testTargets
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (targetLines.length > 20) {
      setError(t("测试目标最多 20 个。"));
      return;
    }
    for (const line of targetLines) {
      try {
        const url = new URL(line);
        if (
          (url.protocol !== "http:" && url.protocol !== "https:") ||
          url.username ||
          url.password
        ) {
          throw new Error("invalid");
        }
      } catch {
        setError(
          t(
            "测试目标必须是 http:// 或 https:// 地址，且不能包含用户名或密码：{v1}",
            { v1: line },
          ),
        );
        return;
      }
    }

    const input: SettingsUpdate = {
      maxSteps: Math.round(steps),
      maxTokens: Math.round(budget),
      maxContextTokens: Math.round(context),
      maxOutputTokens: Math.round(output),
      temperature: temp,
      reasoningEffort,
      autoReflect,
      autoEvolve,
      autoContinue,
      autoContinueLimit: Math.round(continueLimit),
      screenshotFeedback,
      requireExplicitBind,
      scheduledSkipMissed,
      testTargets: targetLines,
      testCaptchaMode,
      ...(clearTestCaptcha
        ? { testCaptcha: null }
        : testCaptcha.trim()
          ? { testCaptcha: testCaptcha.trim() }
          : {}),
      approvalTimeoutSec: Math.round(approvalTimeout),
      shellMode,
      shellInterpreter,
      defaultApprovalMode,
      permissionRules: {
        allow: linesOf(allowRules),
        ask: linesOf(askRules),
        deny: linesOf(denyRules),
      },
      sandboxMode,
      sandboxNetwork,
      sandboxAutoAllow,
      allowFileWrites,
      taskFolderMode,
      fullAutonomy,
      verificationWindow,
      allowUnattendedBuild,
      learningMode,
      learningHosts: linesOf(learningHosts),
      learningShellIsolation,
      qualityGate,
      qualityPublishTarget,
      qualityTuneEvery: Math.min(
        50,
        Math.max(0, Math.round(Number(qualityTuneEvery) || 0)),
      ),
      checkpointRetention: Math.round(retention),
      checkpointMaxBytes: Math.round(maxMb * 1024 * 1024),
      checkpointScope,
      checkpointShell,
      checkpointEnabled,
      checkpointGranularity,
      checkpointIntervalMinutes: Math.min(
        240,
        Math.max(1, Math.round(Number(checkpointIntervalMinutes) || 10)),
      ),
      checkpointIgnore: checkpointIgnore
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
      hooksEnabled,
      mcpEnabled,
      notifyDesktop,
      openAtLogin,
      reapSessionProcesses,
      notifyEmailEnabled: mailPlan.enabled,
      notifyEmailEvents: mail.notifyEmailEvents,
      // 输入框被删空 = 用户要清掉这个邮箱：发 null 才算清除。发空串会被后端
      // 当成「保持原值」，那次改动就静默丢了。
      reflectEmailTo: mail.reflectEmailTo.trim() || null,
      reflectSmtpHost: mail.reflectSmtpHost.trim() || null,
      reflectSmtpPort: Number.isFinite(Number(mail.reflectSmtpPort))
        ? Math.round(Number(mail.reflectSmtpPort))
        : settings.reflectSmtpPort,
      reflectSmtpSecurity: mail.reflectSmtpSecurity,
      ...(mail.clearReflectPassword
        ? { reflectSmtpPassword: null }
        : mail.reflectSmtpPassword.trim()
          ? { reflectSmtpPassword: mail.reflectSmtpPassword.trim() }
          : {}),
      serverMode,
      serverPort: normalizeServerPort(port, DEFAULT_SERVER_PORT),
      // 外观与语言：原先由「偏好」页单独保存，现在跟整张设置表一起提交。
      theme,
      uiMode,
      fontSize,
      locale,
    };

    setSaving(true);
    try {
      const view = await window.pilot.updateSettings(input);
      savedRef.current = true;
      onSaved(view);
      if (mailPlan.warning) onWarn?.(mailPlan.warning);
      onClose();
      // 语言换定后跟启动时一样整页重解析一次，否则只有新渲染的文案变语言。
      if (applyLocaleSetting(view.locale, [view.systemLocale])) {
        window.location.reload();
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
      onError(message);
    } finally {
      setSaving(false);
    }
  };

  /**
   * 复盘评估页签：入口从左侧栏搬到这里，历史会话点开即进入对应会话。
   * 复盘只注册读取工具，所以这里只提供「新建」和「打开」两件事。
   */
  const reviewTab = (
    <div className="evolution-tab-body">
      <p className="settings-hint">
        {t(
          "复盘会话只注册读取工具：它读你选定范围内的会话记录、运行记录和代码，给出一份带分值的报告。结论只保存为记忆参考和未激活的进化草稿，不会自行改动行为；需要改代码时，再用“交接修复”新建普通会话。",
        )}
      </p>
      <div className="evolution-tab-actions">
        <button type="button" className="button primary" onClick={onOpenReview}>
          <SparkIcon width={15} height={15} />
          {t("新建复盘评估")}
        </button>
      </div>

      <h4 className="evolution-tab-title">{t("最近的复盘会话")}</h4>
      {reviewSessions.length > 0 ? (
        <ul className="evolution-review-list">
          {reviewSessions.map((entry) => (
            <li key={entry.id}>
              <button
                type="button"
                className="evolution-review-item"
                onClick={() => onOpenReviewSession(entry.id)}
              >
                {entry.title || t("未命名复盘")}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="settings-hint">
          {t("还没有复盘会话。新建一次后会出现在这里。")}
        </p>
      )}
    </div>
  );

  /**
   * 自动与学习页签：开关本身和整张设置表一起提交，所以内容仍写在这里，
   * 只是从「运行参数」和「自我学习」两处搬到同一个页签里。
   */
  const learningTab = (
    <div className="evolution-tab-body">
      <div className="toggle-list">
        <Toggle
          checked={autoReflect}
          onChange={setAutoReflect}
          label={t("自动复盘")}
          description={t(
            "失败、工具报错和负反馈后，结合具体报错自动复盘，把可复用经验写入项目记忆。",
          )}
        />
        <Toggle
          checked={autoEvolve}
          onChange={setAutoEvolve}
          label={t("自动运行系统进化")}
          description={t(
            "按进化机制的节奏自动完成提案、独立评审和启用；失败率明显上升时自动回滚。",
          )}
        />
        <Toggle
          checked={learningMode}
          onChange={setLearningMode}
          label={t("自主探索学习")}
          description={t(
            "允许智能体从白名单公开站点只读搜集资料、自己决定做什么任务，并把来源、任务与阶段成果记在工作区的 .pilot/learning 账本里。开启后请求仍只允许 GET/HEAD：抓到的内容只落在工作区，任何上传、提交、发布、推送类命令都会被拒绝；每个阶段成果都要你点头才算完成。",
          )}
        />
        {learningMode ? (
          <Toggle
            checked={learningShellIsolation}
            onChange={setLearningShellIsolation}
            label={t("学习探索期间让 shell 断网")}
            description={t(
              "默认关闭：学习的白名单只约束 learning_research，任务会话照你用下面的「沙箱网络」设置联网，安装依赖、访问接口都不受影响。开启后，学习探索开启期间 shell 沙箱拿不到网络，作为文本匹配之外的兜底。",
            )}
          />
        ) : null}
        {learningMode ? (
          <Field
            label={t("学习来源白名单")}
            hint={t(
              "一行一个主机名，子域自动包含（写 example.com 也涵盖 docs.example.com）。留空使用内置默认的公开文档站点。本机、内网与云元数据地址永远不在允许范围内。",
            )}
          >
            <textarea
              className="input textarea"
              rows={4}
              value={learningHosts}
              onChange={(event) => setLearningHosts(event.target.value)}
              placeholder={"developer.mozilla.org\nnodejs.org"}
            />
          </Field>
        ) : null}
        <Toggle
          checked={qualityGate}
          onChange={setQualityGate}
          label={t("产出质量闸门")}
          description={t(
            "让探索任务围绕可度量的产出质量展开：由你在下面配置的评估模型按可自动调优的指标给当前产出打分，分数高于现行基线时，顶栏三个点菜单里的产出质量项会亮角标，并发一条桌面通知。它不会自己上线：只有你在产出质量面板里批准某个候选版本后，才会用固定脚本打包。评估模型不可用时仍记录客观指标，只是缺少评审分。",
          )}
        />
        {qualityGate ? (
          <div className="field-grid">
            <Field
              label={t("授权后执行的打包命令")}
              hint={t(
                "只提供白名单脚本，批准候选版本后原样运行、不接受附加参数。选“不自动打包”时，批准只更新质量基线。",
              )}
            >
              <SelectMenu
                value={qualityPublishTarget}
                options={[
                  { value: "none", label: t("不自动打包（只更新基线）") },
                  {
                    value: "package:dir",
                    label: t("打包到目录（package:dir）"),
                  },
                  { value: "package:win", label: "package:win" },
                  { value: "package:mac", label: "package:mac" },
                  { value: "package:linux", label: "package:linux" },
                ]}
                onChange={(value) =>
                  setQualityPublishTarget(value as QualityPublishTarget)
                }
                ariaLabel={t("授权后执行的打包命令")}
              />
            </Field>
            <Field
              label={t("指标重调频次")}
              hint={t(
                "每评估多少次重新计算一次指标权重（低分与无样本维度会被重新分配比重）。填 0 关闭自动调优，改为在产出质量面板里手动重调。",
              )}
            >
              <input
                className="input"
                type="number"
                min={0}
                max={50}
                value={qualityTuneEvery}
                onChange={(event) => setQualityTuneEvery(event.target.value)}
              />
            </Field>
          </div>
        ) : null}
      </div>
    </div>
  );

  return (
    <div className="modal-backdrop settings-backdrop" onMouseDown={onClose}>
      <div
        className="modal settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("设置")}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <h2>{t("设置")}</h2>
            <p>{t("所有数据保存在本机，不需要账号或登录。")}</p>
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={onClose}
            aria-label={t("关闭")}
          >
            <XIcon width={17} height={17} />
          </button>
        </div>

        <div className="modal-body settings-body">
          <nav
            className="settings-nav"
            aria-label={t("设置分组")}
            onKeyDown={onNavKeyDown}
          >
            {sectionGroups(settingSections(evolutionEnabled, uiMode)).map((group) => (
              <div className="settings-nav-group" key={group.group}>
                {/*
                 * 分组标题也是按钮：左侧三行小字看着像页签，纯文字点下去没有反应，
                 * 用户会当成「这一项坏了」（「运行与权限」「服务与记录」都这么被报过）。
                 * 点它落到该组第一项，与点条目本身同一个效果。
                 */}
                <button
                  type="button"
                  className="settings-nav-group-title"
                  onClick={() => {
                    const first = group.items[0];
                    if (first) jumpTo(first.id);
                  }}
                >
                  {groupLabel(group.group)}
                </button>
                {group.items.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    className={`settings-nav-item${activeSection === entry.id ? " is-active" : ""}`}
                    onClick={() => jumpTo(entry.id)}
                    aria-current={activeSection === entry.id}
                  >
                    {entry.label}
                  </button>
                ))}
              </div>
            ))}
          </nav>

          <div className="settings-main" ref={bodyRef}>
            {/* 外观与画像原先各自是左下角一整页；并进设置后旧入口全部移除。 */}
            <section
              className="settings-section unified-section"
              hidden={activeSection !== "appearance"}
              ref={(element) => {
                sectionRefs.current.appearance = element;
              }}
            >
              <div className="settings-section-head">
                <div>
                  <h3>{t("外观与语言")}</h3>
                  <p>
                    {t(
                      "主题与字号选中后立刻预览，点底部的「保存设置」才写入；界面语言保存后整页刷新一次。",
                    )}
                  </p>
                </div>
              </div>
              <AppearanceSettings
                theme={theme}
                fontSize={fontSize}
                locale={locale}
                systemLocale={settings.systemLocale}
                uiMode={uiMode}
                onUiModeChange={setUiMode}
                onThemeChange={setTheme}
                onFontSizeChange={setFontSize}
                onLocaleChange={setLocale}
              />
            </section>

            <section
              className="settings-section settings-section-embedded unified-section"
              hidden={activeSection !== "profile"}
              ref={(element) => {
                sectionRefs.current.profile = element;
              }}
            >
              {/* 画像面板自带标题、开关与条目列表，只在切到这一节时读一次文件。 */}
              {activeSection === "profile" ? (
                <UserProfilePanel revision={userProfileRevision} />
              ) : null}
            </section>

            <section
              className="settings-section unified-section"
              hidden={activeSection !== "workspace"}
              ref={(element) => {
                sectionRefs.current.workspace = element;
              }}
            >
              <div className="settings-section-head">
                <div>
                  <h3>{t("工作区")}</h3>
                  <p>
                    {t(
                      "点「新建任务」时文件就落在默认工作区里。没设过默认位置时，系统用 Pilot 自己的「文档 / Pilot」，不会拿你添加的某个项目当默认——用哪个项目由你决定，不由添加顺序决定。换位置是先把现有内容复制过去、文件数校对一致后才切换，旧目录保留在磁盘上。",
                    )}
                  </p>
                </div>
              </div>

              <div className="field-grid">
                <Field
                  label={t("默认工作区位置")}
                  hint={t("Pilot 会在这个目录里读写文件；换成你自己的项目目录也可以。")}
                  wide
                >
                  <div className="path-row">
                    <input
                      className="text-input mono"
                      value={settings.defaultWorkspacePath || t("未设置")}
                      readOnly
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="button ghost small"
                      onClick={() => void migrateWorkspace()}
                      disabled={migratingWorkspace || !settings.defaultWorkspacePath}
                      hidden={!settings.defaultWorkspacePath}
                    >
                      {migratingWorkspace ? <i className="spinner" /> : null}
                      {t("更换位置…")}
                    </button>
                    {/*
                      还没设过默认位置时没有东西可搬，只让用户指一个目录，
                      否则这里只剩一行「未设置」和一个置灰的按钮，无处可点。
                    */}
                    {settings.defaultWorkspacePath ? null : (
                      <button
                        type="button"
                        className="button ghost small"
                        onClick={() => void pickDefaultWorkspace()}
                        disabled={migratingWorkspace}
                      >
                        {migratingWorkspace ? <i className="spinner" /> : null}
                        {t("选择位置…")}
                      </button>
                    )}
                  </div>
                  {/*
                    只改指向、不搬文件。已加进来的工作区直接列出来，一点就生效：
                    「新建任务落到哪个目录」本来就只是一个设置项，不该迫使
                    用户把几十 GB 的项目复制一遍。
                  */}
                  {otherWorkspaces.length > 0 ? (
                    <div className="workspace-default-picker">
                      <span className="workspace-default-hint">
                        {t("或者直接从已有工作区里选")}
                      </span>
                      <div className="workspace-default-options">
                        {otherWorkspaces.map((candidate) => (
                          <button
                            key={candidate.path}
                            type="button"
                            className="button ghost small"
                            title={candidate.path}
                            disabled={migratingWorkspace}
                            onClick={() => void useAsDefaultWorkspace(candidate.path)}
                          >
                            {candidate.name || candidate.path}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </Field>
              </div>

              <div className="toggle-list">
                <Toggle
                  checked={taskFolderMode}
                  onChange={setTaskFolderMode}
                  label={t("每个任务一个文件夹")}
                  description={t(
                    "开启后每次新建任务都在默认工作区下建一个 TASK-日期时间 目录，文件、回退点与会话都落在里面，多个任务互不干扰。关着时所有任务共用默认工作区（默认关）。",
                  )}
                />
              </div>

              {workspaceNotice ? <p className="settings-note">{workspaceNotice}</p> : null}
            </section>

            <section
              className="settings-section unified-section"
              hidden={activeSection !== "runtime"}
              ref={(element) => {
                sectionRefs.current.runtime = element;
              }}
            >
              <div className="settings-section-head">
                <div>
                  <h3>{t("运行参数")}</h3>
                  <p>
                    {t(
                      "默认值适合大多数任务；增大上下文会消耗更多 tokens。当前模型",
                    )}{" "}
                    <code>{settings.model || t("未知")}</code> {t("的窗口为")}{" "}
                    {modelLimits(settings.model).contextTokens.toLocaleString()}{" "}
                    {t("tokens，超出部分会被自动收敛。")}
                  </p>
                </div>
              </div>

              <div className="field-grid">
                <Field label={t("档位")} hint={t("只调预算，不换模型")}>
                  <SelectMenu
                    value={activeTier ?? "custom"}
                    options={tierOptions(activeTier)}
                    onChange={applyTier}
                    ariaLabel={t("档位")}
                  />
                </Field>
              </div>

              <div className="field-grid three">
                <StepLimitField value={maxSteps} onChange={setMaxSteps} />
                <Field label={t("上下文预算")} hint="tokens">
                  <input
                    className="text-input mono"
                    type="number"
                    min={8000}
                    max={SETTING_CONTEXT_MAX}
                    step={1000}
                    value={maxContextTokens}
                    onChange={(event) =>
                      setMaxContextTokens(event.target.value)
                    }
                  />
                </Field>
                <Field label={t("单次输出上限")} hint="tokens">
                  <input
                    className="text-input mono"
                    type="number"
                    min={512}
                    max={SETTING_OUTPUT_MAX}
                    step={256}
                    value={maxOutputTokens}
                    onChange={(event) => setMaxOutputTokens(event.target.value)}
                  />
                </Field>
              </div>

              <div className="field-grid">
                <Field label={t("温度")} hint={t("0 = 稳定，2 = 发散")}>
                  <input
                    className="text-input mono"
                    type="number"
                    min={0}
                    max={1}
                    step={0.1}
                    value={temperature}
                    onChange={(event) => setTemperature(event.target.value)}
                  />
                </Field>
                <Field label={t("新会话默认执行模式")}>
                  <SelectMenu
                    value={defaultApprovalMode}
                    options={APPROVAL_OPTIONS}
                    onChange={(value) =>
                      setDefaultApprovalMode(value as ApprovalMode)
                    }
                    ariaLabel={t("新会话默认执行模式")}
                  />
                </Field>
                <Field
                  label={t("token 总量上限")}
                  hint={t("单次任务累计；不限制则跑满步数为止")}
                >
                  <SelectMenu
                    value={maxTokens}
                    options={TOKEN_BUDGET_OPTIONS}
                    onChange={setMaxTokens}
                    ariaLabel={t("token 总量上限")}
                  />
                </Field>
              </div>

              <div className="field-grid">
                <Field
                  label={t("思考努力")}
                  hint={t("越高推理越深入；默认按服务商设定（DeepSeek V4 默认 high）")}
                >
                  <SelectMenu
                    value={reasoningEffort}
                    options={[
                      { value: "default", label: t("默认") },
                      { value: "low", label: t("低") },
                      { value: "high", label: t("高") },
                      { value: "max", label: t("最高") },
                    ]}
                    onChange={(value) =>
                      setReasoningEffort(value as ReasoningEffort)
                    }
                    ariaLabel={t("思考努力")}
                  />
                </Field>
              </div>

              <div className="field-grid">
                <Field
                  label={t("审批超时")}
                  hint={t("超时后自动拒绝；0 表示一直等待")}
                >
                  <SelectMenu
                    value={approvalTimeoutSec}
                    options={[
                      { value: "0", label: t("不自动拒绝") },
                      { value: "60", label: t("1 分钟") },
                      { value: "180", label: t("3 分钟") },
                      { value: "300", label: t("5 分钟") },
                      { value: "600", label: t("10 分钟") },
                      { value: "1800", label: t("30 分钟") },
                    ]}
                    onChange={setApprovalTimeoutSec}
                    ariaLabel={t("审批超时")}
                  />
                </Field>
                <Field
                  label={t("自动继续次数上限")}
                  hint={t("仅在中途失败或达到步数上限时触发，正常完成的一轮不会自动继续")}
                >
                  <input
                    className="text-input mono"
                    type="number"
                    min={1}
                    max={10}
                    value={autoContinueLimit}
                    disabled={!autoContinue}
                    onChange={(event) =>
                      setAutoContinueLimit(event.target.value)
                    }
                  />
                </Field>
              </div>

              <div className="toggle-list">
                <Toggle
                  checked={verificationWindow}
                  onChange={setVerificationWindow}
                  label={t("验证页面时显示浏览器窗口")}
                  description={t(
                    "关闭时，页面类验证用无窗口浏览器，不占用你的屏幕；打开后验证页面时会显示浏览器窗口，方便查看验证过程。真实运行的桌面应用窗口始终可见。",
                  )}
                />
                <Toggle
                  checked={autoContinue}
                  onChange={setAutoContinue}
                  label={t("长任务自动继续")}
                  description={t(
                    "中途失败或撞上单轮步数上限时，自动从中断处继续，直到完成或达到上面的次数上限。正常完成的一轮不会自己再开一轮；手动暂停的会话也不会自动继续。",
                  )}
                />
                <Toggle
                  checked={allowUnattendedBuild}
                  onChange={setAllowUnattendedBuild}
                  label={t("允许无人值守的个人构建")}
                  description={t(
                    "开启后，全部自动模式的会话在构建个人实验版（self-build、package:*、electron-builder）时不再逐次确认。构建会把可修改的源码变成可执行文件，只在你确实会离开电脑时开启；只读自动和逐条审批模式仍然需要确认。",
                  )}
                />
                <Toggle
                  checked={scheduledSkipMissed}
                  onChange={setScheduledSkipMissed}
                  label={t("错过太久的定时任务不补跑")}
                  description={t(
                    "关机或睡眠错过的那次（晚于预定时间 5 分钟以上）直接跳过，只记一条「已跳过」。关闭时开机后补跑一次，例如夜里没开机，第二天一早把「每天 9:00」那次补上。",
                  )}
                />
                <Toggle
                  checked={requireExplicitBind}
                  onChange={setRequireExplicitBind}
                  label={t("平台只有一个账号也要先确认")}
                  description={t(
                    "关闭时，某个平台只登记了一个账号就自动用它；开启后，没有在本会话显式绑定过账号时一律先问一句再动手。发内容是撤不回来的动作，账号多起来时建议开启。",
                  )}
                />
                <Toggle
                  checked={screenshotFeedback}
                  onChange={setScreenshotFeedback}
                  label={t("截图视觉反馈")}
                  description={t(
                    "智能体截图后，把压缩图片作为观察结果发给模型检查界面。若模型端点拒绝图片输入会自动退回文字；关闭后只保存截图，不发送图片。",
                  )}
                />
                <Toggle
                  checked={shellMode}
                  onChange={setShellMode}
                  label={t("Shell 运行模式")}
                  description={t(
                    "允许智能体执行带管道、重定向和变量的完整 shell 命令。每次调用都必须由你单独批准，即使会话已设为自动允许；shell 可以访问工作区之外的内容，请只对可信命令授权。关闭后，子智能体也不能自己跑白名单校验（run_check），改动会交回主智能体验证。",
                  )}
                />
                <Toggle
                  checked={openAtLogin}
                  onChange={setOpenAtLogin}
                  label={t("开机自启")}
                  description={t(
                    "默认开启：登录系统后自动启动 Pilot 并在托盘待命，手机重连时不用先去开电脑。关掉后不会再被打开。仅安装版生效，开发模式不写入系统自启项。",
                  )}
                />
                <Toggle
                  checked={reapSessionProcesses}
                  onChange={setReapSessionProcesses}
                  label={t("会话结束回收进程")}
                  description={t(
                    "默认开启：会话被删除、所属工作区被移除或数量超上限被裁剪时，把它启动的长驻进程（开发服务器、预览、监听脚本等）一并结束，不再占着端口。关掉后这些进程活到 Pilot 退出；改完开着的进程不受影响，只对之后结束的会话生效。",
                  )}
                />
              </div>

              <div className="field-grid">
                <Field
                  label={t("Shell 解释器")}
                  hint={
                    settings.shellInterpreterDetail ||
                    t("Windows 下 run_shell 使用的解释器")
                  }
                >
                  <SelectMenu
                    value={shellInterpreter}
                    disabled={!shellMode}
                    options={[
                      {
                        value: "auto",
                        label: t("自动（优先 Git Bash，其次 WSL，最后 cmd）"),
                      },
                      { value: "bash", label: "Git Bash" },
                      { value: "wsl", label: t("WSL 中的 bash") },
                      { value: "cmd", label: "cmd.exe" },
                    ]}
                    onChange={(value) =>
                      setShellInterpreter(value as ShellInterpreter)
                    }
                    ariaLabel={t("Shell 解释器")}
                    maxListWidth={360}
                  />
                </Field>
              </div>
              <div className="field-grid">
                <Field
                  label={t("全局指令文件")}
                  hint={t(
                    "所有工作区都会读取；编辑后新运行生效。项目专属规则仍写在各工作区的 PILOT.md / AGENTS.md。",
                  )}
                  wide
                >
                  <div className="path-row">
                    <input
                      className="text-input mono"
                      value={settings.globalInstructionsPath}
                      readOnly
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="button ghost small"
                      onClick={() => void openGlobalInstructions()}
                      disabled={openingGlobal}
                    >
                      {openingGlobal ? <i className="spinner" /> : null}
                      {t("打开")}
                    </button>
                  </div>
                </Field>
              </div>
            </section>

            <section
              className="settings-section unified-section"
              hidden={activeSection !== "testing"}
              ref={(element) => {
                sectionRefs.current.testing = element;
              }}
            >
              <div className="settings-section-head">
                <div>
                  <h3>{t("测试环境与动态工具")}</h3>
                  <p>
                    {t(
                      "Pilot 可以为自己编写工具，但只能访问 localhost 或下面登记的测试目标。测试验证码只用于你自己的测试环境：值保存在系统安全存储中，运行时通过环境变量注入，不写进代码或日志。Pilot 不会训练或绕过未授权的验证码。",
                    )}
                  </p>
                </div>
              </div>

              <div className="field-grid">
                <Field
                  label={t("授权测试目标")}
                  hint={t(
                    "每行一个 http/https 地址，最多 20 个；localhost 始终允许",
                  )}
                  wide
                >
                  <textarea
                    className="text-input mono settings-textarea"
                    value={testTargets}
                    rows={3}
                    placeholder={
                      "https://test.example.com\nhttp://localhost:3000"
                    }
                    spellCheck={false}
                    onChange={(event) => setTestTargets(event.target.value)}
                  />
                </Field>
              </div>

              <div className="field-grid">
                <Field
                  label={t("测试验证码方式")}
                  hint={t(
                    "fixture 注入固定测试码；header 额外给出建议的请求头名",
                  )}
                >
                  <SelectMenu
                    value={testCaptchaMode}
                    options={[
                      { value: "off", label: t("关闭") },
                      { value: "fixture", label: t("固定测试码（fixture）") },
                      { value: "header", label: t("测试请求头（header）") },
                    ]}
                    onChange={(value) =>
                      setTestCaptchaMode(value as TestCaptchaMode)
                    }
                    ariaLabel={t("测试验证码方式")}
                  />
                </Field>
                {testCaptchaMode !== "off" ? (
                  <Field
                    label={t("测试验证码固定值")}
                    hint={
                      settings.hasTestCaptcha
                        ? t("已保存；留空保持原值")
                        : t("只填写测试环境接受的固定值")
                    }
                  >
                    <div className="settings-inline">
                      <input
                        className="text-input mono"
                        type="password"
                        value={testCaptcha}
                        placeholder={settings.hasTestCaptcha ? "••••••••" : ""}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => {
                          setTestCaptcha(event.target.value);
                          setClearTestCaptcha(false);
                        }}
                      />
                      {settings.hasTestCaptcha || testCaptcha ? (
                        <button
                          type="button"
                          className="button ghost"
                          onClick={() => {
                            setTestCaptcha("");
                            setClearTestCaptcha(true);
                          }}
                        >
                          {t("清除")}
                        </button>
                      ) : null}
                    </div>
                  </Field>
                ) : null}
              </div>

              <HookRulesPanel workspacePath={workspacePath ?? ""} />
            </section>

            <section
              className="settings-section unified-section"
              hidden={activeSection !== "sandbox"}
              ref={(element) => {
                sectionRefs.current.sandbox = element;
              }}
            >
              <div className="settings-section-head">
                <div>
                  <h3>{t("权限与沙箱")}</h3>
                  <p>
                    {t(
                      "执行模式 + 显式规则 + OS 沙箱。规则由程序强制执行，按“拒绝 → 询问 → 允许”匹配，拒绝规则和受保护路径在任何模式下都不能被覆盖。",
                    )}
                  </p>
                </div>
              </div>

              <div className="permission-rules">
                <Field
                  label={t("允许规则")}
                  hint={t("每行一条，例如 Bash(npm test:*) 或 Edit(src/**)")}
                >
                  <textarea
                    className="text-input mono settings-textarea"
                    value={allowRules}
                    onChange={(event) => setAllowRules(event.target.value)}
                    spellCheck={false}
                    placeholder={"Bash(git status)\nEdit(src/**)"}
                  />
                </Field>
                <Field label={t("询问规则")} hint={t("命中后总是人工确认")}>
                  <textarea
                    className="text-input mono settings-textarea"
                    value={askRules}
                    onChange={(event) => setAskRules(event.target.value)}
                    spellCheck={false}
                    placeholder={"Bash(git push*)"}
                  />
                </Field>
                <Field
                  label={t("拒绝规则")}
                  hint={t("优先级最高，不能被允许规则覆盖")}
                >
                  <textarea
                    className="text-input mono settings-textarea"
                    value={denyRules}
                    onChange={(event) => setDenyRules(event.target.value)}
                    spellCheck={false}
                    placeholder={"Bash(curl * | sh)"}
                  />
                </Field>
              </div>

              <Field
                label={t("已记住的命令")}
                hint={t(
                  "在审批中选择「始终允许」后，只有完全匹配的命令会自动放行。",
                )}
              >
                {trustedCommands.length === 0 ? (
                  <p className="settings-hint">{t("还没有已记住的命令。")}</p>
                ) : (
                  <div className="trusted-commands">
                    <pre className="mono trusted-command-list">
                      {trustedCommands.join("\n")}
                    </pre>
                    <button
                      type="button"
                      className="button ghost"
                      disabled={saving}
                      onClick={() => {
                        setSaving(true);
                        setError("");
                        window.pilot
                          .updateSettings({ trustedCommands: [] })
                          .then((view) => {
                            setTrustedCommands(view.trustedCommands);
                            onSaved(view);
                          })
                          .catch((caught: unknown) => {
                            const message =
                              caught instanceof Error
                                ? caught.message
                                : String(caught);
                            setError(message);
                            onError(message);
                          })
                          .finally(() => setSaving(false));
                      }}
                    >
                      {t("全部清除")}
                    </button>
                  </div>
                )}
              </Field>

              <Toggle
                checked={checkpointEnabled}
                onChange={setCheckpointEnabled}
                label={t("自动回退点")}
                description={t(
                  "开启后按下面的粒度在运行过程中自动快照工作区；关闭后不再自动创建，手动创建与回退前的安全快照仍可用。大型工程关掉它可以明显减少每次开工前的等待。",
                )}
              />

              <div className="field-grid">
                <Field
                  label={t("自动快照粒度")}
                  hint={t(
                    "每次写操作前：运行前与每次 shell 前都拍，回退最细、也最慢。每轮一次：只拍运行前那一次，长轮次里的多次 shell 不再重复扫描。按间隔：两次自动快照至少隔下面的分钟数，间隔内直接跳过。",
                  )}
                >
                  <SelectMenu
                    value={checkpointGranularity}
                    options={[
                      { value: "every-write", label: t("每次写操作前") },
                      { value: "per-run", label: t("每轮一次") },
                      { value: "interval", label: t("按间隔") },
                    ]}
                    onChange={(value) =>
                      setCheckpointGranularity(value as CheckpointGranularity)
                    }
                    ariaLabel={t("自动快照粒度")}
                  />
                </Field>
                {checkpointGranularity === "interval" ? (
                  <Field
                    label={t("自动快照间隔")}
                    hint={t(
                      "两次自动快照之间的最小间隔（分钟，1–240）；仅「按间隔」粒度下生效。",
                    )}
                  >
                    <input
                      className="text-input mono"
                      type="number"
                      min={1}
                      max={240}
                      value={checkpointIntervalMinutes}
                      onChange={(event) =>
                        setCheckpointIntervalMinutes(event.target.value)
                      }
                    />
                  </Field>
                ) : null}
                <Field
                  label={t("OS 沙箱")}
                  hint={sandbox?.detail ?? t("正在检测运行环境…")}
                >
                  <SelectMenu
                    value={sandboxMode}
                    options={[
                      { value: "off", label: t("关闭") },
                      { value: "auto", label: t("自动（可用时启用）") },
                    ]}
                    onChange={(value) => setSandboxMode(value as SandboxMode)}
                    ariaLabel={t("OS 沙箱")}
                  />
                </Field>
                <Field
                  label={t("回退点保留数量")}
                  hint={t("每个会话最多保留多少个文件快照")}
                >
                  <input
                    className="text-input mono"
                    type="number"
                    min={5}
                    max={100}
                    value={checkpointRetention}
                    onChange={(event) =>
                      setCheckpointRetention(event.target.value)
                    }
                  />
                </Field>
                <Field
                  label={t("回退点总空间上限")}
                  hint={t(
                    "所有会话的快照合计上限（MB）；超过后按时间淘汰最旧的回退点，每个会话至少保留一个",
                  )}
                >
                  <input
                    className="text-input mono"
                    type="number"
                    min={512}
                    max={20480}
                    step={256}
                    value={checkpointMaxMb}
                    onChange={(event) => setCheckpointMaxMb(event.target.value)}
                  />
                </Field>
                <Field
                  label={t("快照范围")}
                  hint={t(
                    "全部文件：工作区里未被排除的文件都保存，回退时一并恢复，代价是大型目录会占满回退点空间。仅源码、文档与配置：只保存代码类文件，回退只覆盖这些文件，不会删除或恢复其它内容。",
                  )}
                >
                  <SelectMenu
                    value={checkpointScope}
                    options={[
                      { value: "all", label: t("全部文件") },
                      { value: "code", label: t("仅源码、文档与配置") },
                    ]}
                    onChange={(value) =>
                      setCheckpointScope(value as CheckpointScope)
                    }
                    ariaLabel={t("快照范围")}
                  />
                </Field>
                <CheckpointScopeSummary
                  preview={snapshotPreview}
                  error={snapshotPreviewError}
                  busy={snapshotPreviewBusy}
                />
                <Field
                  label={t("快照跳过的路径")}
                  hint={t(
                    "每行一条，只影响回退点：这些路径不会被扫描或保存，但仍可在文件树里查看和修改。构建缓存、临时目录、日志等生成物应写在这里。支持 * 通配（如 build-*），带 / 的路径从工作区根算起。tmp、.build、unpackage、logs、checkpoints 等常见生成目录已默认跳过；助手新建的目录若看起来是生成物，也会自动加进来。",
                  )}
                >
                  <textarea
                    className="text-input mono"
                    rows={4}
                    spellCheck={false}
                    placeholder={"tmp\n.build\ndist-*"}
                    value={checkpointIgnore}
                    onChange={(event) =>
                      setCheckpointIgnore(event.target.value)
                    }
                  />
                </Field>
              </div>

              <div
                className={`sandbox-state${sandbox?.available ? " ok" : ""}`}
              >
                <i className="key-dot" />
                {sandbox?.available
                  ? t("沙箱可用：{v1}", { v1: sandbox.backend })
                  : t(
                      "沙箱不可用：命令以普通权限运行，未沙箱化的 shell 始终逐次确认",
                    )}
              </div>

              <div className={`env-panel${envInfo?.disk?.low ? " warn" : ""}`}>
                <div className="env-panel-head">
                  <strong>{t("运行环境")}</strong>
                  <div className="env-panel-actions">
                    <button
                      type="button"
                      className="button ghost small"
                      onClick={() => void copyEnv()}
                      disabled={!envInfo}
                    >
                      {envCopied ? t("已复制") : t("复制环境")}
                    </button>
                    <button
                      type="button"
                      className="button ghost small"
                      onClick={() => void copyLogs()}
                      disabled={!logDir}
                      title={logDir}
                    >
                      {logCopied ? t("已复制") : t("复制日志")}
                    </button>
                    <button
                      type="button"
                      className="button ghost small"
                      onClick={() =>
                        void window.pilot.openLogs().catch(() => undefined)
                      }
                      disabled={!logDir}
                    >
                      {t("打开日志")}
                    </button>
                  </div>
                </div>
                {envInfo ? (
                  <>
                    <dl className="env-list">
                      {envLines.map(([label, value]) => (
                        <div key={label}>
                          <dt>{label}</dt>
                          <dd>{value}</dd>
                        </div>
                      ))}
                    </dl>
                    {envInfo.disk?.low ? (
                      <p className="env-warn">
                        {t(
                          "工作区所在卷剩余空间不足 {v1}，安装依赖或构建可能因 ENOSPC 失败。",
                          {
                            v1: formatBytes(DISK_LOW_BYTES),
                          },
                        )}
                      </p>
                    ) : null}
                  </>
                ) : (
                  <p className="env-warn">{t("无法读取运行环境")}</p>
                )}
              </div>

              <div className="toggle-list">
                <Toggle
                  checked={fullAutonomy}
                  onChange={setFullAutonomy}
                  label={t("完全自主（放开全部限制）")}
                  description={t(
                    "开启后不再逐次询问：可访问任意网络，可在工作区外读取任意资源、数据与日志，可修改 Pilot 自身源码与 .pilot 配置（写入仍限于工作区和自身源码目录），可在无人值守时构建，并自动获得内视与自检权限。只在本会话为「全部自动」且 token 与步数上限都达标时生效；凭据、密钥、浏览器会话等隐私路径仍永远拒绝，每次越界都会写审计日志。",
                  )}
                />
                {fullAutonomy && autonomyBlockers.length > 0 ? (
                  <p className="settings-hint">
                    {t(
                      "完全自主暂未生效：{v1}。补齐后自动生效，无需重新开启。",
                      {
                        v1: autonomyBlockers
                          .map((blocker) =>
                            blocker === "manual-mode"
                              ? t("默认审批模式不是「全部自动」")
                              : blocker === "token-budget"
                                ? t("token 总量上限低于 100000")
                                : t("步数上限低于 20 且不是「不限」"),
                          )
                          .join(t("；")),
                      },
                    )}
                  </p>
                ) : null}
                <Toggle
                  checked={allowFileWrites}
                  onChange={setAllowFileWrites}
                  label={t("允许改动文件")}
                  description={t(
                    "关闭后写文件与打补丁一律拒绝，只读分析仍可用；全部自动模式也绕不过它。",
                  )}
                />
                <Toggle
                  checked={sandboxAutoAllow}
                  onChange={setSandboxAutoAllow}
                  label={t("沙箱内命令自动放行")}
                  description={t(
                    "命令已经被 OS 沙箱限制时，不再逐次询问。显式询问/拒绝规则仍然优先。",
                  )}
                />
                <Toggle
                  checked={sandboxNetwork}
                  onChange={setSandboxNetwork}
                  label={t("允许沙箱内网络")}
                  description={t(
                    "关闭时使用网络命名空间隔离。打开后无法阻止沙箱内程序外联，安全性会降低；需要联网安装依赖时再打开。",
                  )}
                />
                <Toggle
                  checked={checkpointShell}
                  onChange={setCheckpointShell}
                  label={t("Shell 执行前创建回退点")}
                  description={t(
                    "在每次 run_shell 执行前快照工作区文件，便于回退脚本造成的修改。仅在「每次写操作前」粒度下生效；快照排除 .git、node_modules 等大型目录。",
                  )}
                />
                <Toggle
                  checked={hooksEnabled}
                  onChange={setHooksEnabled}
                  label={t("工作区 Hooks")}
                  description={t(
                    "启用后运行 .pilot/hooks.json 中定义的 pre_tool / post_edit / stop 命令。Hook 使用参数数组执行、不经过 shell，但仍会以你的用户权限运行；只在你信任该工作区时开启。",
                  )}
                />
                <Toggle
                  checked={mcpEnabled}
                  onChange={setMcpEnabled}
                  label={t("MCP 服务器")}
                  description={t(
                    "启用后从 .pilot/mcp.json 启动 stdio MCP 服务器，并把它们的工具提供给智能体。每个 MCP 工具调用仍然逐次审批；只在你信任该配置时开启。",
                  )}
                />
              </div>
            </section>

            <section
              className="settings-section settings-section-evolution unified-section"
              hidden={activeSection !== "evolution"}
              ref={(element) => {
                sectionRefs.current.evolution = element;
              }}
            >
              {/*
              进化面板自带页签与打分卡，外层不再包一层 settings-section-head：
              它自己的页头（`page-head`）由 11-supervisor-theme-hooks.css 压到
              与 h3 同档的 14px，所以切到这一节时标题不会突然变大一号。

              复盘评估与自动/学习开关也在这里：进化是全产品唯一入口，
              侧栏不再单独放复盘按钮，运行参数里也不再散落探索学习与质量闸门。

              产品版根本没有「进化」索引项，所以这一节整体不渲染。
            */}
              {evolutionEnabled && evolutionTabs ? (
                <EvolutionHub
                  initialTab={focusSection === "selfHeal" ? "self-heal" : undefined}
                  tabs={[
                    ...evolutionTabs({
                      openNotify: () => setActiveSection("notify"),
                    }),
                    {
                      id: "review",
                      label: t("复盘评估"),
                      hint: t("只读审查会话与代码，产出带分值的报告"),
                      content: reviewTab,
                    },
                    {
                      id: "learning",
                      label: t("自动与学习"),
                      hint: t("自动复盘、自动进化、探索学习与质量闸门"),
                      content: learningTab,
                    },
                  ]}
                />
              ) : null}
            </section>

            <section
              className="settings-section unified-section"
              hidden={activeSection !== "server"}
              ref={(element) => {
                sectionRefs.current.server = element;
              }}
            >
              <div className="settings-section-head">
                <div>
                  <h3>{t("网页服务")}</h3>
                  <p>
                    {t(
                      "打开后，浏览器访问下面这个端口看到的就是当前窗口这套界面（会话、会话记录、设置都一样），操作与 `pilot serve` 启动的网页服务完全相同。服务只在本机与局域网内监听；关掉开关即停止。",
                    )}
                  </p>
                </div>
              </div>
              <div className="toggle-list">
                <Toggle
                  checked={serverMode}
                  onChange={setServerMode}
                  label={t("开启网页服务")}
                  description={t(
                    "任一应用内的电脑都能用浏览器打开。若不打开这个开关，浏览器访问只能看到手机配对面板。",
                  )}
                />
              </div>
              <div className="field-grid">
                <Field
                  label={t("端口")}
                  hint={t("{v1} – {v2}，默认 {v3}", {
                    v1: MIN_SERVER_PORT.toLocaleString(),
                    v2: MAX_SERVER_PORT.toLocaleString(),
                    v3: DEFAULT_SERVER_PORT.toLocaleString(),
                  })}
                >
                  <input
                    className="text-input mono"
                    value={serverPort}
                    inputMode="numeric"
                    disabled={!serverMode}
                    onChange={(event) =>
                      setServerPort(event.target.value.replace(/[^0-9]/g, ""))
                    }
                    placeholder={String(DEFAULT_SERVER_PORT)}
                    spellCheck={false}
                  />
                </Field>
                <Field
                  label={t("访问地址")}
                  hint={
                    companion?.running
                      ? t("保存后如果端口变了，旧地址会失效。")
                      : t("保存设置后开始监听。")
                  }
                >
                  <div className="path-row">
                    <input
                      className="text-input mono"
                      value={
                        companion?.address ?? `http://127.0.0.1:${serverPort}`
                      }
                      readOnly
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="button ghost small"
                      disabled={!companion?.address}
                      onClick={() => {
                        if (companion?.address)
                          void copyText(companion.address);
                      }}
                    >
                      {t("复制")}
                    </button>
                  </div>
                </Field>
              </div>
              {companion?.error ? (
                <div className="settings-error">
                  <InfoIcon width={14} height={14} />
                  {companion.error}
                </div>
              ) : null}
              <div className="settings-subhead">
                <strong>{t("已授权的网页")}</strong>
                <span>
                  {t(
                    "浏览器每次申请并被允许访问都会留一条记录；关掉上面的开关会全部撤销，刷新页面需要重新申请。",
                  )}
                </span>
              </div>
              {webSessions.length ? (
                <div className="web-grant-list">
                  {webSessions.map((session) => (
                    <div className="web-grant" key={session.phoneId}>
                      <div className="web-grant-main">
                        <strong className="mono">
                          {session.address ?? t("未知地址")}
                        </strong>
                        <span>
                          {session.role === "client" ? t("客户机") : t("主机")}
                          {" · "}
                          {t("授权时间 {v1}", {
                            v1: grantedAtLabel(session.pairedAt),
                          })}
                          {session.lastSeen
                            ? ` · ${t("最后活动 {v1}", { v1: grantedAtLabel(session.lastSeen) })}`
                            : ""}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="button ghost small"
                        onClick={() => revokeWeb(session.phoneId)}
                      >
                        {t("撤销")}
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="settings-hint">{t("还没有网页授权记录。")}</p>
              )}
            </section>

            <section
              className={`settings-section unified-section${focusSection === "notify" ? " settings-section-focus" : ""}`}
              hidden={activeSection !== "notify"}
              ref={(element) => {
                sectionRefs.current.notify = element;
              }}
            >
              <div className="settings-section-head">
                <div>
                  <h3>{t("通知")}</h3>
                  <p>
                    {t(
                      "任务完成、运行失败或等待审批时提醒你；桌面通知与邮件通知都在这里。",
                    )}
                  </p>
                </div>
              </div>

              <div className="settings-subhead">
                <strong>{t("桌面通知")}</strong>
                <span>
                  {t("任务完成不弹通知：侧栏该会话挂「已完成待查看」，顶部还有一条「N 个任务已完成」。")}
                </span>
              </div>
              <div className="toggle-list">
                <Toggle
                  checked={notifyDesktop}
                  onChange={setNotifyDesktop}
                  label={t("桌面通知")}
                  description={t(
                    "Pilot 不在前台时，运行失败或等待审批会发一条系统通知。任务完成不弹通知，改在侧栏会话行挂「已完成待查看」并在顶部提示，点开即清除。",
                  )}
                />
              </div>

              <MailNotifySettings
                draft={mail}
                onChange={(patch) =>
                  setMail((current) => ({ ...current, ...patch }))
                }
                hasSmtpPassword={settings.hasSmtpPassword}
                evolutionEnabled={evolutionEnabled}
              />
            </section>

            <section
              className="settings-section settings-section-embedded unified-section"
              hidden={activeSection !== "logs"}
              ref={(element) => {
                sectionRefs.current.logs = element;
              }}
            >
              <RuntimeLogPanel
                onOpenSession={(sessionId) => {
                  onClose();
                  onOpenSession?.(sessionId);
                }}
              />
            </section>

            <section
              className="settings-section settings-section-embedded unified-section"
              hidden={activeSection !== "prompts"}
              ref={(element) => {
                sectionRefs.current.prompts = element;
              }}
            >
              {/* 只有真正切到这个分节才取一次：打开设置页本身不应该产生写盘。 */}
              {activeSection === "prompts" ? <PromptLibraryPanel /> : null}
            </section>

            <section
              className="settings-section settings-section-embedded unified-section"
              hidden={activeSection !== "super"}
              ref={(element) => {
                sectionRefs.current.super = element;
              }}
            >
              <SuperPilotSettings />
            </section>

            {error ? (
              <div className="settings-error">
                <InfoIcon width={14} height={14} />
                {error}
              </div>
            ) : null}
          </div>
        </div>

        <div className="modal-footer">
          <span className="settings-note">
            {/* 底部这句只管「这一页还缺什么」：外观、画像这类分组里
                再提模型密钥只是噪音，不如空着把位置让给保存按钮。 */}
            {activeSection === "runtime" || activeSection === "testing"
              ? t("模型密钥与端点见左下角「模型」。")
              : activeSection === "sandbox"
                ? t("改动只对下一次任务生效，正在跑的那一轮不受影响。")
                : ""}
          </span>
          <div className="modal-actions">
            <button type="button" className="button ghost" onClick={onClose}>
              {t("取消")}
            </button>
            <button
              type="button"
              className="button primary"
              onClick={() => void save()}
              disabled={saving}
            >
              {saving ? <i className="spinner" /> : null}
              {t("保存设置")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
