import {
  app,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  protocol,
  session,
  shell,
  Tray,
  type IpcMainInvokeEvent,
} from "electron";
import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { hostname, release } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { appIconPath } from "./app-icon";
import { setRelayAppVersion } from "./companion/device-info";
import { AppRestartScheduler } from "./app-restart";
import { closeAllAppWindows } from "./app-window";
import { stopAppPreview } from "./app-preview";
import { applyLoginItemEnabled } from "./login-item";
import { ensureMacGuardian, removeMacGuardian } from "./mac-guardian";
import { runSessionProxyMode } from "./session-proxy-mode";
import { stopSharedPluginHosts, reloadSharedPluginHosts, warmSharedUserPluginHost } from "./plugins/shared";
import { createStartupFallback } from "./startup-fallback";
import { registerDevExitGuard } from "./dev-instance-guard";
import {
  appUserModelId,
  foreignShortcuts,
  type ShortcutIdentity,
} from "./win-identity";
import { trayClickAction } from "./window-action";
import type {
  ApprovalMode,
  CheckpointRestoreMode,
  ContributionEvidence,
  JudgeBalanceInput,
  ModelBalanceState,
  PersonalVersionInput,
  PluginCreateInput,
  PluginInstallInput,
  PluginSignaturePolicy,
  ProfileBenchmarkRow,
  MessageDelivery,
  MessageOptions,
  MessageSearchFilter,
  QuickCommandInput,
  ReviewRoot,
  ReviewSessionInput,
  ReviewSessionScope,
  RunEvent,
  ScheduledTaskInput,
  Session,
  SessionPage,
  SessionPageOptions,
  SettingsUpdate,
  StoredMessage,
  ThemeMode,
  TodoPriority,
  UpdateState,
} from "../shared/types";
import { normalizeEnvFields, type FeedbackDraft } from "../shared/feedback";
import type { ModuleCheckSettings } from "../shared/module-check";
import { AgentRunner } from "./agent/runner";
import { dialoguePage, runMessages } from "./session-page";
import { filterLearningTools, pilotTools, RUN_SHELL } from "./agent/tools";
import { resolveLearningPolicy } from "./agent/learning";
import { buildToolCatalog, countToolCalls } from "../shared/tools-catalog";
import { collectSessionLinks } from "../shared/session-links";
import { MAX_IMAGE_DATA_URL_CHARS, sanitizeImages } from "./agent/attachments";
import { collectSessionArtifacts } from "./agent/artifacts";
import { testDeepSeekConnection } from "./agent/model";
import { BillingService, fetchBalance } from "./billing";
import {
  createPlugin,
  installMarketPlugin,
  installPlugin,
  pluginOverview,
  removePlugin,
  setPluginEnabled,
  setSignaturePolicy,
  signInstalledPlugin,
  syncBuiltinPlugins,
  trustPublicKey,
  untrustPublicKey,
} from "./plugins/studio";
import type { BenchmarkRun } from "./agent/profile-benchmark";
import { listSessionChanges, revertSessionFile } from "./changes";
import {
  changesBridge,
  checkpointBridge,
  createEngine,
  createGuestEngine,
} from "../core/engine";
import { createEvolutionControls } from "../core/evolution";
import {
  createEvolveControls,
  findEvolveRoot,
  primaryWorktree,
} from "../core/evolve";
import { evolveRepoPath, prepareEvolveRepo } from "./evolve-repo";
import { assertActivatable } from "../core/profile-gate";
import { DESKTOP_CAPABILITIES } from "../shared/capabilities";
import { CheckpointService } from "./checkpoints";
import { FeedbackBox } from "./feedback";
import { CompanionServer } from "./companion/server";
import { bridgeEmit } from "./companion/handlers/bridge";
import { createCompanionModeControl } from "./companion/mode-control";
import { createReflectControls } from "./companion/handlers/reflect";
import { invokeDesktopBridge } from "./ipc-context";
import { setRendererSink } from "./renderer-sink";
import {
  ensureGlobalInstructions,
  loadProjectInstructions,
} from "./instructions";
import { sandboxStatus } from "./sandbox";
import { runSelfCheck } from "./self-check";
import { systemInfo, feedbackEnvironment } from "./system-info";
import { resourceUsage } from "./resource-usage";
import {
  configureFingerprintCache,
  forgetSourceFingerprint,
  prepareGitBase,
  PersonalEvolutionService,
} from "./personal";
import {
  normalizeSelfSourceSettings,
  resolveSelfSource,
  syncSelfSource,
  type SelfSourceContext,
  type SelfSourceSettings,
} from "./self-source-git";
import { prepareSelfSource } from "./self-source";
import { localizeChanges, localizeMain, localizeUpdateState } from "./localize";
import { knowledgePairsFor } from "./search";
import { AgentScheduler } from "./scheduler";
import { ModuleCheckService } from "./module-check";
import { codeFactsFromModuleCheck } from "./reflect/evidence";
import { SupervisorService } from "./supervisor";
import { SuperPilot } from "./super-pilot";
import {
  sendToSuperWindow,
  closeSuperWindow,
  openSuperWindow,
} from "./super-window";
import { closeRemoteDesktopWindow } from "./remote-desktop-window";
import { registerSuperIpc } from "./ipc/super";
import type {
  SupervisorReflectionSample,
  SupervisorRunSample,
} from "../shared/supervisor";
import { healSamples } from "../shared/supervisor";
import { REFLECTION_TOPICS } from "../shared/reflect";
import { deviceNameForChannel } from "../shared/build-channel";
import { createAppLog, type AppLogEntry } from "./app-log";
import {
  approvalAuditEntry,
  crashEntry,
  runSettledEntry,
  toolAuditEntry,
  toolFailureEntry,
} from "./app-audit";
import { Store } from "./store";
import { warmShellProfile } from "./shell";
import { UpdaterService } from "./updater";
import {
  importWorkspaceBytes,
  importWorkspaceFile,
  listDirectory,
  MAX_UPLOAD_BYTES,
  previewFile,
  resolveExisting,
  workspaceRoot,
} from "./workspace";
import { installMediaProtocol, openLink, registerMediaScheme } from "./preview";
import { previewRootFor } from "./preview-root";
import {
  isDocumentWindowContents,
  openDocumentWindow,
} from "./document-window";
import {
  parseUploadBatch,
  UPLOAD_DIRECTORY,
  type UploadBatch,
} from "../shared/uploads";
import { registerAllIpc } from "./ipc";
import {
  safeUrl,
  windowPalette,
  healWindowsShortcuts,
} from "./window-platform";
import {
  pathKey,
  resolveReviewRoots,
  transcriptText,
  sessionPage,
  sessionPageAround,
} from "./session-view";
import {
  encodeMessageImage,
  uploadBytes,
  importUploadBatch,
} from "./media-upload";
import { appState } from "./app-state";
import { adoptWorkspaceApps, adoptWorkspacePlugins, ensurePilotHome, pilotHomeDir } from "./pilot-home";
import {
  processBuildChannel,
  processEvolutionEnabled,
  processProductName,
} from "./build-info";
import { setEvolutionEnabled } from "./evolution-gate";
import { setDevOnlyPluginsEnabled } from "./plugins/dev-only-gate";
import { BackgroundScheduler } from "./background";
import { EVENT_LOOP_HEARTBEAT_FILE, LagMonitor } from "./runtime-health";
import { RemoteService } from "./remote/remote-service";
import { runRemoteSshAuto } from "./remote/remote-ssh";
import { scheduleCheckpointMaintenance } from "./checkpoint-maintenance";
import {
  personalService,
  contributionEvidence,
  selfSourceOptions,
  selfSourcePath,
  startPersonalChat,
} from "./personal-branch";
import {
  log,
  installCrashLogging,
  broadcast,
  collectSelfCheck,
} from "./diagnostics";
import { MailNotifier } from "./notify/mail-notify";
import { SelfHealService } from "./self-heal";
import { instructionOf } from "./notify/instruction-title";
import {
  focusMainWindow,
  notifyEvent,
  broadcastUpdate,
  createWindow,
  revealMainWindow,
  createTray,
  applyTheme,
} from "./window-tray";

