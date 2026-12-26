import { describe, expect, it } from 'vitest'
import {
  REASONING_EFFORTS,
  isReasoningEffort,
  normalizeReasoningEffort,
  reasoningEffortParam,
} from '../src/shared/reasoning'

// 思考不提供「完全关闭」档：opencode 也不关，请求不带 `thinking`/`reasoning_effort`，
// 由模型自己决定哪几步思考，即这里的 `default`。旧客户端的 `off` 存进磁盘后应回落。
describe('reasoning effort', () => {
  it('offers default/low/high/max and no off switch', () => {
    expect(REASONING_EFFORTS).toEqual(['default', 'low', 'high', 'max'])
    expect(isReasoningEffort('off')).toBe(false)
  })

  it('a stored off value falls back to default', () => {
    expect(normalizeReasoningEffort('off', 'high')).toBe('high')
    expect(normalizeReasoningEffort('off', 'default')).toBe('default')
    expect(normalizeReasoningEffort('bogus', 'default')).toBe('default')
  })

  it('low/high/max still map to the OpenAI field, default sends none', () => {
    expect(reasoningEffortParam('low')).toBe('low')
    expect(reasoningEffortParam('high')).toBe('high')
    expect(reasoningEffortParam('max')).toBe('max')
    expect(reasoningEffortParam('default')).toBeUndefined()
  })
})
