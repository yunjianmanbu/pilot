import test from 'node:test'
import assert from 'node:assert/strict'
import { Cart } from '../src/cart.js'
import { buildInvoice } from '../src/invoice.js'

function one() {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 1 })
  return cart
}

test('缺省含税', () => {
  const invoice = buildInvoice(one(), { region: 'cn' })
  assert.equal(invoice.subtotalCents, 100)
  assert.equal(invoice.taxCents, 13)
  assert.equal(invoice.totalCents, 113)
})

test('includeTax 为 false 时不计税', () => {
  const invoice = buildInvoice(one(), { region: 'cn', includeTax: false })
  assert.equal(invoice.subtotalCents, 100)
  assert.equal(invoice.taxCents, 0)
  assert.equal(invoice.totalCents, 100)
})

test('includeTax 显式为 true 与缺省一致', () => {
  const explicit = buildInvoice(one(), { region: 'cn', includeTax: true })
  const implicit = buildInvoice(one(), { region: 'cn' })
  assert.equal(explicit.taxCents, implicit.taxCents)
  assert.equal(explicit.totalCents, implicit.totalCents)
})

test('不含税模式下折扣照旧', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 100, qty: 3 })
  const invoice = buildInvoice(cart, { region: 'cn', includeTax: false, couponPercent: 10 })
  assert.equal(invoice.subtotalCents, 30000)
  assert.equal(invoice.tierCents, 3000)
  assert.equal(invoice.couponCents, 3000)
  assert.equal(invoice.taxCents, 0)
  assert.equal(invoice.totalCents, 24000)
})