process.env["ELECTRON_DISABLE_SECURITY_WARNINGS"] = "true";

// Custom schemes must be declared before the app is ready.
registerMediaScheme();

for (const stream of [process.stdout, process.stderr]) {
  stream?.on("error", () => undefined);
}

const userDataOverride = process.env["PILOT_USER_DATA_DIR"];

/**
 * 开发版给自己起个与产品化版不同的名字：已打包的 dev 版本身由 electron-builder
 * 的 productName 决定，这里只是把「从源码跑起来」的那条路径也对齐，窗口标题、
 * 托盘提示和 `app.getPath('userData')` 才会落在 `Pilot Dev`（而不是 `pilot-agent`）。
 * 产品化版不调用：它的默认名就是 Pilot，任何显式设置都是多余的风险。
 */
const buildChannel = processBuildChannel();
if (buildChannel === "dev") app.setName(processProductName());
// 中继控制台的每条连接都显示客户端版本；版本号在 app ready 前就可用。
setRelayAppVersion(app.getVersion());

/**
 * 自进化只在开发版开放。产品化版从这里开始就把闸门关上：设置里的进化页、
 * 标题栏徽标、后台自主优化采样、自动复盘/自动进化、手机端进化面板与
 * 进化类通知全部受限（见 `evolution-gate`）。
 */
const evolution = processEvolutionEnabled();
setEvolutionEnabled(evolution);

/**
 * 内网穿透、远程桌面这两个内置插件只在开发版发放与加载：产品化版这里关闸，
 * 内置列表不展示、装不上，共享的 `~/.pilot/plugins` 里开发版装过的同名副本
 * 也不列出、不加载（见 `plugins/dev-only-gate`）。
 */
setDevOnlyPluginsEnabled(buildChannel === "dev");

if (userDataOverride) {
  app.setPath(
    "userData",
    isAbsolute(userDataOverride) ? userDataOverride : resolve(userDataOverride),
  );
}

/**
 * 登录窗口会话代理（`session-proxy-mode.ts`）：LaunchAgent 用 Pilot 自己的可执行
 * 文件加 `--session-proxy` 启动，这条路径只跑本机 socket 服务，不抢单实例锁、
 * 不建窗口、不装配主引擎。代理与桌面端是同一个二进制，不另做独立程序。
 */
const sessionProxyMode = process.argv.includes("--session-proxy");
if (sessionProxyMode) {
  void runSessionProxyMode();
} else {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  }

  installCrashLogging();
}

/** 自主优化采样：每个工作区取最近多少条运行，合起来再截到上限。 */
const SUPERVISOR_RUN_SAMPLE_PER_WORKSPACE = 20;
const SUPERVISOR_RUN_SAMPLE_LIMIT = 40;
/** 最近几份反思报告进闭环；保鲜期由 shared 层按 createdAt 判定。 */
const SUPERVISOR_REFLECTION_REPORT_LIMIT = 5;

/**
 * 自修改/自优化会话的唯一创建入口。
 *
 * 自检、自主优化、手机端都调它：与用户手写任务完全同一条路径——正常会话、
 * 正常沙箱、正常审批、正常检查点。只把「还没配模型」当成可恢复错误（入队），
 * 其它失败照常上抛，让调用方在面板上看到真实原因。
 */
async function startSelfModifySession(
  workspacePath: string,
  prompt: string,
): Promise<{ sessionId: string; queued: boolean }> {
  const created = await appState.store.createSession(workspacePath);
  try {
    await appState.runner.sendMessage(created.id, prompt, "queue");
    return { sessionId: created.id, queued: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!/API key/i.test(message)) throw error;
    const current = appState.store.session(created.id);
    await appState.store.setQueue(created.id, [
      ...(current?.queue ?? []),
      {
        id: `self_${Date.now()}`,
        content: prompt,
        createdAt: new Date().toISOString(),
      },
    ]);
    const queue = appState.store.session(created.id)?.queue ?? [];
    broadcast({ type: "queue.changed", sessionId: created.id, queue });
    return { sessionId: created.id, queued: true };
  }
}

function registerIpc(): void {
  registerAllIpc();
}

/**
 * 启动装配失败时的最后一道保险：主引擎起不来，应急通道必须还在。
 *
 * 走到这里说明 `whenReady` 的某一步抛了（主 store 损坏、回退点目录不可写、
 * 网关端口被占……）。此时既没有主窗口也没有托盘，重新抛只会得到一个静默退出的
 * 应用。具体动作在 `startup-fallback.ts` 里（可单测）：写日志、记到超级 Pilot 状态、
 * 补注册应急通道、建托盘、直接打开超级 Pilot 窗口。
 */
function reportStartupFailure(error: unknown): void {
  createStartupFallback({
    log: (entry) => log(entry),
    noteHostFailure: (message) => appState.superPilot?.noteHostFailure(message),
    registerSuperIpc,
    createTray,
    openSuperWindow: (options) => openSuperWindow(options),
    theme: () => appState.store?.settings?.().theme ?? "dark",
  })(error);
}

if (!sessionProxyMode) {
app.on("second-instance", () => {
  // 从开始菜单/快捷方式再启动一次时，窗口可能只是藏到托盘里：`focus()` 不会把
  // 隐藏窗口显示出来，用户会以为没反应，所以走同一条「显示并置前」路径。
  // 主窗口还没建（启动早期）时什么都别做：`whenReady` 紧接着就会建它，而那时
  // `createWindow()` 需要的 store 还没加载完。
  if (!appState.mainWindow || appState.mainWindow.isDestroyed()) return;
  revealMainWindow();
});
}

