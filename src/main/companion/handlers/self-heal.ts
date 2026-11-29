// 自愈（失败 → 提案 → 确认 → 修复会话）的手机入口。
//
// 手机上只做三件事：看记录、补确认、忽略。真正的修复发生在电脑上，走的是
// 普通编码会话那条路径（沙箱、审批、检查点都照旧），因此这里不复制任何
// 诊断逻辑，也不接受手机送来的「错误文本」——提案只能由主进程提。
import type { AccessLevel } from '../access-level'
import { requireString } from '../helpers'
import type { CompanionServer } from '../server'
import type { StoredPhone } from '../types'

export async function handleSelfHealRequest(
  host: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  _phone: StoredPhone,
  // 整个 selfHeal.* 已在 access-level.ts 列为本机专属：确认会开一个电脑上的会话。
  _access: AccessLevel = 'paired',
): Promise<unknown> {
  switch (method) {
    case 'selfHeal.list':
      // 记录里带错误原文与文件路径，但这就是用户自己要复盘的内容，
      // 与桌面「进化 → 自愈记录」看到的是同一份。
      return { records: host.requireSelfHeal().state() }
    case 'selfHeal.confirm': {
      const id = requireString(params['id'], '自愈记录', 120)
      const record = await host.requireSelfHeal().confirm(id)
      if (!record) throw new Error('这条自愈记录已经处理过了')
      return { record }
    }
    case 'selfHeal.decline': {
      const id = requireString(params['id'], '自愈记录', 120)
      const record = await host.requireSelfHeal().decline(id)
      if (!record) throw new Error('这条自愈记录已经处理过了')
      return { record }
    }
    case 'selfHeal.clear':
      return host.requireSelfHeal().clear()
    default:
      throw new Error('不支持该自愈操作')
  }
}
