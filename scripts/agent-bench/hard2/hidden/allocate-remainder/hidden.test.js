import test from 'node:test'
import assert from 'node:assert/strict'
import { allocate } from '../src/allocate.js'

test('三等分 100 分，和严格等于 100', () => {
  const parts = allocate(100, [1, 1, 1])
  assert.deepEqual(parts, [34, 33, 33])
  assert.equal(parts.reduce((a, b) => a + b, 0), 100)
})

test('按权重分摊后和守恒', () => {
  const parts = allocate(1234, [5, 3, 2])
  assert.equal(parts.reduce((a, b) => a + b, 0), 1234)
})

test('负数总额同样守恒', () => {
  const parts = allocate(-100, [1, 1, 1])
  assert.equal(parts.reduce((a, b) => a + b, 0), -100)
  assert.deepEqual(parts, [-34, -33, -33])
})

test('最小单位只给一份', () => {
  assert.deepEqual(allocate(1, [1, 1, 1]), [1, 0, 0])
})

test('单一份额拿走全部', () => {
  assert.deepEqual(allocate(777, [5]), [777])
})

test('零权重行分摊额为 0', () => {
  assert.deepEqual(allocate(100, [1, 0, 1]), [50, 0, 50])
})

test('非法权重抛 RangeError', () => {
  assert.throws(() => allocate(100, []), RangeError)
  assert.throws(() => allocate(100, [0, 0]), RangeError)
  assert.throws(() => allocate(100, [1, -1]), RangeError)
})
