import { describe, expect, it } from 'vitest'
import { withLandedEdits } from '../src/main/agent/runner'
import { redactDetailValue } from '../src/main/app-log'

/**
 * 失败提示里要能看出「这一轮已经改了哪些文件」。
 *
 * 真实场景：流在最后一步中断，工具早就把文件写进磁盘了，用户只看到一句
 * `DeepSeek stream failed: terminated`，既不知道工作区已经变了，也不知道该回退到
 * 哪里；模型下一轮续写也会在看不到这些改动的前提下重做一遍。
 */
describe('withLandedEdits', () => {
  it('keeps the original message untouched when nothing was written', () => {
    // 没改过文件时不该多出一行「已写入磁盘」：读失败、启动失败都走这条路径，
    // 提示里提到文件只会让人以为代码被改了。
    expect(withLandedEdits('DeepSeek stream failed: terminated', new Set())).toBe(
      'DeepSeek stream failed: terminated',
    )
  })

  it('lists the files already on disk so the next step can resume', () => {
    const message = withLandedEdits(
      'DeepSeek stream failed: terminated',
      new Set(['src/main/a.ts', 'src/main/b.ts']),
    )
    expect(message).toContain('DeepSeek stream failed: terminated')
    expect(message).toContain('src/main/a.ts')
    expect(message).toContain('src/main/b.ts')
    expect(message).toContain('回退点')
  })

  it('caps the list so a long run cannot flood the failure notice', () => {
    const many = new Set(Array.from({ length: 9 }, (_, index) => `src/file-${index}.ts`))
    const message = withLandedEdits('failed', many)
    expect(message).toContain('src/file-0.ts')
    expect(message).toContain('等 9 个')
    // 第 7 个之后不再逐个列出，否则提示会长到看不见真正的错误。
    expect(message).not.toContain('src/file-6.ts')
  })
})

/**
 * 流中断的埋点字段必须能原样落到日志里。
 *
 * `app-log.ts` 会把键名命中 password/secret/token/content/message 之类的字段整段换成
 * `<redacted>`；真要量化「保住部分结果能省多少」时，被替掉的计数就等于没记。
 */
describe('model.stream_failed log detail', () => {
  it('keeps the counters readable instead of redacting them', () => {
    const detail = redactDetailValue({
      step: 12,
      textChars: 8000,
      reasoningChars: 1200,
      toolCalls: 2,
      finishReason: 'none',
      attempts: 2,
    })
    expect(detail).toEqual({
      step: 12,
      textChars: 8000,
      reasoningChars: 1200,
      toolCalls: 2,
      finishReason: 'none',
      attempts: 2,
    })
  })
})
