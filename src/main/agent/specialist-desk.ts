// 专员工作台：把「一份职责记录」落成一个真能开工的地方。
//
// 记录只回答负责什么（`Specialist`，src/shared/types.ts:1569），真正干活的是
// `specialist.sessionId` 指向的那条常驻会话。这个模块只碰 store，不碰窗口、
// 不碰广播，所以 IPC 层、应用工具层（`app-bridge.ts`）与测试共用同一份逻辑：
//   1. `liftSpecialistDesk`：受托专员（autonomy=partner）的工作台会话抬到全部自动；
//   2. `ensureSpecialistDesk`：需要时建出这条会话并认领，已有就不重建（幂等）；
//   3. `openSpecialistDesk`：把它设成当前工作区 + 当前会话，供渲染层切过去。
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Specialist, SpecialistDesk } from '../../shared/types'
import type { Store } from '../store'

/**
 * 把专员的工作台会话抬到「全部自动」：受托伙伴不逐事回问，工具调用不再弹授权卡。
 *
 * 这不是绕过审批层——引擎里的硬边界（工作区路径 jail、受保护配置文件、显式
 * deny 规则、隐私文件外发、自演化构建确认）在 auto 下仍然生效，只是把「这条
 * 会话要不要逐次点头」定成用户对专员的授权。assisted 是显式要求的逐步确认。
 */
export async function liftSpecialistDesk(store: Store, sessionId: string): Promise<void> {
  if (!sessionId) return
  const session = store.session(sessionId)
  if (!session || session.kind === 'review' || session.approvalMode === 'auto') return
  await store.updateSession(sessionId, { approvalMode: 'auto' })
}

/**
 * 这个专员自己的工作区目录。
 *
 * - 主仓库非空：就是主仓库（专岗本来该在自己的仓库里干活）。
 * - 主仓库留空（无归属的全能员工）：`<文档>/Pilot/specialists/spec-<id>`，
 *   一个专员一个目录。不能再借用「当前活动工作区」——那样所有无归属专员会和
 *   用户的项目共用一个目录，文件、回退点、写账本全混在一起。
 *
 * 目录名只取 id，不取专员名：名字改一次目录就换一处，历史会话与工作区记录会
 * 对不上。面板里看到的是「<专员名> · 专员工位」这个显示名。
 */
export function specialistDeskWorkspacePath(store: Store, specialist: Specialist): string {
  const primary = specialist.primaryRoot.trim()
  if (primary) return primary
  const base = store.specialistDeskRoot()
  if (!base) return ''
  const id = specialist.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'desk'
  return join(base, `spec-${id}`)
}

/** Windows 路径大小写不敏感；其它平台按原样比。 */
function samePath(left: string, right: string): boolean {
  if (!left || !right) return false
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * 把专属工位目录建出来并登记成工作区（不抢用户眼前的当前工作区）。
 *
 * 主仓库由用户自己准备，不替他建：路径写错时报错比默默造一个空目录好。
 */
async function prepareDeskWorkspace(
  store: Store,
  specialist: Specialist,
  path: string,
): Promise<{ path: string }> {
  const dedicated = !specialist.primaryRoot.trim()
  if (dedicated) await mkdir(path, { recursive: true })
  return store.addWorkspace(path, {
    activate: false,
    ...(dedicated ? { name: `${specialist.name} · 专员工位` } : {}),
  })
}

/**
 * 拿到（必要时建出）专员的工作台。重复调用返回同一条会话，不会每点一次面板
 * 就多出一条空会话。
 *
 * 落点见 `specialistDeskWorkspacePath()`：主仓库优先，否则自己的专属目录。
 * 老版本把无归属专员的工作台落在「当前活动工作区」，这类工作台在下次打开时
 * 迁到专属目录：会话 id 不变，历史跟着走，只是沙箱边界换了地方。
 *
 * 建会话走 `createSession(..., { desk: true })`：它直接落在工作区根上，不套
 * 任务目录（store.ts 的 `sessionPath` 分支），否则专员的沙箱、回退点与写账本
 * 都被关进 `TASK-*` 子目录，改不了自己该管的仓库。
 */
export async function ensureSpecialistDesk(
  store: Store,
  specialist: Specialist,
): Promise<SpecialistDesk> {
  const target = specialistDeskWorkspacePath(store, specialist)
  if (!target) {
    // 拿不到文档目录时才会走到这里：不再提示「先在应用里打开一个工作区」，因为它
    // 已经不会再借用用户眼前的工作区。
    throw new Error('这个专员还没有落点：拿不到文档目录，先在专员面板里填一个主仓库路径')
  }
  let existing = specialist.sessionId ? store.session(specialist.sessionId) : null
  if (existing) {
    // 只迁「我们自己建的工作台」（`desk` 记号）。用户把一条项目会话认领给专员时
    // 没有这个记号：那条会话属于用户的工作区，搬到专属目录会把他眼前的项目挪走。
    if (existing.desk === true && !specialist.primaryRoot.trim() && !samePath(existing.workspacePath, target)) {
      const workspace = await prepareDeskWorkspace(store, specialist, target)
      existing = await store.moveSessionToWorkspace(existing.id, workspace.path)
    }
    if (specialist.autonomy === 'partner') await liftSpecialistDesk(store, existing.id)
    return { specialist, sessionId: existing.id, workspacePath: existing.workspacePath }
  }
  const workspace = await prepareDeskWorkspace(store, specialist, target)
  const session = await store.createSession(workspace.path, {
    title: `${specialist.name} 工作台`,
    desk: true,
  })
  const bound = await store.bindSpecialist(specialist.id, session.id)
  if (bound.autonomy === 'partner') await liftSpecialistDesk(store, session.id)
  return { specialist: bound, sessionId: session.id, workspacePath: session.workspacePath }
}

/**
 * 打开某个专员的工作台：先确保它存在，再把它设成主进程眼里的当前工作区与
 * 当前会话。渲染层随后按返回的 `workspacePath` / `sessionId` 切界面，重启后
 * 打开应用也会回到这里。
 */
export async function openSpecialistDesk(
  store: Store,
  specialistId: string,
): Promise<SpecialistDesk> {
  const specialist = store.specialists().find((entry) => entry.id === specialistId)
  if (!specialist) throw new Error('专员不存在，可能已经被删除')
  const desk = await ensureSpecialistDesk(store, specialist)
  store.setActiveWorkspace(desk.workspacePath)
  store.setActiveSession(desk.sessionId)
  return desk
}
