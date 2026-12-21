// 手机端控制电脑客户端本身：没任务时重启（与更新安装解耦）。
//
// `app.*` 属于 HOST_ONLY_PREFIXES（客户机用户禁止）；状态里的 `activeRuns`
// 与更新状态里的同名字段同口径，统计跨工作区的全部运行（含超级 Pilot）。
import type { CompanionServer } from '../server'
import type { StoredPhone } from '../types'
import type { AccessLevel } from '../access-level'

export async function handleAppRequest(
  host: CompanionServer,
  method: string,
  _params: Record<string, unknown>,
  _phone: StoredPhone,
  _access: AccessLevel,
): Promise<unknown> {
  switch (method) {
    case 'app.state':
      return { state: host.requireApp().state() }
    case 'app.restartWhenIdle':
      return host.requireApp().restartWhenIdle()
    case 'app.cancelRestartWhenIdle':
      return host.requireApp().cancelRestartWhenIdle()
    default:
      throw new Error(`手机端不支持该操作：${method}`)
  }
}
