import test from 'node:test'
import assert from 'node:assert/strict'
import { Cart } from '../src/cart.js'
import { partialRefund } from '../src/refund.js'

test('阶梯折扣行按差额退款，而不是按单价', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 100, qty: 3 })
  const { refundCents, remainingCents, remainingInvoice } = partialRefund(cart, 'a', 1, { region: 'none' })
  assert.equal(refundCents, 7000)
  assert.equal(remainingCents, 20000)
  assert.equal(remainingInvoice.totalCents, 20000)
})

test('带优惠券时差额重算仍守恒', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 100, qty: 3 })
  const { refundCents, remainingCents } = partialRefund(cart, 'a', 1, { region: 'none', couponPercent: 10 })
  // 原发票：subtotal 30000 · tier 3000 · coupon 按小计 10% = 3000 → 总额 24000
  // 剩余 2 件：subtotal 20000 · 无 tier · coupon 2000 → 总额 18000
  assert.equal(remainingCents, 18000)
  assert.equal(refundCents, 6000)
})

test('原发票字段语义不变', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 100, qty: 3 })
  const { invoice } = partialRefund(cart, 'a', 1, { region: 'none' })
  assert.equal(invoice.subtotalCents, 30000)
  assert.equal(invoice.tierCents, 3000)
})

test('退货数量超过该行数量抛 RangeError', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 10, qty: 2 })
  assert.throws(() => partialRefund(cart, 'a', 3, { region: 'none' }), RangeError)
})

test('sku 不存在抛 RangeError', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 10, qty: 2 })
  assert.throws(() => partialRefund(cart, 'b', 1, { region: 'none' }), RangeError)
})

test('非正整数数量抛 RangeError', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 10, qty: 2 })
  assert.throws(() => partialRefund(cart, 'a', 0, { region: 'none' }), RangeError)
  assert.throws(() => partialRefund(cart, 'a', 1.5, { region: 'none' }), RangeError)
})

test('退完整行后剩余发票不再有该行', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 10, qty: 2 })
  cart.addItem({ sku: 'b', price: 5, qty: 1 })
  const { remainingInvoice } = partialRefund(cart, 'a', 2, { region: 'none' })
  assert.deepEqual(remainingInvoice.lines.map((line) => line.sku), ['b'])
  assert.equal(remainingInvoice.totalCents, 500)
})

test('不修改传入的购物车', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 10, qty: 2 })
  partialRefund(cart, 'a', 1, { region: 'none' })
  assert.equal(cart.lines()[0].qty, 2)
})
