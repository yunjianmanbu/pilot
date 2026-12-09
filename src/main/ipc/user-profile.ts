// 用户画像：读取、开关、手动增删。
// 画像落盘在用户主目录 `~/.pilot/user-profile.json`（跟着人走，不跟工作区走），
// 所以这一组通道没有 workspacePath 参数；界面改完由这里统一广播，两端的画像页
// 一起刷新。同一台机器的另一个 OS 用户看到的是他自己的 home。
import type { IpcContext } from '../ipc-context'
import { userProfileService } from '../user-profile-service'
import {
  USER_PROFILE_FACT_MAX_CHARS,
  isUserProfileKind,
  type UserProfile,
} from '../../shared/user-profile'

export function registerUserProfileIpc(ctx: IpcContext): void {
  const profiles = () => userProfileService(ctx.userRootDir)

  const changed = (profile: UserProfile): UserProfile => {
    ctx.broadcast({ type: 'user-profile.changed' })
    return profile
  }

  ctx.handle('pilot:user-profile', () => profiles().view())

  ctx.handle('pilot:user-profile-enabled', async (enabled: unknown) =>
    changed(await profiles().setEnabled(enabled === true)),
  )

  ctx.handle('pilot:user-profile-add', async (input?: unknown) => {
    const record = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
    const kind = record['kind']
    if (!isUserProfileKind(kind)) throw new Error('画像分类不合法')
    const content = typeof record['content'] === 'string' ? record['content'].trim() : ''
    if (content.length < 2) throw new Error('请写一句具体的偏好')
    if (content.length > USER_PROFILE_FACT_MAX_CHARS) {
      throw new Error(`一句话最多 ${USER_PROFILE_FACT_MAX_CHARS} 个字符`)
    }
    // 用户手写的这一条本身就是证据，不需要再从原话里摘。
    await profiles().addFact({ kind, content, source: 'manual' })
    return changed(await profiles().view())
  })

  ctx.handle('pilot:user-profile-remove', async (id: unknown) => {
    const factId = typeof id === 'string' ? id.trim() : ''
    if (!factId) throw new Error('缺少要删除的画像条目 id')
    return changed(await profiles().removeFact(factId))
  })

  ctx.handle('pilot:user-profile-clear', async () => changed(await profiles().clearFacts()))
}
