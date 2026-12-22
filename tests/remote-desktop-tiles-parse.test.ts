import { describe, expect, it } from 'vitest'
import { parseRemoteDesktopTiles } from '../src/main/remote/remote-desktop-tiles'

const item = (over: Record<string, unknown> = {}) => ({
  index: 0,
  x: 0,
  y: 0,
  width: 226,
  height: 225,
  dataUrl: 'data:image/jpeg;base64,AAAA',
  ...over,
})
const base = { cols: 7, rows: 4, width: 1600, height: 900 }

describe('parseRemoteDesktopTiles: 对端分块增量的外部输入校验', () => {
  it('合法的分块原样返回', () => {
    const parsed = parseRemoteDesktopTiles({ ...base, items: [item(), item({ index: 6, x: 1374, y: 0 })] })
    expect(parsed).toBeDefined()
    expect(parsed?.cols).toBe(7)
    expect(parsed?.items).toHaveLength(2)
    expect(parsed?.items[1]?.x).toBe(1374)
  })

  it('不是对象或缺少网格信息时丢弃', () => {
    expect(parseRemoteDesktopTiles(null)).toBeUndefined()
    expect(parseRemoteDesktopTiles('x')).toBeUndefined()
    expect(parseRemoteDesktopTiles({ items: [item()] })).toBeUndefined()
    expect(parseRemoteDesktopTiles({ ...base, cols: 0, items: [item()] })).toBeUndefined()
  })

  it('网格超过 12×12 或空数组、超量数组时丢弃', () => {
    expect(parseRemoteDesktopTiles({ ...base, cols: 13, items: [item()] })).toBeUndefined()
    expect(parseRemoteDesktopTiles({ ...base, rows: 13, items: [item()] })).toBeUndefined()
    expect(parseRemoteDesktopTiles({ ...base, items: [] })).toBeUndefined()
    const many = Array.from({ length: 145 }, (_, i) => item({ index: i }))
    expect(parseRemoteDesktopTiles({ ...base, items: many })).toBeUndefined()
  })

  it('任何一块越界或不是图片都整份丢弃，不返回半截数据', () => {
    expect(parseRemoteDesktopTiles({ ...base, items: [item(), item({ index: 1, x: 1500, width: 226 })] })).toBeUndefined()
    expect(parseRemoteDesktopTiles({ ...base, items: [item(), item({ index: 1, dataUrl: 'http://x/y.jpg' })] })).toBeUndefined()
    expect(parseRemoteDesktopTiles({ ...base, items: [item(), item({ index: 1, height: 0 })] })).toBeUndefined()
  })
})
