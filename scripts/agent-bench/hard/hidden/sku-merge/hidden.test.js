import test from 'node:test'
import assert from 'node:assert/strict'
import { Cart } from '../src/cart.js'

test('相同 SKU 合并并保持首次出现顺序', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 1 })
  cart.addItem({ sku: 'b', price: 2, qty: 2 })
  cart.addItem({ sku: 'a', price: 1.5, qty: 1 })
  const lines = cart.lines()
  assert.equal(lines.length, 2)
  assert.deepEqual(lines.map((line) => line.sku), ['a', 'b'])
  assert.equal(lines[0].qty, 2)
  assert.equal(lines[0].priceCents, 150)
  assert.equal(lines[0].amountCents, 300)
})

test('setQuantity 到 0 删除该行', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 2 })
  cart.addItem({ sku: 'b', price: 1, qty: 1 })
  cart.setQuantity('a', 0)
  assert.deepEqual(cart.lines().map((line) => line.sku), ['b'])
})

test('setQuantity 改成负数删除该行', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 2 })
  cart.setQuantity('a', -1)
  assert.deepEqual(cart.lines(), [])
})

test('setQuantity 未知 SKU 不变且不抛错', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 2 })
  cart.setQuantity('zzz', 5)
  const lines = cart.lines()
  assert.equal(lines.length, 1)
  assert.equal(lines[0].qty, 2)
})

test('addItem 数量非正时忽略', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 0 })
  cart.addItem({ sku: 'a', price: 1, qty: -2 })
  assert.deepEqual(cart.lines(), [])
})
