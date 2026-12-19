import assert from 'node:assert/strict'
import { test } from 'node:test'
import { format, sum, toCents } from '../src/money.js'

test('toCents 接受整数与纯数字字符串', () => {
  assert.equal(toCents(1200), 1200)
  assert.equal(toCents('1200'), 1200)
  assert.equal(toCents(12.6), 13)
})

test('toCents 拒绝非法输入', () => {
  assert.throws(() => toCents('1.5元'), RangeError)
  assert.throws(() => toCents(Number.POSITIVE_INFINITY), RangeError)
})

test('sum 与 format', () => {
  assert.equal(sum([100, 250, 5]), 355)
  assert.equal(sum([]), 0)
  assert.equal(format(13175), '131.75')
  assert.equal(format(-5), '-0.05')
})
