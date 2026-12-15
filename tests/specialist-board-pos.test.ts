// 专员任务板的拖动与位置记忆：纯计算，喂数值即可断言。
//
// 这里测三件事：
// 1. 落盘与重开回显：写一次 → 读回原始字节 → 换一个全新存储实例重读，等价于重开窗口；
// 2. 坏数据不炸：非法 JSON、缺字段、NaN 一律退回「没拖过」，不能让板子落到看不见的地方；
// 3. 夹紧边界：拖动与 resize 都会把位置夹回容器内，标题栏至少留得出来。

import { describe, expect, it } from 'vitest'
import {
  BOARD_POS_KEY,
  DRAG_MARGIN,
  DRAG_THRESHOLD,
  MIN_VISIBLE_HEIGHT,
  clampBoardPos,
  isDragGesture,
  readBoardPos,
  writeBoardPos,
  type BoardPosStorage,
} from '../src/renderer/src/components/specialist-board-pos'

/** 内存版 localStorage：Map 换成新实例就是一次「重开窗口」。 */
function memoryStorage(seed: Record<string, string> = {}): BoardPosStorage & {
  dump: () => Record<string, string>
} {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
    removeItem: (key) => {
      map.delete(key)
    },
    dump: () => Object.fromEntries(map),
  }
}

describe('位置落盘与重开回显', () => {
  it('写入后磁盘上是这份 JSON，换个新存储实例仍读得回来', () => {
    const storage = memoryStorage()
    writeBoardPos({ left: 120.4, top: 64.6 }, storage)

    // 先看原始字节：位置是取整后的两个数，没有多余字段。
    expect(JSON.parse(storage.dump()[BOARD_POS_KEY] ?? 'null')).toEqual({ left: 120, top: 65 })

    // 等价冷启动：换一个新实例，只靠存储里的字符串读回。
    const reopened = memoryStorage(storage.dump())
    expect(readBoardPos(reopened)).toEqual({ left: 120, top: 65 })
  })

  it('没有记录时返回 null，位置交回样式表', () => {
    expect(readBoardPos(memoryStorage())).toBeNull()
  })

  it('传 null 表示忘掉位置', () => {
    const storage = memoryStorage()
    writeBoardPos({ left: 10, top: 20 }, storage)
    writeBoardPos(null, storage)
    expect(storage.getItem(BOARD_POS_KEY)).toBeNull()
    expect(readBoardPos(storage)).toBeNull()
  })

  it('存储写不进去时不影响调用方', () => {
    const broken: BoardPosStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota exceeded')
      },
      removeItem: () => {
        throw new Error('quota exceeded')
      },
    }
    expect(() => writeBoardPos({ left: 1, top: 2 }, broken)).not.toThrow()
    expect(() => writeBoardPos(null, broken)).not.toThrow()
    expect(readBoardPos(null)).toBeNull()
  })
})

describe('坏数据退回默认位', () => {
  it.each([
    ['非法 JSON', '{not json'],
    ['不是对象', '42'],
    ['缺字段', JSON.stringify({ left: 10 })],
    ['类型不对', JSON.stringify({ left: '10', top: 20 })],
    ['NaN 被写成 null', JSON.stringify({ left: null, top: 20 })],
  ])('%s 时返回 null', (_label, raw) => {
    expect(readBoardPos(memoryStorage({ [BOARD_POS_KEY]: raw }))).toBeNull()
  })
})

describe('拖动阈值', () => {
  it('小于阈值算点击，超过算拖动', () => {
    expect(isDragGesture(0, 0)).toBe(false)
    expect(isDragGesture(DRAG_THRESHOLD - 1, 0)).toBe(false)
    expect(isDragGesture(0, -(DRAG_THRESHOLD - 1))).toBe(false)
    expect(isDragGesture(DRAG_THRESHOLD, 0)).toBe(true)
    expect(isDragGesture(0, DRAG_THRESHOLD + 5)).toBe(true)
  })
})

describe('夹紧边界', () => {
  const bounds = { width: 1000, height: 700, boardWidth: 248 }

  it('正常区间原样返回（四舍五入留下的误差也在里面）', () => {
    expect(clampBoardPos({ left: 400, top: 200 }, bounds)).toEqual({ left: 400, top: 200 })
  })

  it('往左拖得太远时贴住左边距', () => {
    expect(clampBoardPos({ left: -300, top: 200 }, bounds).left).toBe(DRAG_MARGIN)
  })

  it('往右拖得太远时右缘不出容器', () => {
    const { left } = clampBoardPos({ left: 5000, top: 200 }, bounds)
    expect(left).toBe(bounds.width - bounds.boardWidth - DRAG_MARGIN)
  })

  it('往上拖到负值时贴顶', () => {
    expect(clampBoardPos({ left: 400, top: -80 }, bounds).top).toBe(0)
  })

  it('往下拖得太远时至少留出标题栏高度', () => {
    const { top } = clampBoardPos({ left: 400, top: 9999 }, bounds)
    expect(top).toBe(bounds.height - MIN_VISIBLE_HEIGHT)
  })

  it('容器比板子还窄时不返回反区间', () => {
    const narrow = { width: 120, height: 60, boardWidth: 200 }
    expect(clampBoardPos({ left: 50, top: 50 }, narrow)).toEqual({
      left: DRAG_MARGIN,
      top: 60 - MIN_VISIBLE_HEIGHT,
    })
  })
})
