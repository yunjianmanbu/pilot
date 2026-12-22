import { useCallback, useEffect, useState } from 'react'
import type {
  AppSpecType,
  PluginOverview,
  PluginRecordView,
  PluginTemplateId,
  WorkspaceSummary,
} from '../../../shared/types'
import {
  CheckIcon,
  FolderIcon,
  LayersIcon,
  PilotLogo,
  PlusIcon,
  PlugIcon,
  RefreshIcon,
  TrashIcon,
} from '../icons'
import { t } from '../i18n'
import { PluginConfigForm } from './PluginConfigForm'
import { appChatPrompt, type AppChatTarget } from '../../../shared/app-chat'

/** logo 底色：按 id 哈希取一个固定值，同一应用在列表、内置浏览器、手机端颜色一致。 */
const LOGO_TINTS = ['#3b82f6', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981', '#06b6d4']

function logoColor(id: string): string {
  let hash = 0
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0
  }
  return LOGO_TINTS[hash % LOGO_TINTS.length] ?? '#3b82f6'
}

/**
 * logo 只关心这四样：稳定配色用的 id、名字兜底、app.json 里的 icon 以及图片数据。
 * 已安装的应用（PluginRecordView）和还没装的内置应用（PluginBuiltinItem）都遵它。
 */
export interface LogoSubject {
  id: string
  name?: string
  app?: { title?: string; icon?: string; iconData?: string } | null
}

/**
 * 应用卡片上的 logo 方块：app.json 里写了图片就画图片，写了 emoji/短词就画字，
 * 什么都没写就画名字首字——「小程序都需要设置 logo」不应该变成「没设就空白」。
 */
export function AppLogo({ app, size = 34 }: { app: LogoSubject; size?: number }) {
  const icon = app.app?.icon ?? ''
  const iconData = app.app?.iconData ?? ''
  const label = app.app?.title || app.name || app.id
  const glyph = icon ? Array.from(icon).slice(0, 4).join('') : Array.from(label)[0] || '?'
  const color = logoColor(app.id)
  return (
    <span
      aria-hidden="true"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        flex: '0 0 auto',
        borderRadius: Math.round(size / 2.4),
        overflow: 'hidden',
        background: iconData ? 'transparent' : `${color}1f`,
        color,
        fontSize: Math.round(size * 0.52),
        fontWeight: 600,
        lineHeight: 1,
      }}
    >
      {iconData ? (
        <img src={iconData} alt="" width={size} height={size} style={{ objectFit: 'cover' }} />
      ) : (
        glyph
      )}
    </span>
  )
}

/**
 * 「小程序都需要设置 logo」：app.json 里既没写文字 icon 也没写图片时，卡片上要
 * 明说一句，并把「设 logo」提成主按钮——首字方块只是兜底，不能让人以为已经设好。
 */
export function needsAppLogo(app: LogoSubject): boolean {
  if (!app.app) return false
  return !(app.app.icon || app.app.iconData)
}

/** 一键可选的常用 logo：省得用户为了一个方块去翻 emoji 输入法。 */
const LOGO_SUGGESTIONS = ['📒', '💳', '🩺', '📋', '🗂️', '🧾', '📅', '🏥']

/**
 * 应用面板。
 *
 * 应用与插件是两类东西，这里不共用「插件」那张页：插件扩展客户端自己的
 * 能力（工具、路由、身份），装完是给这个客户端用的；应用是一套独立业务，
 * 目录在 `~/.pilot/apps/<id>`（跟人走、不跟工作区走），有自己的 `app.json` 与业务数据。
 *
 * 应用分两种类型，区别只在页面画在哪：
 * - 小程序：页面由 `app.json` 描述，手机端与内置浏览器按同一份声明渲染；
 * - 网页应用：自带 HTML（`web/` 目录），在电脑浏览器或内置浏览器里打开。
 * 两者调业务逻辑走同一条 `/call`，所以「在哪儿看」是唯一需要用户关心的差异。
 *
 * 数据源仍是 `plugins.overview()`：一次调用返回插件与应用两份列表，
 * 装/启用/删除走的也是同一套签名与授权，不存在第二套安全边界。
 */

function emptyOverview(workspace: string): PluginOverview {
  return {
    workspace,
    pluginsDir: '',
    appsDir: '',
    plugins: [],
    apps: [],
    invalid: [],
    market: [],
    builtin: [],
    builtinApps: [],
    trustedKeys: [],
    policy: 'warn',
    templates: [],
    appTemplates: [],
    maxPlugins: 16,
  }
}

