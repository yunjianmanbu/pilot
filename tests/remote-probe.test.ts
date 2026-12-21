// 远程派单前的只读探测：解析回包、写一句摘要、按主机缓存 60 秒。
//
// 三层判据都在 `src/main/agent/remote-probe.ts` 里，都是纯函数或注入 `now` 的类，
// 不用起网络、也不用等真实时钟：
// 1. `parseHostProbe`：对端回了什么就记什么，认不出来就返回 null（降级为未知，不拦派单）；
// 2. `describeHostProbe`：一句人能看懂的话；
// 3. `RemoteProbeCache`：60 秒内同一台主机只问一次，探测抛错也缓存为 null。
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '', getVersion: () => '0.0.0-test', getLocale: () => 'zh-CN' },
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

import {
  REMOTE_PROBE_TTL_MS,
  RemoteProbeCache,
  describeHostProbe,
  parseHostProbe,
} from '../src/main/agent/remote-probe'
import { hostProbePayload } from '../src/main/companion/handlers/settings'
import type { CompanionServer } from '../src/main/companion/server'

describe('parseHostProbe：只读探测回包的收窄', () => {
  it('完整回包 → 读出全部字段', () => {
    expect(
      parseHostProbe({
        appVersion: '2.6.16-dev.test',
        modelConfigured: true,
        modelName: 'deepseek-chat',
        workspaces: 3,
        workspaceNames: ['Pilot', '官网'],
      }),
    ).toEqual({
      appVersion: '2.6.16-dev.test',
      modelConfigured: true,
      modelName: 'deepseek-chat',
      workspaces: 3,
      workspaceNames: ['Pilot', '官网'],
    })
  })

  it('对端只说模型没配好 → modelConfigured:false，版本留空', () => {
    expect(parseHostProbe({ modelConfigured: false })).toEqual({
      appVersion: '',
      modelConfigured: false,
      modelName: '',
      workspaces: null,
      workspaceNames: [],
    })
  })

  it('workspaceNames：去首尾空白、丢掉非字符串与空串、最多 16 条', () => {
    expect(
      parseHostProbe({ appVersion: '1', workspaceNames: [' Pilot ', '', 3, null, '官网'] })
        ?.workspaceNames,
    ).toEqual(['Pilot', '官网'])
    const many = Array.from({ length: 20 }, (_, i) => `w${i}`)
    expect(parseHostProbe({ appVersion: '1', workspaceNames: many })?.workspaceNames).toEqual(
      many.slice(0, 16),
    )
    expect(parseHostProbe({ appVersion: '1', workspaceNames: 'Pilot' })?.workspaceNames).toEqual([])
    expect(parseHostProbe({ appVersion: '1' })?.workspaceNames).toEqual([])
  })

  it('旧对端只回 { ok: true } → 视为探测失败 null', () => {
    expect(parseHostProbe({ ok: true })).toBeNull()
    expect(parseHostProbe({})).toBeNull()
    expect(parseHostProbe(null)).toBeNull()
    expect(parseHostProbe(undefined)).toBeNull()
    expect(parseHostProbe('2.6.16')).toBeNull()
    expect(parseHostProbe([{ appVersion: '2.6.16' }])).toBeNull()
  })

  it('modelConfigured 不是布尔就当没报，不按字符串猜', () => {
    const probe = parseHostProbe({ appVersion: '2.6.16', modelConfigured: 'yes' })
    expect(probe?.modelConfigured).toBeNull()
    expect(probe?.appVersion).toBe('2.6.16')
  })

  it('workspaces 只认非负有限数，取整；缺失或乱填给 null', () => {
    expect(parseHostProbe({ appVersion: '1', workspaces: 2.8 })?.workspaces).toBe(2)
    expect(parseHostProbe({ appVersion: '1', workspaces: 0 })?.workspaces).toBe(0)
    expect(parseHostProbe({ appVersion: '1', workspaces: -1 })?.workspaces).toBeNull()
    expect(parseHostProbe({ appVersion: '1', workspaces: '3' })?.workspaces).toBeNull()
    expect(parseHostProbe({ appVersion: '1' })?.workspaces).toBeNull()
  })

  it('字符串字段去首尾空白，空白版本当没报', () => {
    expect(parseHostProbe({ appVersion: ' 2.6.16 ', modelName: ' glm ' })).toMatchObject({
      appVersion: '2.6.16',
      modelName: 'glm',
    })
    expect(parseHostProbe({ appVersion: '   ' })).toBeNull()
  })
})

