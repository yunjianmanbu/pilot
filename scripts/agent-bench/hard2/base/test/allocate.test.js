import test from 'node:test'
import assert from 'node:assert/strict'
import { allocate } from '../src/allocate.js'

test('权重相等且能整除时平均分摊', () => {
  assert.deepEqual(allocate(100, [1, 1]), [50, 50])
})

test('总额为零时全为零', () => {
  assert.deepEqual(allocate(0, [3, 1]), [0, 0])
})
