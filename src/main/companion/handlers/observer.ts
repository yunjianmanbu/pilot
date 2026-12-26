// 手机端访问「观察者」：只读简报快照，以及就着简报问一个问题。
//
// 与桌面 IPC `pilot:observer-*` 共用同一份实现（`observer-service.ts`），只是换一条
// 传输：手机端在会话页点开观察者，读的是这台电脑存储里的会话，两条通道都不往会话写东西。
// 观察者只看工作内容，不动这台电脑的软件与设置，所以不列为「本机专属」：
// 客户机用户也拿到的是自己那套数据（scope.ts 已按请求切换 store/runner）。
import type { CompanionServer } from '../server'
import type { StoredPhone } from '../types'
import type { AccessLevel } from '../access-level'
import { askObserver, readObserverBrief, type ObserverDeps } from '../../observer-service'

function depsOf(host: CompanionServer): ObserverDeps {
  return {
    store: host.options.store,
    pending: () => host.options.runner?.pendingApprovalList() ?? [],
  }
}

export async function handleObserverRequest(
  host: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  _phone: StoredPhone,
  _access: AccessLevel,
): Promise<unknown> {
  const input = {
    sessionId: params['sessionId'],
    question: params['question'],
    scope: params['scope'],
    workspacePath: params['workspacePath'],
  }
  switch (method) {
    case 'observer.brief':
      // 简报为空（锚点不存在）时回 `{ brief: null }`，手机端据此给出提示。
      return { brief: await readObserverBrief(depsOf(host), input) }
    case 'observer.ask':
      return { answer: await askObserver(depsOf(host), input) }
    default:
      throw new Error(`手机端不支持该操作：${method}`)
  }
}
