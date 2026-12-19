import test from 'node:test'
import assert from 'node:assert/strict'
import { formatCents, fromCents, toCents } from '../src/money.js'

test('元转分四舍五入', () => {
  assert.equal(toCents(1.23), 123)
  assert.equal(toCents(2), 200)
})

test('分转元', () => {
  assert.equal(fromCents(150), 1.5)
})

test('格式化保留两位小数', () => {
  assert.equal(formatCents(123), '1.23')
  assert.equal(formatCents(-5), '-0.05')
})
