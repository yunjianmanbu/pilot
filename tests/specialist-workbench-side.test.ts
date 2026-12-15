/**
 * 专员会话右栏收起状态的持久化测试。
 *
 * 判据是「重启后还记得」：写入后不能只看同一个内存对象，要用一份全新的
 * 读取口令（新的 store 实例）再读一次，等于冷启动。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  WORKBENCH_SIDE_KEY,
  WORKBENCH_WIDTH_DEFAULT,
  WORKBENCH_WIDTH_KEY,
  WORKBENCH_WIDTH_MAX,
  WORKBENCH_WIDTH_MIN,
  clampWorkbenchWidth,
  readWorkbenchSideOpen,
  readWorkbenchWidth,
  writeWorkbenchSideOpen,
  writeWorkbenchWidth,
  type SideStore,
} from '../src/renderer/src/components/specialist-workbench-side'

/**
 * 内存版的 localStorage：只在测试里用，键值原样保留字符串。
 *
 * `data` 可以被多个 store 共享：这是「同一台机器的磁盘，两个不同的进程」——
 * 换成新 store 而共享字节，才是真正的冷启动读回。
 */
function storeOn(data: Record<string, string> = {}): SideStore & {
  raw(): Record<string, string>
} {
  return {
    getItem: (key) => (key in data ? data[key]! : null),
    setItem: (key, value) => {
      data[key] = value
    },
    raw: () => data,
  }
}

describe('专员右栏：收起状态', () => {
  it('没存过时默认展开', () => {
    expect(readWorkbenchSideOpen(storeOn())).toBe(true)
  })

  it('收起后磁盘上是 0，冷启动读回来还是收起', () => {
    const first = storeOn()
    writeWorkbenchSideOpen(false, first)
    // 先看落盘字节：只改内存、写错键都会在这里露出来。
    expect(first.raw()[WORKBENCH_SIDE_KEY]).toBe('0')
    // 再拿一份全新的 store 读同一份字节：等价重启后的第一次渲染。
    expect(readWorkbenchSideOpen(storeOn(first.raw()))).toBe(false)
  })

  it('展开后磁盘上是 1，冷启动读回来是展开', () => {
    const first = storeOn()
    writeWorkbenchSideOpen(false, first)
    writeWorkbenchSideOpen(true, first)
    expect(first.raw()[WORKBENCH_SIDE_KEY]).toBe('1')
    expect(readWorkbenchSideOpen(storeOn(first.raw()))).toBe(true)
  })

  it('存储里是别的值时按展开处理，不因为脏数据把工作台藏起来', () => {
    const dirty = storeOn({ [WORKBENCH_SIDE_KEY]: 'true' })
    expect(readWorkbenchSideOpen(dirty)).toBe(true)
  })

  /**
   * 右栏挤在 360px 里，整页版工作台会把自己的标题和两列资源一起塞进去：
   * 名字重复一遍、列表被压成一行一个词。`embedded` 是可选项，漏传不报错，
   * 只能在源码上钉一道 —— 这里断言的是装配方式，不是样式。
   */
  it('右栏装配工作台时必须走嵌入版（embedded）', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../src/renderer/src/components/SpecialistDeskSide.tsx', import.meta.url)),
      'utf8',
    )
    const start = source.indexOf('<SpecialistWorkbench')
    expect(start).toBeGreaterThan(-1)
    const tag = source.slice(start, source.indexOf('/>', start))
    expect(tag).toMatch(/\bembedded\b/)
  })

  it('读写抛异常（隐私模式）时不让界面崩，只是回落到默认展开', () => {
    const broken: SideStore = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    }
    expect(() => writeWorkbenchSideOpen(false, broken)).not.toThrow()
    expect(readWorkbenchSideOpen(broken)).toBe(true)
  })
})

describe('专员右栅：宽度', () => {
  it('没存过时是默认 360px', () => {
    expect(readWorkbenchWidth(storeOn())).toBe(WORKBENCH_WIDTH_DEFAULT)
  })

  it('拖到 520px 后磁盘上是 520，冷启动读回来还是 520', () => {
    const first = storeOn()
    writeWorkbenchWidth(520, first)
    expect(first.raw()[WORKBENCH_WIDTH_KEY]).toBe('520')
    expect(readWorkbenchWidth(storeOn(first.raw()))).toBe(520)
  })

  it('越界值夹进 320–720，但不会静默把栏位挤成 0', () => {
    const wide = storeOn()
    writeWorkbenchWidth(9999, wide)
    expect(wide.raw()[WORKBENCH_WIDTH_KEY]).toBe(String(WORKBENCH_WIDTH_MAX))
    const narrow = storeOn()
    writeWorkbenchWidth(12, narrow)
    expect(narrow.raw()[WORKBENCH_WIDTH_KEY]).toBe(String(WORKBENCH_WIDTH_MIN))
  })

  it('读盘时也夹紧：早版本写进去的超界值不会把右栅弄没', () => {
    expect(readWorkbenchWidth(storeOn({ [WORKBENCH_WIDTH_KEY]: '1024' }))).toBe(
      WORKBENCH_WIDTH_MAX,
    )
    expect(readWorkbenchWidth(storeOn({ [WORKBENCH_WIDTH_KEY]: '100' }))).toBe(
      WORKBENCH_WIDTH_MIN,
    )
  })

  it('脏数据 / 空字符串 / NaN 一律回落到默认值', () => {
    for (const raw of ['', 'wide', 'NaN', 'null']) {
      expect(readWorkbenchWidth(storeOn({ [WORKBENCH_WIDTH_KEY]: raw }))).toBe(
        WORKBENCH_WIDTH_DEFAULT,
      )
    }
  })

  it('夹紧函数对非数字也给出默认值，不返回 NaN 交给样式', () => {
    expect(clampWorkbenchWidth(Number.NaN)).toBe(WORKBENCH_WIDTH_DEFAULT)
    expect(clampWorkbenchWidth(Number.POSITIVE_INFINITY)).toBe(WORKBENCH_WIDTH_DEFAULT)
    expect(clampWorkbenchWidth(457.6)).toBe(458)
  })

  it('写盘抛异常时不崩，只是这次宽度记不住', () => {
    const broken: SideStore = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    }
    expect(() => writeWorkbenchWidth(600, broken)).not.toThrow()
    expect(readWorkbenchWidth(broken)).toBe(WORKBENCH_WIDTH_DEFAULT)
  })

  /** 两个偏好各用各的键：宽度存坏了不能连带把收起状态读成 false。 */
  it('宽度与收起状态互不干扰', () => {
    const store = storeOn()
    writeWorkbenchWidth(680, store)
    writeWorkbenchSideOpen(false, store)
    const reopened = storeOn(store.raw())
    expect(readWorkbenchWidth(reopened)).toBe(680)
    expect(readWorkbenchSideOpen(reopened)).toBe(false)
  })
})
