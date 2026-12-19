import test from 'node:test'
import assert from 'node:assert/strict'
import { Cart } from '../src/cart.js'
import { partialRefund } from '../src/refund.js'

test('单行无折扣无税：退一件金额等于单价', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 100, qty: 2 })
  const { refundCents, remainingCents } = partialRefund(cart, 'a', 1, { region: 'none' })
  assert.equal(refundCents, 10000)
  assert.equal(remainingCents, 10000)
})

test('返回值里的 invoice 是原发票', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 100, qty: 2 })
  const { invoice } = partialRefund(cart, 'a', 1, { region: 'none' })
  assert.equal(invoice.totalCents, 20000)
  assert.equal(invoice.lines.length, 1)
})
