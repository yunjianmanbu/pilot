// 桌面端应用预览的单例服务与打开入口。
//
// 面板点「打开」时走这里：起一次本机 HTTP 服务（进程内复用同一个端口），
// 用带票据的地址开一个内置浏览器窗口；「在浏览器里打开」也复用同一个地址，
// 只是交给系统浏览器——网页应用本来就该能在普通浏览器里跑。
import { shell } from 'electron'
import { AppPreviewServer } from './plugins/app-server'
import { sharedAppHost } from './plugins/shared'
import { readAppSpec } from './plugins/app-spec'
import { appDirFor } from './plugins/studio'

let server: AppPreviewServer | null = null

function ensureServer(): AppPreviewServer {
  if (!server) {
    // 应用跟人走：预览用的宿主是全局应用宿主，与当前工作区无关。
    server = new AppPreviewServer({ appHost: () => sharedAppHost() })
  }
  return server
}

export interface AppPreviewTarget {
  id: string
  title: string
}

/**
 * 打开应用：默认开内置浏览器窗口；`external` 为真时交给系统浏览器。
 * 返回带票据的地址，方便界面显示与排查。
 */
export async function openAppPreview(
  workspace: string,
  app: AppPreviewTarget,
  options: { theme: 'light' | 'dark' | 'system'; external?: boolean },
): Promise<string> {
  // 绑了链接的应用就直接开那个地址：它可能是一个部署在网关上的 H5，
  // 本机预览服务里没有它的页面。读不到 app.json 时（目录被手改坏）退回本地。
  const bound = await readAppSpec(appDirFor(workspace, app.id), app.id)
    .then((spec) => spec?.url ?? '')
    .catch(() => '')
  const url = bound || (await ensureServer().url(app.id, workspace))
  if (options.external) {
    await shell.openExternal(url)
    return url
  }
  // 延迟 import：headless 服务器构建里 `electron` 是桩模块，提前顶层引入会
  // 让 CLI 也去加载窗口代码。
  const { openAppWindow } = await import('./app-window')
  openAppWindow({
    id: app.id,
    title: app.title,
    url,
    theme: options.theme === 'system' ? 'dark' : options.theme,
  })
  return url
}

export async function closeAppPreview(id: string): Promise<void> {
  const { closeAppWindow } = await import('./app-window')
  closeAppWindow(id)
}

/** 退出前关掉本机服务；预览窗口由 Electron 自己随进程关闭。 */
export async function stopAppPreview(): Promise<void> {
  const preview = server
  server = null
  if (preview) await preview.close().catch(() => undefined)
}
