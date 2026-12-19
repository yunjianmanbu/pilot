import assert from 'node:assert/strict'
import { test } from 'node:test'
import { post, totals } from '../src/journal.js'
import { createCustomers } from '../src/customer.js'
import { migrateArchive, migrateEntry, verifyArchive } from '../src/archive.js'
import { replay } from '../src/replaylog.js'
import { compact, restore } from '../src/compaction.js'
import { chargeQuota } from '../src/quota.js'
import { auditArchive, assertBalanced } from '../src/audit.js'

/** 存量 v1 档案：金额是元字符串，没有 seq。 */
function v1Archive() {
  return {
    version: 1,
    entries: [
      { id: 'e1', amount: '12.30', ts: '2026-01-01T00:00:00.000Z', kind: 'order.placed' },
      { id: 'e2', amount: '0.05', ts: '2026-01-02T00:00:00.000Z', kind: 'entry.posted' },
      { id: 'e3', amount: '-3.75', ts: '2026-01-03T00:00:00.000Z', kind: 'stock.taken' },
    ],
  }
}

/** 一条含覆盖、跨类型的事件流。 */
function eventLog() {
  return [
    { type: 'order.placed', payload: { orderId: 'o1', totalCents: 1230 } },
    { type: 'stock.taken', payload: { sku: 'apple', qty: 3 } },
    { type: 'entry.posted', payload: { account: 'receivable', cents: 1230 } },
    { type: 'stock.restored', payload: { sku: 'apple', qty: 1 } },
    { type: 'order.placed', payload: { orderId: 'o1', totalCents: 500 } },
  ]
}

test('migrateEntry：元字符串换算成分，不经过浮点', () => {
  assert.equal(migrateEntry({ id: 'a', amount: '12.30', ts: 't1', kind: 'order.placed' }, 1).cents, 1230)
  assert.equal(migrateEntry({ id: 'a', amount: '12.3', ts: 't1', kind: 'order.placed' }, 1).cents, 1230)
  assert.equal(migrateEntry({ id: 'a', amount: '0.05', ts: 't1', kind: 'entry.posted' }, 1).cents, 5)
  assert.equal(migrateEntry({ id: 'a', amount: '-3.75', ts: 't1', kind: 'stock.taken' }, 1).cents, -375)
  // 0.29 这类值经过浮点会失真，必须整数分直接拼出来。
  assert.equal(migrateEntry({ id: 'a', amount: '0.29', ts: 't1', kind: 'entry.posted' }, 1).cents, 29)
})

test('migrateEntry：v2 形态取用原字段并带上 seq', () => {
  const out = migrateEntry({ id: 'b', cents: 250, at: 't2', kind: 'entry.posted', seq: 99 }, 2)
  assert.deepEqual(out, { id: 'b', cents: 250, at: 't2', kind: 'entry.posted', seq: 2 })
})

test('migrateEntry：非法入参一律 RangeError', () => {
  assert.throws(() => migrateEntry({ id: '', amount: '1', ts: 't', kind: 'order.placed' }, 1), RangeError)
  assert.throws(() => migrateEntry({ id: 'a', amount: '1', ts: 't', kind: 'order.placed' }, 0), RangeError)
  assert.throws(() => migrateEntry({ id: 'a', amount: '1.234', ts: 't', kind: 'order.placed' }, 1), RangeError)
  assert.throws(() => migrateEntry({ id: 'a', amount: '1e3', ts: 't', kind: 'order.placed' }, 1), RangeError)
  assert.throws(() => migrateEntry({ id: 'a', amount: '1', ts: 't', kind: 'nope' }, 1), RangeError)
  assert.throws(() => migrateEntry({ id: 'a', amount: '1', cents: 100, ts: 't', kind: 'order.placed' }, 1), RangeError)
  assert.throws(() => migrateEntry({ id: 'a', ts: 't', kind: 'order.placed' }, 1), RangeError)
  assert.throws(() => migrateEntry({ id: 'a', cents: 1.5, at: 't', kind: 'order.placed' }, 1), RangeError)
})

test('migrateArchive：整档迁移、seq 连续、计数正确', () => {
  const out = migrateArchive(v1Archive())
  assert.equal(out.version, 2)
  assert.equal(out.migrated, 3)
  assert.equal(out.skipped, 0)
  assert.deepEqual(out.entries.map((e) => e.seq), [1, 2, 3])
  assert.deepEqual(out.entries.map((e) => e.cents), [1230, 5, -375])
  assert.deepEqual(out.entries.map((e) => e.at), [
    '2026-01-01T00:00:00.000Z',
    '2026-01-02T00:00:00.000Z',
    '2026-01-03T00:00:00.000Z',
  ])
})

