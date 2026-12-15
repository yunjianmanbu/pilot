import { describe, expect, it } from 'vitest'
import {
  PACK_TEXT_RATIO,
  EMPTY_PACK_ESTIMATE,
  estimatePackSize,
  packCompressRatio,
  packPathExtension,
} from '../src/shared/workspace-pack'

// 预估大小是「给用户看的数字」，所以这里钉住的是口径而不是某个真实工作区：
// 文本按 0.4 折算、已压缩格式按原大、JSON 也按文本折算、跳过数不影响字节数。
describe('导出包预估大小', () => {
  it('按扩展名给出压缩率', () => {
    expect(packPathExtension('src/main/store.ts')).toBe('.ts')
    expect(packPathExtension('assets/logo.PNG')).toBe('.png')
    expect(packPathExtension('Makefile')).toBe('')
    expect(packCompressRatio('a.ts')).toBe(PACK_TEXT_RATIO)
    // 图片已经是压缩格式，再压没有收益，按原大计入。
    expect(packCompressRatio('a.png')).toBe(1)
    // 认不出的扩展名按 0.75，宁可估大一点。
    expect(packCompressRatio('a.unknownext')).toBe(0.75)
  })

  it('文件、检查点与 JSON 分别折算后相加', () => {
    const estimate = estimatePackSize({
      files: [
        { path: 'src/a.ts', size: 1000 },
        { path: 'img/b.png', size: 2000 },
      ],
      checkpoints: [{ path: 'cp-1.json', size: 500 }],
      dataBytes: 400,
    })
    expect(estimate.files).toBe(2)
    expect(estimate.fileBytes).toBe(3000)
    expect(estimate.checkpoints).toBe(1)
    expect(estimate.checkpointBytes).toBe(500)
    expect(estimate.rawBytes).toBe(3000 + 500 + 400)
    // 1000*0.4 + 2000*1 + 500*0.4 + 400*0.4 = 400 + 2000 + 200 + 160
    expect(estimate.estimatedBytes).toBe(2760)
  })

  it('被跳过的文件只计数，不进入字节数', () => {
    const estimate = estimatePackSize({
      files: [{ path: 'ok.ts', size: 100 }],
      checkpoints: [],
      dataBytes: 0,
      skippedFiles: 3,
      truncated: true,
    })
    expect(estimate.skippedFiles).toBe(3)
    expect(estimate.truncated).toBe(true)
    expect(estimate.fileBytes).toBe(100)
  })

  it('全部为空时是 0，不会是 NaN', () => {
    const estimate = estimatePackSize({ files: [], checkpoints: [], dataBytes: 0 })
    expect(estimate).toEqual({ ...EMPTY_PACK_ESTIMATE })
  })

  it('会话勾掉后 JSON 字节归零（范围真的影响预估）', () => {
    const withSessions = estimatePackSize({
      files: [],
      checkpoints: [],
      dataBytes: 10_000,
    })
    const without = estimatePackSize({ files: [], checkpoints: [], dataBytes: 0 })
    expect(withSessions.estimatedBytes).toBe(4000)
    expect(without.estimatedBytes).toBe(0)
  })
})
