/**
 * One IPC registration path for both front ends.
 *
 * The desktop window registers these handlers once at startup; `pilot serve`
 * registers the very same set and answers them over `WS /bridge`, so the
 * browser console drives the identical main-process code instead of a second
 * reimplementation of every feature.
 */
import { createIpcContext, type IpcContext } from '../ipc-context'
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
  registerPackIpc(ctx)
  registerPersonalIpc(ctx)
  registerUserProfileIpc(ctx)
  registerEvolveIpc(ctx)
  registerExportIpc(ctx)
  registerSelfHealIpc(ctx)
  return ctx
}
