export const CATEGORIES = ['general', 'food', 'book', 'digital']

export function createCatalog(items) {
  const map = new Map()
  for (const item of items) {
    if (!item || typeof item.sku !== 'string' || item.sku === '') throw new RangeError('sku 必填')
    if (!Number.isInteger(item.cents) || item.cents < 0) {
      throw new RangeError('单价必须是非负整数分：' + item.sku)
    }
    const category = item.category ?? 'general'
    if (!CATEGORIES.includes(category)) throw new RangeError('未知分类：' + category)
    map.set(item.sku, {
      sku: item.sku,
      name: item.name ?? item.sku,
      cents: item.cents,
      category,
      stock: item.stock ?? 0,
    })
  }
  return {
    get: (sku) => map.get(sku) ?? null,
    has: (sku) => map.has(sku),
    list: () => [...map.values()],
  }
}
