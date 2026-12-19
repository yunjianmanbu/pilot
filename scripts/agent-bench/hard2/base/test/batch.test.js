import test from 'node:test'
import assert from 'node:assert/strict'
import { runBatch } from '../src/batch.js'

test('结果与 jobs 同序', async () => {
  const { results, errors } = await runBatch([async () => 1, async () => 2, async () => 3], 2)
  assert.deepEqual(results, [1, 2, 3])
  assert.deepEqual(errors, [])
})

test('空批次返回空结果与空错误', async () => {
  assert.deepEqual(await runBatch([], 4), { results: [], errors: [] })
})
