import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { devCounterPath, readDevCounter, writeDevCounter } from '../scripts/lib/dev-version-counter.mjs'

/**
 * 开发版计数器是「下一个号从哪里来」的唯一依据，丢了或读错就会重号 / 降级。
 * 所以按仓库对持久化的判据验：写一次 → 读磁盘字节 → 重新读回（等价新进程）。
 */
describe('开发版计数器 dev-version.json', () => {
  const dirs: string[] = []
  const tmpFile = () => {
    const dir = mkdtempSync(join(tmpdir(), 'pilot-dev-version-'))
    dirs.push(dir)
    return devCounterPath(dir)
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('文件名与 package.json 同级', () => {
    expect(devCounterPath('C:/repo/pilot/pilot')).toMatch(/pilot[\\/]pilot[\\/]dev-version\.json$/)
  })

  it('写进去的字节能被重新读回，并预告下一次的号', () => {
    const file = tmpFile()
    expect(readDevCounter(file)).toBe('')

    const bytes = writeDevCounter(file, '1.10.10')
    expect(bytes).toBeGreaterThan(0)

    const raw = JSON.parse(readFileSync(file, 'utf8'))
    expect(raw.lastDev).toBe('1.10.10')
    expect(raw.nextDev).toBe('1.10.11')
    expect(typeof raw.updatedAt).toBe('string')

    // 等价冷启动：重新从磁盘读，不依赖任何内存态。
    expect(readDevCounter(file)).toBe('1.10.10')
  })

  it('连续推进是末位 +1，不会回到小手', () => {
    const file = tmpFile()
    writeDevCounter(file, '1.10.9')
    writeDevCounter(file, '1.10.10')
    expect(readDevCounter(file)).toBe('1.10.10')
  })

  it('缺失、损坏、字段不对都当作没有计数器', () => {
    const file = tmpFile()
    expect(readDevCounter(file)).toBe('')

    writeFileSync(file, '{ 坏掉的 json', 'utf8')
    expect(readDevCounter(file)).toBe('')

    writeFileSync(file, JSON.stringify({ lastDev: '1.10.9-dev.202612031602' }), 'utf8')
    expect(readDevCounter(file)).toBe('')

    writeFileSync(file, JSON.stringify({ lastDev: 110 }), 'utf8')
    expect(readDevCounter(file)).toBe('')
  })

  it('写不合规的号直接报错，不静默丢号', () => {
    const file = tmpFile()
    expect(() => writeDevCounter(file, '1.10')).toThrow(/不是 x\.y\.z/)
    expect(() => writeDevCounter(file, '1.10.9-dev')).toThrow(/不是 x\.y\.z/)
  })
})
