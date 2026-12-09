// 地址推导：监听地址、对外可达地址、二维码所指向的基础地址与局域网地址列表。
// 由 server.ts 的同名方法机械搬出：方法体逐字保留，this 换成 host 参数。
import type { PluginHost } from '../../plugins/runtime'
import { appHostOptions, attachPluginHooks, pluginHostOptions, sharedPluginHost } from '../../plugins/shared'
import { DEFAULT_APP_URL } from '../constants'
import { lanAddresses, preferredLanAddress } from '../helpers'
import type { CompanionServer } from '../server'

/** 挂到共享宿主上的通知出口：手机不在线时通知丢掉即可，不能影响插件调用本身。 */
function pluginHooks(server: CompanionServer): Parameters<typeof attachPluginHooks>[1] {
  return {
    notify: (message) => {
      try {
        server.notify({ type: 'notice', level: 'info', message })
      } catch {
        // 见上。
      }
    },
    onPluginEvent: (pluginId, event) => {
      try {
        server.notify({
          type: 'notice',
          level: 'info',
          message: `插件 ${pluginId} 发出事件 ${event}`,
        })
      } catch {
        // 同上。
      }
    },
  }
}

/**
 * 客户端扩展插件（`~/.pilot/plugins/<id>`）的宿主：跟人走，与工作区无关。
 *
 * `/api/plugins` 这条 HTTP 面服务的是全局装的扩展；`pluginRoot` 只在拿不到
 * 用户主目录时兜底。应用域不走这里，见 `appPluginHost`。
 */
export function pluginHost(
  server: CompanionServer,
): PluginHost | null {
  if (server.pluginHostInstance) return server.pluginHostInstance
  const options = pluginHostOptions(
    server.options.pluginRoot ?? server.options.store.activeWorkspace() ?? '',
  )
  if (!options.root) return null
  // 与智能体工具共用同一份宿主：同一个插件不会因为手机连上来又起一个进程，
  // 定时触发器也不会在两份宿主之间各跑一遍。
  server.pluginHostInstance = sharedPluginHost(options)
  server.pluginHostDetach = attachPluginHooks(options, pluginHooks(server))
  return server.pluginHostInstance
}

/**
 * 手机端应用域（`~/.pilot/apps`）的宿主：跟人走，与当前打开哪个工作区无关。
 *
 * 拿不到用户主目录时没有宿主，调用方按「应用目录还没准备好」处理。
 */
export function appPluginHost(
  server: CompanionServer,
): PluginHost | null {
  if (server.appPluginHostInstance) return server.appPluginHostInstance
  const options = appHostOptions()
  if (!options.root || !options.appsRoot) return null
  server.appPluginHostInstance = sharedPluginHost(options)
  server.appPluginHostDetach = attachPluginHooks(options, pluginHooks(server))
  return server.appPluginHostInstance
}

export function listenHost(
  server: CompanionServer,
): string {
  const host = (server.options.host ?? '').trim()
  return host || '0.0.0.0'
}

export function addressHost(
  server: CompanionServer,
): string {
  const bound = server.listenHost()
  if (bound === '0.0.0.0' || bound === '::' || bound === '::0') return preferredLanAddress()
  return bound
}

export function appBaseUrl(
  server: CompanionServer,
): string {
  return (server.options.appUrl ?? DEFAULT_APP_URL).trim()
}

export function publicBaseUrl(
  server: CompanionServer,
): string {
  const raw = (server.options.publicBaseUrl ?? '').trim()
  if (!raw) return ''
  try {
    const url = new URL(raw)
    url.search = ''
    url.hash = ''
    if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`
    return url.toString()
  } catch {
    return ''
  }
}

export function lanUrls(
  server: CompanionServer,
): string[] {
  const port = server.listeningPort()
  if (!port) return []
  return lanAddresses()
    .slice(0, 4)
    .map((address) => `ws://${address}:${port}/ws`)
}

export function listeningPort(
  server: CompanionServer,
): number | null {
  const address = server.server?.address()
  return address && typeof address === 'object' ? address.port : null
}
