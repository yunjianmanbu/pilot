import test from 'node:test'
import assert from 'node:assert/strict'
import { Cart } from '../src/cart.js'
import { buildInvoice, invoiceToJSON } from '../src/invoice.js'
import { EXEMPT_CATEGORIES, computeTax } from '../src/tax.js'

test('EXEMPT_CATEGORIES 含 food 与 book', () => {
  assert.ok(Array.isArray(EXEMPT_CATEGORIES))
  assert.ok(EXEMPT_CATEGORIES.includes('food'))
  assert.ok(EXEMPT_CATEGORIES.includes('book'))
})

test('lines 带 category 且缺省为 general', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 1, category: 'food' })
  cart.addItem({ sku: 'b', price: 1, qty: 1 })
  const lines = cart.lines()
  assert.equal(lines[0].category, 'food')
  assert.equal(lines[1].category, 'general')
})

test('免税行不计税，其他行照常', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 10, qty: 1, category: 'food' })
  cart.addItem({ sku: 'b', price: 100, qty: 1 })
  const invoice = buildInvoice(cart, { region: 'cn' })
  assert.equal(invoice.subtotalCents, 11000)
  assert.equal(invoice.taxCents, 1300)
  assert.equal(invoice.totalCents, 12300)
})

test('免税行仍参与阶梯折扣', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 10, qty: 3, category: 'food' })
  const invoice = buildInvoice(cart, { region: 'cn' })
  assert.equal(invoice.tierCents, 300)
  assert.equal(invoice.taxCents, 0)
  assert.equal(invoice.totalCents, 2700)
})

test('计税行仍逐行四舍五入', () => {
  const lines = [
    { amountCents: 999, qty: 1, category: 'general' },
    { amountCents: 999, qty: 1, category: 'general' },
  ]
  assert.equal(computeTax(lines, 'cn'), 260)
})

test('无 category 的行按 general 计税', () => {
  assert.equal(computeTax([{ amountCents: 10000, qty: 1 }], 'cn'), 1300)
})

test('未知地区仍抛 RangeError', () => {
  assert.throws(() => computeTax([{ amountCents: 100, qty: 1 }], 'mars'), RangeError)
})

test('序列化不因新增字段而崩', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 1, category: 'book' })
  const text = invoiceToJSON(buildInvoice(cart, { region: 'cn' }))
  assert.equal(typeof text, 'string')
  assert.ok(text.length > 0)
})
