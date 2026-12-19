import test from 'node:test'
import assert from 'node:assert/strict'
import { reconcile } from '../src/ledger.js'

test('按账户汇总余额（借为正、贷为负）', () => {
  const { totals } = reconcile([
    { account: '现金', direction: 'debit', amountCents: 1000 },
    { account: '收入', direction: 'credit', amountCents: 1000 },
  ])
  assert.equal(totals['现金'], 1000)
  assert.equal(totals['收入'], -1000)
})

test('空分录', () => {
  assert.deepEqual(reconcile([]), {
    totals: {},
    debitTotal: 0,
    creditTotal: 0,
    balanced: true,
    diffCents: 0,
  })
})
