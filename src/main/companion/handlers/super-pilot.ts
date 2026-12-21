// 手机端访问「超级 Pilot」：电脑主引擎故障时的应急自修复通道。
//
// 与桌面 IPC `pilot:super-*` 共用同一个实例（`appState.superPilot`），只是换一条
// 传输；门禁由 `access-level.ts` 的 HOST_ONLY_PREFIXES 处理（客户机用户禁止）。
import type { CompanionServer } from '../server'
import type { StoredPhone } from '../types'
import type { AccessLevel } from '../access-level'

export async function handleSuperPilotRequest(
  host: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  _phone: StoredPhone,
  _access: AccessLevel,
): Promise<unknown> {
  const superPilot = host.requireSuperPilot()
  switch (method) {
    case 'super.status':
      return { status: await superPilot.status() }
    case 'super.messages':
      return { messages: await superPilot.messages() }
    case 'super.send': {
      const prompt = typeof params['prompt'] === 'string' ? params['prompt'] : ''
      if (!prompt.trim()) return { ok: false, error: '指令为空' }
      return superPilot.send(prompt)
    }
    case 'super.cancel':
      await superPilot.cancel()
      return { ok: true }
    case 'super.reset':
      return superPilot.reset()
    case 'super.rescue':
      return { result: await superPilot.rescue() }
    default:
      throw new Error(`手机端不支持该操作：${method}`)
  }
}
