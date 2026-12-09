import { describe, expect, it } from 'vitest'
import {
  MAX_FAVORITE_FILES,
  sanitizeFavoriteFile,
} from '../src/main/store-schema'

/**
 * 收藏的读侧定形：缺工作区/缺路径的条目被丢掉、重复的「工作区+路径」
 * 只留一条、时间不合法时不会把条目排到看不见的地方。
 *
 * 这里只盖读侧。真落盘（写一次 → 读 core 字节 → 新 Store 重读）在
 * tests/persist-roundtrip.test.ts 里，因为那里已有重启回环的夹具。
 */
describe('收藏文件的读侧定形', () => {
  it('缺 workspace 或 path 的条目被丢弃', () => {
    expect(sanitizeFavoriteFile(null)).toBeNull()
    expect(sanitizeFavoriteFile({ workspace: '', path: 'a.ts' })).toBeNull()
    expect(sanitizeFavoriteFile({ workspace: 'E:/w', path: '  ' })).toBeNull()
  })

  it('保留工作区与相对路径，名字缺省用 basename', () => {
    const entry = sanitizeFavoriteFile({
      id: 'f1',
      workspace: 'E:/w',
      path: 'src/app.ts',
      addedAt: '2026-01-02T03:04:05.000Z',
    })
    expect(entry).toEqual({
      id: 'f1',
      workspace: 'E:/w',
      path: 'src/app.ts',
      name: 'app.ts',
      addedAt: '2026-01-02T03:04:05.000Z',
    })
  })

  it('时间不合法时兜底为当前时间，并保留上限常量', () => {
    const entry = sanitizeFavoriteFile({
      workspace: 'E:/w',
      path: 'a.ts',
      addedAt: 'not-a-date',
    })
    expect(entry).not.toBeNull()
    expect(Number.isFinite(Date.parse(entry!.addedAt))).toBe(true)
    expect(MAX_FAVORITE_FILES).toBeGreaterThan(0)
  })
})
