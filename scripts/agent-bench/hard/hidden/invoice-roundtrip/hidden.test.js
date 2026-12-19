import test from 'node:test'
import assert from 'node:assert/strict'
import { Cart } from '../src/cart.js'
import { buildInvoice, invoiceFromJSON, invoiceToJSON, validateInvoice } from '../src/invoice.js'

function sample() {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 10, qty: 1 })
  cart.addItem({ sku: 'b', price: 2.5, qty: 2 })
  return buildInvoice(cart, { region: 'none' })
}

test('往返保留逐行明细', () => {
  const restored = invoiceFromJSON(invoiceToJSON(sample()))
  assert.equal(restored.lines.length, 2)
  assert.deepEqual(restored.lines.map((line) => line.sku), ['a', 'b'])
  assert.deepEqual(restored.lines.map((line) => line.amountCents), [1000, 500])
})

test('往返后汇总字段等价且校验通过', () => {
  const invoice = sample()
  const restored = invoiceFromJSON(invoiceToJSON(invoice))
  assert.deepEqual(
    {
      subtotalCents: restored.subtotalCents,
      taxCents: restored.taxCents,
      discountCents: restored.discountCents,
      totalCents: restored.totalCents,
    },
    {
      subtotalCents: invoice.subtotalCents,
      taxCents: invoice.taxCents,
      discountCents: invoice.discountCents,
      totalCents: invoice.totalCents,
    },
  )
  assert.deepEqual(validateInvoice(restored), [])
})

test('合法发票校验通过', () => {
  assert.deepEqual(validateInvoice(sample()), [])
})

test('总额被篡改时报告错误', () => {
  const invoice = sample()
  invoice.totalCents += 1
  const errors = validateInvoice(invoice)
  assert.ok(errors.length > 0, '被篡改的总额没有被发现')
  assert.ok(errors.some((message) => String(message).includes('totalCents')))
})

test('行金额与小计不一致时报告错误', () => {
  const invoice = sample()
  invoice.lines[0].amountCents += 100
  const errors = validateInvoice(invoice)
  assert.ok(errors.some((message) => String(message).includes('subtotalCents')))
})