export function AppsPanel({
  workspace,
  onAsk,
  onOpenWorkspace,
  onChatWithApp,
}: {
  workspace: WorkspaceSummary | null
  /** 把一句提示词丢进对话：应用页面结构交给模型改。 */
  onAsk?: (prompt: string) => void
  /** 把某个应用目录当作独立工作区打开（应用本身就是一套业务，不需要寄生在别人的工作区里）。 */
  onOpenWorkspace?: (path: string, name?: string) => void
  /**
   * 「用 Pilot 改造」：以应用目录为工作区建一个新会话，并把改造提示词预填进去。
   * 与 onAsk 的区别是 onAsk 只会把文字塞进当前会话，应用目录并不是那个会话的
   * 工作区，模型读不到 app.json；这里必须先切工作区。
   */
  onChatWithApp?: (target: AppChatTarget) => void
}) {
  /**
   * 应用的作用域：应用装在 `~/.pilot/apps`，所以这里**不要求**有工作区。
   * 没有工作区时传空串，主进程会把它落到应用宿主根；有工作区时传它的路径，
   * 兼容「在某个工作区里看应用」的老行为。
   */
  const scope = workspace?.path ?? ''
  const [overview, setOverview] = useState<PluginOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // 新建应用：目录由系统定（`~/.pilot/apps/<id>`），用户只填 id 与名字，
  // 免得「选目录」这一步又把人带回插件那套流程。
  const [appId, setAppId] = useState('')
  const [appName, setAppName] = useState('')
  const [appDescription, setAppDescription] = useState('')
  /**
   * 场景模板：名录 / 待办 / 库存 / 巡检打卡 / 预约 / 借还 / 随访 / 收支 / 排班 / 报修 /
   * 到期提醒 / 欠款对账 / 访客登记 / 抄表读数 / 排队叫号 / 考勤打卡，加基础记录本，
   * 共十六套；列表由主进程的 `appTemplates` 给出，新增模板不用改这里
   * （选型说明见 `docs/mini-app-templates.md`）。
   * 选中之后 logo 与说明自动跟着变，用户只填 id 和名字就能生成一套能用的应用。
   */
  const [appTemplate, setAppTemplate] = useState<PluginTemplateId>('app')
  const [appType, setAppType] = useState<AppSpecType>('mini')
  /** 新建时就给一个 logo：应用一出现在列表、手机端和内置浏览器里，它就应该有脸。 */
  const [appIcon, setAppIcon] = useState('📒')
  const [signOnCreate, setSignOnCreate] = useState(true)
  const [createdDir, setCreatedDir] = useState('')
  /** 勾选导出的应用 id；空表示不挑，导出全部。 */
  const [selected, setSelected] = useState<string[]>([])
  const [packBusy, setPackBusy] = useState('')
  /** 正在设置 logo 的应用；非空时弹出 logo 对话框。 */
  const [iconApp, setIconApp] = useState<PluginRecordView | null>(null)
  const [iconText, setIconText] = useState('')
  const [iconBusy, setIconBusy] = useState(false)
  const [iconError, setIconError] = useState('')
  /** 正在绑定链接的应用；非空时弹出链接对话框。 */
  const [urlApp, setUrlApp] = useState<PluginRecordView | null>(null)
  const [urlText, setUrlText] = useState('')
  const [urlBusy, setUrlBusy] = useState(false)
  const [urlError, setUrlError] = useState('')

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError('')
    try {
      setOverview(await window.pilot.plugins.overview(scope))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [scope])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const data = overview ?? emptyOverview(scope)

  const act = async (key: string, run: () => Promise<void>): Promise<void> => {
    setBusy(key)
    setError('')
    setNotice('')
    try {
      await run()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy('')
    }
  }

  const install = async (id: string, update = false): Promise<void> => {
    await act(`builtin:${id}`, async () => {
      // kind=app 让 studio 从 builtin-apps 取源、落到 ~/.pilot/apps/<id>。
      await window.pilot.plugins.installBuiltin(scope, id, 'app', update)
      setNotice(
        update
          ? t("已更新 {v1} 到当前版本，授权保持不变。", { v1: id })
          : t("已安装应用 {v1}，启用后可在手机端打开。", { v1: id }),
      )
      await refresh()
    })
  }

  const importDir = async (): Promise<void> => {
    const picked = await window.pilot.plugins.pickDir(t("选择应用目录（里面有 app.json 和 plugin.json）"))
    if (!picked) return
    await act('import', async () => {
      const result = await window.pilot.plugins.install(scope, { sourceDir: picked })
      const next = await window.pilot.plugins.overview(scope)
      setOverview(next)
      // 目录里没有 app.json 的话 studio 会当插件装，这里明确说出来，
      // 否则用户会以为装成功了却在应用页找不到它。
      if (!next.apps.some((app) => app.id === result.id)) {
        setError(
          t("{v1} 里没有 app.json，它被当作插件装到了插件页。应用必须自带 app.json 页面描述。", {
            v1: result.id,
          }),
        )
        return
      }
      setNotice(t("已导入应用 {v1}，启用后可在手机端打开。", { v1: result.id }))
    })
  }

  const create = async (): Promise<void> => {
    await act('create', async () => {
      const result = await window.pilot.plugins.create({
        kind: 'app',
        workspacePath: scope,
        // 应用不需要用户选目录：createPlugin 会落到 ~/.pilot/apps/<id>。
        targetDir: '',
        id: appId.trim(),
        name: appName.trim(),
        description: appDescription.trim(),
        template: appTemplate,
        appType,
        sign: signOnCreate,
      })
      setCreatedDir(result.dir)
      // 生成完直接启用：用户要的是「创建后就能在内置浏览器里预览」，
      // 再让「先点启用、再点打开」多一步只会让人以为没生成成功。
      let next = await window.pilot.plugins.setEnabled(scope, result.id, true)
      // 模板自带 📒，用户填了别的就覆盖成他填的那个；失败不该让刚建好的应用看起来没建成。
      const logo = appIcon.trim()
      if (logo && logo !== '📒') {
        try {
          next = await window.pilot.plugins.setAppIcon(scope, result.id, logo)
        } catch (reason) {
          setError(
            t('应用建好了，但 logo 没设上：{v1}', {
              v1: reason instanceof Error ? reason.message : String(reason),
            }),
          )
        }
      }
      setOverview(next)
      setNotice(
        t("已生成应用「{v1}」并启用，点「打开」就能在内置浏览器里预览。目录 {v2}。", {
          v1: appName.trim(),
          v2: result.dir,
        }),
      )
      setAppId('')
      setAppName('')
      setAppDescription('')
      setAppIcon('📒')
    })
  }

  /** 在内置浏览器里打开（两种类型都支持）。 */
  const open = async (app: PluginRecordView): Promise<void> => {
    await act(`open:${app.id}`, async () => {
      await window.pilot.plugins.preview(scope, app.id, { title: app.name })
      setNotice(t("已在内置浏览器里打开 {v1}。", { v1: app.name }))
    })
  }

  /** 交给系统浏览器；网页应用平时就这样用。 */
  const openExternal = async (app: PluginRecordView): Promise<void> => {
    await act(`open-external:${app.id}`, async () => {
      await window.pilot.plugins.preview(scope, app.id, {
        title: app.name,
        external: true,
      })
      setNotice(t("已在浏览器里打开 {v1}。", { v1: app.name }))
    })
  }

  const toggle = async (app: PluginRecordView): Promise<void> => {
    await act(`toggle:${app.id}`, async () => {
      setOverview(await window.pilot.plugins.setEnabled(scope, app.id, !app.enabled))
    })
  }

  /** 交给对话：面板里改不动页面结构，就让模型读目录后改。 */
  const chatTarget = (app: PluginRecordView): AppChatTarget => ({
    id: app.id,
    name: app.name,
    type: app.app ? app.app.type : null,
    dir: app.dir,
  })

  const askAi = (app: PluginRecordView): void => {
    const target = chatTarget(app)
    // 有 onChatWithApp 时真正切到应用目录并新建会话；只拿到 onAsk 的调用方
    // （比如别的面板复用这张卡片）退化成把同一段开场白塞进当前输入框。
    if (onChatWithApp) {
      onChatWithApp(target)
      return
    }
    onAsk?.(appChatPrompt(target))
  }

  const toggleSelect = (id: string): void => {
    setSelected((previous) =>
      previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id],
    )
  }

  /**
   * 导出勾选的应用（没勾就全部）成一个 zip，带 pack.json 清单。
   *
   * 只带应用自己的目录（清单、页面、代码）。业务数据在 `~/.pilot/plugins/.state/<id>`，
   * 打包时故意跳过：那是这台机器的运行时状态，带到别的机器只会变成一份对不上的旧数据。
   */
  const exportPack = async (): Promise<void> => {
    const ids = selected.length > 0 ? selected : data.apps.map((app) => app.id)
    if (ids.length === 0) return
    setPackBusy('export')
    setError('')
    setNotice('')
    try {
      const result = await window.pilot.plugins.exportPack(
        scope,
        ids.map((id) => ({ kind: 'app' as const, id })),
        'app',
      )
      if (!result) return
      setNotice(
        t('已导出 {v1} 个应用到 {v2}（{v3} KB）', {
          v1: result.count,
          v2: result.path,
          v3: Math.max(1, Math.round(result.bytes / 1024)),
        }),
      )
      if (result.skipped.length > 0) {
        setError(
          t('有 {v1} 个条目没带上：{v2}', {
            v1: result.skipped.length,
            v2: result.skipped.slice(0, 3).join('；'),
          }),
        )
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setPackBusy('')
    }
  }

  /** 导入别人的应用包（zip 或目录）；同名冲突不自动覆盖。 */
  const importPack = async (force = false): Promise<void> => {
    setPackBusy('import')
    setError('')
    setNotice('')
    try {
      const result = await window.pilot.plugins.importPack(scope, force)
      if (!result) return
      const next = await window.pilot.plugins.overview(scope)
      setOverview(next)
      const apps = result.imported.filter((item) => item.kind === 'app')
      const plugins = result.imported.length - apps.length
      setNotice(
        apps.length > 0
          ? t('已导入 {v1} 个应用（{v2}）', {
              v1: apps.length,
              v2: apps.map((item) => item.id).join('、'),
            })
          : t('这个包里没有应用，{v1} 个插件请到「插件」页查看', { v1: plugins }),
      )
      if (result.failed.length > 0) {
        setError(
          t('{v1} 条没导进来：{v2}', {
            v1: result.failed.length,
            v2: result.failed
              .slice(0, 3)
              .map((item) => `${item.source}：${item.error}`)
              .join('；'),
          }),
        )
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setPackBusy('')
    }
  }

  const remove = async (app: PluginRecordView): Promise<void> => {
    if (!window.confirm(t("删除应用「{v1}」及其数据目录？这个操作不可撤销。", { v1: app.name })))
      return
    await act(`remove:${app.id}`, async () => {
      setOverview(await window.pilot.plugins.remove(scope, app.id))
      setNotice(t("已删除 {v1}。", { v1: app.name }))
    })
  }

  /**
   * logo 设置：`app.json` 的 `icon` 要么是一两个 emoji / 短词，要么是应用目录
   * 里的图片文件名。图片不是敲出来的，所以入口分两半：输文字，或选一张图
   * 由主进程拷进应用目录。
   */
  const openIconEditor = (app: PluginRecordView): void => {
    const icon = app.app?.icon ?? ''
    setIconApp(app)
    // 已经是图片文件名就不往输入框里预填，免得把 "icon.png" 当文字存回去。
    setIconText(/\.(png|jpe?g|svg|webp)$/i.test(icon) ? '' : icon)
    setIconError('')
  }

  const saveIcon = async (value: string): Promise<void> => {
    if (!iconApp) return
    setIconBusy(true)
    setIconError('')
    try {
      setOverview(await window.pilot.plugins.setAppIcon(scope, iconApp.id, value))
      setNotice(t("已更新「{v1}」的 logo。", { v1: iconApp.name }))
      setIconApp(null)
    } catch (reason) {
      setIconError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setIconBusy(false)
    }
  }

  /** 绑定链接对话框：输一个 http(s) 地址，手机端与「打开」都直达它。 */
  const openUrlEditor = (app: PluginRecordView): void => {
    setUrlApp(app)
    setUrlText(app.app?.url ?? '')
    setUrlError('')
  }

  const saveUrl = async (value: string): Promise<void> => {
    if (!urlApp) return
    setUrlBusy(true)
    setUrlError('')
    try {
      setOverview(await window.pilot.plugins.setAppUrl(scope, urlApp.id, value))
      setNotice(
        value
          ? t("已把「{v1}」绑定到链接。", { v1: urlApp.name })
          : t("已解除「{v1}」的链接绑定。", { v1: urlApp.name }),
      )
      setUrlApp(null)
    } catch (reason) {
      setUrlError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setUrlBusy(false)
    }
  }

  const pickIconImage = async (): Promise<void> => {
    if (!iconApp) return
    setIconBusy(true)
    setIconError('')
    try {
      const next = await window.pilot.plugins.pickAppIcon(scope, iconApp.id)
      // null = 用户取消了文件选择，对话框留着让他接着选或改填文字。
      if (!next) return
      setOverview(next)
      setNotice(t("已用所选图片作为「{v1}」的 logo。", { v1: iconApp.name }))
      setIconApp(null)
    } catch (reason) {
      setIconError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setIconBusy(false)
    }
  }

  return (
    <div className="page panel-page plugins-page unified-page">
      <div className="page-head">
        <div>
          <div className="page-eyebrow">
            <LayersIcon width={13} height={13} />
            {t("独立业务")}
          </div>
          <h1>{t("应用")}</h1>
          <p>
            {t("应用承载一套独立业务，不是客户端的功能扩展。分两种：小程序由 app.json 描述页面，手机端和内置浏览器都能打开；网页应用自带 HTML，在浏览器或内置浏览器里打开。应用跟人走，装一次所有工作区都能用，位置固定为 {v1}。", {
              v1: '~/.pilot/apps/<id>/',
            })}
          </p>
        </div>
        <div className="stat-strip">
          <div className="stat">
            <strong>{data.apps.length}</strong>
            <span>{t("个已安装")}</span>
          </div>
          <div className="stat">
            <strong>{data.apps.filter((app) => app.enabled).length}</strong>
            <span>{t("个已启用")}</span>
          </div>
        </div>
      </div>

      {/* 工具栏分两组：左边是「找到 / 拿来」（目录与导入），右边是「打包 / 重读」。
          五个按钮原先平铺在一起，主次不分，也和插件页那种「左字段 + 右按钮组」的
          构图对不上；分组后两边都是 8px 间隔、中间自动留白。 */}
      <div className="unified-toolbar plugins-toolbar">
        <div className="plugins-toolbar-group">
        <button
          type="button"
          className="button ghost"
          onClick={() => void window.pilot.plugins.reveal(data.appsDir)}
        >
          <FolderIcon width={14} height={14} />
          {t("打开应用目录")}
        </button>
        <button
          type="button"
          className="button ghost"
          disabled={busy === 'import'}
          onClick={() => void importDir()}
        >
          <PlusIcon width={14} height={14} />
          {busy === 'import' ? t("导入中…") : t("导入应用目录")}
        </button>
        </div>
        <div className="plugins-toolbar-group plugins-toolbar-group-end">
        <button
          type="button"
          className="button ghost"
          disabled={packBusy !== '' || data.apps.length === 0}
          onClick={() => void exportPack()}
          title={
            selected.length > 0
              ? t("只导出勾选的 {v1} 个应用（app.json 与页面代码）", { v1: selected.length })
              : t(
                  "把全部应用打成一个 zip（带 pack.json 清单），另一台机器用「导入资源包」就能装。注意：业务数据在 ~/.pilot/plugins/.state，不随包带走。",
                )
          }
        >
          {packBusy === 'export'
            ? t("导出中…")
            : selected.length > 0
              ? t("导出所选 {v1} 个", { v1: selected.length })
              : t("导出全部")}
        </button>
        <button
          type="button"
          className="button ghost"
          disabled={packBusy !== ''}
          onClick={() => void importPack()}
          title={t("选一个 zip 资源包（或应用目录）导入；同名冲突不自动覆盖")}
        >
          {packBusy === 'import' ? t("导入中…") : t("导入资源包")}
        </button>
        <button
          type="button"
          className="button ghost"
          title={t("重新读取应用目录")}
          onClick={() => void refresh()}
          disabled={loading}
        >
          <RefreshIcon width={14} height={14} />
          {t("刷新")}
        </button>
        </div>
      </div>

      <details className="plugins-fold">
        <summary>{t("新建一个应用")}</summary>
        <p className="plugins-fold-note">
          {t("生成一个应用骨架：自己的账本 + 页面。小程序得到 app.json，手机端与内置浏览器都按它渲染；网页应用多一个 web/index.html。目录固定为 ~/.pilot/apps/<id>/（跟人走，所有工作区共用），生成后在这里启用就能预览。")}
        </p>

        <div className="plugins-form">
          <label className="settings-field wide app-template-pick">
            <span className="field-label">{t("模板")}</span>
            <select
              className="text-input"
              value={appTemplate}
              onChange={(event) => {
                const picked = event.target.value as PluginTemplateId
                setAppTemplate(picked)
                const found = overview?.appTemplates.find((item) => item.id === picked)
                // 选一套场景模板就把 logo 和说明一起带过来：用户不用再想
                // 「待办该用什么 emoji」，也不用自己写一句说明。
                if (found) {
                  if (found.icon) setAppIcon(found.icon)
                  if (found.description) setAppDescription(found.description)
                  if (!appName.trim()) setAppName(found.name.replace(/^应用：/, ''))
                }
              }}
            >
              {(overview?.appTemplates ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.icon ? `${item.icon} ${item.name} — ${item.summary}` : `${item.name} — ${item.summary}`}
                </option>
              ))}
            </select>
            <span className="plugins-fold-note">
              {overview?.appTemplates.find((item) => item.id === appTemplate)?.summary ??
                t("选中后生成一套能直接用的应用；想改字段就让 Agent 在这个目录上改。")}
            </span>
          </label>
          <label className="settings-field logo-field">
            <span className="field-label">{t("logo")}</span>
            <input
              className="text-input"
              value={appIcon}
              maxLength={4}
              placeholder="📒"
              title={t("字体 logo 填 1-4 个字（emoji 也行），图片 logo 选一张 png / jpg / svg / webp，不超过 64 KB。")}
              onChange={(event) => setAppIcon(event.target.value)}
            />
          </label>
          <label className="settings-field">
            <span className="field-label">{t("应用 id")}</span>
            <input
              className="text-input"
              value={appId}
              placeholder="my-records"
              onChange={(event) => setAppId(event.target.value)}
            />
          </label>
          <label className="settings-field">
            <span className="field-label">{t("显示名称")}</span>
            <input
              className="text-input"
              value={appName}
              placeholder={t("我的记录本")}
              onChange={(event) => setAppName(event.target.value)}
            />
          </label>
          <label className="settings-field wide">
            <span className="field-label">{t("说明")}</span>
            <textarea
              className="text-input"
              rows={2}
              value={appDescription}
              placeholder={t("一句话说明这个应用解决什么问题")}
              onChange={(event) => setAppDescription(event.target.value)}
            />
          </label>
          <label className="settings-field">
            <span className="field-label">{t("类型")}</span>
            <select
              className="text-input"
              value={appType}
              onChange={(event) => setAppType(event.target.value as AppSpecType)}
            >
              <option value="mini">{t("小程序（手机端与内置浏览器都能打开）")}</option>
              <option value="web">{t("网页应用（浏览器或内置浏览器打开）")}</option>
            </select>
          </label>
          <label className="settings-field">
            <span className="field-label">{t("生成后签名")}</span>
            <span className="plugins-checkbox">
              <input
                type="checkbox"
                checked={signOnCreate}
                onChange={(event) => setSignOnCreate(event.target.checked)}
              />
              {t("在 .keys/ 里生成 ed25519 密钥对并写入 plugin.sig")}
            </span>
          </label>
        </div>

        <div className="plugins-actions">
          <button
            type="button"
            className="button primary"
            disabled={busy === 'create' || !appId.trim() || !appName.trim()}
            onClick={() => void create()}
          >
            {busy === 'create' ? t("生成中…") : t("生成应用")}
          </button>
          {createdDir ? (
            <button
              type="button"
              className="button ghost"
              onClick={() => void window.pilot.plugins.reveal(createdDir)}
            >
              <FolderIcon width={14} height={14} />
              {t("打开生成目录")}
            </button>
          ) : null}
        </div>
      </details>

      {error ? <div className="unified-error plugins-alert">{error}</div> : null}
      {notice ? (
        <div className="unified-notice is-ok">
          <CheckIcon width={13} height={13} /> {notice}
        </div>
      ) : null}

      {data.builtinApps.length ? (
        <>
          <div className="plugins-section-head">
            <h3>{t("随客户端发布的应用")}</h3>
            <span className="plugins-meta">
              <span className="tools-chip ok">{data.builtinApps.length}</span>
            </span>
          </div>
          <div className="plugins-grid">
            {data.builtinApps.map((item) => {
              const working = busy === `builtin:${item.id}`
              return (
                <article className="plugins-card" key={item.id}>
                  <div className="plugins-card-head">
                    <div className="plugins-card-heading">
                      <AppLogo
                        app={{ id: item.id, name: item.name, app: { title: item.name, icon: item.icon, iconData: item.iconData } }}
                        size={28}
                      />
                      <h3>{item.name}</h3>
                    </div>
                    <div className="plugins-meta">
                      <span className="tools-chip">v{item.version}</span>
                      {item.tools.length ? (
                        <span className="tools-chip">
                          {t("{v1} 个工具", { v1: item.tools.length })}
                        </span>
                      ) : null}
                      {item.installed ? (
                        <span className="tools-chip ok">{t("已安装")}</span>
                      ) : null}
                    </div>
                  </div>
                  <p className="plugins-summary">{item.summary}</p>
                  {item.error ? (
                    <div className="unified-error plugins-alert">{item.error}</div>
                  ) : null}
                  <div className="plugins-facts">
                    <div>
                      <span>{t("权限")}</span>
                      <code>
                        {item.permissions.length ? item.permissions.join(', ') : t("无")}
                      </code>
                    </div>
                  </div>
                  <div className="plugins-actions">
                    <button
                      type="button"
                      className="button primary"
                      disabled={working || Boolean(item.error) || (item.installed && !item.outdated)}
                      onClick={() => void install(item.id, item.installed)}
                    >
                      {item.outdated
                        ? working
                          ? t("更新中…")
                          : t("更新")
                        : item.installed
                          ? t("已安装")
                          : working
                            ? t("安装中…")
                            : t("一键安装")}
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
          <div className="tools-note">
            {t("应用随客户端发布，装了就能用；它和插件不一样，启用一次就是全局的——换哪个工作区、手机端，看到的都是同一份。")}
          </div>
        </>
      ) : null}

      {loading && data.apps.length === 0 ? (
        <div className="unified-loading session-loading-view">
          <i className="spinner" />
          <span>{t("读取应用…")}</span>
        </div>
      ) : data.apps.length === 0 ? (
        <div className="unified-empty empty-panel">
          <LayersIcon width={30} height={30} />
          <strong>{t("还没有安装应用")}</strong>
          <span>{t("安装上面的内置应用，或把别人给你的一整个应用目录放进 ~/.pilot/apps/。")}</span>
        </div>
      ) : (
        <div className="tools-list">
          {data.apps.map((app) => (
            <article className="tools-card plugins-card" key={app.id}>
              <div className="tools-card-head">
                <div className="plugins-card-title">
                  <input
                    type="checkbox"
                    checked={selected.includes(app.id)}
                    onChange={() => toggleSelect(app.id)}
                    aria-label={t("勾选「{v1}」用于导出", { v1: app.name })}
                    title={t("勾选后「导出」只带这一个")}
                  />
                  <div>
                  <h3>
                    <AppLogo app={app} />
                    {app.name} <span className="plugins-id">{app.id}</span>
                  </h3>
                  <div className="tools-meta">
                    <span className={`tools-chip ${app.enabled ? 'ok' : 'warn'}`}>
                      {app.enabled ? t("已启用") : t("未启用")}
                    </span>
                    {app.app ? (
                      <span className={`tools-chip ${app.app.type === 'web' ? 'info' : ''}`}>
                        {app.app.type === 'web' ? t("网页应用") : t("小程序")}
                      </span>
                    ) : (
                      <span className="tools-chip warn">{t("缺 app.json")}</span>
                    )}
                    {app.app ? (
                      <span className="tools-chip">
                        {t("{v1} 个动作", { v1: app.app.actions.length })}
                      </span>
                    ) : null}
                    {app.app?.url ? (
                      <span className="tools-chip info" title={app.app.url}>
                        {t("已绑链接")}
                      </span>
                    ) : null}
                    {needsAppLogo(app) ? (
                      <span className="tools-chip warn">{t("未设 logo")}</span>
                    ) : null}
                  </div>
                  </div>
                </div>
                <div className="tools-actions">
                  {/* 应用本身就是一套独立业务：拿它自己的目录当一个工作区，
                      可以在里面开对话、写自己的记忆与权限，不与别的项目混在一起。 */}
                  <button
                    type="button"
                    className="button ghost"
                    disabled={!onOpenWorkspace}
                    title={t("把这个应用目录当作工作区打开，在它自己的会话里改页面与业务")}
                    onClick={() => onOpenWorkspace?.(app.dir, app.name)}
                  >
                    {t("作为工作区打开")}
                  </button>
                  <button
                    type="button"
                    className="button ghost"
                    disabled={!onChatWithApp && !onAsk}
                    title={t("在应用自己的目录里开一个新会话，用 Pilot 定制改造它的页面与业务")}
                    onClick={() => askAi(app)}
                  >
                    <PilotLogo width={14} height={14} style={{ marginRight: 6 }} />
                    {t("用 Pilot 改造")}
                  </button>
                  {app.enabled ? (
                    <button
                      type="button"
                      className="button primary"
                      disabled={busy === `open:${app.id}`}
                      title={t("在内置浏览器里打开")}
                      onClick={() => void open(app)}
                    >
                      {t("打开")}
                    </button>
                  ) : null}
                  {app.enabled ? (
                    <button
                      type="button"
                      className="button ghost"
                      disabled={busy === `open-external:${app.id}`}
                      title={t("在系统浏览器里打开")}
                      onClick={() => void openExternal(app)}
                    >
                      {t("浏览器打开")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={app.enabled ? 'button ghost' : 'button primary'}
                    disabled={busy === `toggle:${app.id}`}
                    onClick={() => void toggle(app)}
                  >
                    {app.enabled ? t("停用") : t("启用")}
                  </button>
                  {/* logo 是列表、内置浏览器和手机端三处的同一张牌，放在卡片上直接改。 */}
                  <button
                    type="button"
                    className={needsAppLogo(app) ? 'button primary' : 'button ghost'}
                    disabled={busy === `icon:${app.id}`}
                    title={t("设置应用 logo")}
                    onClick={() => openIconEditor(app)}
                  >
                    {t("设 logo")}
                  </button>
                  <button
                    type="button"
                    className="button ghost"
                    disabled={busy === `url:${app.id}`}
                    title={t("绑定一个网页地址：手机端应用入口与「打开」都直达它")}
                    onClick={() => openUrlEditor(app)}
                  >
                    {app.app?.url ? t("改链接") : t("绑链接")}
                  </button>
                  <button
                    type="button"
                    className="button ghost"
                    disabled={busy === `remove:${app.id}`}
                    title={t("删除应用")}
                    aria-label={t("删除应用")}
                    onClick={() => void remove(app)}
                  >
                    <TrashIcon width={14} height={14} />
                  </button>
                </div>
              </div>
              {app.app?.description ? (
                <p className="tools-description">{app.app.description}</p>
              ) : app.description ? (
                <p className="tools-description">{app.description}</p>
              ) : null}
              <div className="plugins-facts">
                <div>
                  <span>{t("页面动作")}</span>
                  <code>
                    {app.app && app.app.actions.length
                      ? app.app.actions.map((action) => action.label).join('、')
                      : t("无")}
                  </code>
                </div>
                <div>
                  <span>{t("权限")}</span>
                  <code>{app.granted.length ? app.granted.join(', ') : t("未授予")}</code>
                </div>
              </div>
              <PluginConfigForm
                key={`${app.id}:${app.settings.map((item) => item.key).join(',')}`}
                plugin={app}
                busy={busy === `config:${app.id}`}
                onSave={(config) =>
                  void act(`config:${app.id}`, async () => {
                    setOverview(
                      await window.pilot.plugins.setConfig(scope, app.id, config),
                    )
                    setNotice(t("已保存 {v1} 的设置", { v1: app.name }))
                  })
                }
              />
              <div className="plugins-dir">{app.dir}</div>
            </article>
          ))}
        </div>
      )}

      <div className="tools-note">
        {t("手机端只读这里的应用：未启用的应用不会出现在手机的「应用」页，页面数据也只走加密通道。")}
      </div>

      {data.invalid.length ? (
        <div className="plugins-invalid">
          <strong>{t("这些目录没能通过清单校验")}</strong>
          <ul>
            {data.invalid.map((entry) => (
              <li key={entry.id}>
                <code>{entry.id}</code> {entry.error}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="tools-note">
        <PlugIcon width={13} height={13} />{' '}
        {t("要给客户端加工具或路由，请到「插件」页；应用只负责业务页面与它自己的数据。")}
      </div>

      {urlApp ? (
        <div
          className="modal-backdrop"
          onMouseDown={() => (urlBusy ? undefined : setUrlApp(null))}
        >
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label={t("绑定链接")}
            onMouseDown={(event) => event.stopPropagation()}
            style={{ maxWidth: 520 }}
          >
            <div className="modal-head">
              <div>
                <h2>{t("绑定链接")}</h2>
                <p>
                  {t("填一个 http(s) 地址，手机端应用入口与这里的「打开」都直达它；清空就回到本地页面。")}
                </p>
              </div>
              <button
                type="button"
                className="modal-close"
                onClick={() => setUrlApp(null)}
                aria-label={t("关闭")}
              >
                ×
              </button>
            </div>
            <div className="modal-body">
              <label className="settings-field">
                <span>{t("链接地址")}</span>
                <input
                  type="text"
                  value={urlText}
                  maxLength={500}
                  placeholder="https://example.com/app"
                  disabled={urlBusy}
                  onChange={(event) => setUrlText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void saveUrl(urlText.trim())
                  }}
                />
              </label>
              <div className="tools-note" style={{ marginTop: 8 }}>
                {t("只有 http 与 https 能绑：app.json 可能从别处导入，不能让它指向本机文件。")}
              </div>
              {urlError ? <div className="unified-error plugins-alert">{urlError}</div> : null}
            </div>
            <div className="modal-footer">
              <div className="modal-actions">
                <button
                  type="button"
                  className="button ghost"
                  disabled={urlBusy || !urlApp.app?.url}
                  onClick={() => void saveUrl('')}
                >
                  {t("解除绑定")}
                </button>
                <button
                  type="button"
                  className="button primary"
                  disabled={urlBusy}
                  onClick={() => void saveUrl(urlText.trim())}
                >
                  {t("保存")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {iconApp ? (
        <div className="modal-backdrop" onMouseDown={() => (iconBusy ? undefined : setIconApp(null))}>
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label={t("设置应用 logo")}
            onMouseDown={(event) => event.stopPropagation()}
            style={{ maxWidth: 460 }}
          >
            <div className="modal-head">
              <div>
                <h2>{t("设置 logo")}</h2>
                <p>
                  {t("手机端列表、内置浏览器和这里的卡片共用同一个 logo。现在：")}
                  {iconApp.app?.icon ? `「${iconApp.app.icon}」` : t("默认（名字首字）")}
                </p>
              </div>
              <button
                type="button"
                className="modal-close"
                onClick={() => setIconApp(null)}
                aria-label={t("关闭")}
              >
                ×
              </button>
            </div>
            <div className="modal-body">
              <div className="icon-preview">
                <AppLogo
                  app={
                    iconText.trim()
                      ? {
                          ...iconApp,
                          app: iconApp.app
                            ? { ...iconApp.app, icon: iconText.trim(), iconData: '' }
                            : iconApp.app,
                        }
                      : iconApp
                  }
                  size={56}
                />
                <span>{t("字体 logo 填 1-4 个字（emoji 也行），图片 logo 选一张 png / jpg / svg / webp，不超过 64 KB。")}</span>
              </div>
              <label className="settings-field">
                <span>{t("字体 logo")}</span>
                <input
                  type="text"
                  value={iconText}
                  maxLength={4}
                  placeholder="📒 或 台账"
                  disabled={iconBusy}
                  onChange={(event) => setIconText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void saveIcon(iconText.trim())
                  }}
                />
              </label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                {LOGO_SUGGESTIONS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    className="button ghost"
                    disabled={iconBusy}
                    aria-label={emoji}
                    title={emoji}
                    style={{ padding: '2px 8px', fontSize: 18, lineHeight: 1.4 }}
                    onClick={() => setIconText(emoji)}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
              {iconError ? <div className="unified-error plugins-alert">{iconError}</div> : null}
            </div>
            <div className="modal-footer">
              <div className="modal-actions">
                <button
                  type="button"
                  className="button ghost"
                  disabled={iconBusy}
                  onClick={() => void pickIconImage()}
                >
                  {t("选图片…")}
                </button>
                <button
                  type="button"
                  className="button ghost"
                  disabled={iconBusy}
                  onClick={() => void saveIcon('')}
                >
                  {t("恢复默认")}
                </button>
                <button
                  type="button"
                  className="button primary"
                  disabled={iconBusy || !iconText.trim()}
                  onClick={() => void saveIcon(iconText.trim())}
                >
                  {t("保存")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
