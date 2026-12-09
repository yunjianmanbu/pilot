/**
 * 全局记忆（跟着人走的那一层）落盘回环 + 两层合并规则。
 *
 * 为什么要单独一份测试：
 * - 项目记忆存在 store 的 `workspace.memory`，全局记忆存在 `userData/memory.json`，
 *   两条完全不同的落盘路径。store 的 persist-roundtrip 测试覆盖不到这一层；
 * - 「换项目不用重新交代」这个需求只有真的写进 userData 才算实现，
 *   只改内存或界面在同一个进程里也看着是通的（内存池按目录缓存）。
 *
 * 所以这里每一步都两头下注：磁盘上的 JSON 里必须出现刚写的内容，再用
 * `new GlobalMemoryStore(dir)`（绕过按目录缓存 = 等价冷启动）读回。
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlobalMemoryStore } from '../src/main/global-memory-service'
import { mergeMemoryLayers } from '../src/shared/memory'
import type { MemoryEntry } from '../src/shared/types'

let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pilot-global-memory-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const entry = (overrides: Partial<MemoryEntry> & { id: string }): MemoryEntry => ({
  content: 'default',
  source: 'user',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
})

describe('global memory persistence', () => {
  it('writes to userData/memory.json and reads back from a fresh store instance', async () => {
    const store = new GlobalMemoryStore(dir)
    await store.add('这个用户习惯用 pnpm，不要用 npm', 'user')

    // 1. 磁盘字节里真的出现了这条内容
    const raw = await readFile(join(dir, 'memory.json'), 'utf8')
    expect(raw).toContain('这个用户习惯用 pnpm')
    expect(raw).toContain('"version": 1')

    // 2. 全新实例（等价重启）读回同一条
    const reopened = new GlobalMemoryStore(dir)
    const list = await reopened.list()
    expect(list).toHaveLength(1)
    expect(list[0]?.content).toBe('这个用户习惯用 pnpm，不要用 npm')
    expect(list[0]?.source).toBe('user')
  })

  it('persists deletion so a restart does not resurrect the entry', async () => {
    const store = new GlobalMemoryStore(dir)
    const saved = await store.add('临时记住的一件事', 'user')
    await store.remove(saved.id)

    const reopened = new GlobalMemoryStore(dir)
    expect(await reopened.list()).toEqual([])
    const raw = await readFile(join(dir, 'memory.json'), 'utf8')
    expect(raw).not.toContain('临时记住的一件事')
  })

  it('counts a repeated derivation instead of storing a duplicate', async () => {
    const store = new GlobalMemoryStore(dir)
    await store.add('同一句话', 'agent')
    const second = await store.add('同一句话', 'agent')
    expect(second.reinforced).toBe(1)

    const reopened = new GlobalMemoryStore(dir)
    const list = await reopened.list()
    expect(list).toHaveLength(1)
    expect(list[0]?.reinforced).toBe(1)
  })

  it('refuses secret-shaped content without writing anything', async () => {
    const store = new GlobalMemoryStore(dir)
    await expect(store.add('api_key = sk-abcdefghijklmnopqrstuvwxyz012345', 'user')).rejects.toThrow()
    const reopened = new GlobalMemoryStore(dir)
    expect(await reopened.list()).toEqual([])
  })

  it('records injection counts on disk so ranking can settle over time', async () => {
    const store = new GlobalMemoryStore(dir)
    const saved = await store.add('被注入过一次的记忆', 'user')
    await store.noteInjected([saved.id])

    const reopened = new GlobalMemoryStore(dir)
    const [read] = await reopened.list()
    expect(read?.injected).toBe(1)
  })
})

describe('mergeMemoryLayers', () => {
  it('puts the project layer first and marks the scope of every entry', () => {
    const merged = mergeMemoryLayers(
      [entry({ id: 'p1', content: '项目用 pnpm' })],
      [entry({ id: 'g1', content: '统一用中文回复' })],
    )
    expect(merged.map((each) => each.scope)).toEqual(['project', 'global'])
    expect(merged.map((each) => each.id)).toEqual(['p1', 'g1'])
  })

  it('keeps the project copy when both layers say the same thing', () => {
    const merged = mergeMemoryLayers(
      [entry({ id: 'p1', content: '  提交前必须跑 typecheck ' })],
      [entry({ id: 'g1', content: '提交前必须跑 typecheck' })],
    )
    expect(merged).toHaveLength(1)
    expect(merged[0]?.id).toBe('p1')
    expect(merged[0]?.scope).toBe('project')
  })

  it('treats an empty project layer as "global only" without inventing entries', () => {
    const merged = mergeMemoryLayers([], [entry({ id: 'g1', content: '全局偏好' })])
    expect(merged).toHaveLength(1)
    expect(merged[0]?.scope).toBe('global')
  })
})