test('migrateArchive：混合档案按原顺序排seq，已迁移的算 skipped', () => {
  const out = migrateArchive({
    version: 1,
    entries: [
      { id: 'a', amount: '1.00', ts: 't1', kind: 'order.placed' },
      { id: 'b', cents: 250, at: 't2', kind: 'entry.posted', seq: 99 },
    ],
  })
  assert.equal(out.migrated, 1)
  assert.equal(out.skipped, 1)
  assert.deepEqual(out.entries.map((e) => e.id), ['a', 'b'])
  assert.deepEqual(out.entries.map((e) => e.seq), [1, 2])
})

test('migrateArchive：幂等，第二次不再产生迁移', () => {
  const once = migrateArchive(v1Archive())
  const twice = migrateArchive(once)
  assert.deepEqual(twice.entries, once.entries)
  assert.equal(twice.migrated, 0)
  assert.equal(twice.skipped, 3)
})

test('migrateArchive：不改动入参，版本号非法抛 RangeError', () => {
  const archive = v1Archive()
  const before = JSON.parse(JSON.stringify(archive))
  migrateArchive(archive)
  assert.deepEqual(archive, before)
  assert.deepEqual(migrateArchive({ version: 2, entries: [] }), {
    version: 2,
    entries: [],
    migrated: 0,
    skipped: 0,
  })
  assert.throws(() => migrateArchive({ version: 3, entries: [] }), RangeError)
  assert.throws(() => migrateArchive({ version: 1, entries: 'x' }), RangeError)
})

test('verifyArchive：合计与计数，违反序号/重复/整数分别报错', () => {
  const out = verifyArchive(migrateArchive(v1Archive()))
  assert.deepEqual(out, { ok: true, count: 3, totalCents: 860 })
  const bad = migrateArchive(v1Archive())
  bad.entries[1].seq = 5
  assert.throws(() => verifyArchive(bad), /seq/)
  const dup = migrateArchive(v1Archive())
  dup.entries[1].id = 'e1'
  assert.throws(() => verifyArchive(dup), /duplicate id/)
  const frac = migrateArchive(v1Archive())
  frac.entries[0].cents = 1.5
  assert.throws(() => verifyArchive(frac), RangeError)
  assert.throws(() => verifyArchive({ version: 2, entries: 'x' }), RangeError)
})

test('replay：状态形状固定，覆盖与累加各按规则', () => {
  const out = replay(eventLog())
  assert.equal(out.applied, 5)
  assert.deepEqual(out.state, {
    orders: { o1: 500 },
    totalCents: 1730,
    stock: { apple: -2 },
    balances: { receivable: 1230 },
  })
})

test('replay：幂等，空流返回空骨架', () => {
  const first = replay(eventLog())
  const second = replay(eventLog())
  assert.deepEqual(first.state, second.state)
  assert.deepEqual(replay([]).state, { orders: {}, totalCents: 0, stock: {}, balances: {} })
})

test('replay：initial 部分键补齐且不被改动', () => {
  const initial = { balances: { cash: 100 } }
  const out = replay([], { initial })
  assert.deepEqual(out.state, { orders: {}, totalCents: 0, stock: {}, balances: { cash: 100 } })
  assert.deepEqual(initial, { balances: { cash: 100 } })
})

test('replay：未知类型与非法载荷抛 RangeError', () => {
  assert.throws(() => replay([{ type: 'nope', payload: {} }]), RangeError)
  assert.throws(() => replay([{ type: 'order.placed', payload: { totalCents: 1 } }]), RangeError)
  assert.throws(() => replay([{ type: 'stock.taken', payload: { sku: 'a', qty: 0 } }]), RangeError)
  assert.throws(() => replay([{ type: 'entry.posted', payload: { account: 'a', cents: 1.5 } }]), RangeError)
  assert.throws(() => replay('x'), RangeError)
})

test('compact：快照等于前段重放，尾部是新数组', () => {
  const events = eventLog()
  const { snapshot, rest } = compact(events, 2)
  assert.equal(snapshot.seq, 2)
  assert.deepEqual(snapshot.state, replay(events.slice(0, 2)).state)
  assert.equal(rest.length, 3)
  assert.deepEqual(rest, events.slice(2))
})

test('compact / restore：任意切点恢复都等于全量重放', () => {
  const events = eventLog()
  const direct = replay(events)
  for (let k = 1; k <= events.length; k += 1) {
    assert.deepEqual(restore(compact(events, k)).state, direct.state, 'k=' + k)
  }
})

test('restore：显式 { snapshot, events } 与 compact 返回值两种形式都接受', () => {
  const events = eventLog()
  const direct = replay(events)
  const { snapshot, rest } = compact(events, 2)
  assert.deepEqual(restore({ snapshot, events: rest }).state, direct.state)
  assert.deepEqual(restore({ snapshot, rest }).state, direct.state)
})

test('compact / restore：非法切点与残缺快照抛 RangeError', () => {
  const events = eventLog()
  assert.throws(() => compact(events, 0), RangeError)
  assert.throws(() => compact(events, events.length + 1), RangeError)
  assert.throws(() => compact(events, 1.5), RangeError)
  assert.throws(() => compact('x', 1), RangeError)
  assert.throws(() => restore({ events }), RangeError)
  assert.throws(() => restore({ snapshot: { state: {} }, events }), RangeError)
  assert.throws(() => restore({ snapshot: { seq: 1, state: {} }, events: 'x' }), RangeError)
})

