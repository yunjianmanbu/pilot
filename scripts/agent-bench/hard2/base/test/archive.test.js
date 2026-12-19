import test from 'node:test'
import assert from 'node:assert/strict'
import { migrateArchive } from '../src/archive.js'

test('已是 v3 的存档迁移后版本与金额不变', () => {
  const text = JSON.stringify({ version: 3, subtotalCents: 100, totalCents: 100, lines: [] })
  const out = migrateArchive(text)
  assert.equal(out.version, 3)
  assert.equal(out.totalCents, 100)
})

test('迁移保留未知字段', () => {
  const text = JSON.stringify({ version: 3, subtotalCents: 500, totalCents: 500, lines: [], orderId: 'x-1' })
  assert.equal(migrateArchive(text).orderId, 'x-1')
})
