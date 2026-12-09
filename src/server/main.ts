/**
 * Pilot headless server entry (`pilot serve`).
 *
 * Starts the same HTTP + WebSocket control panel the desktop app serves to
 * phones (see `companion/server.ts`), but without Electron and without a
 * window. The panel is a PWA, so any browser that can reach the port can drive
 * the agent: sessions, streaming output, approvals, files, settings, billing.
 *
 * Differences from the desktop host, all deliberate:
 * - the port is fixed by the CLI and a busy port is a hard error;
 * - a pairing link is printed on the terminal instead of shown in the window;
 * - screen capture needs a desktop session, so it is unavailable; the updater
 *   works, but replaces files in the install tree and needs a restart
 *   (see `src/server/update.ts`).
 */
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { stat } from 'node:fs/promises'
import { createEngine, createGuestEngine, checkpointBridge, changesBridge } from '../core/engine'
import { createEvolutionControls } from '../core/evolution'
import { createEvolveControls, findEvolveRoot } from '../core/evolve'
import { evolveRepoPath, prepareEvolveRepo } from '../main/evolve-repo'
import { appState } from '../main/app-state'
import { ensurePilotHome } from '../main/pilot-home'
import { bridgeEmit } from '../main/companion/handlers/bridge'
import { broadcast } from '../main/diagnostics'
import { CompanionServer } from '../main/companion/server'
import { FeedbackBox } from '../main/feedback'
import { registerAllIpc } from '../main/ipc'
import { ModuleCheckService } from '../main/module-check'
import { codeFactsFromModuleCheck } from '../main/reflect/evidence'
import { Store } from '../main/store'
import { enrollNodeToController } from '../main/remote/remote-enroll-client'
import type { UpdaterService } from '../main/updater'
import { consoleSender, invokeIpc, setWebContentsSink } from './electron-shim'
import { SERVER_CAPABILITIES } from '../shared/capabilities'
import { helpText, parseArgs, type ServeOptions } from './args'
import { CONSOLE_HELP, parseConsoleCommand } from './console'
import { applyModelEnv } from './env'
import { applyDataDir, defaultUserHomeDir } from './paths'
import { runOnce } from './run'
import { DEFAULT_SERVER_MANIFEST_URL, ServerUpdater, TRUSTED_SERVER_HOSTS } from './update'
import type { CompanionPairRequest, CompanionStatus, RunEvent } from '../shared/types'

const VERSION = process.env['PILOT_VERSION'] ?? '0.1.0'

/**
 * 浏览器里的桌面界面产物目录（`npm run build:web` 的输出）。
 *
 * 安装包把它放在 `out/web`，与 `out/server` 同级；`PILOT_WEB_DIR` 只用于开发时
 * 指向别处的构建目录。目录不存在时 `desktop.ts` 会退回手机面板，而不是 500。
 */
function webDir(): string {
  const explicit = (process.env['PILOT_WEB_DIR'] ?? '').trim()
  if (explicit) return resolve(explicit)
  return join(installRoot(), 'out', 'web')
}

/**
 * 服务器模式下一次 IPC 调用的「事件对象」。
 *
 * 桌面端靠 `event.sender === mainWindow.webContents` 认定来源；这里没有窗口，
 * 改用带标记的假事件，`ipc-context.ts` 的 `assertTrustedSender` 认得它。
 * 浏览器构造不了这个对象：唯一的入口是 `/bridge` 帧。
 */
function bridgeEvent(): unknown {
  return { pilotBridge: true, sender: consoleSender, senderFrame: null }
}

/** Install root that the release manifest paths are relative to. */
function installRoot(): string {
  return (
    (process.env['PILOT_PACKAGE_ROOT'] ?? '').trim() ||
    (process.env['PILOT_INSTALL_ROOT'] ?? '').trim() ||
    resolve(process.cwd())
  )
}

