// 自升级循环的桌面入口：状态与动作。
//
// 手机走 companion 通道，桌面「设置 → 进化 → 自循环进化」走这里，两边落到同一个
// `appState.evolve` 实例上——同一份 `running`、同一份候选列表、同一份输出尾部。
// 规则一条都没有搬过来：状态由 `core/evolve.ts` 从脚本的 state.json 读，动作原样
// 转成一条命令，退出码与文案照抄脚本。
import type { IpcContext } from '../ipc-context'

export function registerEvolveIpc(ctx: IpcContext): void {
  const controls = () => {
    const evolve = ctx.evolve
    // `pilot serve` 与桌面窗口共用登记表，但服务器模式没装自升级控制面：
    // 明确报一句，而不是给前端一个空状态让它显示「没有候选」。
    if (!evolve) throw new Error('当前运行方式没有自升级循环控制面（只有桌面端提供）')
    return evolve
  }

  ctx.handle('pilot:evolve-state', async () => controls().state())

  ctx.handle('pilot:evolve-action', async (name: string, params: Record<string, unknown>) =>
    controls().action(String(name ?? ''), params ?? {}),
  )
}