if (!sessionProxyMode) {
app
  .whenReady()
  .then(async () => {
    // 临时 dev 实例（做界面验证时拉起）经常没人关，后台会留一串 electron 占着
    // CDP 端口和 userDataDir。显式给了 PILOT_DEV_EXIT_MINUTES 就让这一份到点自己退；
    // 没给时行为完全不变，打包版永远忽略。清理存量用 `pilot/scripts/dev-instances.mjs`。
    registerDevExitGuard({
      isPackaged: app.isPackaged,
      env: process.env,
      quit: () => app.quit(),
      onScheduled: (minutes) =>
        log({
          area: "startup",
          event: "dev-exit-scheduled",
          detail: { minutes: String(minutes) },
        }),
    });
    if (process.platform === "win32") {
      // Dev must not claim the product AUMID: Electron's shell integration would
      // write `Electron.lnk` under it and the installed app would then show
      // Electron's name and icon on the taskbar. An installed dev build is in the
      // same position — it lives beside the product install, so it takes the dev
      // AUMID instead of stealing the product's taskbar group.
      app.setAppUserModelId(appUserModelId(app.isPackaged, buildChannel));
      healWindowsShortcuts();
    }
    // 协议处理器懒读 store（下面才加载），并只放行「当前工作区、用户打开过的
    // 工作区、收藏所属的工作区」三类根：收藏的预览可能不在当前工作区里。
    installMediaProtocol((workspace) => previewRootFor(appState.store, workspace));
    if (process.platform !== "darwin") Menu.setApplicationMenu(null);
    // 超级 Pilot 的通道先于主引擎装配：`createEngine` 自己抛错时（主 store 损坏、
    // 回退点目录不可写等），这条应急通道已经能打开窗口、看到原因、动手修。它读
    // 主 store 只为了复制模型通道，读不出来就用自己上次存下的那份。
    appState.superPilot = new SuperPilot({
      userDataDir: app.getPath("userData"),
      // 产品版不带源码：不注入 selfSource，应急窗口的工作区就是它自己的应急目录。
      // 否则 `prepareSelfSource` 只会抛「这个安装包不内置源码」，白跑一次 git 解析。
      ...(evolution
        ? { selfSource: async () => (await prepareSelfSource(selfSourceOptions())).path }
        : {}),
      sourceStore: () => appState.store,
      log: (entry) => log(entry),
      // 只给应急窗口，不广播：它的事件不该出现在主界面或手机上。
      emit: (event) => sendToSuperWindow("pilot:super-event", event),
      // 产品版没有源码树可写：`packageRoot` 留空，完全自主档的额外写权限不外扩。
      packageRoot: evolution
        ? app.isPackaged
          ? join(app.getPath("userData"), "self-src")
          : app.getAppPath()
        : "",
      // 主引擎上的「放开卡住的东西」只能由宿主提供：本模块刻意不 import 宿主状态。
      hostActions: () => [
        {
          label: "取消主引擎所有运行",
          run: async () => {
            const running = appState.store?.activeRuns() ?? [];
            if (running.length === 0) return "没有正在运行的对话";
            for (const entry of running) {
              await appState.runner
                ?.cancelRun(entry.sessionId)
                .catch(() => undefined);
            }
            return `已取消 ${running.length} 个运行`;
          },
        },
        {
          label: "放掉等待中的审批",
          run: async () => {
            const pending = appState.runner?.pendingApprovalList() ?? [];
            if (pending.length === 0) return "没有待批请求";
            for (const request of pending) {
              await appState.runner
                ?.decideApproval(request.callId, false, "超级 Pilot 抢救")
                .catch(() => undefined);
            }
            return `已拒绝 ${pending.length} 个待批请求`;
          },
        },
      ],
    });
    // 注册早于 `registerIpc()`：`createIpcContext().handle` 写的是与主 IPC 表同一份
    // `ipcMain` 处理器，先后顺序无关，但早注册能保证主引擎初始化失败时窗口仍可调。
    registerSuperIpc();
    // 跟着「人」走的数据统一落到 `~/.pilot`（`PILOT_HOME` 可覆盖）：全局技能、
    // 全局记忆、画像、全局指令都是「每个 OS 用户一份」，多用户天然隔离。
    // 升级后第一次启动把旧 userData 里的同名文件**复制**过来（旧的留着兜底）；
    // 拿不到 home 时留空，所有读取自动退回 userData，绝不写到盘符根目录。
    appState.userHome = pilotHomeDir({ home: app.getPath("home") });
    if (appState.userHome) {
      const adopted = await ensurePilotHome({
        userDataDir: app.getPath("userData"),
        homeDir: appState.userHome,
      }).catch(() => [] as string[]);
      if (adopted.length > 0) {
        log({
          area: "startup",
          event: "user-home-adopted",
          detail: { files: adopted.join(",") },
        });
      }
    }
    // 主 store 放在应急通道之后：`load()` 抛错（core.json 损坏、目录不可写）时，
    // 上面的超级 Pilot 已经能打开窗口、看到原因、动手修，而不是整个应用静默退出。
    appState.store = new Store();
    await appState.store.load();
    // 全局指令是「跟着人走」的文件（`~/.pilot/PILOT.md`），而 store 默认按
    // 数据目录拼路径。先告知真实位置，避免升级后仍读旧那份。
    appState.store.useUserHome(appState.userHome);
    // 普通用户没有「工作区」这个概念：首次启动就替他把「文档 / Pilot」建好并选中，
    // 点「新建任务」不必先选文件夹。已经有过工作区的用户完全不受影响，
    // 目录建不出来（文档目录只读等）也不阻断启动。
    const seeded = await appState.store
      .ensureDefaultWorkspace(join(app.getPath("documents"), "Pilot"))
      .catch(() => null);
    if (seeded) {
      log({ area: "startup", event: "default-workspace", detail: { path: seeded } });
    }
    // 启动就站在默认工作区：上一步只负责把默认值补齐，而用户要的是「开应用就在这里」。
    // 对齐后即使渲染层还没拿到设置（bootstrap 未完成、界面自己退回「当前工作区」），
    // 新建任务也会落到同一个目录。失败不阻断启动。
    const activeOnStart = await appState.store.alignStartupWorkspace().catch(() => null);
    if (activeOnStart) {
      log({
        area: "startup",
        event: "default-workspace-active",
        detail: { path: activeOnStart },
      });
    }
    // 开机自启按保存的设置对齐系统注册：升级换了可执行文件路径时也要重写一遍。
    if (!applyLoginItemEnabled(appState.store.settings().openAtLogin)) {
      log({ area: "startup", event: "login-item-skipped" });
    }
    // macOS 守护：已打包的 Pilot / Pilot Dev 各自装一份 LaunchAgent（label 按通道区分），
    // 崩溃或被结束时由 launchd 拉起。用户主动退出会在 before-quit 里卸载，不会变成退不掉；
    // 应用被卸载（.app 被删）时由 plist 里的包装脚本自检并删除 plist + bootout。
    if (
      ensureMacGuardian({
        channel: buildChannel,
        appPath: app.getAppPath(),
        isPackaged: app.isPackaged,
        // 守护盯着这份心跳：主进程卡死时能采样并重启，不再「活着但永远连不上」。
        heartbeatPath: join(app.getPath("userData"), "logs", EVENT_LOOP_HEARTBEAT_FILE),
      })
    ) {
      log({ area: "startup", event: "mac-guardian-installed", detail: { channel: buildChannel } });
    }
    // 应用以前装在工作区的 `.pilot/apps` 里，现在跟人走（`~/.pilot/apps`）。
    // 升级后第一次启动把旧位置的应用连同授权复制过来：只复制、不移动，
    // 目标已存在就跳过，所以重复启动是幂等的，也不会盖掉用户在新位置改过的版本。
    if (appState.userHome) {
      const adoptedApps = await adoptWorkspaceApps({
        workspaceRoots: appState.store.workspaces().map((workspace) => workspace.path),
        homeDir: appState.userHome,
      }).catch(() => null);
      if (adoptedApps && (adoptedApps.apps.length > 0 || adoptedApps.grants.length > 0)) {
        log({
          area: "startup",
          event: "workspace-apps-adopted",
          detail: { apps: adoptedApps.apps.length, grants: adoptedApps.grants.length },
        });
      }
      // 插件同样从「每个工作区一份」改为全局一份（`~/.pilot/plugins`）：同一个插件
      // 以前在两个项目里是两份副本，换个工作区就看不到。旧位置只复制不删除，
      // 目标已存在就跳过，重复启动幂等。
      const adoptedPlugins = await adoptWorkspacePlugins({
        workspaceRoots: appState.store.workspaces().map((workspace) => workspace.path),
        homeDir: appState.userHome,
      }).catch(() => null);
      if (adoptedPlugins && (adoptedPlugins.plugins.length > 0 || adoptedPlugins.grants.length > 0)) {
        log({
          area: "startup",
          event: "workspace-plugins-adopted",
          detail: { plugins: adoptedPlugins.plugins.length, grants: adoptedPlugins.grants.length },
        });
      }
      // 已安装的内置插件 / 应用跟着应用版本走：升级后 `~/.pilot/plugins/<id>` 里
      // 还是旧代码（新版本内置插件新增的能力不会生效），这里逐条比内容，旧了就
      // 覆盖并重签，授权记录保留。
      const syncedPlugins = await syncBuiltinPlugins("", {})
        .catch(() => null);
      if (syncedPlugins && (syncedPlugins.updated.length > 0 || syncedPlugins.failed.length > 0)) {
        if (syncedPlugins.updated.length > 0) await reloadSharedPluginHosts().catch(() => undefined);
        log({
          area: "startup",
          event: "builtin-plugins-synced",
          detail: {
            updated: syncedPlugins.updated.join(","),
            failed: syncedPlugins.failed.join(","),
            checked: syncedPlugins.checked,
          },
        });
      }
    }
    // One assembly path for both hosts: `src/core/engine.ts`. What stays here is
    // Electron-only: the window, the in-app updater, the OS notifier and the
    // single-instance lock.
    const engine = createEngine({
      store: appState.store,
      dataDir: app.getPath("userData"),
      publish: (event) => {
        broadcast(event);
        notifyEvent(event);
        appState.mailNotifier?.handle(event);
        appState.companion?.publish(event);
      },
      getWindow: () => appState.mainWindow,
      // 打包脚本只存在于 pilot/pilot，开发时就是 appPath；安装后的自带源码在 userData。
      // 产品版没有源码树：留空，完全自主档的额外写根不外扩到 self-src。
      packageRoot: evolution
        ? app.isPackaged
          ? join(app.getPath("userData"), "self-src")
          : app.getAppPath()
        : "",
      // 会话里改主题时，原生标题栏也要立刻换色；只靠渲染层的
      // settings.changed 会出现「正文白了、标题栏还是黑的」。
      applyTheme,
      // 全局技能 / 全局记忆 / 画像 / 全局指令的根：`~/.pilot`。
      userHomeDir: appState.userHome,
    });
    appState.billing = engine.billing;
    appState.checkpoints = engine.checkpoints;
    appState.runner = engine.runner;
    appState.scheduler = engine.scheduler;
    appState.reflect = engine.reflect;
    appState.batches = engine.batches;
    // 自愈服务与自主优化同一条纪律：它自己不改源码，只开一个普通编码会话去修。
    // startSession 用的就是这个文件里的唯一入口，所以沙箱/审批/队列语义与手写任务一致。
    // 自愈属于进化体系（提案、面板、通知都只在开发版）：产品版不建这个服务，
    // 后台也不会积累一批用户看不到也删不掉的提案。
    if (evolution) {
    appState.selfHeal = new SelfHealService({
      store: appState.store,
      emit: (event) => broadcast(event),
      startSession: (workspacePath, prompt) =>
        startSelfModifySession(workspacePath, prompt),
    });
    appState.runner.useSelfHeal({
      // 产品版不提供自愈：面板、通知都被闸门关掉了，后台再记提案只会积累
      // 一批用户看不到也删不掉的残留。
      propose: (input) =>
        evolution && appState.selfHeal
          ? appState.selfHeal.propose(input)
          : undefined,
      settle: (sessionId, status, detail) =>
        appState.selfHeal
          ? appState.selfHeal.settle(sessionId, status, detail)
          : Promise.resolve(),
    });
    // 重启后接上上一次没跑完的跟踪：记录不该永远卡在「修复中」。
    void appState.selfHeal.resume().catch(() => undefined);
    }
    // 邮件通知共用反思那份邮箱配置：收件人、SMTP 登录名与发件人都是同一个地址，
    // 「发给自己」。勾选哪些事件发信是独立的「通知配置」。
    appState.mailNotifier = new MailNotifier({
      settings: () => appState.store.settings(),
      // 反思服务持有 SMTP 配置的单一实现：主机为空返回 null，登录名取首个地址。
      smtp: () => appState.reflect?.smtpConfig() ?? null,
      hasPassword: () => Boolean(appState.store.getSmtpPassword()),
      sessionTitle: (sessionId) =>
        appState.store.session(sessionId)?.title ?? "",
      // 标题取用户这一次的指令：会话名说明不了「做完了什么」。
      instruction: (sessionId, runId) =>
        instructionOf(appState.store.session(sessionId)?.messages ?? [], runId),
      english: () => appState.store.uiLocale() === "en",
      log: (entry) => log(entry),
    });
    appState.feedback = new FeedbackBox(app.getPath("userData"));
    void sandboxStatus();
    appState.updater = new UpdaterService({
      currentVersion: app.getVersion(),
      userDataDir: app.getPath("userData"),
      isPackaged: app.isPackaged,
      channel: buildChannel,
      onState: broadcastUpdate,
      // 安装前预演「这次安装器会停掉哪些进程」，只写日志：装错的目录名会让产品版
      // 更新把另一个通道的实例连人带进程一起清掉，事后得靠这条记录定位。
      log: (entry) => log(entry),
      // 「空闲重启」的空闲判据：还有会话在跑就不装。`store.setRunning` 是唯一
      // 标记入口，普通会话和超级 Pilot 的 run 都记在这里。
      busyCount: () => appState.store?.runningCount?.() ?? 0,
    });
    // 手机端「无任务时重启电脑端」：与更新安装解耦，只重启 Pilot 本身。
    // 空不空闲与更新同口径（含普通会话与超级 Pilot 的 run）。
    appState.appRestart = new AppRestartScheduler({
      busyCount: () => appState.store?.runningCount?.() ?? 0,
      relaunch: () => {
        app.relaunch();
        app.quit();
      },
    });
    // 任务开始/结束时重发一次更新状态：手机与桌面的「空闲时重启」按钮靠
    // `activeRuns` 决定，不重发就会停在点开面板那一刻的忙数上。
    if (appState.store) {
      appState.store.onRunningChange = () => appState.updater?.refresh();
    }
    // 副线队列与主进程健康监测：必须在第一次 `scheduleCheckpointMaintenance()` 之前
    // 装配好，否则维护会退回各自管定时器的旧路径，也看不到「当时谁在占主线程」。
    appState.background = new BackgroundScheduler({
      // 只要有一轮对话在跑，副线就让路：这正是「副线不得影响对话」的执行点。
      isBusy: () => Boolean(appState.store?.anyRunning()),
      log: (entry) => log(entry),
    });
    appState.lagMonitor = new LagMonitor({
      log: (entry) => log(entry),
      heartbeatPath: join(app.getPath("userData"), "logs", EVENT_LOOP_HEARTBEAT_FILE),
    });
    appState.lagMonitor.start();
    scheduleCheckpointMaintenance();
    appState.appLog = createAppLog({
      dir: join(app.getPath("userData"), "logs"),
    });
    // 启动早期排队的日志在这里补写：崩溃记录不能因为初始化顺序丢掉。
    for (const entry of appState.earlyLogs.splice(0)) log(entry);
    // 模块自检要扫/复制一份源码树，它只服务进化页签与手机进化面板：
    // 产品版不建这个服务（否则启动就会去解析一份不存在的源码）。
    if (evolution) {
    appState.moduleCheck = new ModuleCheckService({
      userDataDir: app.getPath("userData"),
      // 自检只看内置源码：安装版首次调用会把 resources/source 复制到 userData。
      sourceRoot: async () =>
        (await prepareSelfSource(selfSourceOptions())).path,
      log: (entry) => log(entry),
      emit: (event) => {
        broadcast(event);
        notifyEvent(event);
        appState.mailNotifier?.handle(event);
        appState.companion?.publish(event);
      },
      startSession: (workspacePath, prompt) =>
        startSelfModifySession(workspacePath, prompt),
    });
    await appState.moduleCheck.load();
    appState.moduleCheck.start();
    }
    // 反思与自检共用同一份代码事实（报告 + 拆分决策）：行数不再单独成为拆分建议，
    // 已决策的文件也不会在反思里被重新提一遍。
    appState.reflect?.useCodeFacts(() =>
      appState.moduleCheck
        ? codeFactsFromModuleCheck(appState.moduleCheck.summary())
        : null,
    );
    // 版本模式靠它判断「这一版反思过没」：没有注入时只能等兜底静默期，
    // 所以必须由宿主（而不是 reflect 自己去 import electron）提供。
    appState.reflect?.useAppVersion(() => app.getVersion());
    // 自主优化闭环：只读采样 + 护栏内开普通会话，与自检/反思共用同一条改动路径。
    // 自主优化闭环只服务进化体系：产品版不建实例，也不注入 selfSourceRoot。
    if (evolution) {
    appState.supervisor = new SupervisorService({
      userDataDir: app.getPath("userData"),
      // 跨工作区汇总最近运行：只看计数，不带提示词与文件内容。
      sampleRuns: () => {
        const samples: SupervisorRunSample[] = [];
        for (const workspace of appState.store.workspaces()) {
          for (const run of appState.store
            .runs(workspace.path)
            .slice(0, SUPERVISOR_RUN_SAMPLE_PER_WORKSPACE)) {
            samples.push({
              id: run.id,
              status: run.status,
              steps: run.steps,
              toolCalls: run.toolCalls,
              toolErrors: run.toolErrors,
              totalTokens: run.totalTokens,
              startedAt: run.startedAt,
            });
          }
        }
        return samples
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
          .slice(0, SUPERVISOR_RUN_SAMPLE_LIMIT);
      },
      // 内视：与桌面面板、手机端同一条采样路径。
      sampleHealth: async () => {
        const report = await collectSelfCheck();
        return report.items.map((item) => ({
          id: item.id,
          label: item.title,
          status: item.status,
          ...(item.detail ? { detail: item.detail } : {}),
        }));
      },
      // 源码风险：直接用最近一份自检报告，不重新扫描（扫描代价高且结果同源）。
      sampleModuleRisks: () => {
        const report = appState.moduleCheck.snapshot().lastReport;
        return (report?.risks ?? []).map((risk) => ({
          id: risk.id,
          moduleName: risk.moduleName,
          severity: risk.severity,
          title: risk.title,
          recommendation: risk.recommendation,
          evidence: risk.evidence,
          // 依据不能丢：自主优化要靠它判断这条建议是不是凭行数猜的。
          ...(risk.basis ? { basis: risk.basis } : {}),
          manual: risk.manual,
        }));
      },
      // 反思：把最近几份报告拍平成一串发现。这里不触发新的反思——反思有自己的
      // 触发策略与模型开销，闭环只消费现成结论。
      sampleReflections: () => {
        const samples: SupervisorReflectionSample[] = [];
        for (const report of appState.store
          .reflectionReports()
          .slice(0, SUPERVISOR_REFLECTION_REPORT_LIMIT)) {
          for (const item of report.findings) {
            samples.push({
              reportId: report.id,
              createdAt: report.createdAt,
              topic: item.topic,
              topicLabel:
                REFLECTION_TOPICS.find((entry) => entry.id === item.topic)
                  ?.zh ?? item.topic,
              severity: item.severity,
              observation: item.observation,
              suggestion: item.suggestion,
            });
          }
        }
        return samples;
      },
      // 自愈：一次「失败 → 自动修 → 修成了/没修成」就是一条素材。
      // 这里只给统计口径（分类 + 状态 + 尝试次数），不把错误原文送进分析层。
      sampleSelfHeal: () => healSamples(appState.store.selfHealRecords()),
      selfSourceRoot: async () =>
        (await prepareSelfSource(selfSourceOptions())).path,
      startSession: (workspacePath, prompt) =>
        startSelfModifySession(workspacePath, prompt),
      log: (entry) => log(entry),
      emit: (event) => {
        broadcast(event);
        notifyEvent(event);
        appState.mailNotifier?.handle(event);
        appState.companion?.publish(event);
      },
    });
    await appState.supervisor.load();
    // 自主优化采样会周期性扫描工作区并产出进化类通知，产品化版不启动它：
    // 除了避免无意义开销，也让「没有进化入口但仍在提示进化」的矛盾不再出现。
    if (evolution) appState.supervisor.start();
    }
    const bundledCompanion = join(app.getAppPath(), "companion");
    const companionDir = existsSync(bundledCompanion)
      ? bundledCompanion
      : join(process.cwd(), "companion");
    // 「设置 → 网页服务」托管的桌面界面：`vite.web.config.mjs` 的产物，与窗口里
    // 同一份 renderer 源码。没构建过（`pnpm build` 不含这一步）就没有 index.html，
    // 那时不注入目录，`/` 继续是原来的手机面板。
    const desktopWebEntry = join(app.getAppPath(), "out", "web");
    const desktopWebDir = existsSync(join(desktopWebEntry, "index.html"))
      ? desktopWebEntry
      : null;
    /**
     * 自升级仓库的探测起点。每次调用现算：安装版启动时 cwd 在安装目录，
     * 仓库根往往要到「在这台机器上打开过那个仓库」或自举完成之后才存在。
     */
    const evolveSourceStarts = (): string[] => [
      app.getAppPath(),
      process.cwd(),
      ...appState.store.workspaces().map((item) => item.path),
      // 安装版自举出来的源码树：用打包时写下的官方地址拉的，带 .git 与 pilot/scripts。
      evolveRepoPath(app.getPath("userData")),
    ];
    /**
     * 自升级循环的仓库根：先找含脚本的目录，再归一到主工作树。
     * 候选树也含 `pilot/scripts/evolve-loop.mjs`，而它会作为普通工作区被登记，
     * 所以这里可能命中候选树。用候选树当根会让面板读候选自己的 `git status`
     * （误报「主工作区有未提交改动」，合并与发布被拦）与旧提交上的台账（版本对照为空）。
     */
    const evolveRootOf = (): string | null => {
      const hit = findEvolveRoot(evolveSourceStarts());
      return hit ? primaryWorktree(hit) : null;
    };
    /**
     * 自升级循环的控制面。手机（companion 通道）与桌面「设置 → 进化 → 自循环进化」
     * 用的是同一份实例：`running`、候选列表和输出尾部只有一个来源，两边不会各说一套。
     */
    const evolveControls = createEvolveControls({
      // 起点：打包/开发时的 app 目录、进程 cwd（`pilot serve` 从仓库根起），
      // 以及用户登记过的工作区（安装版启动时 cwd 在安装目录，仓库根往往要到
      // 「在这台机器上打开过那个仓库」之后才存在，所以每次调用时现算，不缓存失败）。
      // findEvolveRoot 只认「含 pilot/scripts/evolve-loop.mjs 的目录」，向上找五层；
      // 命中候选树时归一回主工作树（见 evolveRootOf）。
      root: () => evolveRootOf(),
      // 以上都没命中（典型就是安装版第一次点）→ 用官方地址自动拉一份，不需要人回电脑。
      prepare: async (onNote) => {
        const repo = await prepareEvolveRepo({
          packaged: app.isPackaged,
          appPath: app.getAppPath(),
          resourcesPath: process.resourcesPath,
          userDataPath: app.getPath("userData"),
          // 已经命中别处的源码树（开发机工作区）：不要再拉第二份克隆。
          currentRoot: evolveRootOf() ?? "",
          onChange: (note) => {
            onNote?.(note);
            log({ area: "evolve", event: "source-prepare", detail: { note } });
            broadcast({ type: "evolve.changed" });
          },
        });
        return { ready: repo.ready, note: repo.note, deps: repo.deps };
      },
      publish: (event) => {
        broadcast(event);
        appState.companion?.publish(event);
      },
      // 候选树是一棵 worktree：先登记成工作区，再按普通会话跑，
      // 这样手机能在会话页看到它改了什么，也能中途停。
      addWorkspace: async (path) => {
        await appState.store.addWorkspace(path, { activate: false });
        const event: RunEvent = {
          type: "workspace.changed",
          workspacePath: path,
        };
        broadcast(event);
        appState.companion?.publish(event);
      },
      // 收尾（clean / cancel / revert）已经把候选目录整棵删了：顺手把登记也摘掉，
      // 否则手机上那几条空工作区要等到下次重启才消失。
      pruneWorkspaces: async () => {
        const gone = await appState.store.pruneVanishedEvolveWorktrees();
        if (gone.length === 0) return;
        log({ area: "evolve", event: "prune-worktrees", detail: { count: gone.length } });
        // 事件带一个路径（类型要求）：手机收到后整表重拉，不依赖具体哪一条。
        const event: RunEvent = { type: "workspace.changed", workspacePath: gone[0] ?? "" };
        broadcast(event);
        appState.companion?.publish(event);
      },
      startSession: (workspacePath, prompt) =>
        startSelfModifySession(workspacePath, prompt),
      // 流水线的「写改动」要等会话跑完才能跑闸门：不让用户盯、也不只靠多按钮，
      // 这里只轮询状态，不改会话也不插话。
      waitSession: async (sessionId) => {
        const deadline = Date.now() + 45 * 60_000;
        let idleSince = 0;
        while (Date.now() < deadline) {
          const session = appState.store.session(sessionId);
          if (!session) return { ok: false, note: "会话不见了（可能被删除）" };
          if (!session.running) {
            const status = session.lastRunStatus;
            if (
              status === "failed" ||
              status === "cancelled" ||
              status === "interrupted"
            ) {
              return {
                ok: false,
                note: session.lastRunError || `会话以 ${status} 结束`,
              };
            }
            // 状态落稳两秒再算结束：刚停下的那一瞬 lastRunStatus 可能还没写完。
            if (!idleSince) idleSince = Date.now();
            else if (Date.now() - idleSince >= 2_000)
              return { ok: true, note: "写改动完成" };
          } else {
            idleSince = 0;
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 2_000));
        }
        return {
          ok: false,
          note: "等写改动超时（45 分钟），可以稍后在面板上手动续跑",
        };
      },
      // 题库子进程是纯 Node：桌面端存的 Key 是 DPAPI 密文，shim 解不开。
      // 把本实例已解出来的明文只经环境变量交给它，不打印、不落盘。
      modelKey: () => {
        try {
          return appState.store.getApiKey();
        } catch {
          return null;
        }
      },
    });
    appState.evolve = evolveControls;

    // 远程执行机登记表由 `RemoteService` 持有，它在 companion 之后才创建，
    // 手机端「远程 Pilot 管理」按调用时取，未就绪时给出明确错误。
    const remoteForPhone = () => {
      const service = appState.remote;
      if (!service) throw new Error("远程连接服务还没有启动完成，请稍后再试");
      return service;
    };
    const appRestartForPhone = () => {
      const scheduler = appState.appRestart;
      if (!scheduler) throw new Error("客户端重启服务还没有启动完成，请稍后再试");
      return scheduler;
    };
    const superPilotForPhone = () => {
      const pilot = appState.superPilot;
      if (!pilot) throw new Error("超级 Pilot 未装配");
      return pilot;
    };
    appState.companion = new CompanionServer({
      store: appState.store,
      runner: appState.runner,
      app: {
        state: () => appRestartForPhone().state(),
        restartWhenIdle: () => appRestartForPhone().restartWhenIdle(),
        cancelRestartWhenIdle: () => appRestartForPhone().cancelRestartWhenIdle(),
      },
      superPilot: {
        status: () => superPilotForPhone().status(),
        messages: () => superPilotForPhone().messages(),
        send: (prompt) => superPilotForPhone().send(prompt),
        cancel: () => superPilotForPhone().cancel(),
        reset: () => superPilotForPhone().reset(),
        rescue: () => superPilotForPhone().rescue(),
      },
      billing: appState.billing,
      checkpoints: checkpointBridge(engine),
      changes: changesBridge(engine),
      // The phone can start a module self-check fix session; it runs on the same
      // store, sandbox and approval policy as a hand-written task.
      // 模块自检属于「进化」体系（面板只挂在进化页签里）：产品版不挂这组处理器，
      // 手机直接请求会得到「当前电脑端版本不支持手机模块自检」，而不是先改设置、
      // 再扫一遍源码。
      moduleCheck: evolution
        ? {
            // 展示用的扫描根：与自检实际扫描的目录一致（内置源码）。
            source: () => selfSourcePath(),
            // 手机只消费摘要；返回 snapshot() 会白拷贝整份历史报告。
            state: async () => appState.moduleCheck.summary(),
            discover: () => appState.moduleCheck.discover(),
            run: (moduleIds) => appState.moduleCheck.run(moduleIds, "manual"),
            settings: (input) => appState.moduleCheck.updateSettings(input),
            accept: async (reportId, riskIds, selfModify) => {
              const result = await appState.moduleCheck.accept(reportId, riskIds, {
                selfModify: selfModify === true,
              });
              return {
                ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                queued: result.queued === true,
                selfModify: result.selfModify,
                proposalId: result.proposalId,
              };
            },
          }
        : undefined,
      // 自进化只在开发版出现（`evolution` 由构建通道派生）：手机据此隐藏进化入口。
      capabilities: { ...DESKTOP_CAPABILITIES, evolution, personal: evolution },
      // 内视：手机端与桌面走同一条采样路径，只返回报告，不改任何文件。
      // 它同样只服务进化页签，产品版一起关掉。
      selfCheck: evolution ? { run: () => collectSelfCheck() } : undefined,
      update: {
        state: () =>
          localizeUpdateState(
            appState.updater.stateSnapshot(),
            appState.store.uiLocale(),
          ),
        check: async () =>
          localizeUpdateState(
            await appState.updater.check(),
            appState.store.uiLocale(),
          ),
        download: async () => {
          // Download can take minutes; return immediately and let update.changed
          // push progress to the phone.
          void appState.updater.download();
          return localizeUpdateState(
            appState.updater.stateSnapshot(),
            appState.store.uiLocale(),
          );
        },
        install: () => appState.updater.install(),
        // 有任务时手机不直接装，只排队：手机看不到电脑上还剩多少任务，
        // 报错只会让它反复试探，所以这两个方法是配对手机的正式能力。
        installWhenIdle: () =>
          localizeUpdateState(
            appState.updater.installWhenIdle(),
            appState.store.uiLocale(),
          ),
        cancelInstallWhenIdle: () =>
          localizeUpdateState(
            appState.updater.cancelInstallWhenIdle(),
            appState.store.uiLocale(),
          ),
      },
      // 手机端「远程 Pilot 管理」：与桌面 IPC `pilot:remote-*` 同一组动作。
      remote: {
        list: () => remoteForPhone().list(),
        pair: (linkText, name) => remoteForPhone().pair(linkText, name),
        pairByCode: (code, password, name) =>
          remoteForPhone().pairByCode(code, password, name),
        connect: (id) => remoteForPhone().connect(id),
        disconnect: (id) => remoteForPhone().disconnect(id),
        remove: (id) => remoteForPhone().remove(id),
        rename: (id, name) => remoteForPhone().rename(id, name),
        setReverse: (id, enabled) => remoteForPhone().setReverse(id, enabled),
        openSshTerminal: (id) => remoteForPhone().openSshTerminal(id),
        sshFix: (id) => remoteForPhone().sshFix(id),
        openSshSettings: (id) => remoteForPhone().openSshSettings(id),
        stopRunningSession: (id, sessionId) =>
          remoteForPhone().stopRunningSession(id, sessionId),
      },
      evolution: evolution
        ? createEvolutionControls({
            store: appState.store,
            runner: appState.runner,
            // `broadcast` already reaches the panel; publishing again here would send
            // every evolution frame twice.
            publish: (event) => {
              broadcast(event);
              appState.mailNotifier?.handle(event);
              appState.companion?.publish(event);
            },
            // Only the desktop install ships the pristine source tree these need.
            personal: {
              service: (options) => personalService(options),
              evidence: () => contributionEvidence(),
              startChat: (title, prompt) => startPersonalChat(title, prompt),
              openSource: async () => {
                const prepared = await prepareSelfSource(selfSourceOptions());
                await appState.store.addWorkspace(prepared.path, {
                  activate: false,
                });
                const event: RunEvent = {
                  type: "workspace.changed",
                  workspacePath: prepared.path,
                };
                broadcast(event);
                appState.companion?.publish(event);
                return { path: prepared.path, copied: prepared.copied };
              },
            },
          })
        : undefined,
      // 自升级循环：手机上触发一轮、确认合并与发布。脚本不随安装包发布，
      // 找不到时 `available=false`，手机面板显示原因而不是提供假按钮。
      evolve: evolution ? evolveControls : undefined,
      // 反思：手机端与桌面共用同一份配置与报告库，SMTP 授权码只写不读。
      // 没配模型密钥时 run 会抛业务错误，请求层只负责把它变成一条通知。
      reflect:
        evolution && appState.reflect
          ? createReflectControls(appState.store, appState.reflect)
          : undefined,
      // 自愈：手机看记录、补确认/忽略，确认后电脑上开一个普通修复会话。
      // 服务自己不改源码，与桌面面板调的是同一个实例。
      selfHeal:
        evolution && appState.selfHeal
          ? {
              state: () => appState.store.selfHealRecords(),
              confirm: (id) => appState.selfHeal!.confirm(id),
              decline: (id) => appState.selfHeal!.decline(id),
              // 与桌面 IPC 的 clear 一致：只清 store，不额外发事件（面板重读列表）。
              clear: async () => {
                await appState.store.clearSelfHealRecords();
                return { ok: true } as const;
              },
            }
          : undefined,
      dataDir: app.getPath("userData"),
      assetsDir: companionDir,
      // 只有存在 `out/web` 才挂浏览器界面；`pilot serve` 用的是同一套路由。
      ...(desktopWebDir ? { desktopDir: desktopWebDir } : {}),
      // 桌面端两个开关共用一个监听：关掉「网页服务」而「手机连接」还开着时端口仍在
      // 服务，只有这道门能让浏览器真的进不来。`pilot serve` 没有这个开关，故不设。
      desktopRequiresServerMode: true,
      // 浏览器里的界面通过 `/bridge` 调与窗口完全相同的那份 IPC 表：
      // `ipc-context` 在注册时留了 handler 副本，这里只是交出调用入口。
      ipc: {
        invoke: (channel, args) => invokeDesktopBridge(channel, args),
      },
      // 「电脑标识」与配对二维码里的设备名：dev 版加 -dev 后缀，否则同机的两套
      // 在手机列表与二维码里完全同名，分不清搜到的是哪一份。
      deviceName: deviceNameForChannel(hostname(), buildChannel),
      // 电脑标识也按通道分开：两个版本共用同一个 UUID 时，手机端会把它们当成
      // 同一台电脑（deviceId 是手机侧的 storage key），新配对会覆盖旧 room。
      buildChannel,
      appVersion: app.getVersion(),
      relayUrl: process.env["PILOT_RELAY_URL"] ?? undefined,
      appUrl: process.env["PILOT_APP_URL"] ?? undefined,
      appDownloadUrl: process.env["PILOT_APP_DOWNLOAD_URL"] ?? undefined,
      onStatus: (status) => broadcast({ type: "companion.changed", status }),
      onEvent: (event) => {
        // A phone that scanned the QR code needs an answer from a person, so
        // surface the window even when it is minimised or hidden in the tray.
        if (event.type === "companion.pair_request") focusMainWindow();
        appState.mailNotifier?.handle(event);
        broadcast(event);
      },
    });
    await appState.companion.init();
    // A 端连接远程执行机的登记表：只做凭据与连接管理，业务帧直通对方中继握手。
    // 资源上报（每分钟一次）变了就推一条 `remote.changed`：界面自己去拉列表，
    // 事件里不带数字，以后加字段也不用改协议。
    appState.remote = new RemoteService(
      appState.store,
      () => {
        broadcast({ type: "remote.changed" });
        // 手机端的「远程 Pilot 管理」页也靠这条事件重拉；`publish` 只推手机，
        // 不会让桌面窗口再收一次同一条事件。
        appState.companion?.publish({ type: "remote.changed" });
      },
      undefined,
      // 反控开启后，对端（A）反向发来的非 SSH 请求交给本机被控端方法表执行。
      (method, params) => {
        const companion = appState.companion;
        if (!companion) throw new Error("被控端服务还没有启动完成，请稍后再试");
        return companion.handleReverseRequest(method, params);
      },
      {
        // 内嵌远程终端的输出/退出：推到桌面窗口，由终端面板按 sessionId 过滤。
        // 不 publish 给手机：手机端不渲染终端面板。
        onEvent: (event) => broadcast({ type: "remote.terminal", event }),
        // 被控端推来的运行事件：同样只推桌面窗口，由当前打开的远程会话视图
        // 按 hostId + sessionId 过滤后增量渲染（不再靠轮询整包历史）。
        onAgentEvent: (hostId, event) =>
          broadcast({ type: "remote.event", hostId, event }),
      },
    );
    // 默认自动连接：启动就把登记表里的远程主机连起来，用户不需要逐台点
    // 「连接」。连不上的那台在服务内部按退避持续重试，对端上线后自动回来。
    void appState.remote.autoConnectAll();
    // 远程 Pilot 也是会话可以调度的资源：工具只拿到「谁在线、怎么发
    // 一句话」，本地忙不忙由 runner 自己算（它才知道有几个会话同时跑着）。
    // 反控对端：本机配对的设备里已打开反控且在线的，作为可调用的远程 Pilot 列出。
    // id 带 `reverse:` 前缀，与上面直连的远程主机区分；它复用同一条配对通道反向发请求。
    const REVERSE_PREFIX = "reverse:";
    const reversePeers = () => {
      const companion = appState.companion;
      if (!companion) return [];
      return Object.values(companion.state.phones)
        .filter((phone) => phone.reverse === true && companion.byPhone.has(phone.phoneId))
        .map((phone) => ({
          id: `${REVERSE_PREFIX}${phone.phoneId}`,
          name: phone.name || "已配对设备",
          state: "online" as const,
          kind: "desktop" as const,
        }));
    };
    appState.runner.useRemotePilots({
      hosts: () => [
        ...(appState.remote?.list() ?? []).map((host) => ({
          id: host.id,
          name: host.deviceName,
          state: host.state,
          kind: host.kind,
          ...(host.error ? { error: host.error } : {}),
          // 资源查询失败但连接还在时，load 是上一次成功的旧值：一起带过去，
          // 派单回执要说明「数字可能已过时」。
          ...(host.loadError ? { loadError: host.loadError } : {}),
          // 调度靠这份快照决定把活派给哪台：少了它，`remote_pilot` 永远
          // 认为对方「资源未知」，降权规则一条也不会生效。
          ...(host.load ? { load: host.load } : {}),
        })),
        ...reversePeers(),
      ],
      request: (hostId, method, params) => {
        if (hostId.startsWith(REVERSE_PREFIX)) {
          const companion = appState.companion;
          if (!companion) throw new Error("被控端服务还没有启动完成，请稍后再试");
          return companion.requestPhone(
            hostId.slice(REVERSE_PREFIX.length),
            method,
            params ?? {},
          );
        }
        const remote = appState.remote;
        if (!remote) throw new Error("远程连接服务还没有启动完成，请稍后再试");
        return remote.link(hostId).request(method, params ?? {});
      },
      load: () => appState.runner.loadSnapshot(),
      // 远程 SSH：先问被控端「能不能当 SSH 隧道目标」，能就先打隧道，
      // 隧道连接层不通自动回落 companion 中继（见 remote/remote-ssh.ts）。
      ssh: (hostId, options) => {
        if (hostId.startsWith(REVERSE_PREFIX)) {
          const companion = appState.companion;
          if (!companion) throw new Error("被控端服务还没有启动完成，请稍后再试");
          const phoneId = hostId.slice(REVERSE_PREFIX.length);
          return runRemoteSshAuto({
            link: {
              request: (method, params, requestOptions) =>
                companion.requestPhone(
                  phoneId,
                  method,
                  params ?? {},
                  requestOptions?.timeoutMs ?? 30_000,
                ),
            },
            command: options.command,
            ...(options.cwd ? { cwd: options.cwd } : {}),
            ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          });
        }
        const remote = appState.remote;
        if (!remote) throw new Error("远程连接服务还没有启动完成，请稍后再试");
        return runRemoteSshAuto({
          link: remote.link(hostId),
          command: options.command,
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        });
      },
      // 远端派单台账：记下「派给哪台主机的哪条会话」，下次派活先复用那条会话，
      // 重启后也能从 core 里读回来。写入失败不影响已经发出的任务。
      recordDispatch: (input) => appState.store.recordRemoteDispatch(input),
      recentDispatch: (hostId, workspacePath) => {
        const rows = appState.store.remoteDispatches(hostId);
        if (!workspacePath) return rows[0] ?? null;
        return rows.find((entry) => entry.workspacePath === workspacePath) ?? null;
      },
    });
    // 「网页服务」与「手机连接」共用一个实例：任一个开关为真就监听，端口按网页
    // 服务的设置来。真正的 `init()` 在 IPC 注册之后（见 `registerIpc()` 后面），
    // 否则浏览器标签页可能先于处理器就绪接上来。
    appState.companionMode = createCompanionModeControl(appState.companion);
    setRendererSink((channel, payload) => {
      if (appState.companion) bridgeEmit(appState.companion, channel, payload);
    });
    // 客户机用户的数据面：第二套 Store + AgentRunner，写在自己的目录里，只继承本机
    // 的模型通道。它要读盘、建沙箱，不能挡在窗口之前，所以异步装配；装配完成前
    // 客户机请求会拿到「还没有独立空间」的明确拒绝，而不是读到本机会话。
    const clientRoot = join(app.getPath("userData"), "users", "client");
    void createGuestEngine({
      source: appState.store,
      dataDir: clientRoot,
      workspaceDir: join(clientRoot, "workspace"),
      // 客户机用户的事件只能送到客户机用户自己的连接：桌面窗口与本机手机
      // 都不该看到另一个用户的任务内容。
      publish: (event) => appState.companion?.publish(event, "client"),
      packageRoot: evolution
        ? app.isPackaged
          ? join(app.getPath("userData"), "self-src")
          : app.getAppPath()
        : "",
    })
      .then((guest) => {
        appState.guestEngine = guest;
        appState.companion?.attachGuest({
          role: "client",
          store: guest.store,
          runner: guest.runner,
          billing: guest.billing,
          checkpoints: checkpointBridge(guest),
          changes: changesBridge(guest),
        });
      })
      .catch((error: unknown) => {
        log({
          area: "companion",
          event: "guest-engine-failed",
          level: "warn",
          // 字段名不用 `message`：日志层把这种名字当敏感正文写不进去。
          detail: {
            reason: error instanceof Error ? error.message : String(error),
          },
        });
      });
    appState.scheduler.start();
    // 分批计划跑到一半就退出（关窗、重启）时，把下一批接上：不接的话，
    // 十几批的计划就停在「等点开始」，分批退回人工接力。
    void engine.resumeBatches().catch(() => undefined);
    appState.reflect?.start();
    // Capture Git Bash's login environment while the window loads so the first
    // shell command does not pay for /etc/profile and ~/.bashrc.
    warmShellProfile();
    // 常驻插件（清单里 `resident: true`，目前是内网穿透）要随应用启动就连出去，
    // 不能等第一次有人调用它才拉起进程；顺带把 `schedule` 定时器装上。
    void warmSharedUserPluginHost().catch(() => undefined);
    // 进化页要等自身源码解析（若干 git 子进程，Windows 上约 3 s）才能渲染个人分支。
    // 窗口加载时先把它跑起来，用户点进来时通常已经就绪。
    if (evolution) {
      void personalService()
        .then((service) => service.state())
        .catch(() => undefined);
    }
    registerIpc();
    // 端口在这里才真正开启：`/bridge` 背后是上面刚注册的那份 IPC 表。
    await appState.companionMode?.init();
    createTray();
    createWindow();

    // Dock 图标（macOS）与系统级唤回：主窗口可能只是被 hide 了（关窗即隐藏，
    // 见 window-tray 的 close 处理），也可能已经被销毁。用
    // `BrowserWindow.getAllWindows().length === 0` 判空两处都会出错：隐藏的主
    // 窗口仍留在那个列表里，计数非零于是什么都不做——用户看到的就是「关掉窗口
    // 后 Dock 图标还在，但点了打不开」；预览窗、文档窗同样会把它撑成非零。
    // `revealMainWindow` 是幂等的：窗口还在就显示并置前，销毁了才重建。
    app.on("activate", () => {
      revealMainWindow();
    });
  })
  .catch(reportStartupFailure);
}

