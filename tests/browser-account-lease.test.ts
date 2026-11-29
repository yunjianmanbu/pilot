import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserAccountService } from '../src/main/browser/service'
import { describeLease } from '../src/shared/browser-accounts'

const roots: string[] = []

async function freshService(): Promise<BrowserAccountService> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-browser-lease-'))
  roots.push(dir)
  return new BrowserAccountService(dir)
}

afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('账号窗口租约（一个窗口同时只给一个会话操作）', () => {
  it('先到先得：第二个会话拿不到，占用者原样交回', async () => {
    const service = await freshService()
    const account = await service.store.upsert({ platform: '小红书', label: '号A' })

    const first = await service.acquireLease(account.id, 's1')
    expect(first.ok).toBe(true)

    const second = await service.acquireLease(account.id, 's2')
    expect(second.ok).toBe(false)
    if (second.ok) throw new Error('expected conflict')
    expect(second.holder.sessionId).toBe('s1')
    // 失败不能改状态：占用者仍是 s1。
    expect((await service.store.get(account.id))?.lease?.sessionId).toBe('s1')
  })

  it('takeOver 才真的抢过来，并把原占用者交回给调用方去提示用户', async () => {
    const service = await freshService()
    const account = await service.store.upsert({ platform: '小红书', label: '号A' })
    await service.acquireLease(account.id, 's1')

    const taken = await service.acquireLease(account.id, 's2', { takeOver: true })
    expect(taken.ok).toBe(true)
    if (!taken.ok) throw new Error('expected ok')
    expect(taken.lease.sessionId).toBe('s2')
    expect(taken.previous?.sessionId).toBe('s1')
    expect((await service.store.get(account.id))?.lease?.sessionId).toBe('s2')
  })

  it('同一会话重复申请是幂等的，不刷新起始时间', async () => {
    const service = await freshService()
    const account = await service.store.upsert({ platform: '小红书', label: '号A' })
    const first = await service.acquireLease(account.id, 's1')
    if (!first.ok) throw new Error('expected ok')
    const again = await service.acquireLease(account.id, 's1')
    if (!again.ok) throw new Error('expected ok')
    expect(again.lease.since).toBe(first.lease.since)
  })

  it('只有持有者能放开，别的会话释放不动它', async () => {
    const service = await freshService()
    const account = await service.store.upsert({ platform: '小红书', label: '号A' })
    await service.acquireLease(account.id, 's1')

    expect(await service.releaseLease(account.id, 's2')).toBe(false)
    expect((await service.store.get(account.id))?.lease?.sessionId).toBe('s1')
    expect(await service.releaseLease(account.id, 's1')).toBe(true)
    expect((await service.store.get(account.id))?.lease).toBeNull()
  })

  it('账号不存在时抛错，而不是返回一个假的成功', async () => {
    const service = await freshService()
    await expect(service.acquireLease('nope', 's1')).rejects.toThrow('没有这个账号')
  })

  it('界面上点「打开」被别人占着时报可读错误，并且不会顺手改绑定', async () => {
    const service = await freshService()
    const account = await service.store.upsert({ platform: '小红书', label: '号A' })
    await service.acquireLease(account.id, 's1')

    await expect(service.bindAndOpen('s2', account.id)).rejects.toThrow('正在用这个账号的窗口')
    // 关键：租约失败必须发生在绑定与启动之前，否则用户会看到「已经切到这个号」
    // 但窗口其实还归别人。
    expect((await service.store.get(account.id))?.sessions).toEqual([])
    expect((await service.store.get(account.id))?.lease?.sessionId).toBe('s1')
  })

  it('确认接管后 bindAndOpen 才继续（这里只验证租约那一步的结果文案）', async () => {
    const service = await freshService()
    const account = await service.store.upsert({ platform: '小红书', label: '号A' })
    await service.acquireLease(account.id, 's1')

    // 接管路径会继续去启动浏览器，单测里不真起进程：只证明抢占本身成功。
    const lease = await service.acquireLease(account.id, 's2', { takeOver: true })
    expect(lease.ok).toBe(true)
    expect(describeLease(lease.ok ? lease.lease : null)).toContain('s2')
  })
})
