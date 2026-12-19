import test from 'node:test'
import assert from 'node:assert/strict'
import { computeTax } from '../src/tax.js'

test('单行人民币税额', () => {
  assert.equal(computeTax([{ amountCents: 10000, qty: 1 }], 'cn'), 1300)
})

test('空行税额为零', () => {
  assert.equal(computeTax([], 'cn'), 0)
})
