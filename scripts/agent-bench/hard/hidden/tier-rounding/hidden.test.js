import test from 'node:test'
import assert from 'node:assert/strict'
import { Cart } from '../src/cart.js'
import { lineDiscounts, tierPercent } from '../src/discount.js'
import { buildInvoice } from '../src/invoice.js'

test('阶梯百分比分档', () => {
  assert.equal(tierPercent(2), 0)
  assert.equal(tierPercent(3), 10)
  assert.equal(tierPercent(5), 20)
  assert.equal(tierPercent(9), 20)
})

test('逐行折扣四舍五入到分', () => {
  assert.deepEqual(lineDiscounts([{ amountCents: 1055, qty: 3 }]), [106])
})

test('单行折扣不超过该行金额', () => {
  const [discount] = lineDiscounts([{ amountCents: 3, qty: 5 }])
  assert.ok(discount <= 3, '折扣 ' + discount + ' 超过行金额 3')
})

test('优惠券按阶梯折扣后的金额计算', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 100, qty: 3 })
  const invoice = buildInvoice(cart, { region: 'none', couponPercent: 10 })
  assert.equal(invoice.subtotalCents, 30000)
  assert.equal(invoice.tierCents, 3000)
  assert.equal(invoice.couponCents, 2700)
  assert.equal(invoice.discountCents, 5700)
  assert.equal(invoice.totalCents, 24300)
})

test('优惠券不能把总额扣成负数', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 50, qty: 1 })
  const invoice = buildInvoice(cart, { region: 'none', couponPercent: 300 })
  assert.equal(invoice.couponCents, 5000)
  assert.equal(invoice.totalCents, 0)
})

test('税额按阶梯折扣后的金额计算', () => {
  const cart = new Cart()
  cart.addItem({ sku: 'a', price: 100, qty: 3 })
  const invoice = buildInvoice(cart, { region: 'cn' })
  assert.equal(invoice.taxCents, 3510)
  assert.equal(invoice.totalCents, 30510)
})
