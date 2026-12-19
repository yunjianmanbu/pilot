import test from 'node:test'
import assert from 'node:assert/strict'
import { reconcile } from '../src/ledger.js'

test('借贷相等判定为平', () => {
  const result = reconcile([
    { account: '现金', direction: 'debit', amountCents: 1000 },
    { account: '收入', direction: 'credit', amountCents: 1000 },
  ])
  assert.equal(result.balanced, true)
  assert.equal(result.diffCents, 0)
  assert.equal(result.debitTotal, 1000)
  assert.equal(result.creditTotal, 1000)
})

test('借贷不等判定为不平并给出差额', () => {
  const result = reconcile([
    { account: '现金', direction: 'debit', amountCents: 1000 },
    { account: '收入', direction: 'credit', amountCents: 600 },
  ])
  assert.equal(result.balanced, false)
  assert.equal(result.diffCents, 400)
})

test('多账户汇总后行恒等式成立', () => {
  const result = reconcile([
    { account: '现金', direction: 'debit', amountCents: 300 },
    { account: '费用', direction: 'debit', amountCents: 200 },
    { account: '收入', direction: 'credit', amountCents: 450 },
  ])
  const sumTotals = Object.values(result.totals).reduce((a, b) => a + b, 0)
  assert.equal(sumTotals, result.diffCents)
  assert.equal(result.diffCents, 50)
  assert.equal(result.balanced, false)
})

test('同一账户借贷混合后为净借方', () => {
  const result = reconcile([
    { account: '现金', direction: 'debit', amountCents: 500 },
    { account: '现金', direction: 'credit', amountCents: 200 },
  ])
  assert.equal(result.totals['现金'], 300)
})

test('非法方向抛 RangeError', () => {
  assert.throws(() => reconcile([{ account: '现金', direction: 'sideways', amountCents: 1 }]), RangeError)
})

test('金额必须是正整数', () => {
  const bad = (amountCents) => () => reconcile([{ account: '现金', direction: 'debit', amountCents }])
  assert.throws(bad(0), RangeError)
  assert.throws(bad(-5), RangeError)
  assert.throws(bad(1.5), RangeError)
})
