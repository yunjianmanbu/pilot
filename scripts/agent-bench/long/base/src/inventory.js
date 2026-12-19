/** 库存按 sku 记整数件。take 不足时抛错且不改动任何库存。 */

export function createInventory(initial = {}) {
  const levels = new Map(Object.entries(initial))

  const read = (sku) => levels.get(sku) ?? 0

  return {
    level: read,
    levels: () => Object.fromEntries(levels),
    take(sku, qty) {
      if (!Number.isInteger(qty) || qty <= 0) throw new RangeError('数量必须是正整数：' + qty)
      const have = read(sku)
      if (have < qty) throw new Error('insufficient stock: ' + sku)
      levels.set(sku, have - qty)
      return have - qty
    },
    restore(sku, qty) {
      if (!Number.isInteger(qty) || qty <= 0) throw new RangeError('数量必须是正整数：' + qty)
      levels.set(sku, read(sku) + qty)
      return read(sku)
    },
  }
}
