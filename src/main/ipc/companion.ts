// 手机端 companion 的开关、配对、中继与根目录，以及插件管理。
// 由 index.ts 的 registerIpc 机械搬出：只把 handle 换成 ctx.handle，其余语句逐字保留。
import type { IpcContext } from '../ipc-context'
import {
  createPlugin,
  installBuiltinPlugin,
  installMarketPlugin,
  installPlugin,
  pluginOverview,
  removePlugin,
  setAppIcon,
  setAppIconImage,
  setAppUrl,
  setPluginEnabled,
  setPluginConfig,
  setSignaturePolicy,
  signInstalledPlugin,
  trustPublicKey,
  untrustPublicKey,
} from '../plugins/studio'
import { app, dialog, shell } from 'electron'
import {
  isLocalPermissionId,
  listLocalPermissions,
  openLocalPermission,
} from '../local-permissions'
import type { OpenDialogOptions } from 'electron'
import { closeAppPreview, openAppPreview } from '../app-preview'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DeepSeekClient } from '../agent/model'
import { draftPlugin, installDraftPlugin, DRAFT_MAX_OUTPUT_TOKENS } from '../plugins/assistant'
import { exportResources, importResourcePack } from '../plugins/transfer'
import {
  reloadSharedPluginHosts,
  setAppVisionProvider,
  setHostInputProvider,
  setHostScreenProvider,
  sharedUserPluginHost,
} from '../plugins/shared'
import { captureHostScreen, injectHostInput } from '../plugins/host-desktop'
import { permissionAllows, type PluginVisionRequest } from '../plugins/runtime'
import { resolveExisting } from '../workspace'
import { pilotAppsStateRoot } from '../pilot-home'
import { probeRelayCapacity } from '../companion/relay-capacity'
import type {
  PluginCreateInput,
  PluginDraftInput,
  PluginDraftInstallInput,
  PluginInstallInput,
  PluginOverview,
  PluginSignaturePolicy,
  ResourceRef,
  ResourceExportResult,
  ResourceImportResult,
} from '../../shared/types'
import type { AgentMessage } from '../../shared/types'

/** 一次应用识别最多等这么久；报告单识别通常 10 秒内回来，超过就是在等死。 */
const APP_VISION_TIMEOUT_MS = 90_000

