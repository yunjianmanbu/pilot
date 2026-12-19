import test from 'node:test'
import assert from 'node:assert/strict'
import { runBatch } from '../src/batch.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('单个 job 失败不中断其余 job', async () => {
  const jobs = [0, 1, 2, 3, 4].map((i) => async () => {
    if (i === 2) throw new Error('boom-' + i)
    return i
  })
  const { results, errors } = await runBatch(jobs, 2)
  assert.equal(results.length, 5)
  assert.equal(results[2], undefined)
  assert.deepEqual(results.filter((value) => value !== undefined), [0, 1, 3, 4])
  assert.equal(errors.length, 1)
  assert.equal(errors[0].index, 2)
  assert.match(errors[0].message, /boom-2/)
})

test('多个失败按 index 升序记录', async () => {
  const jobs = [0, 1, 2, 3].map((i) => async () => {
    if (i % 2 === 1) throw new Error('e' + i)
    return i
  })
  const { errors } = await runBatch(jobs, 3)
  assert.deepEqual(errors.map((error) => error.index), [1, 3])
})

test('流水线并发：峰值不超过 limit 且不退化为串行', async () => {
  let active = 0
  let peak = 0
  const jobs = Array.from({ length: 9 }, (_, i) => async () => {
    active += 1
    peak = Math.max(peak, active)
    await sleep(5)
    active -= 1
    return i
  })
  const { results } = await runBatch(jobs, 3)
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7, 8])
  assert.ok(peak <= 3, '并发峰值 ' + peak + ' 超过 limit 3')
  assert.ok(peak >= 2, '并发峰值 ' + peak + ' 说明退化成串行')
})

test('limit 非正数抛 RangeError', async () => {
  await assert.rejects(() => runBatch([async () => 1], 0), RangeError)
  await assert.rejects(() => runBatch([async () => 1], -2), RangeError)
})

test('limit 大于任务数也正常', async () => {
  const { results } = await runBatch([async () => 'a', async () => 'b'], 10)
  assert.deepEqual(results, ['a', 'b'])
})
