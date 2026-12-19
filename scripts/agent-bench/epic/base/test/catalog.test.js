import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CATEGORIES, createCatalog } from '../src/catalog.js'

const items = [
  { sku: 'apple', name: '苹果', cents: 120, category: 'food', stock: 100 },
  { sku: 'book1', name: '账本', cents: 2500, category: 'book', stock: 20 },
  { sku: 'cable', name: '数据线', cents: 999, category: 'general', stock: 50 },
  { sku: 'earbuds', name: '耳机', cents: 19900, category: 'digital', stock: 5 },
]

test('createCatalog 按 sku 索引并补齐缺省分类', () => {
  const catalog = createCatalog([...items, { sku: 'misc', cents: 10 }])
  assert.equal(catalog.has('misc'), true)
  assert.equal(catalog.get('misc').category, 'general')
  assert.equal(catalog.get('apple').name, '苹果')
  assert.equal(catalog.get('nope'), null)
  assert.equal(catalog.list().length, 5)
})

test('createCatalog 拒绝非法条目', () => {
  assert.throws(() => createCatalog([{ sku: '', cents: 1 }]), RangeError)
  assert.throws(() => createCatalog([{ sku: 'x', cents: -1 }]), RangeError)
  assert.throws(() => createCatalog([{ sku: 'y', cents: 1, category: 'toy' }]), RangeError)
  assert.deepEqual(CATEGORIES, ['general', 'food', 'book', 'digital'])
})
