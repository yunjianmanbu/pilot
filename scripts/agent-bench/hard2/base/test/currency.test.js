import test from 'node:test'
import assert from 'node:assert/strict'
import { MINOR_UNITS, convert, fromMinor, toMinor } from '../src/currency.js'

test('元与最小单位互转（两位小数币种）', () => {
  assert.equal(toMinor(12.34, 'CNY'), 1234)
  assert.equal(fromMinor(1234, 'CNY'), 12.34)
})

test('币种位数表', () => {
  assert.equal(MINOR_UNITS.JPY, 0)
  assert.equal(MINOR_UNITS.KWD, 3)
})

test('同币种同汇率不改变金额', () => {
  assert.equal(convert(500, 'CNY', 'USD', 1), 500)
})