test('chargeQuota：按租户聚合、字母序返回、互不串户', () => {
  const tenants = createCustomers([
    { id: 't1', creditLimitCents: 1000 },
    { id: 't2', creditLimitCents: 1000 },
  ])
  const out = chargeQuota({
    charges: [
      { tenantId: 't1', cents: 400 },
      { tenantId: 't2', cents: 600 },
      { tenantId: 't1', cents: 600 },
    ],
    tenants,
  })
  assert.equal(out.charged, 3)
  assert.deepEqual(Object.keys(out.byTenant), ['t1', 't2'])
  assert.deepEqual(out.byTenant.t1, { count: 2, cents: 1000 })
  assert.deepEqual(out.byTenant.t2, { count: 1, cents: 600 })
  assert.equal(tenants.get('t1').usedCents, 1000)
  assert.equal(tenants.get('t2').usedCents, 600)
})

test('chargeQuota：任一租户超额则全部不占用', () => {
  const tenants = createCustomers([
    { id: 't1', creditLimitCents: 1000 },
    { id: 't2', creditLimitCents: 1000 },
  ])
  assert.throws(
    () =>
      chargeQuota({
        charges: [
          { tenantId: 't1', cents: 400 },
          { tenantId: 't2', cents: 600 },
          { tenantId: 't1', cents: 700 },
        ],
        tenants,
      }),
    /credit limit exceeded/,
  )
  assert.equal(tenants.get('t1').usedCents, 0)
  assert.equal(tenants.get('t2').usedCents, 0)
})

test('chargeQuota：非法入参与未知租户', () => {
  const tenants = createCustomers([{ id: 't1', creditLimitCents: 1000 }])
  assert.throws(() => chargeQuota({ charges: 'x', tenants }), RangeError)
  assert.throws(() => chargeQuota({ charges: [{ tenantId: '', cents: 1 }], tenants }), RangeError)
  assert.throws(() => chargeQuota({ charges: [{ tenantId: 't1', cents: 0 }], tenants }), RangeError)
  assert.throws(() => chargeQuota({ charges: [{ tenantId: 't9', cents: 1 }], tenants }), RangeError)
  assert.equal(tenants.get('t1').usedCents, 0)
})

test('auditArchive：按 kind 字母序汇总，与 verify 结论一致', () => {
  const migrated = migrateArchive(v1Archive())
  const report = auditArchive(migrated)
  const verified = verifyArchive(migrated)
  assert.equal(report.count, 3)
  assert.equal(report.totalCents, 860)
  assert.equal(report.count, verified.count)
  assert.equal(report.totalCents, verified.totalCents)
  assert.deepEqual(Object.keys(report.byKind), ['entry.posted', 'order.placed', 'stock.taken'])
  assert.deepEqual(report.byKind['order.placed'], { count: 1, cents: 1230 })
  assert.deepEqual(report.byKind['stock.taken'], { count: 1, cents: -375 })
})

test('auditArchive：迁移不过关时按 verify 的约定抛错', () => {
  const bad = migrateArchive(v1Archive())
  bad.entries[0].seq = 7
  assert.throws(() => auditArchive(bad), /seq/)
  assert.throws(() => auditArchive({ version: 2, entries: 'x' }), RangeError)
})

test('assertBalanced：平衡返回借贷，失衡报 unbalanced', () => {
  const voucher = post([
    { account: 'receivable', cents: 860 },
    { account: 'revenue', cents: -860 },
  ])
  assert.deepEqual(assertBalanced([voucher]), { ok: true, debit: 860, credit: 860 })
  assert.throws(() => assertBalanced([{ debit: 5, credit: 4 }]), /unbalanced/)
  assert.throws(() => assertBalanced('x'), RangeError)
})

test('端到端：迁移链金额守恒且可重跑', () => {
  const migrated = migrateArchive(v1Archive())
  const verified = verifyArchive(migrated)
  const report = auditArchive(migrated)
  assert.equal(verified.totalCents, 860)
  assert.equal(report.totalCents, verified.totalCents)
  assert.deepEqual(migrateArchive(migrated).entries, migrated.entries)
  assert.deepEqual(totals([]), { debit: 0, credit: 0 })
})

test('端到端：重放链任意切点恢复后再对账', () => {
  const events = eventLog()
  const direct = replay(events)
  const last = restore(compact(events, events.length))
  assert.deepEqual(last.state, direct.state)
  const balanced = post([
    { account: 'receivable', cents: direct.state.balances.receivable },
    { account: 'revenue', cents: -direct.state.balances.receivable },
  ])
  assert.deepEqual(assertBalanced([balanced]), { ok: true, debit: 1230, credit: 1230 })
  assert.equal(direct.state.totalCents, 1730)
})