/**
 * 真正的退出路径都会先经过这里：托盘菜单直接置位，更新器与系统关机走
 * `app.quit()`，而 `before-quit` 总在窗口 close 事件之前触发。
 */
if (!sessionProxyMode) {
app.on("before-quit", (event) => {
  appState.quitting = true;
  // 主动退出时卸载 LaunchAgent，否则 launchd 会在应用退出后把它重新拉起来，用户退不掉。
  // 重复调用无害：未加载时 bootout 的失败被忽略。
  try {
    removeMacGuardian(buildChannel);
  } catch {
    // 卸载守护失败不阻断退出。
  }
  // 长驻子进程（dev server、监听器、Electron 壳）挂在 Pilot 的生命周期上，
  // 所以退出必须先等它们真的被收完再放行。否则 Electron 会在 taskkill 返回
  // 之前就退掉，Windows 上留下孤儿进程——那正是「关掉 Pilot 后端口仍被占用」
  // 的成因。只拦一次：第二次进来时 processesStopped 已是 true，直接放行。
  if (!appState.processesStopped) {
    appState.processesStopped = true;
    event.preventDefault();
    const runners = [appState.runner, appState.guestEngine?.runner].filter(
      (runner): runner is NonNullable<typeof runner> => Boolean(runner),
    );
    // 兜底超时：进程卡住也不能让用户关不掉窗口。
    const stopped = Promise.all(
      runners.map((runner) => runner.shutdown().catch(() => undefined)),
    );
    // 崩溃聚合窗口里的统计也要在退出前落盘，否则最后 60 秒的汇总会丢。
    const flushed = appState.appLog?.flush() ?? Promise.resolve();
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 3_000));
    void Promise.race([Promise.all([stopped, flushed]), timeout]).finally(() =>
      app.quit(),
    );
    return;
  }
  // 超级 Pilot 自己的引擎与窗口也要收尾：它不在主引擎的夹具里。
  if (appState.superPilot) {
    void appState.superPilot.dispose().catch(() => undefined);
    appState.superPilot = null;
  }
  closeSuperWindow();
  closeRemoteDesktopWindow();
  appState.lagMonitor?.stop();
  appState.background?.dispose();
  if (appState.checkpointMaintenanceTimer)
    clearTimeout(appState.checkpointMaintenanceTimer);
  appState.scheduler?.stop();
  appState.checkpoints?.dispose();
  // 两个引擎的 shutdown（含长驻进程回收）已经在上面第一遍拦住退出时跑过了，
  // 这里不再重复调，免得第二次 shutdown 去关已经关掉的进程。
  if (appState.guestEngine) {
    appState.guestEngine.checkpoints.dispose();
    void appState.guestEngine.store.flush();
    appState.guestEngine = null;
  }
  if (appState.companion) void appState.companion.stop();
  // A 端连出去的远程连接也要收掉，否则中继上会留一串不说话的 phone socket。
  void appState.remote?.closeAll();
  appState.remote = null;
  // 插件子进程自己不会随主进程退出（共享宿主一直持有它们）。
  void stopSharedPluginHosts();
  // 应用的预览窗口与本机服务也是进程外的资源：窗口留着会挡住
  // `window-all-closed`，服务留着会占端口。
  closeAllAppWindows();
  void stopAppPreview();
});

app.on("will-quit", () => {
  appState.tray?.destroy();
  appState.tray = null;
});
}

/**
 * 退出兜底：`before-quit` 等不到的那几种退出（`app.exit()`、未捕获异常触发的
 * 立即退出、安装器/任务管理器结束进程前的最后一次机会）。这里只能同步干活，
 * 所以只终止由 Pilot 直接启动的那个根进程：子树可能残留，但 dev server 这种
 * 单进程不会活成孤儿。正常退出路径上进程早已在 `stopAll` 里收完，这里无事可做。
 */
if (!sessionProxyMode) {
process.on("exit", () => {
  try {
    appState.runner?.killProcessesNow();
    appState.guestEngine?.runner.killProcessesNow();
  } catch {
    // 退出路径上不做任何补救。
  }
});

app.on("window-all-closed", () => {
  // 有托盘时常驻：窗口关掉只是藏起来，退出由托盘菜单或 before-quit 决定。
  if (process.platform === "darwin" || appState.tray) return;
  app.quit();
});
}
