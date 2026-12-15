/**
 * One IPC registration path for both front ends.
 *
 * The desktop window registers these handlers once at startup; `pilot serve`
 * registers the very same set and answers them over `WS /bridge`, so the
 * browser console drives the identical main-process code instead of a second
 * reimplementation of every feature.
 */
import { createIpcContext, type IpcContext } from '../ipc-context'
import { evolutionEnabled } from '../evolution-gate'
import { specialistsEnabled } from '../specialists-gate'
import { registerBrowserAccountIpc } from './browser'
import { registerCompanionIpc } from './companion'
import { registerRemoteIpc } from './remote'
import { registerEvolveIpc } from './evolve'
import { registerExportIpc } from './export'
import { registerGlobalLibraryIpc } from './global-resources'
import { registerPackIpc } from './pack'
import { registerPersonalIpc } from './personal'
import { registerSessionIpc } from './session'
import { registerSelfHealIpc } from './self-heal'
import { registerSettingsIpc } from './settings'
import { registerSpecialistIpc } from './specialists'
import { registerUserProfileIpc } from './user-profile'
import { registerWorkIpc } from './work'

export function registerAllIpc(ctx: IpcContext = createIpcContext()): IpcContext {
  registerSessionIpc(ctx)
  registerGlobalLibraryIpc(ctx)
  registerWorkIpc(ctx)
  registerSettingsIpc(ctx)
  registerCompanionIpc(ctx)
  registerRemoteIpc(ctx)
  registerBrowserAccountIpc(ctx)
  // 专员暂时只在开发版开放：产品版不登记这组通道，渲染层也拿不到入口。
  if (specialistsEnabled()) registerSpecialistIpc(ctx)
  registerPackIpc(ctx)
  // 源码与自进化相关的通道（源码来源、个人分支、进化档案、自升级循环、自愈）
  // 只在开发版登记。产品版没有源码树，登记它们只会多出一批永远用不上、
  // 又能在早期被调用去扫源码的入口。
  if (evolutionEnabled()) {
    registerEvolveIpc(ctx)
    registerSelfHealIpc(ctx)
  }
  registerPersonalIpc(ctx)
  registerUserProfileIpc(ctx)
  registerExportIpc(ctx)
  return ctx
}
