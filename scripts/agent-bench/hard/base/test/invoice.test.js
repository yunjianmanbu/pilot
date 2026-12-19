import test from 'node:test'
import assert from 'node:assert/strict'
import { Cart } from '../src/cart.js'
import { buildInvoice } from '../src/invoice.js'

test('无税地区：总额等于小计', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 2 })
  const invoice = buildInvoice(cart, { region: 'none' })
  assert.equal(invoice.subtotalCents, 200)
  assert.equal(invoice.taxCents, 0)
  assert.equal(invoice.discountCents, 0)
  assert.equal(invoice.totalCents, 200)
})

test('三件同款触发 10% 阶梯折扣', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 100, qty: 3 })
  const invoice = buildInvoice(cart, { region: 'none' })
  assert.equal(invoice.tierCents, 3000)
  assert.equal(invoice.totalCents, 27000)
})