describe('describeHostProbe：一句人能看懂的探测摘要', () => {
  it('版本、工作区、模型都有 → 三个片段都写', () => {
    expect(
      describeHostProbe({
        appVersion: '2.6.16',
        modelConfigured: true,
        modelName: 'deepseek-chat',
        workspaces: 3,
        workspaceNames: [],
      }),
    ).toBe('对端版本 2.6.16，3 个工作区，会话模型 deepseek-chat')
  })

  it('带工作区名字时括在数量后面，能看出哪台有哪个仓库', () => {
    expect(
      describeHostProbe({
        appVersion: '2.6.16',
        modelConfigured: false,
        modelName: '',
        workspaces: 2,
        workspaceNames: ['Pilot', '官网'],
      }),
    ).toBe('对端版本 2.6.16，2 个工作区（Pilot、官网）')
  })

  it('没报模型名时写「已配置」占位', () => {
    expect(
      describeHostProbe({
        appVersion: '2.6.16',
        modelConfigured: true,
        modelName: '',
        workspaces: null,
        workspaceNames: [],
      }),
    ).toBe('对端版本 2.6.16，会话模型 (已配置)')
  })

  it('未配置模型不写进摘要，由调用方单独拦截', () => {
    expect(
      describeHostProbe({
        appVersion: '2.6.16',
        modelConfigured: false,
        modelName: '',
        workspaces: 1,
        workspaceNames: [],
      }),
    ).toBe('对端版本 2.6.16，1 个工作区')
  })
})

describe('RemoteProbeCache：按主机缓存 60 秒，失败也不阻断', () => {
  const ttl = REMOTE_PROBE_TTL_MS
  const reply = {
    appVersion: '2.6.16',
    modelConfigured: true,
    modelName: 'deepseek-chat',
    workspaces: 2,
    workspaceNames: [],
  }

  it('默认有效期就是 60 秒', () => {
    expect(ttl).toBe(60_000)
  })

  it('60 秒内同一台主机只问一次，命中缓存直接回上次结果', async () => {
    let calls = 0
    const request = async () => {
      calls += 1
      return reply
    }
    const cache = new RemoteProbeCache()
    const first = await cache.probe(request, 'h1', 0)
    const second = await cache.probe(request, 'h1', ttl - 1)
    expect(calls).toBe(1)
    expect(first).toEqual(second)
    expect(second?.appVersion).toBe('2.6.16')
  })

  it('满 60 秒后重新探测，拿到新结果', async () => {
    let calls = 0
    const request = async () => {
      calls += 1
      return calls === 1 ? reply : { ...reply, appVersion: '2.7.0' }
    }
    const cache = new RemoteProbeCache()
    await cache.probe(request, 'h1', 0)
    const again = await cache.probe(request, 'h1', ttl)
    expect(calls).toBe(2)
    expect(again?.appVersion).toBe('2.7.0')
  })

  it('不同主机各探各的', async () => {
    const seen: string[] = []
    const request = async (hostId: string) => {
      seen.push(hostId)
      return reply
    }
    const cache = new RemoteProbeCache()
    await cache.probe(request, 'h1', 0)
    await cache.probe(request, 'h2', 0)
    expect(seen).toEqual(['h1', 'h2'])
  })

  it('探测抛错（旧对端不支持）→ 返回 null 并缓存，不向外抛，60 秒内不再问', async () => {
    let calls = 0
    const request = async () => {
      calls += 1
      throw new Error('不支持该操作：host.probe')
    }
    const cache = new RemoteProbeCache()
    await expect(cache.probe(request, 'h1', 0)).resolves.toBeNull()
    await expect(cache.probe(request, 'h1', 1000)).resolves.toBeNull()
    expect(calls).toBe(1)
  })

  it('对端回了认不出的内容 → 同样按失败 null 缓存', async () => {
    let calls = 0
    const request = async () => {
      calls += 1
      return { ok: true }
    }
    const cache = new RemoteProbeCache()
    expect(await cache.probe(request, 'h1', 0)).toBeNull()
    expect(await cache.probe(request, 'h1', 1000)).toBeNull()
    expect(calls).toBe(1)
  })

  it('clear() 之后立即重新探测', async () => {
    let calls = 0
    const request = async () => {
      calls += 1
      return reply
    }
    const cache = new RemoteProbeCache()
    await cache.probe(request, 'h1', 0)
    cache.clear()
    await cache.probe(request, 'h1', 1)
    expect(calls).toBe(2)
  })
})

