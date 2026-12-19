import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lineSubtotal, subtotal, tierDiscount, tierRateBp, totalQty } from '../src/pricing.js'
import { computeTax } from '../src/tax.js'

const lines = [
  { sku: 'apple', cents: 120, category: 'food', qty: 3 },
  { sku: 'cable', cents: 999, category: 'general', qty: 8 },
]

test('行小计与总额', () => {
  assert.equal(lineSubtotal(lines[0]), 360)
  assert.equal(subtotal(lines), 8352)
  assert.equal(totalQty(lines), 11)
})

test('阶梯折扣按总件数选档', () => {
  assert.equal(tierRateBp(9), 0)
  assert.equal(tierRateBp(10), 500)
  assert.equal(tierRateBp(29), 500)
  assert.equal(tierRateBp(30), 1000)
  assert.equal(tierDiscount(lines), 418)
  assert.equal(tierDiscount([{ sku: 'a', cents: 100, category: 'general', qty: 1 }]), 0)
})

test('免税类目不计税，其余按地区税率逐行四舍五入', () => {
  assert.equal(computeTax(lines, 'none'), 0)
  assert.equal(computeTax(lines, 'cn'), 1039)
  assert.equal(computeTax(lines, 'jp'), 799)
  assert.throws(() => computeTax(lines, 'eu'), RangeError)
})
