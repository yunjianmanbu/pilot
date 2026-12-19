import test from 'node:test'
import assert from 'node:assert/strict'
import { computeTax } from '../src/tax.js'

test('us 税率逐行取整后求和', () => {
  const lines = [
    { amountCents: 1055, qty: 1 },
    { amountCents: 1055, qty: 1 },
    { amountCents: 1055, qty: 1 },
  ]
  assert.equal(computeTax(lines, 'us'), 228)
})

test('逐行半分进位', () => {
  const lines = [
    { amountCents: 1000, qty: 1 },
    { amountCents: 1000, qty: 1 },
  ]
  assert.equal(computeTax(lines, 'us'), 146)
})

test('cn 税率逐行取整', () => {
  const lines = [
    { amountCents: 999, qty: 1 },
    { amountCents: 999, qty: 1 },
  ]
  assert.equal(computeTax(lines, 'cn'), 260)
})

test('未知地区抛 RangeError', () => {
  assert.throws(() => computeTax([{ amountCents: 100, qty: 1 }], 'mars'), RangeError)
})

test('none 与缺省地区税额为 0', () => {
  assert.equal(computeTax([{ amountCents: 12345, qty: 1 }], 'none'), 0)
  assert.equal(computeTax([{ amountCents: 12345, qty: 1 }]), 0)
})

test('空数组税额为 0', () => {
  assert.equal(computeTax([], 'us'), 0)
})
