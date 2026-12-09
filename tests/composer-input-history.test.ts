import { describe, expect, it, vi } from 'vitest'
import {
  adoptNoSessionHistory,
  INPUT_HISTORY_KEY,
  NO_SESSION_HISTORY_KEY,
  readInputHistory,
  rememberInput,
  type InputHistoryStorage,
} from '../src/renderer/src/components/chat/composer-state'

/**
 * 输入框上下键翻的历史**只属于当前会话**。
 *
 * 以前是一个全局数组 `pilot.input-history.v1`：在 A 项目里按上键能翻到 B 项目
 * 发过的指令，误发就是把上下文带进另一个项目。这里钉住四件事：
 * 1. 会话之间互不可见（同一个会话内仍然正常翻）；
 * 2. 真的写进了存储的原始字节，不是只改内存；
 * 3. 换一个全新的模块实例读同一份存储还能读回（等价冷启动）；
 * 4. 空态输入框发出的那条指令归它创建出来的会话，而不是别的老会话。
 */

function memoryStorage(seed: Record<string, string> = {}): InputHistoryStorage & {
  raw: Map<string, string>
} {
  const raw = new Map<string, string>(Object.entries(seed))
  return {
    raw,
    getItem: (key) => raw.get(key) ?? null,
    setItem: (key, value) => {
      raw.set(key, value)
    },
  }
}

describe('composer input history is per session', () => {
  it('keeps each session to its own prompts', () => {
    const storage = memoryStorage()
    rememberInput('A', '修一下 A 的登录', storage)
    rememberInput('A', '跑 A 的测试', storage)
    rememberInput('B', 'B 项目的部署脚本', storage)

    expect(readInputHistory('A', storage)).toEqual(['跑 A 的测试', '修一下 A 的登录'])
    expect(readInputHistory('B', storage)).toEqual(['B 项目的部署脚本'])
    // 没发过指令的会话什么都不翻出来，不会借到别人的历史。
    expect(readInputHistory('C', storage)).toEqual([])
  })

  it('writes raw JSON per slot and reads it back after a restart', async () => {
    const storage = memoryStorage()
    rememberInput('A', '第一条', storage)

    const stored = JSON.parse(storage.raw.get(INPUT_HISTORY_KEY) ?? 'null') as Array<{
      id: string
      entries: string[]
    }>
    expect(stored).toEqual([{ id: 'A', entries: ['第一条'] }])

    // 换一个全新的模块实例读同一份底层数据 = 冷启动后重新读一遍。
    vi.resetModules()
    const fresh = await import('../src/renderer/src/components/chat/composer-state')
    const restarted = memoryStorage(Object.fromEntries(storage.raw))
    expect(fresh.readInputHistory('A', restarted)).toEqual(['第一条'])
    expect(fresh.readInputHistory('B', restarted)).toEqual([])
  })

  it('dedupes a repeated prompt and puts it first', () => {
    const storage = memoryStorage()
    rememberInput('A', '一', storage)
    rememberInput('A', '二', storage)
    rememberInput('A', '一', storage)
    expect(readInputHistory('A', storage)).toEqual(['一', '二'])
  })

  it('ignores blank prompts', () => {
    const storage = memoryStorage()
    rememberInput('A', '   ', storage)
    expect(readInputHistory('A', storage)).toEqual([])
    expect(storage.raw.get(INPUT_HISTORY_KEY)).toBeUndefined()
  })

  it('caps one session and the number of slots', () => {
    const storage = memoryStorage()
    for (let i = 0; i < 60; i += 1) rememberInput('A', `第 ${i} 条`, storage)
    const kept = readInputHistory('A', storage)
    expect(kept).toHaveLength(40)
    expect(kept[0]).toBe('第 59 条')

    for (let i = 0; i < 60; i += 1) rememberInput(`S${i}`, `槽 ${i}`, storage)
    const slots = JSON.parse(storage.raw.get(INPUT_HISTORY_KEY) ?? '[]') as unknown[]
    expect(slots).toHaveLength(40)
    // 保留最近用过的槽：最后写入的那个还在。
    expect(readInputHistory('S59', storage)).toEqual(['槽 59'])
  })

  it('hands the empty-state prompt over to the session it creates', () => {
    const storage = memoryStorage()
    rememberInput(null, '建立一个新任务', storage)
    // 还没有会话时归空态槽，别的会话看不到。
    expect(readInputHistory('new-session', storage)).toEqual([])
    expect(readInputHistory(null, storage)).toEqual(['建立一个新任务'])

    adoptNoSessionHistory('new-session', storage)
    expect(readInputHistory('new-session', storage)).toEqual(['建立一个新任务'])
    expect(readInputHistory(null, storage)).toEqual([])
  })

  it('adoption merges with what the session already had, without duplicates', () => {
    const storage = memoryStorage()
    rememberInput('A', 'A 自己的', storage)
    rememberInput(null, 'A 自己的', storage)
    rememberInput(null, '空态的', storage)

    adoptNoSessionHistory('A', storage)
    expect(readInputHistory('A', storage)).toEqual(['空态的', 'A 自己的'])
    expect(readInputHistory(null, storage)).toEqual([])
  })

  it('does nothing when there is nothing to adopt', () => {
    const storage = memoryStorage()
    rememberInput('A', 'A 的', storage)
    adoptNoSessionHistory('A', storage)
    adoptNoSessionHistory(null, storage)
    adoptNoSessionHistory(NO_SESSION_HISTORY_KEY, storage)
    expect(readInputHistory('A', storage)).toEqual(['A 的'])
  })

  it('survives a broken or throwing storage', () => {
    expect(readInputHistory('A', memoryStorage({ [INPUT_HISTORY_KEY]: 'not json' }))).toEqual([])
    expect(readInputHistory('A', memoryStorage({ [INPUT_HISTORY_KEY]: '{"a":1}' }))).toEqual([])
    const throwing: InputHistoryStorage = {
      getItem() {
        throw new Error('quota denied')
      },
      setItem() {
        throw new Error('quota denied')
      },
    }
    expect(readInputHistory('A', throwing)).toEqual([])
    expect(() => rememberInput('A', '还能发出去', throwing)).not.toThrow()
  })
})
