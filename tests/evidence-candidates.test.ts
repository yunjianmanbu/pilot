import { describe, expect, it } from 'vitest'
import { evidenceCandidates } from '../src/main/agent/evolution/evidence'
import type { RunRecord } from '../src/shared/types'

function run(over: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run-1',
    sessionId: 's-1',
    prompt: 'p',
    status: 'completed',
    startedAt: '2026-12-06T00:00:00.000Z',
    steps: 3,
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    toolCalls: 2,
    toolErrors: 0,
    ...over,
  }
}

const verification = (
  over: Partial<NonNullable<RunRecord['verification']>> = {},
): NonNullable<RunRecord['verification']> => ({
  attempted: 1,
  passed: 1,
  failed: 0,
  filesChanged: true,
  checkedAfterLastEdit: true,
  ...over,
})

describe('evidenceCandidates', () => {
  it('keeps provenance and verification facts separate and counted', () => {
    const candidates = evidenceCandidates([
      run({
        continuationReason: 'step-limit',
        verification: verification({ lastOutcome: 'passed' }),
      }),
      run({
        id: 'run-2',
        verification: verification({ lastOutcome: 'failed', passed: 0, failed: 1, checkedAfterLastEdit: false }),
      }),
    ])
    expect(candidates).toEqual([
      { field: 'continuationReason', count: 1, values: [{ key: 'step-limit', count: 1 }] },
      {
        field: 'verification.outcome',
        count: 2,
        values: [{ key: 'passed', count: 1 }, { key: 'failed', count: 1 }],
      },
      {
        field: 'verification.afterLastEdit',
        count: 2,
        values: [{ key: 'passed', count: 1 }, { key: 'missing', count: 1 }],
      },
    ])
  })

  it('does not call a read-only run unverified just because it checked itself', () => {
    const candidates = evidenceCandidates([
      run({
        verification: verification({
          filesChanged: false,
          checkedAfterLastEdit: false,
          lastOutcome: 'passed',
        }),
      }),
    ])
    expect(candidates.map((candidate) => candidate.field)).toEqual(['verification.outcome'])
  })

  it('omits runs without structured facts instead of counting a false negative', () => {
    expect(evidenceCandidates([run(), run({ id: 'run-2' })])).toEqual([])
  })
})
