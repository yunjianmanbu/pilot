import test from 'node:test'
import assert from 'node:assert/strict'
import { migrateArchive } from '../src/archive.js'

test('v1 存档补出空 lines 并升到 v3', () => {
  const out = migrateArchive(JSON.stringify({ subtotalCents: 500, totalCents: 500 }))
  assert.equal(out.version, 3)
  assert.deepEqual(out.lines, [])
  assert.equal(out.totalCents, 500)
})

test('v2 存档把元的单价换算成分', () => {
  const text = JSON.stringify({
    version: 2,
    subtotalCents: 200,
    totalCents: 200,
    lines: [{ sku: 'a', qty: 2, price: 1 }],
  })
  const out = migrateArchive(text)
  assert.equal(out.version, 3)
  assert.deepEqual(out.lines, [{ sku: 'a', qty: 2, priceCents: 100, amountCents: 200 }])
  assert.equal(out.lines[0].price, undefined)
})

test('v2 多行逐行换算', () => {
  const text = JSON.stringify({
    version: 2,
    lines: [
      { sku: 'a', qty: 1, price: 0.1 },
      { sku: 'b', qty: 5, price: 1.23 },
    ],
  })
  assert.deepEqual(migrateArchive(text).lines, [
    { sku: 'a', qty: 1, priceCents: 10, amountCents: 10 },
    { sku: 'b', qty: 5, priceCents: 123, amountCents: 615 },
  ])
})

test('迁移幂等', () => {
  const v2 = JSON.stringify({ version: 2, subtotalCents: 300, totalCents: 300, lines: [{ sku: 'b', qty: 3, price: 2.5 }] })
  const once = migrateArchive(v2)
  const twice = migrateArchive(JSON.stringify(once))
  assert.deepEqual(twice, once)
})

test('未知版本抛 RangeError', () => {
  assert.throws(() => migrateArchive(JSON.stringify({ version: 4, lines: [] })), RangeError)
  assert.throws(() => migrateArchive(JSON.stringify({ version: 0, lines: [] })), RangeError)
})