describe('对端 host.probe：hostProbePayload 只回版本、模型与工作区数', () => {
  const fakeServer = (options: {
    target: { model: string } | null
    model?: string
    workspaces?: number
    workspaceNames?: string[]
  }): CompanionServer =>
    ({
      options: {
        appVersion: '2.6.16-dev.test',
        store: {
          sessionModelTarget: () => options.target,
          settingsView: () => ({ model: options.model ?? '' }),
          workspaces: () =>
            Array.from({ length: options.workspaces ?? 0 }, (_, i) => ({
              path: `E:/w${i}`,
              name: options.workspaceNames?.[i],
            })),
        },
      },
    }) as unknown as CompanionServer

  it('会话模型可调：modelConfigured:true，带模型名', () => {
    const payload = hostProbePayload(fakeServer({ target: { model: 'deepseek-chat' }, workspaces: 3 }))
    expect(payload).toEqual({
      appVersion: '2.6.16-dev.test',
      modelConfigured: true,
      modelName: 'deepseek-chat',
      workspaces: 3,
      workspaceNames: [],
    })
  })

  it('带工作区名字时一并回报，最多 16 个', () => {
    const payload = hostProbePayload(
      fakeServer({ target: { model: 'deepseek-chat' }, workspaces: 2, workspaceNames: ['Pilot', '官网'] }),
    )
    expect(payload.workspaceNames).toEqual(['Pilot', '官网'])
  })

  it('选中端点没有可用 key（target 为空）：modelConfigured:false，不写模型名', () => {
    const payload = hostProbePayload(fakeServer({ target: null, model: 'deepseek-chat', workspaces: 1 }))
    expect(payload).toEqual({
      appVersion: '2.6.16-dev.test',
      modelConfigured: false,
      modelName: 'deepseek-chat',
      workspaces: 1,
      workspaceNames: [],
    })
  })

  it('完全没有模型名时不写 modelName 字段', () => {
    const payload = hostProbePayload(fakeServer({ target: null, model: '' }))
    expect(payload).toEqual({
      appVersion: '2.6.16-dev.test',
      modelConfigured: false,
      workspaces: 0,
      workspaceNames: [],
    })
    expect('modelName' in payload).toBe(false)
  })

  it('回包经 parseHostProbe 往返后仍是同一份事实', () => {
    const payload = hostProbePayload(fakeServer({ target: { model: 'deepseek-chat' }, workspaces: 2 }))
    expect(parseHostProbe(payload)).toEqual({
      appVersion: '2.6.16-dev.test',
      modelConfigured: true,
      modelName: 'deepseek-chat',
      workspaces: 2,
      workspaceNames: [],
    })
  })
})
