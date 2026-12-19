import test from 'node:test'
import assert from 'node:assert/strict'
import { Cart } from '../src/cart.js'
import { buildCreditNote, buildInvoice } from '../src/invoice.js'

const MONEY_FIELDS = [
  'subtotalCents',
  'tierCents',
  'couponCents',
  'discountCents',
  'taxCents',
  'totalCents',
]

function tricky() {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 19.99, qty: 3 })
  cart.addItem({ sku: 'b', price: 0.07, qty: 2 })
  return buildInvoice(cart, { region: 'us', couponPercent: 33.33 })
}

test('逐行金额取反，其余行字段保留', () => {
  const invoice = tricky()
  const credit = buildCreditNote(invoice)
  assert.equal(credit.lines.length, invoice.lines.length)
  for (let i = 0; i < invoice.lines.length; i += 1) {
    assert.equal(credit.lines[i].sku, invoice.lines[i].sku)
    assert.equal(credit.lines[i].qty, invoice.lines[i].qty)
    assert.equal(credit.lines[i].priceCents, invoice.lines[i].priceCents)
    assert.equal(credit.lines[i].amountCents, -invoice.lines[i].amountCents)
  }
})

test('每个金额字段都与原值精确抵消', () => {
  const invoice = tricky()
  const credit = buildCreditNote(invoice)
  for (const field of MONEY_FIELDS) {
    assert.equal(invoice[field] + credit[field], 0, field + ' 未抵消')
  }
})

test('region 与 couponPercent 原样拷贝', () => {
  const invoice = tricky()
  const credit = buildCreditNote(invoice)
  assert.equal(credit.region, invoice.region)
  assert.equal(credit.couponPercent, invoice.couponPercent)
})

test('零金额不得是 -0', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 1, qty: 1 })
  const invoice = buildInvoice(cart, { region: 'none' })
  const credit = buildCreditNote(invoice)
  for (const field of MONEY_FIELDS) {
    const value = credit[field]
    assert.ok(!Object.is(value, -0), field + ' 是 -0')
  }
  assert.ok(!Object.is(credit.discountCents, -0), 'discountCents 是 -0')
})

test('不改动传入的发票', () => {
  const invoice = tricky()
  const snapshot = JSON.stringify(invoice)
  buildCreditNote(invoice)
  assert.equal(JSON.stringify(invoice), snapshot)
})

test('多重折扣与税额一并抵消', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 100, qty: 5 })
  const invoice = buildInvoice(cart, { region: 'de', couponPercent: 12.5 })
  const credit = buildCreditNote(invoice)
  assert.equal(invoice.taxCents + credit.taxCents, 0)
  assert.equal(invoice.totalCents + credit.totalCents, 0)
  assert.equal(credit.totalCents, -invoice.totalCents)
})
