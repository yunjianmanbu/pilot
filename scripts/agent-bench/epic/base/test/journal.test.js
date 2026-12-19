import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createInventory } from '../src/inventory.js'
import { balance, post, totals } from '../src/journal.js'
import { append, count, makeEvent } from '../src/events.js'

test('库存扣减与回补', () => {
  const inventory = createInventory({ apple: 3 })
  assert.equal(inventory.take('apple', 2), 1)
  assert.equal(inventory.level('apple'), 1)
  assert.throws(() => inventory.take('apple', 5), /insufficient stock/)
  assert.equal(inventory.level('apple'), 1)
  assert.equal(inventory.restore('apple', 4), 5)
  assert.deepEqual(inventory.levels(), { apple: 5 })
})

test('凭证必须借贷平衡', () => {
  const voucher = post([
    { account: 'receivable', cents: 1000 },
    { account: 'revenue', cents: -1000 },
  ])
  assert.equal(voucher.debit, 1000)
  assert.equal(voucher.credit, 1000)
  assert.throws(() => post([{ account: 'receivable', cents: 1000 }]), /不平衡/)
  assert.throws(() => post([]), RangeError)
  assert.deepEqual(totals([voucher]), { debit: 1000, credit: 1000 })
  assert.equal(balance([voucher]).receivable, 1000)
})

test('事件日志追加式改写不改动入参', () => {
  const first = makeEvent('stock.taken', { sku: 'apple', qty: 2 })
  const log = append([], first)
  const next = append(log, makeEvent('order.placed', { id: 'o1' }))
  assert.equal(log.length, 1)
  assert.equal(next.length, 2)
  assert.equal(count(next, 'order.placed'), 1)
  assert.equal(first.seq > 0, true)
  assert.throws(() => makeEvent('nope', {}), RangeError)
})