/** Extra trusted hosts so a self-hosted mirror works without weakening HTTPS checks. */
function extraUpdateHosts(): string[] {
  return (process.env['PILOT_UPDATE_HOSTS'] ?? '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host.length > 0)
}

function log(message: string): void {
  process.stdout.write(`${message}\n`)
}

/** Print the pairing URL in the terminal, plus the panel address. */
async function printPairing(companion: CompanionServer, panelUrl: string): Promise<void> {
  const pairing = await companion.createPairing()
  const minutes = Math.max(1, Math.round((new Date(pairing.expiresAt).getTime() - Date.now()) / 60_000))
  log('')
  log(`  控制台地址  ${panelUrl}`)
  log(`  配对链接    ${pairing.url}`)
  log(`  有效期      ${minutes} 分钟（在浏览器打开链接即可登录控制台）`)
  log('')
  log('  提示：链接包含一次性配对凭据，只发给自己。过期后在终端输入 pair 重新生成。')
  log('')
}

async function resolveWorkspaceInputs(options: ServeOptions): Promise<string[]> {
  const candidates = options.workspaces.length ? options.workspaces : [process.cwd()]
  const resolved: string[] = []
  for (const candidate of candidates) {
    const path = isAbsolute(candidate) ? candidate : resolve(process.cwd(), candidate)
    let info
    try {
      info = await stat(path)
    } catch {
      throw new Error(`工作区目录不存在：${path}`)
    }
    if (!info.isDirectory()) throw new Error(`工作区必须是目录：${path}`)
    resolved.push(path)
  }
  return resolved
}

async function serve(options: ServeOptions): Promise<void> {
  // The electron shim reads this on every call, but resolving it up front keeps
  // error messages (and `--check`) honest about the directory that will be used.
  const dataDir = applyDataDir(options.dataDir)
  const workspaces = await resolveWorkspaceInputs(options)

  if (options.checkOnly) {
    log(`数据目录    ${dataDir}`)
    for (const path of workspaces) log(`工作区      ${path}`)
    log(`监听        ${options.host}:${options.port}`)
    if (options.publicUrl) log(`外部地址    ${options.publicUrl}`)
    log('参数校验通过，未启动服务。')
    return
  }

  const store = new Store()
  await store.load()
  // 跟着「人」走的那一层：全局技能、全局记忆、画像、全局指令都在这里。
  // 无桌面会话的机器同样按 OS 用户取 home，多用户互不干扰。
  const userHome = defaultUserHomeDir()
  store.useUserHome(userHome)
  appState.userHome = userHome
  await ensurePilotHome({ userDataDir: dataDir, homeDir: userHome }).catch(() => [] as string[])
  // A headless deployment has no desktop settings page, so the model endpoint
  // and key must be settable from the environment. Values are only written when
  // the variable is actually present, so a data directory keeps what it has.
  //
  // Applied before the first write below: a fresh store seeded by
  // `defaults()` holds an environment key as base64, and the first `save()`
  // would persist that unsealed copy. `updateSettings` seals it with
  // safeStorage first, so the plaintext never reaches the disk.
  const applied = await applyModelEnv(store)
  if (applied?.apiKey) log('  已应用环境变量 PILOT_API_KEY（不会回显）。')

  for (const path of workspaces) {
    const existing = store.workspaces().some((workspace) => workspace.path === path)
    // The first workspace becomes active; the rest are only registered so the
    // console can switch to them.
    if (!existing) await store.addWorkspace(path, { activate: workspaces[0] === path })
    // `-w` is the operator granting this directory in the browser console: from
    // there the panel can also create and remove workspaces underneath it.
    await store.addPhoneRoot(path)
  }
  if (!store.activeWorkspace()) {
    const first = store.workspaces()[0]?.path
    if (first) store.setActiveWorkspace(first)
  }

  // 两路都要走，缺一不可：
  // - `broadcast` 是桌面端窗口那条路（审计、检查点维护，装上 `setWebContentsSink`
  //   之后把 `pilot:event` 交给 `/bridge` 广播）；
  // - `companion.publish` 是手机 PWA 那条路（按作用域加密投递给已配对设备）。
  // 只走后者时，浏览器里的桌面界面能发消息，却收不到流式输出与审批请求。
  const publish = (event: RunEvent): void => {
    broadcast(event)
    companion?.publish(event)
  }

  // One assembly path for both hosts: `src/core/engine.ts`. What is left here
  // is host-specific — the fixed port, the terminal pairing prompt, the file
  // updater and the capability set a headless process can honour.
  const engine = createEngine({ store, dataDir, publish, userHomeDir: userHome })
  const { billing, checkpoints, runner, scheduler, reflect, batches, resumeBatches } = engine
  // 桌面端在 `src/main/index.ts` 里把同一组字段写进 appState；`registerAllIpc()`
  // 的三百多个通道全部经由 `createIpcContext()` 的 getter 读它，所以服务器模式
  // 必须在这里对齐，否则浏览器里调到的是一份空依赖。
  appState.store = store
  appState.billing = billing
  appState.checkpoints = checkpoints
  appState.runner = runner
  appState.scheduler = scheduler
  appState.reflect = reflect
  // 分批计划在服务器模式也得就绪：手机端 / 浏览器里看进度、点重试走的是同一批频道。
  appState.batches = batches
  appState.feedback = new FeedbackBox(dataDir)
  /**
   * 一条「让 Pilot 自己动手」的普通会话：自检修复与自升级候选共用。
   * 走的是和用户手写任务完全相同的路径（普通会话、沙箱、审批），不另开特权通道。
   */
  const startSelfModifySession = async (
    workspacePath: string,
    prompt: string,
  ): Promise<{ sessionId: string; queued?: boolean }> => {
    const created = await store.createSession(workspacePath)
    try {
      await runner.sendMessage(created.id, prompt, 'queue')
      return { sessionId: created.id }
    } catch (error) {
      // A missing model key is recoverable: keep the confirmed list in the queue.
      const message = error instanceof Error ? error.message : ''
      if (!/API key/i.test(message)) throw error
      const current = store.session(created.id)
      await store.setQueue(created.id, [
        ...(current?.queue ?? []),
        { id: `mc_${Date.now()}`, content: prompt, createdAt: new Date().toISOString() },
      ])
      const queue = store.session(created.id)?.queue ?? []
      publish({ type: 'queue.changed', sessionId: created.id, queue })
      return { sessionId: created.id, queued: true }
    }
  }

  const moduleCheck = new ModuleCheckService({
    userDataDir: dataDir,
    // 无桌面会话的宿主没有额外的内置源码副本：安装目录本身就是它的源码树。
    sourceRoot: () => {
      const bundled = join(installRoot(), 'source')
      return existsSync(bundled) ? bundled : installRoot()
    },
    emit: publish,
    startSession: startSelfModifySession,
  })
  await moduleCheck.load()
  appState.moduleCheck = moduleCheck
  // 与桌面端同一套事实源：反思读自检报告与已记录的拆分决策，不靠行数臆测。
  reflect.useCodeFacts(() => codeFactsFromModuleCheck(moduleCheck.summary()))

  const panelUrl = (): string => {
    if (options.publicUrl) return options.publicUrl
    // status().address is the LAN address a remote browser can actually use.
    const reachable = companion?.status().address ?? ''
    if (reachable) return reachable
    const host = options.host === '0.0.0.0' || options.host === '::' ? '127.0.0.1' : options.host
    return `http://${host}:${options.port}/`
  }

  let companion: CompanionServer | null = null
  /** The phone the console is currently being asked about, if any. */
  let pendingPairRequest: CompanionPairRequest | null = null
  const assetsDir = resolve(process.env['PILOT_PANEL_DIR'] ?? 'companion')
  if (!existsSync(join(assetsDir, 'index.html'))) {
    throw new Error(`找不到控制台面板资源：${assetsDir}（应包含 index.html）`)
  }

  // Incremental self-update for the server install. Only the files whose
  // SHA-256 changed are downloaded, so a release that touches one bundle costs
  // one bundle instead of the whole tree.
  const updater = new ServerUpdater({
    root: installRoot(),
    currentVersion: VERSION,
    manifestUrl:
      (process.env['PILOT_SERVER_UPDATE_URL'] ?? '').trim() || DEFAULT_SERVER_MANIFEST_URL,
    extraHosts: extraUpdateHosts(),
    onChange: (state) => companion?.publish({ type: 'update.changed', state }),
  })
  // `pilot:update-*` 通道在服务器模式下走文件级增量更新（只换内容变了的文件），
  // 方法面与桌面 UpdaterService 相同，这里只做一次窄化转换。
  appState.updater = updater as unknown as UpdaterService

  /**
   * 自升级仓库的探测起点，每次调用现算：用户可能之后才登记仓库，
   * 自举目录也可能刚刚才被拉下来。
   */
  const evolveSourceStarts = (): string[] => [
    installRoot(),
    process.cwd(),
    ...store.workspaces().map((item) => item.path),
    // 服务器模式的自举目录：与桌面端同一套（userData/evolve-repo）。
    evolveRepoPath(dataDir),
  ]

  companion = new CompanionServer({
    store,
    runner,
    billing,
    checkpoints: checkpointBridge(engine),
    changes: changesBridge(engine),
    capabilities: SERVER_CAPABILITIES,
    moduleCheck: {
      // 展示用的扫描根：与自检实际扫描的内置源码目录一致。
      source: () => (existsSync(join(installRoot(), 'source')) ? join(installRoot(), 'source') : installRoot()),
      // 手机只消费摘要；返回 snapshot() 会白拷贝整份历史报告。
      state: async () => moduleCheck.summary(),
      discover: () => moduleCheck.discover(),
      run: (moduleIds) => moduleCheck.run(moduleIds, 'manual'),
      settings: (input) => moduleCheck.updateSettings(input),
      accept: async (reportId, riskIds, selfModify) => {
        const result = await moduleCheck.accept(reportId, riskIds, { selfModify: selfModify === true })
        return {
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          queued: result.queued === true,
          selfModify: result.selfModify,
          proposalId: result.proposalId,
        }
      },
    },
    update: {
      state: () => updater.stateSnapshot(),
      check: () => updater.check(),
      download: () => updater.download(),
      install: async () => {
        await updater.install()
      },
    },
    // Same controls as the desktop panel. Cycles and policy versions only need
    // the store, so they work headless; the personal fork has no pristine source
    // tree here and answers with a message that says so (`capabilities.personal`).
    evolution: createEvolutionControls({ store, runner, publish }),
    // 自升级循环：从源码运行的服务器（`pilot serve` 在仓库里起）也有脚本，
    // 所以手机在服务器模式下同样能触发一轮、合并与发布。安装目录里没有脚本时
    // `available=false`，手机拿到的是一句原因，而不是一排点了必失败的按钮。
    evolve: createEvolveControls({
      // 同桌面端：启动时现算（用户可能之后才登记仓库），起点包含已登记工作区。
      root: () => findEvolveRoot(evolveSourceStarts()),
      // 没命中就从官方地址拉一份：headless 服务器没人看着，更需要自己把源码备好。
      prepare: async (onNote) => {
        const repo = await prepareEvolveRepo({
          packaged: existsSync(join(installRoot(), 'resources')),
          appPath: installRoot(),
          resourcesPath: join(installRoot(), 'resources'),
          userDataPath: dataDir,
          // 已经命中别处的源码树（从仓库里跑的服务器）：不再多拉一份克隆。
          currentRoot: findEvolveRoot(evolveSourceStarts()) ?? '',
          onChange: (note) => {
            onNote?.(note)
            log(`evolve: ${note}`)
          },
        })
        return { ready: repo.ready, note: repo.note, deps: repo.deps }
      },
      publish,
      // 候选树是 worktree：先登记成工作区，手机上才能在会话页里看到它改了什么。
      addWorkspace: async (path) => {
        await store.addWorkspace(path, { activate: false })
        publish({ type: 'workspace.changed', workspacePath: path })
      },
      startSession: startSelfModifySession,
    }),
    dataDir,
    assetsDir,
    deviceName: hostname(),
    appVersion: VERSION,
    relayUrl: options.relayUrl || (process.env['PILOT_RELAY_URL'] ?? '').trim() || undefined,
    // The console is served by this process, so pairing links point at it.
    // An empty appUrl makes the server fall back to its LAN address.
    appUrl: options.publicUrl || '',
    port: options.port,
    // `pilot serve --workspace a --workspace b` registers several workspaces;
    // plugins come from the active one, same as the desktop app.
    pluginRoot: workspaces[0],
    host: options.host,
    strictPort: true,
    // The browser console mirrors the PC client's look, not the phone PWA's.
    surface: 'desktop',
    // `/` 与 `/assets/*` 发桌面客户端的 renderer 构建，手机扫码（`#p=`）仍拿 PWA。
    desktopDir: webDir(),
    // 浏览器里的桌面界面通过 `/bridge` 调用与窗口里完全相同的那份 IPC 表。
    ipc: {
      invoke: (channel, args) => invokeIpc(channel, bridgeEvent(), args),
    },
    publicBaseUrl: options.publicUrl || undefined,
    onStatus: (status: CompanionStatus) => {
      if (status.error) log(`  [控制台] ${status.error}`)
    },
    onEvent: (event) => {
      // A phone that scanned the QR code waits for a person here: the terminal
      // is this deployment's desktop, so `allow` / `deny` answer it.
      if (event.type === 'companion.pair_request') {
        pendingPairRequest = event.request
        log('')
        log(`  [配对请求] ${event.request.name}（${event.request.platform}）`)
        log(
          `    来源：${event.request.via === 'relay' ? '云端中继' : `局域网 ${event.request.address ?? '未知地址'}`}`,
        )
        log(
          `    输入 allow 允许，或 deny 拒绝；${new Date(event.request.expiresAt).toLocaleTimeString('zh-CN')} 前未选择则自动拒绝。`,
        )
        if (event.request.mode === 'browser') {
          // Only a browser page can pick an identity: `host` sees this machine's
          // own data, `client` gets its own. Default is the smaller one.
          log(
            `    这是浏览器直连（页面申请身份：${event.request.role === 'host' ? '主机用户' : '客户机用户'}）。`,
          )
          log('    allow host 允许为「主机用户」（等同本机），allow client 允许为「客户机用户」（独立数据）。')
        }
        return
      }
      if (event.type === 'companion.pair_resolved') {
        pendingPairRequest = null
        log(event.approved ? '  [配对请求] 已允许。' : `  [配对请求] 已拒绝：${event.reason ?? ''}`)
      }
    },
  })

  await companion.init()
  appState.companion = companion
  // 主进程的推送（运行事件、审批、日志）原本发往窗口；服务器模式改走 sink，
  // 由 `/bridge` 广播给浏览器标签页，通道名与载荷和桌面端完全一致。
  setWebContentsSink((channel, payload) => bridgeEmit(companion!, channel, payload))
  // 与桌面端同一份 IPC 注册表：网页版能用的功能就是客户端里能用的那些。
  registerAllIpc()
  // 客户机用户的数据面：独立目录、独立 Store + Runner，只借用本机的模型通道。
  // 建在 start() 之前，所以第一台客户机浏览器接入时已经就绪。
  const clientRoot = join(dataDir, 'users', 'client')
  const guest = await createGuestEngine({
    source: store,
    dataDir: clientRoot,
    workspaceDir: join(clientRoot, 'workspace'),
    // 事件只能送到客户机用户的连接；不传就默认落回主机数据面。
    publish: (event) => companion?.publish(event, 'client'),
  })
  companion.attachGuest({
    role: 'client',
    store: guest.store,
    runner: guest.runner,
    billing: guest.billing,
    checkpoints: checkpointBridge(guest),
    changes: changesBridge(guest),
  })
  await companion.start()

  scheduler.start()
  // 分批计划跑到一半就退出的场景（升级重启、机器重启），在这里把下一批接上。
  void resumeBatches().catch(() => undefined)
  reflect.start()
  moduleCheck.start()

  const status = companion.status()
  log('')
  log(`Pilot ${VERSION} 服务器模式已启动`)
  log(`  数据目录    ${dataDir}`)
  log(`  监听地址    ${options.host}:${status.port}`)
  for (const path of workspaces) log(`  工作区      ${path}`)
  if (!store.getApiKey()) {
    log('')
    log('  尚未配置模型 API Key：用环境变量 PILOT_API_KEY 启动，或在终端输入 apikey <key> 设置。')
  }

  // 登记模式下不出面板配对链接：`buildPairingOffer` 只持有一条 offer（`clearOffer`），
  // 先出面板码会把被控端自己那张接入码顶掉。
  if (!options.enrollInvite) await printPairing(companion, panelUrl())

  const shutdown = async (signal: string): Promise<void> => {
    log(`收到 ${signal}，正在停止…`)
    scheduler.stop()
    reflect.stop()
    moduleCheck.stop()
    await store.flush().catch(() => undefined)
    // 客户机数据面也要落盘并停干净：漏掉会让客户机会话停在半写状态。
    await guest.store.flush().catch(() => undefined)
    await companion?.stop().catch(() => undefined)
    checkpoints.dispose()
    guest.checkpoints.dispose()
    await runner.shutdown().catch(() => undefined)
    await guest.runner.shutdown().catch(() => undefined)
    // 登记失败这类路径靠 exitCode 退出，这里不能一律报 0。
    process.exit(process.exitCode ?? 0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))

  // 登记在启动之后异步跑：等服务与执行器都就绪，控制端一批准就能直接下发指令。
  // 失败就退出：一台没登记上的 CLI 节点继续监听端口只会让人以为它可控。
  if (options.enrollInvite && companion) {
    const host = companion
    const invite = options.enrollInvite
    void enrollNodeToController(host, { invite, onNote: (text) => log(`  ${text}`) })
      .then((result) => {
        if (result.approved) {
          log('')
          log(`登记成功：「${result.controller}」已接管这台节点，现在可以接受它的指令。`)
          log('结束请在终端按 Ctrl+C，或输入 quit。')
          return
        }
        log('')
        log(`登记没有完成：${result.reason ?? '控制端拒绝了这次登记'}`)
        process.exitCode = 1
        void shutdown('登记被拒绝')
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        log('')
        log(`登记失败：${message}`)
        process.exitCode = 1
        void shutdown('登记失败')
      })
  }

  // The console also answers piped input (`printf 'apikey sk-…\n' | pilot serve`),
  // which is how containers and service managers configure a key without a TTY.
  if (process.stdin.isTTY || process.stdin.readable) {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    rl.on('line', (raw) => {
      const command = parseConsoleCommand(raw)
      switch (command.kind) {
        case 'empty':
          return
        case 'apikey-show':
          log(
            store.getApiKey() ?
              '  已配置模型 API Key。输入 apikey <key> 替换，apikey clear 清除。'
            : '  尚未配置模型 API Key：输入 apikey <key> 设置。',
          )
          return
        case 'apikey-set':
        case 'apikey-clear': {
          const value = command.kind === 'apikey-set' ? command.key : null
          store
            .updateSettings({ apiKey: value })
            .then(() =>
              log(value ? '  模型 API Key 已保存，新会话立即生效。' : '  模型 API Key 已清除。'),
            )
            .catch((error: unknown) =>
              log(`  保存失败：${error instanceof Error ? error.message : String(error)}`),
            )
          return
        }
        case 'pair':
          printPairing(companion!, panelUrl()).catch((error: unknown) =>
            log(`生成配对链接失败：${error instanceof Error ? error.message : String(error)}`),
          )
          return
        case 'pair-allow':
        case 'pair-deny': {
          if (!pendingPairRequest) {
            log('  当前没有等待确认的配对请求。手机扫码后会在这里提示。')
            return
          }
          const approved = command.kind === 'pair-allow'
          const role = command.kind === 'pair-allow' ? command.role : undefined
          if (!companion!.resolvePairing(pendingPairRequest.requestId, approved, role)) {
            log('  该配对请求已失效（可能已超时），请让手机重新扫码。')
          }
          pendingPairRequest = null
          return
        }
        case 'status': {
          const current = companion!.status()
          log(
            `运行中=${current.running} 端口=${current.port ?? '-'} 地址=${current.address ?? '-'} 已配对=${current.phones.length} 中继=${current.relayConnected ? '已连接' : '未连接'}`,
          )
          return
        }
        case 'workspaces':
          for (const workspace of store.workspaces()) log(`  ${workspace.path}`)
          return
        case 'update': {
          // Progress goes to the terminal as well: a server install is usually
          // upgraded over SSH, where the browser panel may not be open.
          log('  正在检查更新…')
          const stop = updater.subscribe((state) => {
            if (state.status === 'downloading' && state.total > 0) {
              const percent = Math.round(state.progress * 100)
              log(`  下载中 ${percent}%（${state.transferred}/${state.total} 字节）`)
            }
          })
          updater
            .runNow()
            .then((state) => log(`  ${state.message}`))
            .catch((error: unknown) =>
              log(`  升级失败：${error instanceof Error ? error.message : String(error)}`),
            )
            .finally(stop)
          return
        }
        case 'help':
          log(CONSOLE_HELP)
          return
        case 'quit':
          void shutdown('quit')
          return
        default:
          log(`未知命令：${command.input}。输入 help 查看可用命令。`)
      }
    })
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2)
  // Plugin signing and solution installs are workspace management, not servers;
  // they run before argument parsing so `pilot` stays a single entry point.
  if (command === 'plugin' || command === 'solution') {
    const { runPluginCommand } = await import('../main/plugins/cli')
    process.exitCode = await runPluginCommand(command, rest)
    return
  }
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.command === 'help') {
    process.stdout.write(helpText())
    return
  }
  if (parsed.command === 'version') {
    log(`pilot ${VERSION}`)
    return
  }
  if (parsed.errors.length) {
    for (const error of parsed.errors) process.stderr.write(`错误：${error}\n`)
    process.stderr.write('\n用 `pilot --help` 查看用法。\n')
    process.exitCode = 2
    return
  }
  if (parsed.command === 'update') {
    await runUpdateCommand(parsed.options)
    return
  }
  if (parsed.command === 'run') {
    // One prompt, one process: the exit code is the result (see `run.ts`).
    process.exitCode = await runOnce(parsed.run)
    return
  }
  await serve(parsed.options)
}

/**
 * `pilot update`: the same incremental upgrade the browser panel offers, but
 * scriptable — cron and CI can run it and the server picks the new code up on
 * its next restart.
 */
async function runUpdateCommand(options: ServeOptions): Promise<void> {
  applyDataDir(options.dataDir)
  const updater = new ServerUpdater({
    root: installRoot(),
    currentVersion: VERSION,
    manifestUrl:
      (process.env['PILOT_SERVER_UPDATE_URL'] ?? '').trim() || DEFAULT_SERVER_MANIFEST_URL,
    extraHosts: extraUpdateHosts(),
    onChange: (state) => {
      if (state.status === 'downloading' && state.total > 0) {
        const percent = Math.round(state.progress * 100)
        process.stdout.write(`\r  下载中 ${percent}%（${state.transferred}/${state.total} 字节）`)
      }
    },
  })
  log(`Pilot ${VERSION} · 安装目录 ${installRoot()}`)
  log('正在检查更新…')
  const state = await updater.runNow()
  process.stdout.write('\n')
  log(`\n${state.message}`)
  if (state.status === 'error') process.exitCode = 1
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`启动失败：${message}\n`)
  process.exit(1)
})
