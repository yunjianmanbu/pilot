import test from 'node:test'
import assert from 'node:assert/strict'
import { convert } from '../src/currency.js'

test('两位小数币种换零位小数币种', () => {
  assert.equal(convert(10000, 'CNY', 'JPY', 20.5), 2050)
})

test('三位小数币种换两位小数币种', () => {
  assert.equal(convert(1000, 'KWD', 'CNY', 23.5), 2350)
})

test('两位小数换零位小数四舍五入到整数', () => {
  assert.equal(convert(999, 'USD', 'JPY', 150), 1499)
})

test('零位小数换三位小数', () => {
  assert.equal(convert(1000, 'JPY', 'KWD', 0.0024), 2400)
})

test('同币种汇率为 1 时金额不变', () => {
  assert.equal(convert(1234, 'CNY', 'CNY', 1), 1234)
  assert.equal(convert(7, 'JPY', 'JPY', 1), 7)
})

test('未知币种抛 RangeError', () => {
  assert.throws(() => convert(100, 'CNY', 'XXX', 1), RangeError)
  assert.throws(() => convert(100, 'XXX', 'CNY', 1), RangeError)
})

test('非正或非有限汇率抛 RangeError', () => {
  assert.throws(() => convert(100, 'CNY', 'JPY', 0), RangeError)
  assert.throws(() => convert(100, 'CNY', 'JPY', -1), RangeError)
  assert.throws(() => convert(100, 'CNY', 'JPY', Number.NaN), RangeError)
})
