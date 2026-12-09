// 调一个应用声明的路由，手机端与内置浏览器共用这一段校验。
//
// 三个条件缺一不可，任何一处放宽都等于开了第二个鉴权入口：
// 1. 应用确实是 `kind: 'app'` 且已在电脑端启用；
// 2. `route` 必须是 plugin.json 里声明过的那一条（不能凭 id 拼任意路径）；
// 3. 声明的 permission 必须落在该应用被授予的权限集里。
import { permissionAllows, type PluginHost, type PluginSession } from './runtime'

export interface AppCallResult {
  status: number
  body: unknown
}

export async function callAppRoute(
  host: PluginHost,
  appId: string,
  httpMethod: string,
  routeName: string,
  body: Record<string, unknown>,
  session: PluginSession | null,
): Promise<AppCallResult> {
  const status = await host.status()
  const plugin = status.plugins.find((item) => item.id === appId && item.kind === 'app')
  if (!plugin) throw new Error(`没有安装应用 ${appId}`)
  if (!plugin.enabled) throw new Error(`应用 ${appId} 还没在电脑端启用`)
  const route = plugin.routes.find((item) => item.path === routeName && item.method === httpMethod)
  if (!route) throw new Error(`应用 ${appId} 没有接口 ${httpMethod} ${routeName}`)
  if (route.permission && !permissionAllows(plugin.granted, route.permission)) {
    throw new Error(`应用 ${appId} 没有授予权限 ${route.permission}`)
  }
  const limit = host.bodyLimit(await host.manifest(appId))
  const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8')
  if (bytes > limit) throw new Error('提交的内容太大')
  return host.request(appId, {
    route: { method: httpMethod, path: routeName },
    session,
    body,
    query: {},
    token: null,
  })
}
