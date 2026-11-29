// 工具风险的实际取值：同一工具的不同 action 不该共用一个风险等级。
//
// 为什么要有这层：`browser_account` 既包含「列出账号」「探测登录态」这种纯读操作，
// 也包含「打开/关闭浏览器窗口」「新建/删除账号」这种会改变本机状态的操作。整工具
// 一律标成 exec，代价是营销会话里每次问「我有哪些号」「这个号还有效吗」都要弹一次
// 审批——而「登录一次之后全靠对话」的前提，正是这些日常问句不该打断人。
//
// 覆盖只降不升：表里没写的一律用工具自己声明的 risk，任何新增的写操作都不会因为
// 漏写而被当成只读放行。
import type { ToolRisk } from '../../../shared/types'
import { BROWSER_ACCOUNT } from './spec'

/** browser_account 里真正只读、且不改本机可用状态的 action。 */
const BROWSER_READ_ACTIONS = new Set(['list', 'resolve', 'check'])

/**
 * 一次调用的实际风险。
 *
 * `check` 也在只读之列，尽管它会刷新账号库里的 `authState` 缓存：那只是把「上次
 * 探测看到的结论」记下来，不启停浏览器、不改绑定、不删任何东西；把它算成写操作，
 * 会让最需要频繁调用它的发布前检查每次都要人点一下。
 */
export function toolRisk(
  tool: { name: string; risk: ToolRisk },
  args: Record<string, unknown> = {},
): ToolRisk {
  if (tool.name === BROWSER_ACCOUNT) {
    const action = typeof args['action'] === 'string' ? args['action'] : ''
    if (BROWSER_READ_ACTIONS.has(action)) return 'read'
  }
  return tool.risk
}
