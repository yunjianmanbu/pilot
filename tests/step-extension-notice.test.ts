import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error('not available in tests')
    },
    decryptString: () => {
      throw new Error('not available in tests')
    },
  },
}))

import type { CompanionServer } from '../src/main/companion/server'
import { notify, publish } from '../src/main/companion/handlers/runtime'
import type { RunEvent } from '../src/shared/types'

function fakeHost(): {
  host: CompanionServer
  sent: Array<[string, unknown]>
  mirrored: RunEvent[]
} {
  const sent: Array<[string, unknown]> = []
  const mirrored: RunEvent[] = []
  const host = {
    phoneSockets: new Set<string>(['p1']),
    scopeRoleOfPhone: () => 'host',
    sendEncrypted: async (phoneId: string, value: unknown) => {
      sent.push([phoneId, value])
    },
    publish: (event: RunEvent) => publish(host as unknown as CompanionServer, event),
    options: { onEvent: (event: RunEvent) => mirrored.push(event) },
  }
  return { host: host as unknown as CompanionServer, sent, mirrored }
}

const extended: RunEvent = {
  type: 'notice',
  level: 'info',
  message: '步数预算自动延展到 10/20 步（接近原上限，且这次运行仍在推进）。',
  desktopOnly: true,
}

describe('步数延展提示只留在电脑端', () => {
  it('desktopOnly 的 notice 不推给手机，普通 notice 照常推', () => {
    const { host, sent } = fakeHost()
    publish(host, extended)
    expect(sent).toHaveLength(0)
    publish(host, { type: 'notice', level: 'warn', message: '其他提示' })
    expect(sent).toHaveLength(1)
  })

  it('notify 仍把 desktopOnly 的 notice 镜像给桌面端', () => {
    const { host, sent, mirrored } = fakeHost()
    notify(host, extended)
    expect(mirrored).toHaveLength(1)
    expect(sent).toHaveLength(0)
  })
})
