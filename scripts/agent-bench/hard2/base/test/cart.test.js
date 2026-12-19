import test from 'node:test'
import assert from 'node:assert/strict'
import { Cart } from '../src/cart.js'

test('单行金额等于单价乘数量', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 2 })
  const lines = cart.lines()
  assert.equal(lines.length, 1)
  assert.equal(lines[0].priceCents, 100)
  assert.equal(lines[0].amountCents, 200)
})

test('removeItem 删掉整行', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 2 })
  cart.removeItem('a')
  assert.deepEqual(cart.lines(), [])
})
