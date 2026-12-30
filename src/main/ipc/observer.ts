// 观察者面板的只读通道：简报快照，以及按简报回答问题。
//
// 简报只读存储里的会话；问答把简报和用户的问题发给模型、把回答返回给面板，并落
// 一条观察记录（`session.observerRecords`）。主会话的队列与消息一条都不动。
// 取材料与报错的实际逻辑在 `observer-service.ts`，手机伴生（companion）共用同一份。
import type { IpcContext } from '../ipc-context'
import { askObserver, readObserverBrief, type ObserverDeps } from '../observer-service'
import type { ObserverAnswer } from '../../shared/types'

function depsOf(ctx: IpcContext): ObserverDeps {
  return {
    store: ctx.store,
    pending: () => ctx.runner?.pendingApprovalList() ?? [],
  }
}

export function registerObserverIpc(ctx: IpcContext): void {
  ctx.handle(
    'pilot:observer-brief',
    async (sessionId: string, rawScope?: unknown, rawWorkspacePath?: unknown) =>
      readObserverBrief(depsOf(ctx), {
        sessionId,
        scope: rawScope,
        workspacePath: rawWorkspacePath,
      }),
  )

  ctx.handle(
    'pilot:observer-ask',
    async (
      sessionId: string,
      question: string,
      rawScope?: unknown,
      rawWorkspacePath?: unknown,
    ): Promise<ObserverAnswer> =>
      askObserver(depsOf(ctx), {
        sessionId,
        question,
        scope: rawScope,
        workspacePath: rawWorkspacePath,
      }),
  )
}
