// 反控开关：由控制端（B）设置「是否允许被控端（A）反向控制/SSH 回自己」。
//
// 默认关闭：没开反控时，这条配对只有 B→A 一个方向（B 控制 A、B ssh 到 A）。
// 开启后 A 端会把这台 B 当作「反向对端」列出来，并能通过同一通道反向发请求。
// 开关只作用于调用方自己的 `phoneId` 记录，B 不能替别的设备打开或关闭。
import type { AccessLevel } from '../access-level'
import type { CompanionServer } from '../server'
import type { StoredPhone } from '../types'

export async function handleReverseRequest(
  host: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  phone: StoredPhone,
  access: AccessLevel = 'paired',
): Promise<unknown> {
  switch (method) {
    case 'reverse.status':
      return { enabled: phone.reverse === true }
    case 'reverse.set': {
      if (access === 'client' || phone.role === 'client') {
        throw new Error('客户机用户不能修改反控开关')
      }
      if (phone.purpose === 'enroll') {
        throw new Error('登记凭据不能开启反控')
      }
      const enabled = params['enabled'] === true
      if (enabled) phone.reverse = true
      else delete phone.reverse
      host.blankSave()
      host.emitStatus()
      return { enabled }
    }
    default:
      throw new Error('不支持该操作')
  }
}