export function registerCompanionIpc(ctx: IpcContext): void {
  /**
   * 应用识别用宿主当前会话的模型，与 runner.makeClient 同一套取值顺序：
   * 会话选的模型优先，没选就退回 store 能给出的那个。
   *
   * 只读 store、不写会话记录：这是给小程序的一次性识别调用，不该在用户的
   * 历史里留下一条空对话。温度取 0 —— 报告单要的是照抄，不是发挥。
   */
  const runAppVision = async (request: PluginVisionRequest): Promise<{ text: string; model: string }> => {
    const target = ctx.store.sessionModelTarget() ?? ctx.store.reflectModelTarget()
    if (!target) throw new Error('还没有配置可用的模型 API Key，请到设置 → 模型里添加。')
    const client = new DeepSeekClient({
      apiKey: target.apiKey,
      baseUrl: target.baseUrl,
      model: target.model,
      maxOutputTokens: request.maxOutputTokens ?? 1_500,
      temperature: 0,
    })
    const messages: AgentMessage[] = []
    if (request.system) messages.push({ role: 'system', content: request.system })
    messages.push({ role: 'user', content: request.prompt, images: request.images })
    const response = await client.complete({
      messages,
      tools: [],
      signal: AbortSignal.timeout(APP_VISION_TIMEOUT_MS),
    })
    const text = (response.content ?? '').trim()
    if (!text) throw new Error('模型没有返回内容，请换一张更清晰的图再试')
    return { text, model: target.model }
  }

  setAppVisionProvider(runAppVision)
  // 远程桌面插件（remote-desktop）的宿主能力：只在这里注入，插件子进程通过
  // host.call 调到它们，且分别受 host:screen / host:input 授权限制。
  setHostScreenProvider(captureHostScreen)
  setHostInputProvider(injectHostInput)

  /**
   * 插件目录变了：通知界面，同时让常驻的插件宿主重读磁盘。
   *
   * 共享宿主只在第一次用时 load，之后一直活着；少了这一步，刚装好的插件
   * 在手机端会一直显示「没有安装」，直到重启应用。
   */
  const afterPluginChange = async (workspace: string): Promise<void> => {
    ctx.broadcast({ type: 'plugins.changed', workspacePath: workspace })
    await reloadSharedPluginHosts()
  }

  /**
   * 插件 / 应用操作的作用域根。
   *
   * 应用跟人走（应用目录 `~/.pilot/apps`，授权在 `~/.pilot/plugins`），所以应用页
   * 在没有打开任何工作区时也会调这些通道。以前一律 `resolveExisting(path, '.')`：
   * 空串会被解析成**进程 cwd**，应用页就跑去扫 cwd 下的 `.pilot`，甚至把授权写进去。
   * 现在空路径落到应用宿主根（`~/.pilot` 的父目录，即用户主目录），与
   * `sharedAppHost()` 用的是同一个根；非空路径照旧校验是否存在。
   */
  const scopeFor = async (path: unknown): Promise<string> => {
    const raw = String(path ?? '').trim()
    if (!raw) {
      const root = pilotAppsStateRoot()
      if (!root) throw new Error('拿不到用户主目录，应用目录无法定位')
      return root
    }
    await resolveExisting(raw, '.')
    return raw
  }

  ctx.handle('pilot:companion-status', () => {
    if (!ctx.companion) throw new Error('手机连接尚未初始化')
    return ctx.companion.status()
  })

  ctx.handle('pilot:companion-enabled', async (enabled: boolean) => {
    if (!ctx.companion) throw new Error('手机连接尚未初始化')
    // 「手机连接」与「网页服务」共用同一个服务实例：开关注入 mode control，
    // 由它跟设置里的端口合并后再决定启停（`pilot serve` 没有这个对象）。
    return ctx.companionMode
      ? ctx.companionMode.setPhoneEnabled(enabled === true)
      : ctx.companion.setEnabled(enabled === true)
  })

  ctx.handle('pilot:companion-relay', async (url: unknown) => {
    if (!ctx.companion) throw new Error('手机连接尚未初始化')
    return ctx.companion.setRelayUrl(typeof url === 'string' ? url : '')
  })

  // 中继的公开容量（还能开多少条通道）。不依赖 companion 是否初始化：用户还
  // 没打开手机连接时也要能在列表里看到官方中继有多少空闲位。
  ctx.handle('pilot:relay-capacity', async (url: unknown) => {
    return probeRelayCapacity(typeof url === 'string' ? url : undefined)
  })

  ctx.handle('pilot:companion-pairing', async () => {
    if (!ctx.companion) throw new Error('手机连接尚未初始化')
    return ctx.companion.createPairing()
  })

  ctx.handle(
    'pilot:companion-pair-decision',
    (requestId: unknown, approved: unknown, role: unknown) => {
      if (!ctx.companion) throw new Error('手机连接尚未初始化')
      // 角色只对浏览器直连申请有效，且必须是审批页明确选的；其它值一律当成客户机。
      const granted = role === 'host' ? 'host' : role === 'client' ? 'client' : undefined
      return ctx.companion.resolvePairing(String(requestId ?? ''), approved === true, granted)
    },
  )

  ctx.handle('pilot:companion-revoke', async (phoneId: string) => {
    if (!ctx.companion) throw new Error('手机连接尚未初始化')
    return ctx.companion.revoke(phoneId)
  })

  ctx.handle('pilot:companion-local-url', () => ctx.companion?.localUrl() ?? '')

  ctx.handle('pilot:companion-roots', () => ctx.store.phoneRoots())

  ctx.handle('pilot:companion-root-add', async (path: string) => {
    return ctx.store.addPhoneRoot(String(path || ''))
  })

  // 本机权限自检：手机连接弹窗里的「本机权限与授权」区块。
  ctx.handle('pilot:local-permissions', () => listLocalPermissions())
  ctx.handle('pilot:local-permission-open', (id: unknown) => {
    if (!isLocalPermissionId(id)) throw new Error('未知的权限项')
    return openLocalPermission(id)
  })

  ctx.handle('pilot:companion-root-remove', async (path: string) => {
    return ctx.store.removePhoneRoot(String(path || ''))
  })

  ctx.handle('pilot:companion-app-qr', async () => {
    if (!ctx.companion) throw new Error('手机连接尚未初始化')
    return ctx.companion.appQr()
  })


  // ── Plugin market and plugin assistant ────────────────────────────────────
  // Every handler resolves the workspace first, so a stale renderer path cannot
  // make the main process write into an unrelated directory.
  ctx.handle('pilot:plugins-overview', async (path: string) => {
    return pluginOverview(await scopeFor(path))
  })

  ctx.handle('pilot:app-preview', async (
    workspace: string,
    id: string,
    options?: { title?: string; external?: boolean },
  ) => {
    const scope = await scopeFor(workspace)
    const theme = ctx.store.settingsView().theme
    const url = await openAppPreview(
      scope,
      { id: String(id ?? ''), title: String(options?.title ?? id ?? '') },
      { theme, external: options?.external === true },
    )
    return { url, external: options?.external === true }
  })

  ctx.handle('pilot:app-preview-close', async (id: string) => {
    await closeAppPreview(String(id ?? ''))
    return true
  })

  // ── 应用 logo ────────────────────────────────────────────────────────
  // 「小程序都需要设置 logo」：以前只能手改 app.json 的 icon，写错才在应用
  // 打开时发现。这里补齐两条写入口——写字（emoji / 短词）与选图片。
  // 只动 app.json 的 icon 键；签名覆盖的是 plugin.json 与入口，不受影响。
  ctx.handle('pilot:app-icon-set', async (path: string, id: string, icon: string) => {
    const workspace = await scopeFor(path)
    await setAppIcon(workspace, String(id ?? ''), String(icon ?? ''))
    await afterPluginChange(workspace)
    return pluginOverview(workspace)
  })

  // ── 应用绑定链接 ──────────────────────────────────────────────────
  // 一个应用可以直接是一个 H5 / 网关地址：绑了链接，手机端应用入口与桌面端
  // 「打开」都直达它，不必把页面搬进应用目录。只动 app.json 的 url 一个键。
  ctx.handle('pilot:app-url-set', async (path: string, id: string, url: string) => {
    const workspace = await scopeFor(path)
    await setAppUrl(workspace, String(id ?? ''), String(url ?? ''))
    await afterPluginChange(workspace)
    return pluginOverview(workspace)
  })

  ctx.handle(
    'pilot:app-icon-pick',
    async (path: string, id: string): Promise<PluginOverview | null> => {
      const workspace = await scopeFor(path)
      const options = {
        title: '选择应用 logo 图片',
        properties: ['openFile' as const],
        filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'svg', 'webp'] }],
      }
      const picked = ctx.mainWindow
        ? await dialog.showOpenDialog(ctx.mainWindow, options)
        : await dialog.showOpenDialog(options)
      if (picked.canceled || !picked.filePaths[0]) return null
      await setAppIconImage(workspace, String(id ?? ''), picked.filePaths[0])
      await afterPluginChange(workspace)
      return pluginOverview(workspace)
    },
  )

  ctx.handle('pilot:plugin-pick-dir', async (title?: string) => {
    if (!ctx.mainWindow) return null
    const result = await dialog.showOpenDialog(ctx.mainWindow, {
      title: typeof title === 'string' && title ? title : '选择插件创建目录',
      buttonLabel: '使用此目录',
      properties: ['openDirectory', 'createDirectory'],
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })

  // ── 插件 / 应用的导入导出 ──────────────────────────────────────────
  // 以前只有「从目录安装」：带走自己做的一条要自己进 .pilot 翻目录，从别人那里
  // 拿一条要先解压再去选目录。这里补上 zip 的导出与导入，条目由渲染层勾选。
  ctx.handle(
    'pilot:resource-export',
    async (
      path: string,
      items: ResourceRef[],
      kind?: string,
    ): Promise<ResourceExportResult | null> => {
      const workspace = await scopeFor(path)
      const refs = (Array.isArray(items) ? items : []).filter((item) => item && item.id)
      if (refs.length === 0) throw new Error('请先勾选要导出的条目')
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
      const suffix = kind === 'app' ? 'apps' : kind === 'plugin' ? 'plugins' : 'resources'
      const name = refs.length === 1 ? `${refs[0]!.id}` : `${suffix}-${refs.length}`
      const options = {
        title: '导出为资源包',
        defaultPath: join(app.getPath('documents'), `${name}-${stamp}.zip`),
        filters: [{ name: '资源包', extensions: ['zip'] }],
      }
      const picked = ctx.mainWindow
        ? await dialog.showSaveDialog(ctx.mainWindow, options)
        : await dialog.showSaveDialog(options)
      if (picked.canceled || !picked.filePath) return null
      return exportResources({ workspace, items: refs, targetPath: picked.filePath })
    },
  )

  ctx.handle(
    'pilot:resource-import',
    async (path: string, force?: boolean): Promise<ResourceImportResult | null> => {
      const workspace = await scopeFor(path)
      const options: OpenDialogOptions = {
        title: '导入插件或应用（zip 资源包，或直接选目录）',
        defaultPath: app.getPath('documents'),
        // 与技能导入一致：文件与目录同框，Windows 上两种都能选。
        properties: ['openFile', 'openDirectory'],
        filters: [{ name: '资源包', extensions: ['zip'] }],
      }
      const picked = ctx.mainWindow
        ? await dialog.showOpenDialog(ctx.mainWindow, options)
        : await dialog.showOpenDialog(options)
      if (picked.canceled || picked.filePaths.length === 0) return null
      const result = await importResourcePack({
        workspace,
        sourcePath: picked.filePaths[0]!,
        ...(force === true ? { force: true } : {}),
      })
      await afterPluginChange(workspace)
      return result
    },
  )

  ctx.handle('pilot:plugin-create', async (input: PluginCreateInput) => {
    if (!input || typeof input !== 'object') throw new Error('缺少创建参数')
    const kind = input.kind === 'app' ? 'app' : 'plugin'
    // 应用落在全局 `~/.pilot/apps/<id>`，与工作区无关；插件才需要工作区。
    // 渲染层传了路径就校验并采用它，否则退回活动工作区（应用允许两者都没有）。
    let workspace = ctx.store.activeWorkspace() ?? undefined
    if (input.workspacePath) {
      workspace = await scopeFor(input.workspacePath)
    }
    // The target directory is outside the workspace by design (the user picks
    // it), so it is validated by createPlugin itself: id pattern, empty target.
    const created = await createPlugin({
      workspace,
      kind,
      targetDir: String(input.targetDir ?? ''),
      id: String(input.id ?? ''),
      name: String(input.name ?? ''),
      description: String(input.description ?? ''),
      template: input.template ?? (kind === 'app' ? 'app' : 'http'),
      // 不转这一项，网页应用会被静默生成成小程序（模板路径就分叉在这里）。
      appType: kind === 'app' && input.appType === 'web' ? 'web' : 'mini',
      sign: input.sign === true,
    })
    if (workspace) await afterPluginChange(workspace)
    return created
  })

  ctx.handle('pilot:plugin-install', async (path: string, input: PluginInstallInput) => {
    const workspace = await scopeFor(path)
    if (!input || typeof input !== 'object') throw new Error('缺少导入参数')
    const result = await installPlugin({
      workspace,
      sourceDir: String(input.sourceDir ?? ''),
      trust: input.trust === true,
      publicKey: input.publicKey ? String(input.publicKey) : undefined,
      force: input.force === true,
      label: input.label ? String(input.label) : undefined,
    })
    await afterPluginChange(workspace)
    return result
  })

  ctx.handle('pilot:plugin-install-market', async (path: string, id: string) => {
    const workspace = await scopeFor(path)
    const result = await installMarketPlugin(workspace, String(id ?? ''))
    await afterPluginChange(workspace)
    return result
  })

  ctx.handle('pilot:plugin-install-builtin', async (path: string, id: string, kind?: string, update?: boolean) => {
    const workspace = await scopeFor(path)
    const result = await installBuiltinPlugin(workspace, String(id ?? ''), {
      ...(kind === 'app' ? { kind: 'app' as const } : {}),
      ...(update === true ? { update: true } : {}),
    })
    await afterPluginChange(workspace)
    return result
  })

  // ── Conversational plugin authoring ──────────────────────────────────────
  // The model writes code, so this reuses the session model (same one the agent
  // runs on) and returns a draft only: nothing touches the disk until the user
  // presses “write and enable”.
  ctx.handle('pilot:plugin-draft', async (path: string, input: PluginDraftInput) => {
    await resolveExisting(path, '.')
    if (!input || typeof input !== 'object') throw new Error('缺少插件需求')
    const target = ctx.store.sessionModelTarget() ?? ctx.store.reflectModelTarget()
    if (!target) throw new Error('还没有配置可用的模型 API Key，请到设置 → 模型里添加。')
    const client = new DeepSeekClient({
      apiKey: target.apiKey,
      baseUrl: target.baseUrl,
      model: target.model,
      maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS,
      temperature: 0.3,
    })
    return draftPlugin(
      { prompt: String(input.prompt ?? ''), history: input.history, id: input.id },
      {
        workspace: path,
        modelLabel: target.model,
        complete: async (messages, signal) => {
          const response = await client.complete({ messages, tools: [], signal })
          return response.content ?? ''
        },
      },
    )
  })

  ctx.handle('pilot:plugin-draft-install', async (path: string, input: PluginDraftInstallInput) => {
    await resolveExisting(path, '.')
    if (!input || typeof input !== 'object') throw new Error('缺少插件草稿')
    const result = await installDraftPlugin(path, {
      id: String(input.id ?? ''),
      manifestJson: String(input.manifestJson ?? ''),
      entry: String(input.entry ?? ''),
      enable: input.enable !== false,
      sign: input.sign === true,
      readme: input.readme ? String(input.readme) : undefined,
    })
    await afterPluginChange(path)
    return result
  })

  ctx.handle('pilot:plugin-remove', async (path: string, id: string) => {
    const workspace = await scopeFor(path)
    await removePlugin(workspace, String(id ?? ''))
    await afterPluginChange(workspace)
    return pluginOverview(workspace)
  })

  ctx.handle('pilot:plugin-enabled', async (path: string, id: string, enabled: boolean) => {
    const workspace = await scopeFor(path)
    await setPluginEnabled(workspace, String(id ?? ''), enabled === true)
    await afterPluginChange(workspace)
    return pluginOverview(workspace)
  })

  ctx.handle('pilot:plugin-config', async (path: string, id: string, config: Record<string, unknown>) => {
    const workspace = await scopeFor(path)
    await setPluginConfig(workspace, String(id ?? ''), config ?? {})
    await afterPluginChange(workspace)
    return pluginOverview(workspace)
  })

  /**
   * 调一个插件自己声明的 HTTP 路由，给界面上的状态面板取数据（目前只有内置的
   * 内网穿透插件用：`GET status` 看通道与端口授权状态，`POST reconnect` 立刻重连）。
   *
   * 只放行清单里声明过的路由，并照抄外部 HTTP 桥的权限判断：界面这一端已经
   * 是登录用户，所以不再要会话令牌，但插件没被授予的权限依旧不放行——否则界面
   * 面板就成了绕过授权直接调插件路由的后门。
   */
  ctx.handle('pilot:plugin-route', async (
    path: string,
    id: string,
    method: string,
    route: string,
  ) => {
    const workspace = await scopeFor(path)
    const pluginId = String(id ?? '')
    const httpMethod = String(method ?? '').toUpperCase()
    const routePath = String(route ?? '').replace(/^\/+/, '')
    const host = sharedUserPluginHost(workspace)
    if (!host) throw new Error('插件宿主还没有初始化')
    const status = await host.status()
    const plugin = status.plugins.find((item) => item.id === pluginId && item.kind === 'plugin')
    if (!plugin) throw new Error(`没有安装插件 ${pluginId}`)
    // 没启用就直说，不去走 activate——否则为了画一个面板反而把插件进程拉起来。
    if (!plugin.enabled) throw new Error(`插件 ${pluginId} 还没有启用`)
    const declared = plugin.routes.find(
      (item) => item.method === httpMethod && item.path === routePath,
    )
    if (!declared) throw new Error(`插件 ${pluginId} 没有声明 ${httpMethod} ${routePath}`)
    if (declared.permission && !permissionAllows(plugin.granted, declared.permission)) {
      throw new Error(`插件 ${pluginId} 还没有被授予权限 ${declared.permission}`)
    }
    const result = await host.request(pluginId, {
      route: { method: httpMethod, path: routePath },
      session: null,
      body: null,
      query: {},
    })
    const body = result.body && typeof result.body === 'object' ? (result.body as Record<string, unknown>) : null
    if (result.status >= 400) {
      const message = body && typeof body.error === 'string' ? body.error : `插件返回 ${result.status}`
      throw new Error(message)
    }
    return result.body
  })

  ctx.handle('pilot:plugin-sign', async (path: string, id: string) => {
    const workspace = await scopeFor(path)
    const { signature } = await signInstalledPlugin(workspace, String(id ?? ''))
    await afterPluginChange(workspace)
    return signature
  })

  ctx.handle('pilot:plugin-trust', async (path: string, publicKey: string, label?: string) => {
    const workspace = await scopeFor(path)
    await trustPublicKey(workspace, String(publicKey ?? ''), label ? String(label) : undefined)
    await afterPluginChange(workspace)
    return pluginOverview(workspace)
  })

  ctx.handle('pilot:plugin-untrust', async (path: string, keyId: string) => {
    const workspace = await scopeFor(path)
    await untrustPublicKey(workspace, String(keyId ?? ''))
    await afterPluginChange(workspace)
    return pluginOverview(workspace)
  })

  ctx.handle('pilot:plugin-policy', async (path: string, policy: PluginSignaturePolicy) => {
    const workspace = await scopeFor(path)
    await setSignaturePolicy(workspace, policy)
    await afterPluginChange(workspace)
    return pluginOverview(workspace)
  })

  ctx.handle('pilot:plugin-reveal', async (dir: string) => {
    const target = resolve(String(dir ?? ''))
    if (!existsSync(target)) throw new Error('目录不存在')
    shell.showItemInFolder(target)
  })
}
