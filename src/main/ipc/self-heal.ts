// 自愈的桌面入口：读记录、确认、忽略、清空。
//
// 提案本身由主进程在失败那一轮提出（用户看不到通道），这里只提供人在面板上
// 会按的那几个动作。手机端走 companion 通道落到同一个服务实例上。
import type { IpcContext } from '../ipc-context'

export function registerSelfHealIpc(ctx: IpcContext): void {
  // 服务器模式（`pilot serve`）也可能有 store，但没有主引擎：此时只读记录，
  // 动作明确报一句，而不是让面板看着能点却没反应。
  const service = () => {
    const selfHeal = ctx.selfHeal
    if (!selfHeal) throw new Error('当前运行方式没有自愈控制面（只有桌面端提供）')
    return selfHeal
  }

  ctx.handle('pilot:self-heal-records', async () => ctx.store.selfHealRecords())
  ctx.handle('pilot:self-heal-confirm', async (id?: string) => {
    if (!id) return null
    return service().confirm(id)
  })
  ctx.handle('pilot:self-heal-decline', async (id?: string) => {
    if (!id) return null
    return service().decline(id)
  })
  ctx.handle('pilot:self-heal-clear', async () => {
    await ctx.store.clearSelfHealRecords()
  })
}
